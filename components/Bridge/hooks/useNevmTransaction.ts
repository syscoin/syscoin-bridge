import { useQuery, useQueryClient } from "react-query";
import type { TransactionReceipt } from "web3-core";
import { useWeb3 } from "../context/Web";
import { getNevmPayoutPlacement, isPayoutLogInReceipt } from "utils/nevm-payout-finality";
import { decodeRelaySourceBurn } from "utils/relay-source-burn";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { isSysxPayoutLog } from "utils/sysx-payout-log";
import { PAYOUT_FINALITY_POLL_MS } from "utils/transfer-progress";

type Options = {
  refetch?: boolean;
  finalizedPayout?: { manager?: string; recipient?: string; amount: string; relay?: string; sourceBurn?: string };
};

type Confirmation = {
  confirmedReceipt: TransactionReceipt | null;
  receivedPayoutHash?: string;
};
type ReceiptQueryData = Confirmation & { contradictedHeight?: number };

const useReceiptQuery = <T>(
  transactionHash: string | undefined,
  options: Options,
  select: (confirmation: Confirmation) => T
) => {
  const web3 = useWeb3();
  const client = useQueryClient();
  const { finalizedPayout } = options;
  const receiptPollMs = finalizedPayout ? 10_000 : 1000;
  return useQuery<ReceiptQueryData, unknown, T>(["nevm", "transaction", transactionHash, finalizedPayout ?? false], {
    queryFn: async (context) => {
      // Consuming the signal cancels an in-flight payout check when its last observer unmounts.
      const signal = finalizedPayout ? context.signal : undefined;
      const contradictedHeight = finalizedPayout ? client.getQueryData<ReceiptQueryData>(context.queryKey)?.contradictedHeight : undefined;
      const pending = { confirmedReceipt: null, contradictedHeight };
      const receipt = await web3.eth.getTransactionReceipt(transactionHash!);
      if (signal?.aborted) return pending;

      if (receipt?.status !== true) {
        if (finalizedPayout) return pending;
        throw new Error("Transaction is not yet confirmed");
      }
      if (!finalizedPayout) return { confirmedReceipt: receipt };
      if (receipt.transactionHash?.toLowerCase() !== transactionHash?.toLowerCase()) return pending;
      const amount = toSyscoinBaseUnits(finalizedPayout.amount);
      const payoutLog = receipt.logs?.find((log) => isPayoutLogInReceipt(receipt, log) &&
        isSysxPayoutLog(web3.eth.abi, log, finalizedPayout.manager, finalizedPayout.recipient, amount)
      );
      const { relay, sourceBurn } = finalizedPayout;
      if (!payoutLog || !sourceBurn || !/^[\da-f]{64}$/i.test(sourceBurn) || !relay ||
        receipt.to?.toLowerCase() !== relay.toLowerCase()) return pending;
      const transaction = await web3.eth.getTransaction(receipt.transactionHash).catch(() => null);
      if (signal?.aborted || !transaction || transaction.hash?.toLowerCase() !== receipt.transactionHash.toLowerCase() ||
        transaction.blockNumber !== receipt.blockNumber || transaction.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase() ||
        decodeRelaySourceBurn(web3.eth.abi, transaction, relay) !== sourceBurn.toLowerCase()) return pending;
      const placement = await getNevmPayoutPlacement(web3.eth, receipt, payoutLog);
      if (placement === "conflicting") {
        // A missing finalized range on a later poll cannot rehabilitate this block.
        return { ...pending, contradictedHeight: Math.max(contradictedHeight ?? -1, receipt.blockNumber) };
      }
      if (placement === "finalized" || (placement === "included" && receipt.blockNumber > (contradictedHeight ?? -1))) {
        return { ...pending, confirmedReceipt: placement === "finalized" ? receipt : null, receivedPayoutHash: receipt.transactionHash };
      }
      return pending;
    },
    select,
    refetchInterval: options.refetch ? (_data, query) =>
      query.state.data?.receivedPayoutHash ? PAYOUT_FINALITY_POLL_MS : receiptPollMs : undefined,
    refetchOnMount: finalizedPayout && options.refetch ? "always" : options.refetch,
    refetchOnReconnect: options.refetch,
    refetchOnWindowFocus: options.refetch,
    refetchIntervalInBackground: options.refetch && !finalizedPayout,
    retry: true,
    enabled: Boolean(transactionHash),
  });
};

export const useNevmTransaction = (transactionHash?: string, options: Options = {}) =>
  useReceiptQuery(transactionHash, options, (check) => check.confirmedReceipt);

export const useNevmTransferConfirmation = (transactionHash: string | undefined, options: Options) =>
  useReceiptQuery(transactionHash, options, ({ confirmedReceipt, receivedPayoutHash }) => ({ confirmedReceipt, receivedPayoutHash }));
