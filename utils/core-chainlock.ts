import type { ITransfer } from "@contexts/Transfer/types";

type ChainLockState = { height: number; chainlock: boolean; mempool: boolean };

export function returnTransactionIds(transfer: Pick<ITransfer, "logs">): [string, string] | undefined {
  const reference = (status: string) => transfer.logs.find((log) => log.status === status &&
    typeof log.payload?.data?.tx === "string" && /^[0-9a-f]{64}$/i.test(log.payload.data.tx))?.payload.data.tx;
  const mint = reference("mint-sysx"), payout = reference("burn-sysx");
  return mint && payout ? [mint.toLowerCase(), payout.toLowerCase()] : undefined;
}

const mined = (row?: ChainLockState) => Boolean(row && row.height > 0 && !row.mempool);
const locked = (row?: ChainLockState) => mined(row) && row?.chainlock === true;

/** Missing finality evidence never makes an older saved completion authoritative. */
export async function pendingReturnFinality(
  transfers: readonly Pick<ITransfer, "type" | "status" | "logs">[]
): Promise<boolean[]> {
  const references = transfers.map(transfer => transfer.type === "nevm-to-sys" &&
    (transfer.status === "completed" || transfer.status === "confirm-burn-sysx")
    ? returnTransactionIds(transfer) : undefined);
  const completed = transfers.map(transfer => transfer.type === "nevm-to-sys" &&
    transfer.status === "completed");
  let states: ReadonlyMap<string, ChainLockState>;
  try {
    states = await readCoreChainLocks(references.flatMap(pair => pair ?? []));
  } catch {
    return completed.map((done, index) => done || Boolean(references[index]));
  }
  return references.map((pair, index) => {
    if (!pair) return completed[index];
    // Unmined payouts still need the confirmation step's dropped-transaction
    // recovery. A previously completed return must always stay passive.
    if (!completed[index] && !mined(states.get(pair[1]))) return false;
    return !pair.every(id => locked(states.get(id)));
  });
}

export async function getCoreChainLocks(txids: readonly string[]): Promise<ReadonlyMap<string, boolean>> {
  const states = await readCoreChainLocks(txids);
  return new Map(Array.from(states, ([id, row]) => [id, locked(row)]));
}

/** Core checks transaction membership in its active chain before reporting the block's ChainLock. */
async function readCoreChainLocks(txids: readonly string[]): Promise<ReadonlyMap<string, ChainLockState>> {
  const ids = Array.from(new Set(txids.map((txid) => txid.toLowerCase())));
  if (!ids.length) return new Map();
  if (ids.length > 100 || ids.some((txid) => !/^[0-9a-f]{64}$/.test(txid))) {
    throw new Error("Invalid Syscoin finality request");
  }
  const configured = process.env.UTXO_CORE_RPC_URL;
  if (!configured) throw new Error("Syscoin Core finality RPC is not configured");
  const url = new URL(configured);
  if (!(["http:", "https:"].includes(url.protocol)) || url.search || url.hash) {
    throw new Error("Invalid Syscoin Core finality RPC URL");
  }
  const authorization = url.username || url.password
    ? `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}`
    : undefined;
  url.username = "";
  url.password = "";
  const response = await fetch(url.toString(), {
    method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5_000),
    headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ jsonrpc: "1.0", id: "return-finality", method: "gettxchainlocks", params: [ids] }),
  });
  if (!response.ok) throw new Error("Syscoin Core finality RPC is unavailable");
  const body = await response.json() as { result?: unknown; error?: unknown };
  if (body.error != null || !Array.isArray(body.result) || body.result.length !== ids.length ||
      body.result.some((row: ChainLockState) => !row || !Number.isSafeInteger(row.height) || row.height < 0 ||
        typeof row.chainlock !== "boolean" || typeof row.mempool !== "boolean")) {
    throw new Error("Syscoin Core returned invalid finality data");
  }
  const states = body.result as ChainLockState[];
  return new Map(ids.map((txid, index) => [txid, states[index]]));
}
