import { useConstants } from "@contexts/useConstants";
import { getLiveUtxoTransaction } from "utils/live-utxo-transaction";
import { useQuery } from "react-query";
import { utils as syscoinUtils } from "syscoinjs-lib";

export const useUtxoTransaction = (
  transactionId?: string,
  confirmations = 1,
  refetchInterval = 1000,
  retry: boolean | number = true
) => {
  const { constants } = useConstants();
  return useQuery(["utxo", "transaction", transactionId, confirmations], {
    queryFn: async () => {
      const transaction = await syscoinUtils.fetchBackendRawTx(
        constants!.rpc.utxo,
        transactionId!
      );
      if (!transaction || transaction.txid !== transactionId) {
        throw new Error("Transaction is not yet confirmed");
      }
      const live = await getLiveUtxoTransaction(constants!.rpc.utxo, transactionId!, AbortSignal.timeout(5_000));
      if (live && live.confirmations >= confirmations) {
        return { ...transaction, hex: live.hex, confirmations: live.confirmations };
      }
      throw new Error("Transaction is not yet confirmed");
    },
    refetchInterval,
    retry,
    enabled: Boolean(transactionId) && Boolean(constants),
  });
};
