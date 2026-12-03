import type Web3 from "web3";

type Placement = { blockNumber: number; blockHash: string };
export type NevmPayoutFinality = "finalized" | "confirming" | "orphaned";

const isHash = (hash: unknown): hash is string => typeof hash === "string" && /^0x[\da-f]{64}$/i.test(hash);

/** Sysgeth exposes the consensus finality watermark through the finalized block tag. */
export async function getNevmPayoutFinality(
  rpc: Pick<Web3["eth"], "getBlock">, receipt: Placement
): Promise<NevmPayoutFinality> {
  if (!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !isHash(receipt.blockHash)) {
    return "confirming";
  }
  // Read canonical placement after the watermark. A pre-finality header
  // sampled on a losing fork must never be paired with a later finalized head.
  const finalized = await rpc.getBlock("finalized").catch(() => null);
  const canonical = await rpc.getBlock(receipt.blockNumber).catch(() => null);
  if (!canonical || canonical.number !== receipt.blockNumber || !isHash(canonical.hash)) return "confirming";
  if (canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return "orphaned";

  if (!finalized || !Number.isSafeInteger(finalized.number) || !isHash(finalized.hash) ||
      finalized.number < receipt.blockNumber ||
      (finalized.number === receipt.blockNumber && finalized.hash.toLowerCase() !== canonical.hash.toLowerCase())) {
    return "confirming";
  }
  return "finalized";
}
