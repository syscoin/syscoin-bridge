import burnSysToSysx from "@contexts/Transfer/functions/burnSysToSysx";
import { ITransfer } from "@contexts/Transfer/types";
import { useMutation } from "react-query";
import { useFeatureFlags } from "./useFeatureFlags";
import { useSyscoin } from "../context/Syscoin";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { submitNativeConversion } from "../pending-native-conversion";
import { returnPaymentStatus, verifyTransferSigningIntent } from "../transfer-signing-intent";

export const useBurnSys = (transfer: ITransfer) => {
  const syscoinInstance = useSyscoin();
  const wallet = usePaliWalletV2();
  // Use the funding policy already loaded during selection, without requesting a sponsor.
  const { isEnabled } = useFeatureFlags({ cacheOnly: true });
  return useMutation(["burnSys", transfer.id], {
    mutationFn: () => submitNativeConversion(transfer.id, async (pending, beforeSend) => {
      const intent = await verifyTransferSigningIntent(transfer);
      if (!intent.utxoXpub) {
        throw new Error("UTXO account information is missing");
      }
      const psbt = await burnSysToSysx(
        syscoinInstance,
        intent.amount,
        intent.utxoXpub,
        intent.utxoAddress,
        returnPaymentStatus(intent, wallet, syscoinInstance.network),
        intent.nevmAddress,
        wallet.supportsPartialUtxoSigning && isEnabled("foundationFundingAvailable")
      );

      await verifyTransferSigningIntent(intent);
      const broadcast = pending();
      if (broadcast) return broadcast;
      beforeSend();
      const { tx, error } = await wallet.sendTransaction(psbt, intent.utxoXpub);
      if (error) throw new Error(error);
      return tx;
    }, "burn-sys"),
  });
};
