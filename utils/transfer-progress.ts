import { COMMON_STATUS, ETH_TO_SYS_TRANSFER_STATUS, ITransfer, ITransferLog, TransferStatus } from "@contexts/Transfer/types";

export const PAYOUT_FINALITY_POLL_MS = 30_000;
export const isNevmPayoutSubmitted = (row?: Pick<ITransfer, "type" | "status">) =>
  row?.type === "sys-to-nevm" && row.status === COMMON_STATUS.FINALIZING;
export const isObservedPayoutFinalizing = (transfer?: Pick<ITransfer, "type" | "status" | "payoutTransactionHash">) =>
  isNevmPayoutSubmitted(transfer) && Boolean(transfer?.payoutTransactionHash);

type PayoutRow = Pick<ITransfer, "id" | "type" | "status" | "payoutTransactionHash" | "payoutLookupAvailable" | "utxoFinalityPending">;
export type ObservedPayoutWatch = { query?: object; ids: Set<string> };

export const isWatchingPayout = (row: PayoutRow | undefined, watched: ReadonlySet<string>) =>
  isObservedPayoutFinalizing(row) || Boolean(row?.type === "sys-to-nevm" && watched.has(row.id) &&
    ["submit-proofs", "switch", "finalizing", "error"].includes(row.status));

export const passivelyCheckingPayout = (transfer: ITransfer | undefined, watching: boolean) => {
  if (isObservedPayoutFinalizing(transfer)) return true;
  if (transfer?.type === "sys-to-nevm" && transfer.payoutLookupAvailable &&
      (transfer.status === COMMON_STATUS.ERROR || transfer.status === "switch")) return true;
  if (transfer?.viewOnly && isNevmPayoutSubmitted(transfer)) return true;
  // After the server withdraws a payout, keep using its fresh observations.
  // The owner can still explicitly submit a proof if that step becomes actionable.
  return Boolean(transfer && watching && (transfer.viewOnly || transfer.status !== "submit-proofs"));
};

export const observedPayoutPollInterval = (
  watch: ObservedPayoutWatch, query: object, rows: readonly PayoutRow[]
) => {
  if (watch.query !== query) {
    watch.query = query;
    watch.ids.clear();
  }
  // Keep only visible, unresolved transfers. An orphan clears its hash but can
  // still be paid by a replacement relay while this page is open.
  watch.ids = new Set(rows.filter((row) => isWatchingPayout(row, watch.ids)).map((row) => row.id));
  const awaitingPayout = rows.some((row) => row.utxoFinalityPending || isNevmPayoutSubmitted(row) ||
    (row.payoutLookupAvailable && row.status !== COMMON_STATUS.COMPLETED));
  return watch.ids.size || awaitingPayout ? PAYOUT_FINALITY_POLL_MS : false;
};

export const isErrorLog = (log: ITransferLog) =>
  Object.keys(log.payload.data).length === 1 && "error" in log.payload.data;
export const getTransferSourceAsset = (
  transfer: Pick<ITransfer, "type" | "useSysx" | "utxoAssetType">
): "SYS" | "SYSX" =>
  transfer.type === "sys-to-nevm" && (transfer.useSysx || transfer.utxoAssetType === "sysx")
    ? "SYSX"
    : "SYS";

export const routeSteps = (transfer: ITransfer): string[] => transfer.type === "sys-to-nevm"
  ? [...(getTransferSourceAsset(transfer) === "SYSX" ? [] : ["burn-sys", "confirm-burn-sys"]),
    "burn-sysx", "confirm-burn-sysx", "generate-proofs", "submit-proofs", "finalizing", "completed"]
  : ["freeze-burn-sys", "confirm-freeze-burn-sys", "mint-sysx", "confirm-mint-sysx",
    "burn-sysx", "confirm-burn-sysx", "finalizing", "completed"];

export const stepForStatus = (transfer: ITransfer, status: string) => status === "switch"
  ? (transfer.type === "sys-to-nevm" ? "submit-proofs" : "mint-sysx") : status;

// Recorded submission/confirmation evidence determines the minimum next stage.
export const logProgressFloor = (transfer: ITransfer) => {
  const steps = routeSteps(transfer);
  return transfer.logs.reduce((floor, log) => {
    if (isErrorLog(log)) return floor;
    const data = log.payload.data;
    let stage: string | undefined;
    if (["burn-sys", "mint-sysx", "burn-sysx"].includes(log.status) && (data.tx || data.txid)) {
      stage = data.txid
        ? (log.status === "burn-sys" || log.status === "mint-sysx" ? "burn-sysx"
          : transfer.type === "sys-to-nevm" ? "generate-proofs" : "finalizing")
        : `confirm-${log.status}`;
    } else if (log.status === "freeze-burn-sys" && data.hash) stage = "confirm-freeze-burn-sys";
    else if (log.status === "confirm-freeze-burn-sys" && data.transactionHash) stage = "mint-sysx";
    else if (log.status === "generate-proofs" && data.transaction) stage = "submit-proofs";
    else if (log.status === "submit-proofs" && data.hash) stage = "finalizing";
    else if (log.status === "finalizing" && data.transactionHash) stage = "finalizing";
    return Math.max(floor, stage ? steps.indexOf(stage) : -1);
  }, 0);
};

/** Server callers must validate progress before persisting this high-water mark. */
export const verifiedTransferProgressStatus = (
  transfer: ITransfer, existing?: ITransfer
): TransferStatus => {
  const steps = routeSteps(transfer);
  const index = Math.max(logProgressFloor(transfer),
    steps.indexOf(stepForStatus(transfer, transfer.status)),
    existing ? steps.indexOf(stepForStatus(existing, existing.status)) : -1);
  return steps[index] as TransferStatus;
};

/** Only a persisted server checkpoint can release an errored transfer. */
export const knownTransferProgressStatus = (transfer: ITransfer, checkpoint: unknown): TransferStatus | undefined => {
  if (typeof checkpoint !== "string") return undefined;
  const status = stepForStatus(transfer, checkpoint);
  return routeSteps(transfer).includes(status) ? status as TransferStatus : undefined;
};

/** Server-only response projection; never infer authority from error logs alone. */
export const continueNevmTransferAfterError = (transfer: ITransfer, checkpoint: unknown): ITransfer => {
  if (transfer.type !== "nevm-to-sys" || transfer.status !== COMMON_STATUS.ERROR) return transfer;
  const priorStatus = knownTransferProgressStatus(transfer, checkpoint);
  if (!priorStatus) return transfer;
  const status = verifiedTransferProgressStatus(transfer, { ...transfer, status: priorStatus });
  if (status === ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS ||
    status === ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS) return transfer;
  return { ...transfer, status };
};
