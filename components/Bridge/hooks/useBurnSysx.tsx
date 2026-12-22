import { ITransfer } from "@contexts/Transfer/types";
import { useMutation } from "react-query";
import { useSyscoin } from "../context/Syscoin";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import burnSysx from "@contexts/Transfer/functions/burnSysx";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { useFeatureFlags } from "./useFeatureFlags";
import { getBurnSigningIntentOrConfirmedTxid, requestSponsoredUtxo } from "./sponsored-utxo";
import { assertOutboundBurnPayload, assertWalletBurnIntent } from "utils/wallet-burn-intent";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { submitSysxConversion } from "../pending-native-conversion";
import { type TransferSigningIntent, returnPaymentStatus, verifyTransferSigningIntent } from "../transfer-signing-intent";

export const useBurnSysx = (transfer: ITransfer) => {
  const syscoinInstance = useSyscoin();
  const wallet = usePaliWalletV2();
  const {
    sendTransaction,
    signTransaction,
    supportsPartialUtxoSigning,
  } = wallet;
  const { isEnabled } = useFeatureFlags();
  const burn = (intent: TransferSigningIntent) =>
    async (pending: () => string | undefined, beforeSend: () => void) => {
      if (!intent.utxoXpub) {
        throw new Error("UTXO account information is missing");
      }

      if (
        !intent.frame && isEnabled("foundationFundingAvailable") &&
        supportsPartialUtxoSigning
      ) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const prepared = await requestSponsoredUtxo(
            transfer.id,
            "prepare-burn"
          );
          if (!prepared.sponsored) {
            break;
          }
          if (prepared.txid) {
            return prepared.txid;
          }
          if (!prepared.psbt) {
            throw new Error("A sponsored SYSX burn is already in progress");
          }

          if (intent.type === "sys-to-nevm") {
            const { psbt } = syscoinUtils.importPsbtFromJson(prepared.psbt, syscoinInstance.network);
            assertOutboundBurnPayload(psbt, intent);
          }

          // Recheck the asset account at the current fork height before asking Pali to sign.
          await verifyTransferSigningIntent(intent);
          const saved = pending();
          if (saved) return saved;
          const signed = await signTransaction(prepared.psbt, intent.utxoXpub);
          const submitted = await requestSponsoredUtxo(
            transfer.id,
            "submit-burn",
            signed
          );
          if (!submitted.sponsored) {
            continue;
          }
          if (!submitted.txid) {
            throw new Error("A sponsored SYSX burn is already in progress");
          }
          return submitted.txid;
        }
      }

      let psbt;
      if (intent.type === "sys-to-nevm") {
        if (intent.frame) returnPaymentStatus(intent, wallet, syscoinInstance.network);
        const funding = await requestSponsoredUtxo(transfer.id, "prepare-wallet-burn");
        if ((funding.sponsored === true || (funding.sponsored === false && funding.userFundingAuthorized === true)) &&
            typeof funding.txid === "string" && /^[a-f0-9]{64}$/.test(funding.txid)) return funding.txid;
        if (funding.sponsored !== false || funding.userFundingAuthorized !== true || !funding.psbt) {
          throw new Error("Unable to verify wallet funding for this outbound burn. Please retry.");
        }
        psbt = funding.psbt;
      } else {
        psbt = await burnSysx(syscoinInstance, intent.amount, SYSX_ASSET_GUID,
          intent.utxoAddress, intent.utxoXpub, "", undefined, returnPaymentStatus(intent, wallet, syscoinInstance.network));
      }

      await verifyTransferSigningIntent(intent);
      const saved = pending();
      if (saved) return saved;
      // Outbound inputs are reserved by the server. A lost wallet reply can be
      // reconciled against that exact PSBT. Only a local conversion needs manual review.
      if (intent.type === "sys-to-nevm") assertWalletBurnIntent(psbt, intent, syscoinInstance.network);
      else beforeSend();
      const { tx, error } = await sendTransaction(psbt, intent.utxoXpub);

      if (error) {
        throw new Error(error);
      }
      return tx;
    };

  return useMutation(["burnSyx", transfer.id], {
    mutationFn: async () => {
      const intent = await getBurnSigningIntentOrConfirmedTxid(transfer);
      if (typeof intent === "string") {
        return submitSysxConversion(transfer, "burn-sysx", async () => intent);
      }
      return submitSysxConversion(intent, "burn-sysx", burn(intent));
    },
  });
};
