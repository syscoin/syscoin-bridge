import type { ITransfer, ITransferLog } from "@contexts/Transfer/types";
import isTransfer from "./isTransfer";

export function outboundBurnId(detail?: ITransfer): string | undefined {
  if (detail?.type !== "sys-to-nevm") return;
  for (const { status, payload } of detail.logs ?? []) {
    if (status !== "burn-sysx") continue;
    const tx = payload?.data?.tx ?? payload?.data?.txid;
    if (typeof tx === "string" && /^[a-f0-9]{64}$/i.test(tx)) return tx.toLowerCase();
  }
}

// The API expects a submission reference (tx) and allows only one confirmation
// (txid). Preserve a restored receipt and supply its missing reference on save.
export function outboundBurnLogs(detail: ITransfer, confirmation?: ITransferLog): ITransferLog[] {
  const tx = outboundBurnId(detail);
  const receipt = tx && detail.logs.find(log => log.status === "burn-sysx" &&
    typeof log.payload?.data?.txid === "string" && log.payload.data.txid.toLowerCase() === tx);
  if (!receipt) return confirmation ? [...detail.logs, confirmation] : detail.logs;
  if (detail.logs.some(log => log.status === "burn-sysx" && log.payload?.data?.tx)) return detail.logs;
  return [...detail.logs, {
    status: receipt.status, date: Date.now(), payload: { data: { tx }, message: "Recovered SYSX burn ID" },
  }];
}

export const isSafeTransferId = (id: string) =>
  typeof id === "string" && id.length > 0 && !/[^A-Za-z0-9_-]/.test(id);

export const buildTransferPath = (id: string) => {
  if (!isSafeTransferId(id)) {
    throw new Error("Invalid transfer ID");
  }

  return `/api/transfer/${encodeURIComponent(id)}`;
};

// Reuse the serialized progress update, including its original transaction ID.
// Wallet requests and transfer creation are outside this retry loop.
export const patchTransferProgress = async (
  url: string, request: RequestInit, beforeAttempt?: () => ITransfer | undefined,
): Promise<Response | { saved: ITransfer }> => {
  for (let attempt = 0; ; attempt++) {
    const saved = beforeAttempt?.();
    if (saved) return { saved };
    let delay = 1000 * 2 ** attempt;
    try {
      const response = await fetch(url, request);
      if (attempt === 3 || ![429, 502, 503, 504].includes(response.status)) return response;
      const retryAfter = response.headers.get("Retry-After");
      if (retryAfter) {
        const requestedDelay = /^\d+$/.test(retryAfter)
          ? Number(retryAfter) * 1000
          : Date.parse(retryAfter) - Date.now();
        if (requestedDelay > 60_000) return response;
        if (Number.isFinite(requestedDelay)) delay = Math.max(delay, requestedDelay);
      }
      await response.body?.cancel();
    } catch (error) {
      // Browser fetch uses TypeError when the connection fails without a response.
      if (!(error instanceof TypeError) || attempt === 3) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
};

export class TransferReadError extends Error {
  constructor(readonly status: number) {
    super("Unable to load transfer");
    Object.setPrototypeOf(this, TransferReadError.prototype);
  }
}

export const readTransferDetail = async (
  id: string,
  writeToken?: string,
  signal?: AbortSignal
): Promise<ITransfer> => {
  const response = await fetch(buildTransferPath(id), {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    headers: writeToken ? { Authorization: `Bearer ${writeToken}` } : {},
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new TransferReadError(response.status);
  }

  const transfer = await response.json();
  if (!isTransfer(transfer) || transfer.id !== id) {
    throw new Error("Invalid transfer");
  }
  return transfer;
};
