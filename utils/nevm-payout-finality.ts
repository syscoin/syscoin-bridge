import type Web3 from "utils/web3";
import type { Log } from "web3-core";

type Placement = Pick<Log, "blockNumber" | "blockHash" | "transactionHash">;
type PayoutLog = Pick<Log, "address" | "topics" | "data"> & Partial<Placement & Pick<Log, "logIndex" | "removed">>;
export type NevmPayoutFinality = "finalized" | "confirming" | "orphaned";
type NevmPayoutPlacement = "finalized" | "included" | "orphaned" | "conflicting" | "unknown";

const isHash = (hash: unknown): hash is string => typeof hash === "string" && /^0x[\da-f]{64}$/i.test(hash);
const sameHex = (left: unknown, right: string) => typeof left === "string" && left.toLowerCase() === right.toLowerCase();

export function isPayoutLogInReceipt(receipt: Placement, payout?: PayoutLog): payout is PayoutLog {
  return Boolean(payout && Number.isSafeInteger(receipt.blockNumber) && receipt.blockNumber >= 0 &&
    isHash(receipt.blockHash) && isHash(receipt.transactionHash) &&
    (payout.removed === undefined || payout.removed === false) &&
    /^0x[\da-f]{40}$/i.test(payout.address) && Array.isArray(payout.topics) && payout.topics.length &&
    payout.topics.every(isHash) && /^0x(?:[\da-f]{2})*$/i.test(payout.data) &&
    (payout.blockNumber === undefined || payout.blockNumber === receipt.blockNumber) &&
    (payout.blockHash === undefined || sameHex(payout.blockHash, receipt.blockHash)) &&
    (payout.transactionHash === undefined || sameHex(payout.transactionHash, receipt.transactionHash)));
}

/** Sysgeth exposes the consensus finality watermark through the finalized block tag. */
export async function getNevmPayoutPlacement(
  rpc: Pick<Web3["eth"], "getBlock" | "getPastLogs">, receipt: Placement, payout?: PayoutLog
): Promise<NevmPayoutPlacement> {
  if (!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !isHash(receipt.blockHash)) {
    return "unknown";
  }
  // Read canonical placement after the watermark. A pre-finality header
  // sampled on a losing fork must never be paired with a later finalized head.
  const finalized = payout ? await rpc.getBlock("finalized").catch(() => null) : null;
  const canonical = await rpc.getBlock(receipt.blockNumber).catch(() => null);
  if (!canonical || canonical.number !== receipt.blockNumber || !isHash(canonical.hash)) return "unknown";
  if (!sameHex(canonical.hash, receipt.blockHash)) return "orphaned";
  if (!isPayoutLogInReceipt(receipt, payout)) return "unknown";
  if (!finalized || !Number.isSafeInteger(finalized.number) || !isHash(finalized.hash) || finalized.number < receipt.blockNumber) {
    return "included";
  }
  if (finalized.number === receipt.blockNumber) return sameHex(finalized.hash, receipt.blockHash) ? "finalized" : "conflicting";

  // A later finalized height and a matching block header can come from
  // different backends. Ask a single node for the payout on its finalized chain.
  const logs = await rpc.getPastLogs({
    fromBlock: receipt.blockNumber, toBlock: "finalized", address: payout.address, topics: payout.topics,
  }).catch(() => null);
  const atReceiptHeight = Array.isArray(logs) ? logs.filter((log) => log?.removed === false &&
    log.blockNumber === receipt.blockNumber && sameHex(log.address, payout.address) &&
    Array.isArray(log.topics) && log.topics.length === payout.topics.length &&
    log.topics.every((topic, index) => sameHex(topic, payout.topics[index]))) : [];
  // Even a different transaction can identify the finalized block at this height.
  if (atReceiptHeight.some((log) => isHash(log.blockHash) && !sameHex(log.blockHash, receipt.blockHash) &&
    isHash(log.transactionHash) && Number.isSafeInteger(log.logIndex) && log.logIndex >= 0 &&
    /^0x(?:[\da-f]{2})*$/i.test(log.data))) return "conflicting";
  const finalizedPayout = atReceiptHeight.some((log) => sameHex(log.blockHash, receipt.blockHash) &&
    sameHex(log.transactionHash, receipt.transactionHash) && sameHex(log.data, payout.data) &&
    (payout.logIndex === undefined || log.logIndex === payout.logIndex));
  return finalizedPayout ? "finalized" : "included";
}

export async function getNevmPayoutFinality(
  rpc: Pick<Web3["eth"], "getBlock" | "getPastLogs">, receipt: Placement, payout?: PayoutLog
): Promise<NevmPayoutFinality> {
  const placement = await getNevmPayoutPlacement(rpc, receipt, payout);
  return placement === "finalized" || placement === "orphaned" ? placement : "confirming";
}
