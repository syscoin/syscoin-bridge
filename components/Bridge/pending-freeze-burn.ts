const hashPattern = /^0x[\da-f]{64}$/i;
const pending = new Map<string, string>();
const signing = new Map<string, Promise<string>>();
const storageKey = (id: string) => `bridge-p2mr-freeze-burn-${id}`;

export function freezeSubmissionHash(value: unknown): string | undefined {
  const fields = value && typeof value === "object"
    ? value as { userOpHash?: unknown; userOperationHash?: unknown; transactionHash?: unknown; hash?: unknown }
    : undefined;
  // The operation hash identifies its own vault event in a bundle with several burns.
  return [fields?.userOpHash, fields?.userOperationHash, fields?.transactionHash, fields?.hash, value]
    .find((hash): hash is string => typeof hash === "string" && hashPattern.test(hash))?.toLowerCase();
}

export function readPendingFreezeBurn(id: string): string | undefined {
  try {
    const saved = freezeSubmissionHash(window.localStorage.getItem(storageKey(id)));
    if (saved) return saved;
  } catch { /* Keep the current page's submitted hash if storage becomes unavailable. */ }
  return pending.get(id);
}

export function submitFreezeBurn(
  transfer: { id: string; paymentCommitment?: string },
  submit: () => Promise<string>
): Promise<string> {
  if (!transfer.paymentCommitment) return submit();
  const { id } = transfer;
  const active = signing.get(id);
  if (active) return active;
  const run = async () => {
    const saved = readPendingFreezeBurn(id);
    if (saved) return saved;
    const hash = freezeSubmissionHash(await submit());
    if (!hash) throw new Error("The wallet did not provide a freeze-and-burn submission hash");
    pending.set(id, hash);
    try { window.localStorage.setItem(storageKey(id), hash); }
    catch { /* The in-memory reference still lets the open transfer save and retry. */ }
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

export function acknowledgeFreezeBurn(id: string, references: unknown[]): void {
  const saved = readPendingFreezeBurn(id);
  if (!saved || !references.some((ref) => freezeSubmissionHash(ref) === saved)) return;
  pending.delete(id);
  try { window.localStorage.removeItem(storageKey(id)); }
  catch { /* The server already owns the verified reference. */ }
}
