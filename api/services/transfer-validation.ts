import {
  COMMON_STATUS,
  ETH_TO_SYS_TRANSFER_STATUS,
  ITransfer,
  ITransferLog,
  SYS_TO_ETH_TRANSFER_STATUS,
} from "@contexts/Transfer/types";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { isErrorLog } from "utils/transfer-progress";
import { isP2mrPaymentAddress, matchesPaymentCommitment, isValidSyscoinAddress, isValidUtxoAccount } from "utils/utxo-account";
import { nevmRecipientBytes } from "utils/nevm-recipient";

export class TransferValidationError extends Error {
  constructor(message: string, readonly status: 400 | 503 = 400) {
    super(message);
    this.name = "TransferValidationError";
    Object.setPrototypeOf(this, TransferValidationError.prototype);
  }
}

export class ReturnFinalityPending extends TransferValidationError {
  constructor() {
    super("Waiting for Syscoin to ChainLock the return mint and payout.", 503);
    Object.setPrototypeOf(this, ReturnFinalityPending.prototype);
  }
}

export const transferVerificationError = (error: unknown, message: string): TransferValidationError => {
  if (error instanceof TransferValidationError) return error;
  // syscoinjs-lib attaches the HTTP status to an exhausted Blockbook read.
  if (error instanceof Error && "status" in error &&
      (error.status === 429 || error.status === 503)) {
    return new TransferValidationError("The network provider is temporarily unavailable.", 503);
  }
  return new TransferValidationError(message);
};

const assertValid: (valid: unknown, message: string) => asserts valid = (
  valid,
  message
) => {
  if (!valid) throw new TransferValidationError(message);
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

const hasOnlyKeys = (value: object, allowed: readonly string[]) =>
  Object.keys(value).every((key) => allowed.includes(key));

const assertSafeLogData = (value: unknown): void => {
  const pending = [value];
  const visited = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item !== "object") continue;
    assertValid(!visited.has(item), "Invalid transfer log data");
    visited.add(item);
    for (const key of Object.keys(item)) {
      // Mixed fields must never interpret client keys as paths or inherited state.
      assertValid(
        !key.includes(".") && !key.startsWith("$") &&
          key !== "prototype" &&
          !Object.prototype.hasOwnProperty.call(Object.prototype, key),
        "Invalid transfer log data key"
      );
      pending.push((item as Record<string, unknown>)[key]);
    }
  }
};

const usesSysx = (transfer: ITransfer) =>
  Boolean(transfer.useSysx || transfer.utxoAssetType === "sysx");

export const assertValidTransferPayload = (transfer: ITransfer): void => {
  assertValid(isPlainObject(transfer), "Invalid transfer payload");
  assertValid(
    typeof transfer.id === "string" && transfer.id.trim().length > 0,
    "Invalid transfer ID"
  );
  assertValid(
    transfer.type === "sys-to-nevm" || transfer.type === "nevm-to-sys",
    "Invalid transfer route"
  );
  const statuses: string[] = [
    ...Object.values(COMMON_STATUS),
    ...Object.values(
      transfer.type === "sys-to-nevm"
        ? SYS_TO_ETH_TRANSFER_STATUS
        : ETH_TO_SYS_TRANSFER_STATUS
    ),
    "switch",
  ];
  assertValid(statuses.includes(transfer.status), "Invalid transfer status");
  try {
    nevmRecipientBytes(transfer.nevmAddress);
  } catch {
    throw new TransferValidationError("Invalid NEVM address");
  }
  assertValid(isValidSyscoinAddress(transfer.utxoAddress), "Invalid UTXO address for this network");
  assertValid(
    transfer.utxoXpub === undefined || transfer.utxoXpub === "" ||
      isValidUtxoAccount(transfer.utxoXpub, undefined, transfer.utxoAddress),
    "Invalid UTXO account"
  );
  assertValid(transfer.paymentCommitment === undefined || (transfer.type === "nevm-to-sys" &&
    matchesPaymentCommitment(transfer.utxoAddress, transfer.paymentCommitment)), "Payment commitment does not match destination");
  assertValid(typeof transfer.amount === "string", "Invalid transfer amount");
  try {
    toSyscoinBaseUnits(transfer.amount);
  } catch (error) {
    throw new TransferValidationError(
      error instanceof Error ? error.message : "Invalid transfer amount"
    );
  }
  assertValid(transfer.agreedToTerms === true, "Terms must be accepted");
  assertValid(
    transfer.useSysx === undefined || typeof transfer.useSysx === "boolean",
    "Invalid SYSX selection"
  );
  assertValid(
    transfer.utxoAssetType === undefined ||
      transfer.utxoAssetType === "sys" ||
      transfer.utxoAssetType === "sysx",
    "Invalid UTXO asset"
  );
  assertValid(Array.isArray(transfer.logs), "Invalid transfer logs");
  for (const log of transfer.logs) {
    assertValid(
      isPlainObject(log) &&
        hasOnlyKeys(log, ["status", "date", "payload", "_id"]) &&
        statuses.includes(log.status) &&
        Number.isSafeInteger(log.date) &&
        log.date >= 0 &&
        isPlainObject(log.payload) &&
        hasOnlyKeys(log.payload, ["message", "data", "previousStatus"]) &&
        typeof log.payload.message === "string" &&
        isPlainObject(log.payload.data) &&
        (log.payload.previousStatus === undefined ||
          statuses.includes(log.payload.previousStatus)),
      "Invalid transfer log"
    );
    assertSafeLogData(log.payload.data);
    for (const field of ["hash", "tx", "txid", "transactionHash"]) {
      const pattern = field === "tx" || field === "txid"
        ? /^[a-f0-9]{64}$/i : /^0x[a-f0-9]{64}$/i;
      assertValid(
        log.payload.data[field] === undefined ||
          (typeof log.payload.data[field] === "string" &&
            pattern.test(log.payload.data[field])),
        "Invalid transaction reference in transfer log"
      );
    }
  }
};

export const assertNewTransfer = (transfer: ITransfer): void => {
  assertValid(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      transfer.id
    ),
    "Invalid new transfer ID"
  );
  if (transfer.type === "nevm-to-sys") {
    assertValid(isP2mrPaymentAddress(transfer.utxoAddress) && transfer.utxoXpub === transfer.utxoAddress,
      "New NEVM deposits require a native P2MR payment account.");
    assertValid(matchesPaymentCommitment(transfer.utxoAddress, transfer.paymentCommitment), "Payment commitment does not match destination");
  }
  const initialStatus =
    transfer.type === "nevm-to-sys"
      ? ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS
      : usesSysx(transfer)
      ? SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX
      : SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS;
  assertValid(
    transfer.status === initialStatus && transfer.logs.length === 0,
    "New transfers must start at their initial transaction step"
  );
};

export const assertTransferIdentityUnchanged = (
  transfer: ITransfer,
  existing: ITransfer
): void => {
  assertValid(
    transfer.type === existing.type &&
      transfer.utxoAddress === existing.utxoAddress &&
      transfer.paymentCommitment === (existing.paymentCommitment ?? undefined) &&
      (transfer.utxoXpub || "") === (existing.utxoXpub || "") &&
      transfer.nevmAddress?.toLowerCase() === existing.nevmAddress?.toLowerCase() &&
      toSyscoinBaseUnits(transfer.amount) === toSyscoinBaseUnits(existing.amount) &&
      usesSysx(transfer) === usesSysx(existing),
    "Transfer route, accounts, asset and amount cannot be changed"
  );
};

/** Keep old histories readable while bounding new diagnostics and chain evidence. */
export const assertNewTransferLogs = (
  logs: ITransferLog[],
  existing: ITransferLog[]
): void => {
  const added = logs.slice(existing.length);
  assertValid(added.length <= 4, "Too many logs added in one update");
  const chainPhase = (log: ITransferLog) =>
    log.status + (log.payload.data.txid ? ":confirmed" : "");
  const recorded = new Set(existing.filter((log) => !isErrorLog(log)).map(chainPhase));
  let diagnostics = existing.filter(isErrorLog).length;
  for (const log of added) {
    assertValid(Buffer.byteLength(log.payload.message) <= 1024, "Transfer log message is too large");
    if (isErrorLog(log)) {
      assertValid(++diagnostics <= 16, "Too many transfer diagnostics");
      assertValid(Buffer.byteLength(JSON.stringify(log.payload.data)) <= 4096,
        "Transfer diagnostic is too large");
      continue;
    }
    const key = chainPhase(log);
    assertValid(!recorded.has(key), "Transfer evidence already exists for this step");
    recorded.add(key);
  }
};
