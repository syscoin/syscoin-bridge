import type { ITransfer } from "@contexts/Transfer/types";
import type { QueryClient } from "react-query";

export const TRANSFER_VIEW_ONLY_MESSAGE =
  "View only. To continue, open this transfer in the browser profile where you started it.";

export class TransferAccessError extends Error {
  constructor(readonly transferId: string) {
    super(TRANSFER_VIEW_ONLY_MESSAGE);
    this.name = "TransferAccessError";
    Object.setPrototypeOf(this, TransferAccessError.prototype);
  }
}

export const handleTransferAccessError = (client: QueryClient, error: unknown) => {
  if (!(error instanceof TransferAccessError)) return;
  const key = ["transfer", error.transferId];
  const transfer = client.getQueryData<ITransfer>(key);
  if (!transfer) return;
  // A detail read started before the denial may still carry the old permission.
  void client.cancelQueries(key, { exact: true }, { revert: false });
  client.setQueryData(key, { ...transfer, viewOnly: true });
};
