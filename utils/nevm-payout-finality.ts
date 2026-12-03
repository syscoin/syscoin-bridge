import type Web3 from "web3";
import type { Log } from "web3-core";

type Placement = Pick<Log, "blockNumber" | "blockHash" | "transactionHash">;
type PayoutLog = Pick<Log, "address" | "topics" | "data"> & Partial<Placement & Pick<Log, "logIndex" | "removed">>;
export type NevmPayoutFinality = "finalized" | "confirming" | "orphaned";

const isHash = (hash: unknown): hash is string => typeof hash === "string" && /^0x[\da-f]{64}$/i.test(hash);
const sameHex = (left: unknown, right: string) => typeof left === "string" && left.toLowerCase() === right.toLowerCase();

/** Sysgeth exposes the consensus finality watermark through the finalized block tag. */
export async function getNevmPayoutFinality(
  rpc: Pick<Web3["eth"], "getBlock" | "getPastLogs">, receipt: Placement, payout?: PayoutLog
): Promise<NevmPayoutFinality> {
  if (!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !isHash(receipt.blockHash)) {
    return "confirming";
  }
  // Read canonical placement after the watermark. A pre-finality header
  // sampled on a losing fork must never be paired with a later finalized head.
  const finalized = payout ? await rpc.getBlock("finalized").catch(() => null) : null;
  const canonical = await rpc.getBlock(receipt.blockNumber).catch(() => null);
  if (!canonical || canonical.number !== receipt.blockNumber || !isHash(canonical.hash)) return "confirming";
  if (!sameHex(canonical.hash, receipt.blockHash)) return "orphaned";

  if (!finalized || !Number.isSafeInteger(finalized.number) || !isHash(finalized.hash) ||
      finalized.number < receipt.blockNumber || !payout || payout.removed === true || !isHash(receipt.transactionHash) ||
      !/^0x[\da-f]{40}$/i.test(payout.address) || !Array.isArray(payout.topics) || !payout.topics.length ||
      !payout.topics.every(isHash) || !/^0x(?:[\da-f]{2})*$/i.test(payout.data) ||
      (payout.blockNumber !== undefined && payout.blockNumber !== receipt.blockNumber) ||
      (payout.blockHash !== undefined && !sameHex(payout.blockHash, receipt.blockHash)) ||
      (payout.transactionHash !== undefined && !sameHex(payout.transactionHash, receipt.transactionHash))) {
    return "confirming";
  }
  if (finalized.number === receipt.blockNumber) return sameHex(finalized.hash, receipt.blockHash) ? "finalized" : "confirming";

  // A later finalized height and a matching block header can come from
  // different backends. Ask a single node for the payout on its finalized chain.
  const logs = await rpc.getPastLogs({
    fromBlock: receipt.blockNumber, toBlock: "finalized", address: payout.address, topics: payout.topics,
  }).catch(() => null);
  const finalizedPayout = Array.isArray(logs) && logs.some((log) => log?.removed === false &&
    log.blockNumber === receipt.blockNumber && sameHex(log.blockHash, receipt.blockHash) &&
    sameHex(log.transactionHash, receipt.transactionHash) && sameHex(log.address, payout.address) &&
    sameHex(log.data, payout.data) && Array.isArray(log.topics) && log.topics.length === payout.topics.length &&
    log.topics.every((topic, index) => sameHex(topic, payout.topics[index])) &&
    (payout.logIndex === undefined || log.logIndex === payout.logIndex));
  return finalizedPayout ? "finalized" : "confirming";
}
