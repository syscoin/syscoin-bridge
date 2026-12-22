import type { TransferSigningIntent } from "./transfer-signing-intent";

export type NativeConversionBroadcast = { tx: string; date: number };

const broadcasts = new Map<string, NativeConversionBroadcast>();
const storageKey = (id: string) => `bridge-native-conversion-${id}`;

const submitting = new Set<string>();
const unconfirmed = new Set<string>();
const reviewKey = (id: string) => `bridge-review-conversion-${id}`;
const pastedKey = (id: string) => `bridge-pasted-burn-${id}`;
const unsavedIds = new Map<string, string>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach(listener => listener());

export function subscribeNativeConversion(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function needsReview(id: string) {
  if (unconfirmed.has(id)) return true;
  try {
    return window.localStorage.getItem(reviewKey(id)) === "1";
  } catch {
    return false;
  }
}

// An ID copied from Activity is editable evidence for the server to check.
// It must never satisfy the wallet callback or authorize a new burn.
export function pendingConversionId(id: string): string | undefined {
  const receipt = readPendingNativeConversion(id);
  if (receipt) return receipt.tx;
  if (!id.endsWith(":burn-sysx") || !needsReview(id)) return;
  const unsaved = unsavedIds.get(id);
  if (unsaved) return unsaved;
  try {
    const pasted = window.localStorage.getItem(pastedKey(id));
    if (pasted && /^[a-f0-9]{64}$/.test(pasted)) return pasted;
  } catch {
    // No readable candidate. The user can still paste the ID again.
  }
}

// A disconnected wallet may have sent a transaction. Keep the existing
// review marker independent of an optional, explicitly entered ID.
function setReview(id: string, value: boolean, pasted?: string) {
  if (value) unconfirmed.add(id);
  else unconfirmed.delete(id);
  unsavedIds.delete(id);
  try {
    if (value) window.localStorage.setItem(reviewKey(id), "1");
    else window.localStorage.removeItem(reviewKey(id));
    if (id.endsWith(":burn-sysx")) {
      if (pasted) window.localStorage.setItem(pastedKey(id), pasted);
      else window.localStorage.removeItem(pastedKey(id));
    }
  } catch {
    // Keep the guard and candidate across remounts if storage is blocked.
    if (pasted) unsavedIds.set(id, pasted);
  }
  changed();
}

export function nativeConversionState(id: string) {
  if (submitting.has(id)) return "busy";
  if (readPendingNativeConversion(id)) return "submitted";
  return needsReview(id) ? "review" : "ready";
}

export function recoverNativeConversion(id: string, input: string, save: (tx: string) => void) {
  const tx = input.trim().toLowerCase();
  const state = nativeConversionState(id);
  if (!/^[0-9a-f]{64}$/.test(tx) || (state !== "ready" && state !== "review")) return;
  // Keep signing blocked during verification. Only a server-acknowledged
  // conversion can clear this marker without the user checking Pali.
  setReview(id, true, id.endsWith(":burn-sysx") ? tx : undefined);
  save(tx);
}

export function confirmNoConversionSent(id: string) {
  if (nativeConversionState(id) === "review") setReview(id, false);
}

export const readPendingNativeConversion = (id: string): NativeConversionBroadcast | null => {
  const active = broadcasts.get(id);
  if (active) return active;
  try {
    const pending = JSON.parse(window.localStorage.getItem(storageKey(id)) ?? "null");
    if (typeof pending?.tx === "string" && /^[a-f0-9]{64}$/i.test(pending.tx) &&
      Number.isSafeInteger(pending.date) && pending.date > 0) {
      return { tx: pending.tx, date: pending.date };
    }
  } catch {
    // The active page can still save its conversion when storage is blocked.
  }
  return null;
};

export const recordNativeConversion = (id: string, tx: string): NativeConversionBroadcast => {
  const broadcast = { tx, date: Date.now() };
  broadcasts.set(id, broadcast);
  try {
    window.localStorage.setItem(storageKey(id), JSON.stringify(broadcast));
  } catch {
    // The active-page record survives a step remount.
  }
  // Retain any review marker until acknowledgement. If the hash could not
  // be persisted, a reload must still return to review.
  changed();
  return broadcast;
};

export const clearPendingNativeConversion = (id: string, tx: string): void => {
  const key = storageKey(id);
  const pending = pendingConversionId(id);
  if (broadcasts.get(id)?.tx.toLowerCase() === tx.toLowerCase()) broadcasts.delete(id);
  try {
    const stored = JSON.parse(window.localStorage.getItem(key) ?? "null");
    if (typeof stored?.tx === "string" && stored.tx.toLowerCase() === tx.toLowerCase()) window.localStorage.removeItem(key);
  } catch {
    // The server has already acknowledged this submission.
  }
  if (!pending || pending.toLowerCase() === tx.toLowerCase()) setReview(id, false);
};

type SysxStage = "mint-sysx" | "burn-sysx";
export const sysxSubmissionId = (id: string, stage: SysxStage) => `${id}:${stage}`;

type Submit = (pending: () => string | undefined, beforeSend: () => void) => Promise<string>;

async function withConversionLock<T>(id: string, lockTabs: boolean, run: () => Promise<T>): Promise<T> {
  submitting.add(id);
  changed();
  try {
    // Never queue a second wallet prompt behind an outstanding request in another tab.
    const locks = typeof window !== "undefined" && window.navigator?.locks;
    if (lockTabs && locks && locks.request) {
      return await locks.request(storageKey(id), { ifAvailable: true }, lock => {
        if (!lock) throw new Error("This conversion is already in progress in another tab.");
        return run();
      });
    }
    return await run();
  } finally {
    submitting.delete(id);
    changed();
  }
}

// Recovery reuses the original submission lock and never clears the receipt.
// Another tab may have acknowledged the save while this tab was disconnected.
export async function recoverSavedBurn<T>(transferId: string, txid: string, recover: () => Promise<T>) {
  const id = sysxSubmissionId(transferId, "burn-sysx");
  if (submitting.has(id)) throw new Error("This burn is already being recovered.");
  return withConversionLock(id, true, async () => {
    if (pendingConversionId(id) !== txid) {
      throw new Error("The saved burn has changed. Refresh the transfer.");
    }
    return recover();
  });
}

// Reserve by transfer and stage through preparation and dispatch. An interrupted
// wallet-funded conversion also needs an explicit review before another attempt.
export async function submitNativeConversion(
  id: string, submit: Submit, stage: SysxStage | "burn-sys",
): Promise<NativeConversionBroadcast> {
  const asset = stage === "burn-sys" ? "SYS" : "SYSX";
  const pending = () => readPendingNativeConversion(id)?.tx;
  const saved = readPendingNativeConversion(id);
  if (saved) return saved;
  if (submitting.has(id)) throw new Error(asset === "SYS"
    ? "A SYS conversion is already awaiting confirmation in Pali."
    : "This SYSX submission is already in progress.");
  const check = () => {
    if (needsReview(id)) throw new Error("Check Pali for an existing conversion before trying again.");
  };
  const run = async () => {
    const known = readPendingNativeConversion(id);
    if (known) return known;
    check();
    const tx = await submit(pending, () => {
      check();
      setReview(id, true);
    });
    if (typeof tx !== "string" || !/^[a-f0-9]{64}$/i.test(tx)) {
      throw new Error(`Invalid ${asset} transaction ID.`);
    }
    return readPendingNativeConversion(id) ?? recordNativeConversion(id, tx.toLowerCase());
  };
  return withConversionLock(id, stage !== "mint-sysx", run);
}

export async function submitSysxConversion(
  intent: Pick<TransferSigningIntent, "id" | "type" | "status">, stage: SysxStage, submit: Submit,
): Promise<string> {
  const outboundBurn = intent.type === "sys-to-nevm" && stage === "burn-sysx";
  if (intent.status !== stage || (intent.type !== "nevm-to-sys" && !outboundBurn)) {
    throw new Error("Invalid SYSX transfer stage.");
  }
  return (await submitNativeConversion(sysxSubmissionId(intent.id, stage), submit, stage)).tx;
}
