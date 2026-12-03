import { useQuery } from "react-query";
import { useWeb3 } from "../context/Web";
import { getNevmPayoutFinality } from "utils/nevm-payout-finality";
import { PAYOUT_FINALITY_POLL_MS } from "utils/transfer-progress";

type Options = {
  refetch?: boolean;
  requireFinalizedPayout?: boolean;
};

export const useNevmTransaction = (
  transactionHash?: string,
  options: Options = {}
) => {
  const web3 = useWeb3();
  const { requireFinalizedPayout = false } = options;
  const pollInterval = requireFinalizedPayout ? PAYOUT_FINALITY_POLL_MS : 1000;
  return useQuery(["nevm", "transaction", transactionHash, requireFinalizedPayout], {
    queryFn: async () => {
      const receipt = await web3.eth.getTransactionReceipt(transactionHash!);

      if (receipt?.status !== true) {
        if (requireFinalizedPayout) return null;
        throw new Error("Transaction is not yet confirmed");
      }
      if (requireFinalizedPayout) {
        const finality = await getNevmPayoutFinality(web3.eth, receipt);
        if (finality !== "finalized") return null;
      }
      return receipt;
    },
    refetchInterval: options.refetch ? pollInterval : undefined,
    refetchOnMount: options.refetch,
    refetchOnReconnect: options.refetch,
    refetchOnWindowFocus: options.refetch,
    refetchIntervalInBackground: options.refetch && !requireFinalizedPayout,
    retry: true,
    enabled: Boolean(transactionHash),
  });
};
