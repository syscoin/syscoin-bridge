import type { TransferSigningIntent } from "./transfer-signing-intent";

export type NativeConversionBroadcast = { tx: string; date: number };

const broadcasts = new Map<string, NativeConversionBroadcast>();
const storageKey = (id: string) => `bridge-native-conversion-${id}`;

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
  return broadcast;
};

export const clearPendingNativeConversion = (id: string, tx: string): void => {
  const key = storageKey(id);
  if (broadcasts.get(id)?.tx.toLowerCase() === tx.toLowerCase()) broadcasts.delete(id);
  try {
    const stored = JSON.parse(window.localStorage.getItem(key) ?? "null");
    if (typeof stored?.tx === "string" && stored.tx.toLowerCase() === tx.toLowerCase()) window.localStorage.removeItem(key);
  } catch {
    // The server has already acknowledged this submission.
  }
};

type ReturnStage = "mint-sysx" | "burn-sysx";
const submitting = new Set<string>();
export const returnConversionId = (id: string, stage: ReturnStage) => `${id}:${stage}`;

// The authenticated transfer ID fixes the accounts, asset and amount. Both
// funding paths must share the same reservation until the wallet or sponsor replies.
export async function submitReturnConversion(
  intent: TransferSigningIntent, stage: ReturnStage,
  submit: (pending: () => string | undefined) => Promise<string>,
): Promise<string> {
  if (intent.type === "sys-to-nevm" && stage === "burn-sysx") return submit(() => undefined);
  if (intent.type !== "nevm-to-sys" || intent.status !== stage) throw new Error("Invalid SYSX transfer stage.");
  const id = returnConversionId(intent.id, stage);
  const pending = () => readPendingNativeConversion(id)?.tx;
  const saved = pending();
  if (saved) return saved;
  if (submitting.has(id)) throw new Error("This SYSX submission is already in progress.");
  submitting.add(id);
  try {
    const tx = await submit(pending);
    if (typeof tx !== "string" || !/^[a-f0-9]{64}$/i.test(tx)) throw new Error("Invalid SYSX transaction ID.");
    return recordNativeConversion(id, tx.toLowerCase()).tx;
  } finally {
    submitting.delete(id);
  }
}
