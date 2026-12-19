import { configuredFramePins, frameDeploymentConfigured, type FramePins } from "utils/frame-mode";
import { checkFrameReadiness } from "./frame-readiness";
import {
  COMMON_STATUS,
  ETH_TO_SYS_TRANSFER_STATUS,
  ITransfer,
  ITransferLog,
  SYS_TO_ETH_TRANSFER_STATUS,
} from "@contexts/Transfer/types";
import TransferModel from "models/transfer";
import { verifyTransferCreationAuthorization } from "utils/api/transfer-creation-authorization";
import { checkBridgeDepositAccount } from "./bridge-activation";
import { isP2mrPaymentAddress, isValidUtxoAccount } from "utils/utxo-account";
import { createHash, timingSafeEqual } from "crypto";
import { SponsorWalletService } from "./sponsor-wallet";
import {
  assertNewTransfer,
  assertNewTransferLogs,
  assertTransferIdentityUnchanged,
  assertValidTransferPayload,
  ReturnFinalityPending,
  TransferValidationError,
} from "./transfer-validation";
import { applyObservedPayout, canObserveProofPayout, reconcileObservedPayouts } from "./observed-proof-payout";
import { assertTransferCompleted } from "./transfer-completion";
import {
  canonicalizeTransferProgress,
  verifiedTransferProgressStatus,
  type TransferHistoryEvidence,
} from "./transfer-progress";
import { getVerifiedFreezeBurnReceipt } from "./sponsor-utxo-eligibility";
import { continueNevmTransferAfterError, isErrorLog, knownTransferProgressStatus } from "utils/transfer-progress";
import { pendingReturnFinality, returnTransactionIds } from "utils/core-chainlock";

export class TransferWriteUnauthorizedError extends Error {
  constructor(message = "Transfer write is not authorized") {
    super(message);
    this.name = "TransferWriteUnauthorizedError";
    Object.setPrototypeOf(this, TransferWriteUnauthorizedError.prototype);
  }
}

export class TransferNotFoundError extends Error {
  constructor() {
    super("Transfer not found");
    this.name = "TransferNotFoundError";
    Object.setPrototypeOf(this, TransferNotFoundError.prototype);
  }
}

export class TransferWriteConflictError extends Error {
  constructor(message = "Transfer changed while saving; refresh before retrying") {
    super(message);
    this.name = "TransferWriteConflictError";
    Object.setPrototypeOf(this, TransferWriteConflictError.prototype);
  }
}

type TransferWriteResult = {
  transfer: ITransfer;
  writeToken: string;
};

type WriteTokenCandidates = string | readonly string[] | undefined;

type TransferCreationOptions = {
  origin: string | null;
  authorization: unknown;
  charge: () => Promise<void>;
  chargeContractVerification?: () => Promise<void>;
};

// Keep a verified creation receipt tied to this deployment. Operators drain older transfers
// before switching. Their history remains visible even if the old write token still exists.
const frameDomain = (pins: FramePins) => createHash("sha256").update(JSON.stringify(pins)).digest("hex");
function canWriteAuthorization(record: { frameAuthorization?: string }) {
  const pins = configuredFramePins();
  return pins ? typeof record.frameAuthorization === "string" &&
    record.frameAuthorization.startsWith(frameDomain(pins) + ":") &&
    /^0x(?!0{64}$)[0-9a-f]{64}$/.test(record.frameAuthorization.slice(65)) :
    record.frameAuthorization === undefined;
}

const hashWriteToken = (writeToken: string) =>
  createHash("sha256").update(writeToken, "utf8").digest("hex");

const writeTokenMatches = (writeToken: string, expectedHash: string) => {
  const actual = Uint8Array.from(
    Buffer.from(hashWriteToken(writeToken), "hex")
  );
  const expected = Uint8Array.from(Buffer.from(expectedHash, "hex"));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

const normalizeWriteTokens = (writeTokens: WriteTokenCandidates): string[] =>
  typeof writeTokens === "string"
    ? [writeTokens]
    : Array.from(new Set(writeTokens ?? [])).filter(Boolean);

const findMatchingWriteToken = (
  writeTokens: WriteTokenCandidates,
  expectedHash: string
) =>
  normalizeWriteTokens(writeTokens).find((writeToken) =>
    writeTokenMatches(writeToken, expectedHash)
  );

const toTransferUpdate = (transfer: ITransfer) => ({
  type: transfer.type,
  status: transfer.status,
  logs: transfer.logs,
  utxoAddress: transfer.utxoAddress,
  paymentCommitment: transfer.paymentCommitment,
  utxoXpub: transfer.utxoXpub,
  nevmAddress: transfer.nevmAddress,
  amount: transfer.amount,
  agreedToTerms: transfer.agreedToTerms,
  useSysx: transfer.useSysx,
  utxoAssetType: transfer.utxoAssetType,
  updatedAt: Date.now(),
});

export const withReturnFinality = (transfer: ITransfer, pending: boolean): ITransfer => pending
  ? { ...transfer, status: COMMON_STATUS.FINALIZING, utxoFinalityPending: true, viewOnly: true }
  : transfer;

export const TRANSFER_HISTORY_PAGE_SIZE = 50;
export const MAX_TRANSFER_HISTORY_PAGE = 100;

const projectTransfer = (transfer: unknown, options: {
  privateAccount?: boolean;
  diagnostics?: boolean;
  summary?: boolean;
} = {}): ITransfer => {
  const source =
    typeof transfer === "object" &&
    transfer !== null &&
    "toObject" in transfer &&
    typeof transfer.toObject === "function"
      ? transfer.toObject()
      : { ...(transfer as Record<string, unknown>) };
  delete source.payoutLookupAvailable;
  if (canObserveProofPayout(source)) source.payoutLookupAvailable = true;
  const logs: ITransferLog[] = !options.summary && Array.isArray(source.logs) ? source.logs : [];
  source.logs = logs;
  if (source.paymentCommitment === null) delete source.paymentCommitment;
  // Only persisted server data may supply the hidden progress checkpoint.
  const checkpoint = knownTransferProgressStatus(source as ITransfer, source.progressStatus);
  const continuation = continueNevmTransferAfterError(source as ITransfer, checkpoint);
  // Do not forward any stored/caller-supplied recovery flag as authority.
  delete source.freezeRecoveryAllowed;
  delete source.utxoFinalityPending;
  if (source.type === "nevm-to-sys" && continuation.status === COMMON_STATUS.ERROR) {
    source.freezeRecoveryAllowed = checkpoint !== undefined;
  }
  delete source.frameAuthorization;
  delete source.writeTokenHash;
  delete source.progressStatus;
  const historyEvidence: TransferHistoryEvidence | undefined = source.historyEvidence;
  source.historyPublic = Boolean(historyEvidence?.sourceTransactionHash);
  delete source.payoutTransactionHash;
  if (!options.summary && source.status === COMMON_STATUS.COMPLETED && historyEvidence?.payoutTransactionHash) {
    source.payoutTransactionHash = historyEvidence.payoutTransactionHash;
  }
  if (historyEvidence && !options.privateAccount && !options.diagnostics &&
      !historyEvidence.utxoAddresses.includes(source.utxoAddress)) {
    source.utxoAddress = historyEvidence.utxoAddresses[0];
  }
  delete source.historyEvidence;
  delete source.pendingOutboundBurnRaw;
  delete source.freezeAttemptPending;
  const submittedHash = source.freezeSubmittedHash;
  delete source.freezeSubmittedHash;
  if (options.diagnostics && source.freezeAttemptId && continuation.status === ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS) {
    source.freezeAttemptPending = true;
    if (typeof submittedHash === "string" && /^0x[0-9a-f]{64}$/.test(submittedHash)) {
      source.freezeSubmittedHash = submittedHash;
    }
  }
  delete source.freezeReservationId;
  delete source.freezeAttemptId;
  delete source.__v;
  if (!options.privateAccount) delete source.utxoXpub;
  if (options.summary) {
    source.logs = [];
  } else if (!options.diagnostics) {
    source.logs = logs.map((log) => {
      // Free-form history text can contain provider URLs and wallet metadata.
      const error = isErrorLog(log);
      return {
        status: log.status,
        date: log.date,
        payload: {
          message: error ? "Transfer action failed" : "Transfer progress",
          data: error ? { error: "Transfer action failed" } : log.payload.data,
          previousStatus: log.payload.previousStatus,
        },
      };
    });
  }
  return { ...source, status: continuation.status } as ITransfer;
};

export class TransferService {
  private sponsorWalletService = new SponsorWalletService();
  constructor() {}

  async getAll(params: Partial<ITransfer>, page = 1): Promise<ITransfer[]> {
    const queryConstraints: Record<string, string>[] = [];
    if (typeof params.nevmAddress === "string") {
      queryConstraints.push({ "historyEvidence.nevmAddress": params.nevmAddress.toLowerCase() });
    }
    const paymentAccount = isP2mrPaymentAddress(params.utxoXpub) ? params.utxoXpub : undefined;
    const address = paymentAccount ?? params.utxoAddress;
    if (typeof address === "string") {
      queryConstraints.push({ "historyEvidence.utxoAddresses": address });
    }
    if (!paymentAccount && typeof params.utxoXpub === "string") {
      const accountHash = createHash("sha256").update(params.utxoXpub).digest("hex");
      queryConstraints.push({ "historyEvidence.utxoAccountHash": accountHash });
    }
    if (!queryConstraints.length) return [];
    const transfers = await TransferModel.find({
      $or: queryConstraints,
      ...(params.version ? { version: params.version } : {}),
    }).select("id type status amount createdAt updatedAt utxoAddress nevmAddress version agreedToTerms useSysx utxoAssetType " +
      "__v progressStatus historyEvidence logs.status logs.payload.data.nevm_blockhash logs.payload.data.hash logs.payload.data.tx")
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * TRANSFER_HISTORY_PAGE_SIZE)
      .limit(TRANSFER_HISTORY_PAGE_SIZE + 1)
      .maxTimeMS(2500);
    const visible = transfers.slice(0, TRANSFER_HISTORY_PAGE_SIZE);
    const [payouts, visiblePending, overflowPending] = await Promise.all([
      reconcileObservedPayouts(visible), pendingReturnFinality(visible),
      pendingReturnFinality(transfers.slice(TRANSFER_HISTORY_PAGE_SIZE)),
    ]);
    // Keep each Core request within the 100-txid limit while checking the extra
    // history row that getAll returns for pagination.
    const pending = [...visiblePending, ...overflowPending];
    return transfers.map((transfer, index) => withReturnFinality(
      applyObservedPayout(projectTransfer(transfer, { summary: true }), payouts.get(transfer.id), true),
      pending[index] ?? (transfer.type === "nevm-to-sys" && transfer.status === COMMON_STATUS.COMPLETED)
    ));
  }

  async getTransfer(id: string, writeTokens?: WriteTokenCandidates): Promise<ITransfer> {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new TransferValidationError("Invalid transfer ID");
    }
    const transfer = await TransferModel.findOne({ id: { $eq: id } }).select(
      writeTokens?.length
        ? "+progressStatus +historyEvidence +writeTokenHash +freezeAttemptId +freezeSubmittedHash"
        : "+progressStatus +historyEvidence"
    );

    if (!transfer) {
      throw new TransferNotFoundError();
    }

    const diagnostics = Boolean(writeTokens?.length && transfer.writeTokenHash &&
      findMatchingWriteToken(writeTokens, transfer.writeTokenHash));
    if (!diagnostics && !transfer.historyEvidence?.sourceTransactionHash) {
      throw new TransferNotFoundError();
    }
    const [payouts, pending] = await Promise.all([
      reconcileObservedPayouts([transfer]), pendingReturnFinality([transfer]),
    ]);
    const previousDeployment = !canWriteAuthorization(transfer);
    return {
      ...withReturnFinality(applyObservedPayout(projectTransfer(transfer, { diagnostics }), payouts.get(transfer.id)), pending[0]),
      viewOnly: !diagnostics || previousDeployment || pending[0],
      ...(previousDeployment && { previousDeployment: true }),
    };
  }

  async getAuthorizedTransfer(
    id: string,
    writeTokens?: WriteTokenCandidates
  ): Promise<ITransfer> {
    const transfer = await TransferModel.findOne({ id: { $eq: id } }).select(
      "+writeTokenHash +progressStatus +historyEvidence +freezeAttemptId +freezeSubmittedHash"
    );

    if (!transfer) throw new TransferNotFoundError();
    if (
      !canWriteAuthorization(transfer) ||
      !transfer.writeTokenHash ||
      !findMatchingWriteToken(writeTokens, transfer.writeTokenHash)
    ) {
      throw new TransferWriteUnauthorizedError();
    }

    const authorized = projectTransfer(transfer, { privateAccount: true, diagnostics: true });
    // Older stored rows predate payload validation. Do not forward malformed
    // accounts or transaction references to sponsored transaction builders.
    assertValidTransferPayload(authorized);
    return authorized;
  }

  async updateFreezeAttempt(id: string, action: "reserve" | "dispatch" | "cancel" | "record", attemptId: string, writeTokens?: WriteTokenCandidates, submittedHash?: string) {
    const transfer = await this.getAuthorizedTransfer(id, writeTokens);
    const freezeStatus = ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS;
    if (transfer.version !== "v2" || transfer.type !== "nevm-to-sys" ||
        (isP2mrPaymentAddress(transfer.utxoAddress) && !transfer.paymentCommitment) ||
        transfer.status !== freezeStatus || verifiedTransferProgressStatus(transfer) !== freezeStatus) {
      throw new TransferWriteConflictError("Transfer is not at its V2 NEVM freeze step.");
    }
    // A historical attempt may still report a hash or be cancelled during the drain.
    if ((action === "reserve" || action === "dispatch") &&
        (!frameDeploymentConfigured() || !transfer.paymentCommitment || transfer.utxoXpub !== transfer.utxoAddress)) {
      throw new TransferWriteConflictError("New NEVM deposits require a NEVM Frame and a P2MR payment account.");
    }
    // A reservation is replaceable until dispatch atomically consumes it. Once
    // dispatched, only its owner can cancel after establishing no wallet send occurred.
    const undispatched = { freezeAttemptId: { $exists: false } };
    let filter, update;
    switch (action) {
      case "reserve":
        filter = undispatched;
        update = { $set: { freezeReservationId: attemptId } };
        break;
      case "dispatch":
        filter = { ...undispatched, freezeReservationId: attemptId };
        update = { $set: { freezeAttemptId: attemptId }, $unset: { freezeReservationId: 1 } };
        break;
      case "cancel":
        filter = { $or: [
          { ...undispatched, freezeReservationId: attemptId },
          { freezeAttemptId: attemptId, freezeSubmittedHash: { $exists: false } },
        ] };
        update = { $unset: { freezeAttemptId: 1, freezeReservationId: 1 } };
        break;
      case "record":
        if (typeof submittedHash !== "string" || !/^0x[0-9a-f]{64}$/.test(submittedHash)) {
          throw new TransferValidationError("Invalid freeze submission transaction hash.");
        }
        // A wallet response is a locator, not a verified receipt. Allow the
        // same attempt/hash again, but never replace a different hash or unlock it.
        filter = { freezeAttemptId: attemptId, $or: [
          { freezeSubmittedHash: { $exists: false } }, { freezeSubmittedHash: submittedHash },
        ] };
        update = { $set: { freezeSubmittedHash: submittedHash } };
        break;
      default:
        throw new TransferValidationError("Unknown freeze attempt action.");
    }
    const result = await TransferModel.updateOne({
      id, writeTokenHash: { $in: normalizeWriteTokens(writeTokens).map(hashWriteToken) },
      type: transfer.type, version: transfer.version, paymentCommitment: transfer.paymentCommitment ?? null,
      status: freezeStatus, progressStatus: { $in: [freezeStatus, null] },
      "logs.payload.data.hash": { $exists: false }, "logs.payload.data.transactionHash": { $exists: false },
      ...filter,
    }, { ...update, $inc: { __v: 1 } }, { writeConcern: { w: "majority", j: true } });
    if (result.matchedCount !== 1) {
      throw new TransferWriteConflictError(action === "reserve" ? "An existing freeze submission must be recovered." :
        "The freeze attempt no longer owns this action.");
    }
  }

  async recoverFreezeBurn(
    id: string, suppliedHash: string, writeTokens?: WriteTokenCandidates
  ): Promise<ITransfer> {
    const existing = await this.getAuthorizedTransfer(id, writeTokens);
    if (!/^0x[0-9a-f]{64}$/i.test(suppliedHash)) {
      throw new TransferValidationError("Invalid freeze and burn transaction hash");
    }
    const hash = suppliedHash.toLowerCase();
    const sourceLogs = existing.logs.filter((log) =>
      log.status === ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS && log.payload.data.hash
    );
    const receiptLogs = existing.logs.filter((log) =>
      log.status === ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS && log.payload.data.transactionHash
    );
    const savedHashes = new Set([...sourceLogs.map(log => log.payload.data.hash), ...receiptLogs.map(log => log.payload.data.transactionHash)]
      .map(value => String(value).toLowerCase()));
    if (savedHashes.size > 1) throw new TransferWriteConflictError();
    const savedHash = savedHashes.values().next().value;
    if (existing.type !== "nevm-to-sys" || existing.version !== "v2") {
      throw new TransferValidationError("Recovery is only available for V2 NEVM to SYS transfers");
    }
    if (existing.status === COMMON_STATUS.ERROR && existing.freezeRecoveryAllowed !== true) {
      throw new TransferWriteConflictError();
    }
    if (savedHash && savedHash !== hash) throw new TransferWriteConflictError();
    // A repeated recovery must not reset later progress or rewrite any logs.
    const recoverable = new Set<string>([ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
      ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS, COMMON_STATUS.ERROR]);
    if (sourceLogs.length && receiptLogs.length && !recoverable.has(existing.status)) {
      return {
        ...projectTransfer(existing, { diagnostics: true }),
        historyPublic: existing.historyPublic,
      };
    }
    if (!recoverable.has(existing.status)) {
      throw new TransferWriteConflictError();
    }
    let receipt: Awaited<ReturnType<typeof getVerifiedFreezeBurnReceipt>>;
    try {
      receipt = await getVerifiedFreezeBurnReceipt(existing, hash);
    } catch (error) {
      throw new TransferValidationError(error instanceof Error ? error.message : "Unable to verify freeze and burn");
    }
    const date = Date.now();
    const logs = [...existing.logs];
    if (!sourceLogs.length) logs.push({ status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
      date, payload: { message: "Freeze and burn SYS", data: { hash } } });
    if (!receiptLogs.length) logs.push({ status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS,
      date: date + 1, payload: { message: "Confirm NEVM Transaction", data: receipt } });
    // Normal canonicalization, capability checks and version CAS remain the only writer.
    const result = await this.upsertTransfer({ ...existing, logs,
      status: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX }, writeTokens);
    return result.transfer;
  }

  private async updateSponsorStatuses(logs: ITransferLog[]): Promise<void> {
    const nevmHashes = new Set<string>();
    const utxoHashes = new Set<string>();
    for (const { status, payload: { data } } of logs) {
      if (status === SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS && data.hash) {
        nevmHashes.add(data.hash.toLowerCase());
      }
      if ((status === ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX ||
        status === SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX) && data.tx) {
        utxoHashes.add(data.tx.toLowerCase());
      }
    }
    for (const hash of Array.from(nevmHashes)) {
      await this.sponsorWalletService.updateSponsorWalletTransactionStatus(hash);
    }
    for (const hash of Array.from(utxoHashes)) {
      await this.sponsorWalletService.updateUtxoSponsorWalletTransactionStatus(hash);
    }
  }

  async upsertTransfer(
    transfer: ITransfer,
    writeTokens?: WriteTokenCandidates,
    creation?: TransferCreationOptions
  ): Promise<TransferWriteResult> {
    assertValidTransferPayload(transfer);
    const existing = await TransferModel.findOne({ id: transfer.id }).select(
      "+writeTokenHash +progressStatus +historyEvidence +freezeAttemptId +freezeSubmittedHash"
    );

    if (!existing) {
      const [writeToken] = normalizeWriteTokens(writeTokens);
      if (!writeToken) {
        throw new TransferWriteUnauthorizedError();
      }
      assertNewTransfer(transfer);
      if (!creation) throw new TransferWriteUnauthorizedError();
      if (!(await verifyTransferCreationAuthorization(
        transfer, creation.origin, writeToken, creation.authorization,
        creation.chargeContractVerification ?? creation.charge
      ))) {
        throw new TransferWriteUnauthorizedError(
          frameDeploymentConfigured() ? "Frame authorization is invalid or expired. Recheck the transfer and selected Frame account." :
          transfer.type === "nevm-to-sys" && transfer.paymentCommitment !== undefined
            ? "P2MR return deposits require a NEVM Frame account."
            : "Transfer authorization is invalid or expired. Sign with the selected NEVM wallet. Smart wallets must be deployed."
        );
      }
      // A challenge can straddle activation while the NEVM wallet is signing.
      const rules = await checkBridgeDepositAccount(transfer);
      const frame = await checkFrameReadiness(transfer, rules);
      await creation.charge();
      const created = await TransferModel.create({
        ...toTransferUpdate(transfer),
        id: transfer.id,
        ...(frame && { frameAuthorization: frameDomain(frame) + ":" +
          (creation.authorization as { frameTransactionHash: string }).frameTransactionHash }),
        version: "v2",
        createdAt: Date.now(),
        writeTokenHash: hashWriteToken(writeToken),
        progressStatus: transfer.status,
      });

      return { transfer: projectTransfer(created, { diagnostics: true }), writeToken };
    }

    const writeToken = existing.writeTokenHash
      ? findMatchingWriteToken(writeTokens, existing.writeTokenHash)
      : undefined;
    if (!writeToken || !existing.writeTokenHash || !canWriteAuthorization(existing)) {
      throw new TransferWriteUnauthorizedError();
    }

    // A cleared/unknown checkpoint cannot be recreated by a public ERROR save.
    // Only the independent signed administrator override can release this state.
    if (existing.status === COMMON_STATUS.ERROR &&
      !knownTransferProgressStatus(existing as unknown as ITransfer, existing.progressStatus)) {
      throw new TransferWriteConflictError();
    }

    // Public responses omit the funding account. Restore it only for an authenticated writer.
    if (transfer.utxoXpub === undefined && existing.utxoXpub !== undefined) {
      if (existing.utxoXpub && !isValidUtxoAccount(existing.utxoXpub, undefined, transfer.utxoAddress)) {
        throw new TransferValidationError("Invalid stored UTXO account");
      }
      transfer = { ...transfer, utxoXpub: existing.utxoXpub };
    }
    assertTransferIdentityUnchanged(transfer, existing as unknown as ITransfer);
    const priorProgress = {
      ...projectTransfer(existing, { privateAccount: true, diagnostics: true }),
      status: existing.progressStatus ?? existing.status,
    } as ITransfer;
    assertNewTransferLogs(transfer.logs, priorProgress.logs);
    let historyEvidence: TransferHistoryEvidence | undefined;
    let pendingOutboundBurnRaw: string | undefined;
    transfer = await canonicalizeTransferProgress(transfer, priorProgress, (evidence) => {
      const previous = existing.historyEvidence;
      historyEvidence = previous?.sourceTransactionHash === evidence.sourceTransactionHash &&
        previous.utxoAccountHash && !evidence.utxoAccountHash
        ? {
            ...evidence,
            utxoAccountHash: previous.utxoAccountHash,
            utxoAddresses: Array.from(new Set([...evidence.utxoAddresses, ...previous.utxoAddresses])),
          }
        : evidence;
    }, hex => { pendingOutboundBurnRaw = hex; },
    (txid, source) => this.sponsorWalletService.reconcilePendingMint(priorProgress, txid, source));
    if (transfer.status === COMMON_STATUS.COMPLETED) {
      const settlement = existing.historyEvidence?.payoutTransactionHash;
      if (settlement && historyEvidence && historyEvidence.sourceTransactionHash === existing.historyEvidence?.sourceTransactionHash) {
        historyEvidence.payoutTransactionHash = settlement;
        await assertTransferCompleted(transfer, settlement);
      } else {
        try {
          await assertTransferCompleted(transfer);
        } catch (error) {
          // Only resume a persisted pair. Keeping the original submission logs lets
          // the owner recheck confirmation after a reorg without adding it twice.
          if (!(error instanceof ReturnFinalityPending) || existing.type !== "nevm-to-sys" ||
              existing.status !== ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX ||
              !returnTransactionIds(priorProgress)) throw error;
          return { transfer: withReturnFinality(projectTransfer(existing, { diagnostics: true }), true), writeToken };
        }
      }
    }
    await this.updateSponsorStatuses(transfer.logs);
    const unset: Record<string, 1> = {};
    if (!historyEvidence && existing.historyEvidence) unset.historyEvidence = 1;
    if (priorProgress.status === "confirm-burn-sysx" && transfer.status !== "confirm-burn-sysx" &&
        transfer.status !== COMMON_STATUS.ERROR) unset.pendingOutboundBurnRaw = 1;
    const updatedTransfer = await TransferModel.findOneAndUpdate(
      {
        id: transfer.id,
        writeTokenHash: existing.writeTokenHash,
        __v: existing.__v === undefined ? { $exists: false } : existing.__v,
      },
      {
        $set: {
          ...toTransferUpdate(transfer),
          progressStatus: verifiedTransferProgressStatus(transfer, priorProgress),
          ...(historyEvidence ? { historyEvidence } : {}),
          ...(pendingOutboundBurnRaw ? { pendingOutboundBurnRaw } : {}),
        },
        ...(Object.keys(unset).length ? { $unset: unset } : {}),
        $inc: { __v: 1 },
      },
      { returnDocument: "after", ...(existing.freezeAttemptId && { select: "+freezeAttemptId +freezeSubmittedHash" }) }
    );
    if (!updatedTransfer) {
      throw new TransferWriteConflictError();
    }

    return {
      transfer: {
        ...projectTransfer(updatedTransfer, { diagnostics: true }),
        historyPublic: Boolean(historyEvidence),
      },
      writeToken,
    };
  }
}
