import { getFramePins, sameFramePins } from "utils/frame-mode";
import { paymentProofOptions } from "utils/bridge-payment";
import { ITransfer } from "@contexts/Transfer/types";
import { useMutation } from "react-query";
import { utils } from "syscoinjs-lib";
import { useSyscoin } from "../context/Syscoin";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { useConstants } from "@contexts/useConstants";
import { requestSponsoredUtxo } from "./sponsored-utxo";
import { exportPsbtWithPrevouts } from "utils/psbt-prevouts";
import { submitReturnConversion } from "../pending-native-conversion";
import { type TransferSigningIntent, returnPaymentStatus, TransferSigningIntentError, verifyTransferSigningIntent } from "../transfer-signing-intent";

export class MintSponsorUnavailable extends Error {
  constructor(reason: string) {
    super(reason);
    Object.setPrototypeOf(this, MintSponsorUnavailable.prototype);
  }
}

export const useMintSysx = (transfer: ITransfer) => {
  const syscoinInstance = useSyscoin();
  const { constants } = useConstants();
  const wallet = usePaliWalletV2();
  const mint = (intent: TransferSigningIntent, transactionHash: string, funding: "wallet" | "sponsor") =>
    async (pending: () => string | undefined) => {
      if (!sameFramePins(getFramePins(constants), intent.frame)) throw new Error("The bridge signing mode changed. Reload and reconnect.");
      if (intent.paymentCommitment && !intent.frame) throw new Error("P2MR mints require a verified Frame deposit.");
      if (intent.frame && (funding !== "wallet" || typeof utils.buildFrameEthProof !== "function" ||
          !constants?.rpc.nevm || !intent.paymentCommitment || intent.mintSourceHash !== transactionHash.toLowerCase())) {
        throw new Error("Frame deposits require a verified mint source and Pali wallet funding.");
      }
      if (funding === "sponsor") {
        const sponsored = await requestSponsoredUtxo(transfer.id, "mint");
        if (!sponsored.sponsored) throw new MintSponsorUnavailable(sponsored.reason);
        if (!sponsored.txid) throw new Error("A sponsored SYSX mint is already in progress");
        return sponsored.txid;
      }

      if (!intent.utxoXpub) {
        throw new Error("UTXO account information is missing");
      }
      const feeRate = new utils.BN(10);
      const status = returnPaymentStatus(intent, wallet, syscoinInstance.network);
      const txOpts = { rbf: true, ...(status && { shrincsPayment: { status, addresses: [intent.utxoXpub] } }) };
      const assetOpts = {
        web3url: constants?.rpc.nevm ?? "https://rpc.syscoin.org",
        ethtxid: transactionHash,
        ...(intent.frame && { frameDepositsOnly: true }),
        ...paymentProofOptions(intent),
      };
      const assetMap = intent.frame ? undefined : null;

      const res = await syscoinInstance.assetAllocationMint(
        assetOpts,
        txOpts,
        assetMap,
        intent.utxoAddress,
        feeRate,
        intent.utxoXpub
      );

      if (!res) {
        throw new Error("Unable to mint SYSX: insufficient SYS for fees");
      }

      const psbt = await exportPsbtWithPrevouts(res.psbt, res.assets);
      await verifyTransferSigningIntent(intent);
      const saved = pending();
      if (saved) return saved;
      const { tx, error } = await wallet.sendTransaction(psbt, intent.utxoXpub);

      if (error) {
        throw new Error(error);
      }
      return tx;
    };

  return useMutation(
    ["mintSysx", transfer.id],
    async ({ transactionHash, funding, txid }: { transactionHash: string; funding: "sponsor" | "wallet" | "recovery"; txid?: string }) => {
      const recover = async () => {
        const result = await requestSponsoredUtxo(transfer.id, "recover-mint", undefined, txid);
        return result.txid && /^[0-9a-f]{64}$/.test(result.txid) ? result.txid : undefined;
      };
      if (funding === "recovery") {
        const paid = await recover();
        if (!paid) throw new Error("No confirmed mint was found for this transfer.");
        return paid;
      }
      let intent;
      try {
        intent = await verifyTransferSigningIntent(transfer);
      } catch (error) {
        if (!transfer.paymentCommitment && error instanceof TransferSigningIntentError && error.statusCode === 422) {
          const paid = await recover();
          if (paid) return paid;
        }
        throw error;
      }
      if (intent.mintSourceHash && intent.mintSourceHash !== transactionHash.toLowerCase()) {
        throw new Error("Mint source changed. Refresh the transfer.");
      }
      return submitReturnConversion(intent, "mint-sysx", mint(intent, transactionHash, funding));
    }
  );
};
