import { ERC20_MANAGER_CONTRACT_ADDRESS } from "@constants";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { COMMON_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import TransferModel, { type Transfer } from "models/transfer";
import web3 from "utils/get-web3";
import Web3 from "web3";
import { getNevmPayoutPlacement, isPayoutLogInReceipt } from "utils/nevm-payout-finality";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { payoutMatches, relaySourceBurn, successfulRelayReceipt, unfreezeEvent } from "./transfer-completion";

const LOG_WINDOW = 2048;
const MAX_CANDIDATES = 8;
type Candidate = { transactionHash: string; blockNumber: number; blockHash?: string; data: string; topics: string[] };
type PayoutLocation = { transactionHash: string; blockNumber: number; blockHash: string };
type PayoutCandidate = PayoutLocation & {
  state: "unverified" | "included" | "finalized" | "invalidated" | "conflicting";
  conflictingHeight?: number;
};
type ObservedPayout = PayoutLocation & { finalized: boolean };
type PayoutTarget = { id: string; burn: string; recipient: string; amount: string };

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

export function canObserveProofPayout(row: Transfer) {
  const stage = row.status === "error" ? row.progressStatus : row.status;
  return row.type === "sys-to-nevm" && ["submit-proofs", "switch", "finalizing"].includes(stage ?? "") &&
    /^[a-f0-9]{64}$/i.test(row.historyEvidence?.sourceTransactionHash ?? "") &&
    /^0x[a-f0-9]{40}$/i.test(row.historyEvidence?.nevmAddress ?? "") &&
    row.historyEvidence!.nevmAddress.toLowerCase() === row.nevmAddress?.toLowerCase();
}

async function verifyCandidate(
  rpc: Web3["eth"], found: Map<string, PayoutCandidate>, hash: string, targets: PayoutTarget[], indexedLog?: Candidate
) {
  try {
    const tx = await rpc.getTransaction(hash);
    if (!tx || tx.hash?.toLowerCase() !== hash || !/^0x[a-f0-9]{64}$/i.test(tx.blockHash ?? "")) return;
    const burn = relaySourceBurn(tx);
    if (!targets.some((target) => target.burn === burn)) return;
    const receipt = await rpc.getTransactionReceipt(hash);
    if (!successfulRelayReceipt(receipt, hash) || tx.blockHash !== receipt.blockHash ||
      (tx.blockNumber != null && tx.blockNumber !== receipt.blockNumber) ||
      (indexedLog && (indexedLog.blockNumber !== receipt.blockNumber ||
        (indexedLog.blockHash && indexedLog.blockHash !== receipt.blockHash)))) return;
    for (const target of targets) {
      if (target.burn === burn && receipt.logs.some((entry) => isPayoutLogInReceipt(receipt, entry) &&
        payoutMatches(entry, target.recipient, target.amount))) {
        found.set(target.id, { transactionHash: hash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, state: "unverified" });
      }
    }
  } catch {
    // Neither a saved submission hash nor an indexed log proves a payout by itself.
  }
}

export async function findObservedProofPayouts(
  rows: Transfer[], providedRpc?: Web3["eth"], previous?: ReadonlyMap<string, PayoutCandidate[]>
) {
  const found = new Map<string, PayoutCandidate>();
  const pending = rows.filter(canObserveProofPayout);
  if (!pending.length || !ERC20_MANAGER_CONTRACT_ADDRESS) return found;
  try {
    const signal = AbortSignal.timeout(5_000);
    const rpc = providedRpc ?? observationRpc(signal);
    const targets = pending.map((row) => ({
      id: row.id, burn: row.historyEvidence!.sourceTransactionHash.toLowerCase(),
      recipient: row.historyEvidence!.nevmAddress.toLowerCase(), amount: toSyscoinBaseUnits(row.amount),
    }));
    // Check one saved relay hash per row, coalescing identical hashes across the page.
    // This works even when the proof header, log index or explorer is unavailable.
    const submitted = new Map<string, PayoutTarget[]>();
    pending.forEach((row, index) => {
      const hash = row.logs.find((log) => log.status === "submit-proofs" &&
        typeof log.payload?.data?.hash === "string" && /^0x[a-f0-9]{64}$/i.test(log.payload.data.hash))?.payload.data.hash.toLowerCase();
      if (hash && !previous?.get(row.id)?.some((candidate) => candidate.transactionHash === hash)) {
        submitted.set(hash, [...(submitted.get(hash) ?? []), targets[index]]);
      }
    });
    const hashes = Array.from(submitted.entries());
    for (let index = 0; index < hashes.length; index += MAX_CANDIDATES) {
      await Promise.all(hashes.slice(index, index + MAX_CANDIDATES).map(([hash, matches]) =>
        verifyCandidate(rpc, found, hash, matches)));
    }
    const unresolved = pending.filter((row) => !found.has(row.id));
    const anchors = Array.from(new Set(unresolved.flatMap((row) => {
      const proof = row.logs.find((log) => log.status === "generate-proofs" &&
        /^[a-f0-9]{64}$/i.test(log.payload?.data?.nevm_blockhash));
      return proof ? [`0x${proof.payload.data.nevm_blockhash.toLowerCase()}`] : [];
    })));
    if (!anchors.length) return found;
    const [from, head] = await Promise.all([earliestProofBlock(anchors, rpc, signal), rpc.getBlockNumber()]);
    if (from == null || !Number.isSafeInteger(from) || !Number.isSafeInteger(head) || head <= from) return found;
    const remainingTargets = targets.filter((target) => !found.has(target.id));
    const recipients = Array.from(new Set(remainingTargets.map((target) => target.recipient)));
    const logs = await payoutCandidates(rpc, from + 1, head, recipients);
    let checked = 0;
    const seen = new Set<string>();
    for (const log of logs) {
      if (checked >= MAX_CANDIDATES) break;
      if (!/^0x[0-9a-f]{64}$/i.test(log.transactionHash) || seen.has(log.transactionHash) ||
        !Number.isSafeInteger(log.blockNumber) || log.blockNumber <= from || log.blockNumber > head) continue;
      const matches = remainingTargets.filter((target) => {
        // Known candidates are checked directly. Leave discovery available for other relay hashes.
        if (previous?.get(target.id)?.some((payout) => payout.transactionHash === log.transactionHash.toLowerCase())) return false;
        return !found.has(target.id) &&
          web3.eth.abi.encodeParameter("address", target.recipient) === log.topics?.[2]?.toLowerCase() &&
          web3.eth.abi.encodeParameter("uint256", target.amount) === log.data?.toLowerCase();
      });
      if (!matches.length) continue;
      checked++;
      seen.add(log.transactionHash);
      await verifyCandidate(rpc, found, log.transactionHash.toLowerCase(), matches, log);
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

async function recheckObservedPayout(node: Web3["eth"], candidate: PayoutCandidate, row: Transfer): Promise<PayoutCandidate> {
  const current = await node.getTransactionReceipt(candidate.transactionHash).catch(() => null);
  // A temporary outage can preserve an earlier verified inclusion. A durable
  // completion always requires rechecking the actual payout and its finality.
  const lastState = candidate.state === "finalized" ? "included" : candidate.state;
  if (!current) {
    if (candidate.conflictingHeight !== undefined && candidate.blockNumber <= candidate.conflictingHeight) {
      return { ...candidate, state: "conflicting" };
    }
    const placement = await getNevmPayoutPlacement(node, candidate);
    return { ...candidate, state: placement === "orphaned" ? "invalidated" : lastState };
  }
  let payoutLog;
  try {
    if (successfulRelayReceipt(current, candidate.transactionHash)) {
      payoutLog = current.logs.find((entry) => isPayoutLogInReceipt(current, entry) &&
        payoutMatches(entry, row.nevmAddress!, toSyscoinBaseUnits(row.amount)));
    }
  } catch { /* Malformed receipt data cannot establish a payout. */ }
  if (!payoutLog) return { ...candidate, state: lastState === "conflicting" ? "conflicting" : "invalidated" };

  const placed = { ...candidate, blockNumber: current.blockNumber, blockHash: current.blockHash };
  const placement = await getNevmPayoutPlacement(node, placed, payoutLog);
  const sameBlock = current.blockNumber === candidate.blockNumber && current.blockHash.toLowerCase() === candidate.blockHash.toLowerCase();
  // A different provisional receipt cannot erase finalized evidence against an
  // earlier height. Only exact finalized proof can establish a payout at or below it.
  if (placement === "conflicting") {
    return { ...placed, conflictingHeight: Math.max(candidate.conflictingHeight ?? -1, placed.blockNumber), state: "conflicting" };
  }
  if (candidate.conflictingHeight !== undefined && placed.blockNumber <= candidate.conflictingHeight && placement !== "finalized") {
    return { ...placed, state: "conflicting" };
  }
  if (placement === "orphaned") return { ...placed, state: "invalidated" };
  if (placement === "unknown") {
    return { ...placed, state: sameBlock ? lastState : "unverified" };
  }
  return { ...placed, state: placement };
}

// A public read may record only an authoritative payout for the saved burn.
// Compare the stored version so a concurrent save cannot be overwritten.
const recentLookups = new Map<string, { expires: number; lookup: Promise<Map<string, PayoutCandidate[]>> }>();
// A detail request and a history page can see the same transfer. Share its
// latest placement so an outage in one view cannot revive an orphan seen by the other.
type PlacementCheck = { latest: PayoutCandidate; checking?: Promise<PayoutCandidate> };
const recentPlacements = new Map<string, PlacementCheck>();

function checkCandidate(node: Web3["eth"], candidate: PayoutCandidate, row: Transfer) {
  const key = JSON.stringify([row.id, row.historyEvidence!.sourceTransactionHash, row.nevmAddress, row.amount, candidate.transactionHash]);
  const previous = recentPlacements.get(key);
  const shared: PlacementCheck = previous ?? { latest: { ...candidate, state: "unverified" } };
  if (!previous) {
    if (recentPlacements.size >= 1024) recentPlacements.delete(recentPlacements.keys().next().value!);
    recentPlacements.set(key, shared);
  }
  if (!shared.checking) {
    shared.checking = recheckObservedPayout(node, shared.latest, row).then((checked) => {
      shared.latest = checked;
      return checked;
    }).finally(() => { shared.checking = undefined; });
  }
  return shared.checking;
}

export async function reconcileObservedPayouts(rows: Transfer[], rpc?: Web3["eth"]) {
  const pending = rows.filter(canObserveProofPayout);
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
  await Promise.all(pending.map(async (row) => {
    const candidates = hints.get(row.id);
    if (!candidates) return;
    let winner: ObservedPayout | undefined;
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      const placed = await checkCandidate(node, candidate, row);
      candidates[index] = placed;
      if ((placed.state === "invalidated" || placed.state === "conflicting") && placed.state !== candidate.state) recent.expires = 0;
      if (placed.state !== "finalized" && placed.state !== "included") continue;
      const verified = { transactionHash: placed.transactionHash, blockNumber: placed.blockNumber, blockHash: placed.blockHash,
        finalized: placed.state === "finalized" };
      if (verified.finalized) {
        winner = verified;
        observed.set(row.id, verified);
        break;
      }
      if (!observed.has(row.id)) observed.set(row.id, verified);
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
