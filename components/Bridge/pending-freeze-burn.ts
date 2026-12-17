import type { ITransfer } from "@contexts/Transfer/types";
import { getTransferWriteToken } from "utils/transfer-write-token";

const hashPattern = /^0x[\da-f]{64}$/i;
const pending = new Map<string, string>();
const signing = new Map<string, Promise<string>>();
const storageKey = (id: string) => `bridge-p2mr-freeze-burn-${id}`;

export function freezeSubmissionHash(value: unknown): string | undefined {
  let hash = value;
  if (value && typeof value === "object") {
    const result = value as { transactionHash?: unknown; hash?: unknown; userOpHash?: unknown; userOperationHash?: unknown };
    // Some providers use the generic hash field for an operation inside a bundle.
    hash = result.transactionHash ?? (result.userOpHash || result.userOperationHash ? undefined : result.hash);
  }
  return typeof hash === "string" && hashPattern.test(hash) ? hash.toLowerCase() : undefined;
}

export function readPendingFreezeBurn(id: string): string | undefined {
  try {
    const saved = freezeSubmissionHash(window.localStorage.getItem(storageKey(id)));
    if (saved) return saved;
  } catch { /* Keep the current page's submitted hash if storage becomes unavailable. */ }
  return pending.get(id);
}

export class FreezeRecoveryRequired extends Error {
  constructor() {
    super("A freeze request may already have reached your wallet. Check wallet activity before continuing.");
    this.name = "FreezeRecoveryRequired";
    Object.setPrototypeOf(this, FreezeRecoveryRequired.prototype);
  }
}

async function updateAttempt(id: string, action: "reserve" | "dispatch" | "cancel" | "record", attemptId: string, keepalive = false, submittedHash?: string): Promise<void> {
  const token = getTransferWriteToken(id);
  const response = await fetch(`/api/transfer/${encodeURIComponent(id)}/freeze-attempt`, {
    method: "POST", credentials: "same-origin", redirect: "error", keepalive,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(action === "record" ? { signal: AbortSignal.timeout(5000) } : {}),
    body: JSON.stringify({ action, attemptId, submittedHash }),
  });
  if (response.status === 409) {
    if (action === "reserve") throw new FreezeRecoveryRequired();
    if (action === "dispatch") throw new Error("Another page took over the freeze request. Refresh the transfer.");
  }
  const data = await response.json();
  const field = { reserve: "reserved", dispatch: "dispatched", cancel: "cancelled", record: "recorded" }[action];
  if (!response.ok || data?.[field] !== true) {
    throw new Error(data?.message || "Unable to verify the freeze request with the bridge.");
  }
}

function explicitlyDeclined(error: unknown): boolean {
  // Pali also uses 4001 when a popup closes or its requesting page goes away.
  const failure = error as { code?: unknown; message?: unknown } | null;
  return failure?.code === 4001 && typeof failure.message === "string" &&
    /^(?:MetaMask: )?User (?:denied transaction signature|rejected the request)\.?$/i.test(failure.message);
}

export function submitFreezeBurn(
  transfer: Pick<ITransfer, "id" | "version">,
  prepare: () => Promise<() => Promise<string>>
): Promise<string> {
  if (transfer.version !== "v2") return Promise.reject(new Error("Legacy NEVM deposits are closed."));
  const { id } = transfer;
  const active = signing.get(id);
  if (active) return active;
  const run = async () => {
    const saved = readPendingFreezeBurn(id);
    if (saved) return saved;
    const attemptId = crypto.randomUUID().replace(/-/g, "");
    const page = typeof window === "undefined" ? undefined : window;
    let pageClosed = false;
    let dispatchRequested = false;
    const onPageHide = () => {
      pageClosed = true;
      if (dispatchRequested) void updateAttempt(id, "cancel", attemptId, true).catch(() => undefined);
    };

    let send: () => Promise<string>;
    page?.addEventListener?.("pagehide", onPageHide);
    try {
      await updateAttempt(id, "reserve", attemptId);
      send = await prepare();
      if (pageClosed) throw new Error("The page closed before wallet dispatch. Retry the freeze.");
      dispatchRequested = true;
      await updateAttempt(id, "dispatch", attemptId);
      if (pageClosed) throw new Error("The page closed before wallet dispatch. Retry the freeze.");
    } catch (error) {
      // The wallet has not been called. Cancel only this invocation's dispatch.
      if (dispatchRequested) await updateAttempt(id, "cancel", attemptId).catch(() => undefined);
      throw error;
    } finally {
      // A wallet can navigate away during send. From here, closing the page is ambiguous.
      page?.removeEventListener?.("pagehide", onPageHide);
    }
    let hash: string | undefined;
    try {
      hash = freezeSubmissionHash(await send());
    } catch (error) {
      if (!explicitlyDeclined(error)) throw new FreezeRecoveryRequired();
      await updateAttempt(id, "cancel", attemptId);
      throw error;
    }
    if (!hash) throw new FreezeRecoveryRequired();
    pending.set(id, hash);
    try { window.localStorage.setItem(storageKey(id), hash); }
    catch { /* The in-memory reference still lets the open transfer save and retry. */ }
    // Persist the known hash before handing it to the normal progress writer.
    // A request failure cannot reopen signing or change the returned hash.
    await updateAttempt(id, "record", attemptId, true, hash).catch(() => undefined);
    return hash;
  };
  // When supported, serialize wallet requests for this transfer across tabs.
  const operation = Promise.resolve().then(async () => {
    if (typeof navigator !== "undefined" && navigator.locks?.request)
      return await navigator.locks.request(storageKey(id), run);
    return run();
  });
  signing.set(id, operation);
  return operation.finally(() => signing.delete(id));
}

export function acknowledgeFreezeBurn(id: string, receipt: unknown): void {
  const saved = readPendingFreezeBurn(id);
  if (!saved || freezeSubmissionHash(receipt) !== saved) return;
  pending.delete(id);
  try { window.localStorage.removeItem(storageKey(id)); }
  catch { /* The server already owns the verified reference. */ }
}
