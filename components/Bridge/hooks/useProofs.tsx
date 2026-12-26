import { useConstants } from "@contexts/useConstants";
import { UseQueryOptions, useQuery } from "react-query";
import { utils as syscoinUtils } from "syscoinjs-lib";

export const useProof = (
  txId: string | undefined,
  options: Partial<UseQueryOptions>
) => {
  const { constants } = useConstants();
  return useQuery(
    ["proofs", txId],
    async () => {
      const response = await syscoinUtils.fetchBackendSPVProof(
        constants!.rpc.utxo,
        txId!
      );
      // Decode inside the query so empty or malformed responses can be retried
      // without saving progress or repeating a wallet transaction.
      const proof = typeof response?.result === "string" ? JSON.parse(response.result) : response?.result;
      if (response?.error || typeof proof?.transaction !== "string" || !proof.transaction.trim()) {
        throw new Error("SYSX burn proof is unavailable.");
      }
      return proof;
    },
    {
      onSuccess: options.onSuccess,
      enabled: Boolean(txId) && Boolean(constants),
    }
  );
};
