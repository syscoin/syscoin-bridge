import { useQuery } from "react-query";
import { useWeb3 } from "../context/Web";
import { getNevmPayoutFinality } from "utils/nevm-payout-finality";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { isSysxPayoutLog } from "utils/sysx-payout-log";
import { PAYOUT_FINALITY_POLL_MS } from "utils/transfer-progress";

type Options = {
  refetch?: boolean;
  finalizedPayout?: { manager?: string; recipient?: string; amount: string };
};

export const useNevmTransaction = (
  transactionHash?: string,
  options: Options = {}
) => {
  const web3 = useWeb3();
  const { finalizedPayout } = options;
  const pollInterval = finalizedPayout ? PAYOUT_FINALITY_POLL_MS : 1000;
  return useQuery(["nevm", "transaction", transactionHash, finalizedPayout ?? false], {
    queryFn: async () => {
      const receipt = await web3.eth.getTransactionReceipt(transactionHash!);

      if (receipt?.status !== true) {
        if (finalizedPayout) return null;
        throw new Error("Transaction is not yet confirmed");
      }
      if (finalizedPayout) {
        if (receipt.transactionHash?.toLowerCase() !== transactionHash?.toLowerCase()) return null;
        const amount = toSyscoinBaseUnits(finalizedPayout.amount);
        const payoutLog = receipt.logs?.find((log) =>
          isSysxPayoutLog(web3.eth.abi, log, finalizedPayout.manager, finalizedPayout.recipient, amount)
        );
        if (!payoutLog) return null;
        const finality = await getNevmPayoutFinality(web3.eth, receipt, payoutLog);
        if (finality !== "finalized") return null;
      }
      return receipt;
    },
    refetchInterval: options.refetch ? pollInterval : undefined,
    refetchOnMount: options.refetch,
    refetchOnReconnect: options.refetch,
    refetchOnWindowFocus: options.refetch,
    refetchIntervalInBackground: options.refetch && !finalizedPayout,
    retry: true,
    enabled: Boolean(transactionHash),
  });
};
