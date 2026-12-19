import { useConstants } from "@contexts/useConstants";
import { useMemo } from "react";
import { useQuery, useQueryClient } from "react-query";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { getLiveUtxoTransaction } from "utils/live-utxo-transaction";

const CHECK_INTERVAL = 30_000;

async function observeTransaction(rpc: string, txid: string) {
  try {
    const transaction = await syscoinUtils.fetchBackendRawTx(rpc, txid);
    const live = transaction?.txid === txid
      ? await getLiveUtxoTransaction(rpc, txid, AbortSignal.timeout(5_000))
      : undefined;
    return {
      observedAt: Date.now(),
      transaction: live ? { ...transaction, hex: live.hex, confirmations: live.confirmations } : null,
    };
  } catch (error) {
    return {
      observedAt: Date.now(), transaction: null,
      error: error instanceof Error ? error : new Error("Unable to check the Syscoin transaction"),
    };
  }
}

type Observation = Awaited<ReturnType<typeof observeTransaction>>;

export const useUtxoTransaction = (
  transactionId?: string,
  confirmations = 1,
  refetchInterval = CHECK_INTERVAL
) => {
  const client = useQueryClient();
  const { constants } = useConstants();
  const rpc = constants?.rpc.utxo;
  const key = useMemo(() => ["utxo", "transaction", rpc, transactionId], [rpc, transactionId]);
  // A new view can join an in-flight observation, but must not advance on a receipt
  // that was already cached when it opened.
  const cachedOnOpen = useMemo(() => {
    const cached = client.getQueryData<Observation>(key);
    return cached?.transaction && cached.transaction.confirmations >= confirmations ? cached.observedAt : undefined;
  }, [client, key, confirmations]);

  const result = useQuery(key, {
    queryFn: () => {
      const last = client.getQueryData<Observation>(key);
      if (last && Date.now() - last.observedAt < CHECK_INTERVAL) return last;
      return observeTransaction(rpc!, transactionId!);
    },
    select: (observation) => {
      if (observation.observedAt === cachedOnOpen) return null;
      if ("error" in observation) throw observation.error;
      const tx = observation.transaction;
      return tx && tx.confirmations >= confirmations ? tx : null;
    },
    refetchInterval: Math.max(CHECK_INTERVAL, refetchInterval),
    retry: false,
    cacheTime: CHECK_INTERVAL * 2,
    enabled: Boolean(rpc && transactionId),
  });
  // React Query retains the previous data when a new selection fails.
  return { ...result, data: result.isSuccess && !result.isFetching ? result.data ?? undefined : undefined };
};
