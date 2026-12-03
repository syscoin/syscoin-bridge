import { ERC20_MANAGER_CONTRACT_ADDRESS } from "@constants";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { COMMON_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import TransferModel, { type Transfer } from "models/transfer";
import web3 from "utils/get-web3";
import Web3 from "web3";
import { getNevmPayoutFinality } from "utils/nevm-payout-finality";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { payoutMatches, relaySourceBurn, successfulRelayReceipt, unfreezeEvent } from "./transfer-completion";

const LOG_WINDOW = 2048;
const MAX_CANDIDATES = 8;
type Candidate = { transactionHash: string; blockNumber: number; blockHash?: string; data: string; topics: string[] };
type ObservedPayout = { transactionHash: string; blockNumber: number; blockHash: string; finalized?: boolean; orphaned?: boolean };

// All reads for a page share a deadline, including reading the response bodies.
function observationRpc(signal: AbortSignal) {
  return new Web3({
    sendAsync(payload, callback) {
      fetch(process.env.NEVM_RPC_URL!, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload), redirect: "error", signal,
      }).then((response) => {
        if (!response.ok) throw new Error("NEVM RPC unavailable");
        return response.json();
      }).then((body) => callback?.(null, body), (error) => callback?.(error));
    },
  }).eth;
}

async function earliestProofBlock(anchors: string[], rpc: Web3["eth"], signal: AbortSignal) {
  if (anchors.length === 1) return (await rpc.getBlock(anchors[0]))?.number;
  // Draft creation order need not match burn order. Look up distinct headers
  // in a single bounded batch; the history page contains at most 50 transfers.
  const response = await fetch(process.env.NEVM_RPC_URL!, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal, redirect: "error",
    body: JSON.stringify(anchors.map((hash, id) => ({
      jsonrpc: "2.0", method: "eth_getBlockByHash", params: [hash, false], id,
    }))),
  });
  if (!response.ok) return undefined;
  const result = await response.json();
  if (!Array.isArray(result) || result.length !== anchors.length) return undefined;
  const heights = new Map<number, number>();
  for (const header of result) {
    const height = Number(header?.result?.number);
    if (!Number.isInteger(header?.id) || anchors[header.id] !== header.result?.hash?.toLowerCase() ||
      !Number.isSafeInteger(height) || height <= 0) return undefined;
    heights.set(header.id, height);
  }
  return heights.size === anchors.length ? Math.min(...Array.from(heights.values())) : undefined;
}

// One indexed lookup serves the entire page. For an old proof use the explorer's
// recipient index so a later payout can still be found without walking blocks.
async function payoutCandidates(rpc: Web3["eth"], from: number, head: number, recipients: string[]): Promise<Candidate[]> {
  const signature = web3.eth.abi.encodeEventSignature(unfreezeEvent);
  const guid = web3.eth.abi.encodeParameter("uint64", SYSX_ASSET_GUID);
  const topics = recipients.map((recipient) => web3.eth.abi.encodeParameter("address", recipient));
  if (head - from >= LOG_WINDOW && process.env.NEVM_EXPLORER) {
    try {
      const url = new URL("api", process.env.NEVM_EXPLORER.replace(/\/*$/, "/"));
      const filter = new URLSearchParams({
        module: "logs", action: "getLogs", fromBlock: String(from), toBlock: String(head),
        address: ERC20_MANAGER_CONTRACT_ADDRESS!, topic0: signature, topic1: guid,
        topic0_1_opr: "and", page: "1", offset: "1000",
      });
      if (topics.length === 1) {
        filter.set("topic2", topics[0]);
        filter.set("topic0_2_opr", "and");
        filter.set("topic1_2_opr", "and");
      }
      url.search = filter.toString();
      const res = await fetch(url, { signal: AbortSignal.timeout(2_500), redirect: "error" });
      if (res.ok) {
        const { result } = await res.json();
        if (Array.isArray(result)) return result.slice(0, 1000).map((log) => ({
          transactionHash: log.transactionHash, blockNumber: Number(log.blockNumber),
          data: log.data, topics: log.topics,
        }));
      }
    } catch {
      // An unavailable explorer still permits a bounded search on the configured node.
    }
  }
  return rpc.getPastLogs({
    address: ERC20_MANAGER_CONTRACT_ADDRESS, fromBlock: from, toBlock: Math.min(head, from + LOG_WINDOW - 1),
    topics: [signature, guid, topics],
  });
}

function eligible(row: Transfer) {
  const stage = row.status === "error" ? row.progressStatus : row.status;
  return row.type === "sys-to-nevm" && ["submit-proofs", "switch", "finalizing"].includes(stage ?? "") &&
    /^[a-f0-9]{64}$/i.test(row.historyEvidence?.sourceTransactionHash ?? "") &&
    /^0x[a-f0-9]{40}$/i.test(row.historyEvidence?.nevmAddress ?? "") &&
    row.historyEvidence!.nevmAddress.toLowerCase() === row.nevmAddress?.toLowerCase();
}

export async function findObservedProofPayouts(
  rows: Transfer[], providedRpc?: Web3["eth"], previous?: ReadonlyMap<string, ObservedPayout[]>
) {
  const found = new Map<string, ObservedPayout>();
  const pending = rows.filter(eligible);
  if (!pending.length || !ERC20_MANAGER_CONTRACT_ADDRESS) return found;
  try {
    const anchors = Array.from(new Set(pending.flatMap((row) => {
      const proof = row.logs.find((log) => log.status === "generate-proofs" &&
        /^[a-f0-9]{64}$/i.test(log.payload?.data?.nevm_blockhash));
      return proof ? [`0x${proof.payload.data.nevm_blockhash.toLowerCase()}`] : [];
    })));
    if (!anchors.length) return found;
    const signal = AbortSignal.timeout(5_000);
    const rpc = providedRpc ?? observationRpc(signal);
    const [from, head] = await Promise.all([earliestProofBlock(anchors, rpc, signal), rpc.getBlockNumber()]);
    if (from == null || !Number.isSafeInteger(from) || !Number.isSafeInteger(head) || head <= from) return found;
    const targets = pending.map((row) => ({
      id: row.id, burn: row.historyEvidence!.sourceTransactionHash.toLowerCase(),
      recipient: row.historyEvidence!.nevmAddress.toLowerCase(), amount: toSyscoinBaseUnits(row.amount),
    }));
    const recipients = Array.from(new Set(targets.map((target) => target.recipient)));
    const logs = await payoutCandidates(rpc, from + 1, head, recipients);
    let checked = 0;
    const seen = new Set<string>();
    for (const log of logs) {
      if (checked >= MAX_CANDIDATES) break;
      if (!/^0x[0-9a-f]{64}$/i.test(log.transactionHash) || seen.has(log.transactionHash) ||
        !Number.isSafeInteger(log.blockNumber) || log.blockNumber <= from || log.blockNumber > head) continue;
      const matches = targets.filter((target) => {
        // Known candidates are checked directly. Leave discovery available for other relay hashes.
        if (previous?.get(target.id)?.some((payout) => payout.transactionHash === log.transactionHash.toLowerCase())) return false;
        return !found.has(target.id) &&
          web3.eth.abi.encodeParameter("address", target.recipient) === log.topics?.[2]?.toLowerCase() &&
          web3.eth.abi.encodeParameter("uint256", target.amount) === log.data?.toLowerCase();
      });
      if (!matches.length) continue;
      checked++;
      seen.add(log.transactionHash);
      try {
        const hash = log.transactionHash.toLowerCase();
        const tx = await rpc.getTransaction(hash);
        if (!tx || tx.hash?.toLowerCase() !== hash || !/^0x[a-f0-9]{64}$/i.test(tx.blockHash ?? "")) continue;
        const burn = relaySourceBurn(tx);
        if (!matches.some((match) => match.burn === burn)) continue;
        const receipt = await rpc.getTransactionReceipt(hash);
        if (!successfulRelayReceipt(receipt, hash) || receipt.blockNumber !== log.blockNumber ||
          tx.blockHash !== receipt.blockHash || (log.blockHash && log.blockHash !== receipt.blockHash)) continue;
        for (const match of matches) {
          if (burn === match.burn && receipt.logs.some((entry) => payoutMatches(entry, match.recipient, match.amount))) {
            found.set(match.id, { transactionHash: hash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash });
          }
        }
      } catch {
        // An unrelated candidate or missing receipt cannot establish this payout.
      }
    }
  } catch {
    // The saved transfer remains available during an index or RPC outage.
  }
  return found;
}

const proofSubmission = (hash: string, date: number) => ({
  status: SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS, date,
  payload: { message: "Proof confirmed on NEVM", data: { hash } },
});

export function applyObservedPayout(transfer: ITransfer, payout: ObservedPayout | undefined, summary = false): ITransfer {
  if (!payout) return transfer;
  if (!payout.finalized) {
    return { ...transfer, status: COMMON_STATUS.FINALIZING, payoutTransactionHash: payout.transactionHash };
  }
  const known = transfer.logs.some((log) =>
    log.status === SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS && typeof log.payload.data.hash === "string");
  return { ...transfer, status: COMMON_STATUS.COMPLETED, ...(!summary && { payoutTransactionHash: payout.transactionHash }), logs: summary ? [] :
    known ? transfer.logs : [...transfer.logs, proofSubmission(payout.transactionHash, Date.now())] };
}

async function recheckObservedPayout(node: Web3["eth"], payout: ObservedPayout, row: Transfer) {
  // A cached or orphaned tip receipt cannot checkpoint completion. The same
  // relay transaction can be re-included in a different canonical block.
  const current = await node.getTransactionReceipt(payout.transactionHash).catch(() => null);
  let payoutLog;
  if (current?.transactionHash?.toLowerCase() === payout.transactionHash &&
    /^0x[a-f0-9]{64}$/i.test(current.blockHash) && Number.isSafeInteger(current.blockNumber)) {
    try {
      if (successfulRelayReceipt(current, payout.transactionHash)) {
        payoutLog = current.logs.find((entry) => payoutMatches(entry, row.nevmAddress!, toSyscoinBaseUnits(row.amount)));
      }
    } catch { /* Malformed receipt data cannot establish a payout. */ }
    if (current.status === false) {
      const canonical = await node.getBlock(current.blockNumber).catch(() => null);
      if (canonical?.number === current.blockNumber && canonical.hash?.toLowerCase() === current.blockHash.toLowerCase()) {
        return undefined;
      }
    }
  }
  if (!payoutLog && payout.orphaned) return undefined;

  const placed = payoutLog && current ? { transactionHash: payout.transactionHash, blockHash: current.blockHash,
    blockNumber: current.blockNumber } : payout;
  const finality = await getNevmPayoutFinality(node, placed, payoutLog);
  if (finality === "orphaned") return undefined;
  if (payout.orphaned && placed.blockHash === payout.blockHash && finality !== "finalized") {
    // A stale receipt cannot restore a disproved placement during a header outage.
    const canonical = await node.getBlock(placed.blockNumber).catch(() => null);
    if (canonical?.number !== placed.blockNumber || canonical.hash?.toLowerCase() !== placed.blockHash.toLowerCase()) {
      return undefined;
    }
  }
  return { ...placed, finalized: finality === "finalized" };
}

// A public read may record only an authoritative payout for the saved burn.
// Compare the stored version so a concurrent save cannot be overwritten.
const recentLookups = new Map<string, { expires: number; lookup: Promise<Map<string, ObservedPayout[]>> }>();

export async function reconcileObservedPayouts(rows: Transfer[], rpc?: Web3["eth"]) {
  const pending = rows.filter(eligible);
  if (!pending.length) return new Map<string, ObservedPayout>();
  const key = JSON.stringify(pending.map((row) => [row.id, row.__v, row.historyEvidence!.sourceTransactionHash]));
  let recent = recentLookups.get(key);
  if (!recent || recent.expires <= Date.now()) {
    if (recentLookups.size >= 128) recentLookups.delete(recentLookups.keys().next().value!);
    // Previously observed hashes remain discovery hints during provider outages.
    // Every positive still goes through a fresh receipt and placement check below.
    const previous = recent?.lookup;
    const lookup = Promise.resolve(previous).then(async (prior) => {
      const fresh = await findObservedProofPayouts(pending, rpc, prior);
      const candidates = new Map(prior);
      fresh.forEach((payout, id) => {
        candidates.set(id, [payout, ...(prior?.get(id) ?? [])].slice(0, MAX_CANDIDATES));
      });
      return candidates;
    });
    recent = { expires: Date.now() + 15_000, lookup };
    recentLookups.set(key, recent);
  }
  const hints = await recent.lookup;
  const observed = new Map<string, ObservedPayout>();
  const node = rpc ?? observationRpc(AbortSignal.timeout(5_000));
  const placementReads = new Map<string, ReturnType<typeof recheckObservedPayout>>();
  await Promise.all(pending.map(async (row) => {
    const candidates = hints.get(row.id);
    if (!candidates) return;
    let winner: ObservedPayout | undefined;
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      const placementKey = JSON.stringify([candidate.transactionHash, candidate.blockHash, candidate.orphaned === true, row.nevmAddress, row.amount]);
      let check = placementReads.get(placementKey);
      if (!check) {
        check = recheckObservedPayout(node, candidate, row);
        placementReads.set(placementKey, check);
      }
      const placed = await check;
      if (!placed) {
        if (!candidate.orphaned) recent.expires = 0;
        candidates[index] = { ...candidate, orphaned: true };
        continue;
      }
      candidates[index] = placed;
      if (placed.finalized) {
        winner = placed;
        observed.set(row.id, placed);
        break;
      }
      if (!observed.has(row.id)) observed.set(row.id, placed);
    }
    if (!winner) return;
    const recorded = row.logs.some((log) =>
      log.status === SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS && typeof log.payload?.data?.hash === "string");
    const now = Date.now();
    try {
      const saved = await TransferModel.updateOne({
        id: row.id, __v: row.__v ?? { $exists: false }, type: row.type, status: row.status,
        "historyEvidence.sourceTransactionHash": row.historyEvidence!.sourceTransactionHash,
        "historyEvidence.nevmAddress": row.historyEvidence!.nevmAddress,
      }, {
        $set: { status: COMMON_STATUS.COMPLETED, progressStatus: COMMON_STATUS.COMPLETED, updatedAt: now,
          "historyEvidence.payoutTransactionHash": winner.transactionHash },
        $inc: { __v: 1 }, ...(!recorded && { $push: { logs: proofSubmission(winner.transactionHash, now) } }),
      });
      // The observation describes this read's snapshot. A concurrent save is
      // re-read with its own version and source binding.
      if (saved.matchedCount === 0) recentLookups.delete(key);
    } catch {
      // Keep the independently verified result visible and retry the write on the next read.
      console.warn("Could not checkpoint confirmed bridge payout", { transferId: row.id });
    }
  }));
  return observed;
}
