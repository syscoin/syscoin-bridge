import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";

const TransferModelMock = {
  create: jest.fn<any>(),
  find: jest.fn<any>(),
  findOne: jest.fn<any>(),
  findOneAndUpdate: jest.fn<any>(),
};
const mockAssertTransferCompleted = jest.fn<any>();
const mockCanonicalizeTransferProgress = jest.fn<any>();
const mockVerifiedTransferProgressStatus = jest.fn<any>();
const mockPendingReturnFinality = jest.fn<any>();

jest.mock("utils/core-chainlock", () => ({
  ...jest.requireActual<typeof import("utils/core-chainlock")>("utils/core-chainlock"),
  pendingReturnFinality: mockPendingReturnFinality,
}));

jest.mock("../transfer-completion", () => ({
  assertTransferCompleted: mockAssertTransferCompleted,
}));
jest.mock("../transfer-progress", () => ({
  canonicalizeTransferProgress: mockCanonicalizeTransferProgress,
  verifiedTransferProgressStatus: mockVerifiedTransferProgressStatus,
}));

jest.mock("models/transfer", () => ({
  __esModule: true,
  default: TransferModelMock,
}));
jest.mock("../sponsor-wallet", () => ({
  SponsorWalletService: jest.fn().mockImplementation(() => ({
    updateSponsorWalletTransactionStatus: jest.fn(),
    updateUtxoSponsorWalletTransactionStatus: jest.fn(),
  })),
}));

import { createHash } from "crypto";
import { ecsign, hashPersonalMessage, privateToAddress, toRpcSig } from "ethereumjs-util";
import {
  COMMON_STATUS,
  ETH_TO_SYS_TRANSFER_STATUS,
  SYS_TO_ETH_TRANSFER_STATUS,
  ITransfer,
} from "@contexts/Transfer/types";
import {
  TransferNotFoundError,
  TransferService,
  TransferWriteUnauthorizedError,
  TransferWriteConflictError,
} from "../transfer";
import { ReturnFinalityPending, TransferValidationError } from "../transfer-validation";
import type { TransferHistoryEvidence } from "../transfer-progress";
import { issueTransferCreationAuthorization } from "utils/api/transfer-creation-authorization";
import bridgeStatus from "./fixtures/blockbook-bridge-status.json";

const originalSecret = process.env.SECRET_COOKIE_PASSWORD;
const origin = "https://bridge.example";
const testKey = Buffer.alloc(32, 1);
const creationToken = "a4ccd5a8-2651-482e-8556-f44ca37e2bc1";

const transfer: ITransfer = {
  id: "e8d6267c-f818-41b3-9ee0-09b71179c438",
  type: "nevm-to-sys",
  status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
  amount: "1",
  logs: [],
  createdAt: 1,
  utxoAddress: "sys1qtrgef9gy95ree902dkltyt4vcku8sg8ank49zp",
  nevmAddress: "0x1111111111111111111111111111111111111111",
  version: "v2",
  agreedToTerms: true,
};

const historyEvidence = {
  sourceTransactionHash: `0x${"a".repeat(64)}`,
  utxoAddresses: [transfer.utxoAddress!],
  nevmAddress: transfer.nevmAddress!,
};

const findExisting = (value: unknown) => {
  TransferModelMock.findOne.mockReturnValue({
    select: jest.fn<any>().mockResolvedValue(value),
  });
};

describe("TransferService write capabilities", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPendingReturnFinality.mockImplementation(async (rows: ITransfer[]) => rows.map(() => false));
    process.env.IS_TESTNET = "false";
    mockAssertTransferCompleted.mockResolvedValue(undefined);
    mockCanonicalizeTransferProgress.mockImplementation(async (value: ITransfer) => value);
    mockVerifiedTransferProgressStatus.mockImplementation((value: ITransfer, prior?: ITransfer) =>
      value.status === COMMON_STATUS.ERROR ? prior?.status : value.status);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalSecret === undefined) delete process.env.SECRET_COOKIE_PASSWORD;
    else process.env.SECRET_COOKIE_PASSWORD = originalSecret;
  });

  it("rejects a dotted log key before any database access", async () => {
    const malicious = { ...transfer, logs: [{
      status: transfer.status, date: 1, payload: { message: "log", data: {} },
      "payload.toString.call": 1,
    }] };
    await expect(new TransferService().upsertTransfer(malicious, "owner-token"))
      .rejects.toBeInstanceOf(TransferValidationError);
    expect(TransferModelMock.findOne).not.toHaveBeenCalled();
    expect(TransferModelMock.findOneAndUpdate).not.toHaveBeenCalled();
    expect(TransferModelMock.create).not.toHaveBeenCalled();
  });

  it("rejects updates to an existing transfer without its write token", async () => {
    findExisting({ ...transfer, writeTokenHash: "00".repeat(32) });

    await expect(
      new TransferService().upsertTransfer(transfer)
    ).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
    expect(TransferModelMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("throws a typed error when a transfer does not exist", async () => {
    findExisting(null);

    await expect(
      new TransferService().getTransfer("missing-transfer")
    ).rejects.toBeInstanceOf(TransferNotFoundError);
  });

  it.each([undefined, null, "", "  ", [], [transfer.id], { $ne: null }, { $regex: ".*" }])(
    "rejects a non-scalar or empty public transfer ID before querying", async (id) => {
      await expect(new TransferService().getTransfer(id as any)).rejects.toBeInstanceOf(TransferValidationError);
      expect(TransferModelMock.findOne).not.toHaveBeenCalled();
    }
  );

  it("uses explicit equality for a valid public transfer ID", async () => {
    findExisting({ ...transfer, historyEvidence });
    await expect(new TransferService().getTransfer(transfer.id)).resolves.toEqual({
      ...transfer, historyPublic: true, viewOnly: true,
    });
    expect(TransferModelMock.findOne).toHaveBeenCalledWith({ id: { $eq: transfer.id } });
  });

  it("grants access when either request credential matches and keeps other viewers read-only", async () => {
    const writeTokenHash = createHash("sha256").update("valid-token").digest("hex");
    findExisting({ ...transfer, historyEvidence, writeTokenHash, viewOnly: false });
    const service = new TransferService();
    for (const tokens of [["valid-token", "stale-cookie"], ["stale-bearer", "valid-token"]]) {
      await expect(service.getTransfer(transfer.id, tokens)).resolves.toMatchObject({ viewOnly: false });
    }
    await expect(service.getTransfer(transfer.id, "invalid-token")).resolves.toMatchObject({ viewOnly: true });
  });

  it("links only the server-verified payout in completed transfer details", async () => {
    const paid = `0x${"7".repeat(64)}`;
    findExisting({ ...transfer, status: COMMON_STATUS.COMPLETED, payoutTransactionHash: "unverified",
      historyEvidence: { ...historyEvidence, payoutTransactionHash: paid } });
    expect((await new TransferService().getTransfer(transfer.id)).payoutTransactionHash).toBe(paid);
    findExisting({ ...transfer, status: COMMON_STATUS.COMPLETED, payoutTransactionHash: "unverified", historyEvidence });
    expect(await new TransferService().getTransfer(transfer.id)).not.toHaveProperty("payoutTransactionHash");
  });

  it("projects an older completed return as read-only pending until Core finality is verified", async () => {
    findExisting({ ...transfer, status: COMMON_STATUS.COMPLETED, historyEvidence,
      writeTokenHash: createHash("sha256").update("owner-token").digest("hex") });
    mockPendingReturnFinality.mockResolvedValueOnce([true]);
    await expect(new TransferService().getTransfer(transfer.id, "owner-token")).resolves.toMatchObject({
      status: COMMON_STATUS.FINALIZING, utxoFinalityPending: true, viewOnly: true,
    });
    expect(TransferModelMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("checks Core finality for the extra history row used to detect another page", async () => {
    const rows = Array.from({ length: 51 }, (_, index) => ({
      ...transfer, id: `return-${index}`, historyEvidence,
      status: COMMON_STATUS.COMPLETED,
    }));
    const query: any = {};
    for (const method of ["select", "sort", "skip", "limit"]) {
      query[method] = jest.fn<any>().mockReturnValue(query);
    }
    query.maxTimeMS = jest.fn<any>().mockResolvedValue(rows);
    TransferModelMock.find.mockReturnValue(query);
    mockPendingReturnFinality.mockImplementation(async (checked: ITransfer[]) =>
      checked.map((item) => item.id === rows[50].id));

    const result = await new TransferService().getAll({ utxoAddress: transfer.utxoAddress });
    expect(result).toHaveLength(51);
    expect(result[50]).toMatchObject({
      id: rows[50].id, status: COMMON_STATUS.FINALIZING, utxoFinalityPending: true, viewOnly: true,
    });
    expect(mockPendingReturnFinality.mock.calls.flatMap(([checked]) =>
      (checked as ITransfer[]).map((item) => item.id))).toEqual(rows.map((row) => row.id));
    expect(mockPendingReturnFinality.mock.calls.map(([checked]) =>
      (checked as ITransfer[]).length)).toEqual([50, 1]);
  });

  it("allows payout polling only for the eligible stage of a verified Syscoin burn", async () => {
    const service = new TransferService();
    const pending = { ...transfer, type: "sys-to-nevm", status: "error", progressStatus: "submit-proofs",
      historyEvidence: { ...historyEvidence, sourceTransactionHash: "a".repeat(64) } };
    findExisting(pending);
    expect((await service.getTransfer(transfer.id)).payoutLookupAvailable).toBe(true);
    findExisting({ ...pending, progressStatus: "burn-sys", payoutLookupAvailable: true });
    expect(await service.getTransfer(transfer.id)).not.toHaveProperty("payoutLookupAvailable");
  });

  it("uses the proven UTXO address in public transfer details", async () => {
    const claimedAddress = "unverified-address";
    findExisting({ ...transfer, utxoAddress: claimedAddress, historyEvidence });
    await expect(new TransferService().getTransfer(transfer.id)).resolves.toMatchObject({
      utxoAddress: transfer.utxoAddress, historyPublic: true,
    });
  });

  it("keeps an unverified transfer private even when marked completed", async () => {
    const writeToken = "creator-token";
    findExisting({ ...transfer, status: COMMON_STATUS.COMPLETED, historyPublic: true,
      writeTokenHash: createHash("sha256").update(writeToken).digest("hex") });
    const service = new TransferService();
    await expect(service.getTransfer(transfer.id)).rejects.toBeInstanceOf(TransferNotFoundError);
    await expect(service.getTransfer(transfer.id, "wrong-token")).rejects.toBeInstanceOf(TransferNotFoundError);
    await expect(service.getTransfer(transfer.id, writeToken)).resolves.toMatchObject({
      id: transfer.id, historyPublic: false, status: COMMON_STATUS.COMPLETED, viewOnly: false,
    });
  });

  it("updates only the URL-bound transfer when the capability matches", async () => {
    const writeToken = "secret-capability";
    const writeTokenHash = createHash("sha256")
      .update(writeToken)
      .digest("hex");
    findExisting({ ...transfer, writeTokenHash });
    TransferModelMock.findOneAndUpdate.mockResolvedValue(transfer);

    await expect(
      new TransferService().upsertTransfer(transfer, writeToken)
    ).resolves.toEqual({ transfer: { ...transfer, historyPublic: false }, writeToken });
    expect(TransferModelMock.findOneAndUpdate).toHaveBeenCalledWith(
      { id: transfer.id, writeTokenHash, __v: { $exists: false } },
      expect.objectContaining({
        $set: expect.not.objectContaining({
          id: expect.anything(),
          version: expect.anything(),
          writeTokenHash: expect.anything(),
        }),
      }),
      { returnDocument: "after" }
    );
    expect(mockCanonicalizeTransferProgress).toHaveBeenCalledWith(transfer, { ...transfer, historyPublic: false }, expect.any(Function), expect.any(Function), expect.any(Function));
  });

  it("returns a transfer only when its capability matches", async () => {
    const writeToken = "secret-capability";
    const writeTokenHash = createHash("sha256")
      .update(writeToken)
      .digest("hex");
    findExisting({ ...transfer, writeTokenHash });

    await expect(
      new TransferService().getAuthorizedTransfer(transfer.id, writeToken)
    ).resolves.toEqual({ ...transfer, historyPublic: false });
    expect(TransferModelMock.findOne).toHaveBeenCalledWith({
      id: { $eq: transfer.id },
    });
  });

  it("accepts the original backup capability when a replacement bearer token is wrong", async () => {
    const writeToken = "original-capability";
    const writeTokenHash = createHash("sha256")
      .update(writeToken)
      .digest("hex");
    findExisting({ ...transfer, writeTokenHash });
    TransferModelMock.findOneAndUpdate.mockResolvedValue(transfer);

    await expect(
      new TransferService().upsertTransfer(transfer, [
        "replacement-capability",
        writeToken,
      ])
    ).resolves.toEqual({ transfer: { ...transfer, historyPublic: false }, writeToken });
  });

  it("rejects sponsored actions without the transfer capability", async () => {
    findExisting({ ...transfer, writeTokenHash: "00".repeat(32) });

    await expect(
      new TransferService().getAuthorizedTransfer(transfer.id)
    ).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
  });

  it("rejects malformed legacy account data before authorizing sponsorship", async () => {
    const writeToken = "secret-capability";
    findExisting({ ...transfer, utxoXpub: "../../../api/status",
      writeTokenHash: createHash("sha256").update(writeToken).digest("hex") });
    await expect(new TransferService().getAuthorizedTransfer(transfer.id, writeToken))
      .rejects.toBeInstanceOf(TransferValidationError);
  });

  it("binds an authorized new record to the signed capability and forces V2", async () => {
    findExisting(null);
    jest.spyOn(global, "fetch").mockResolvedValue(Response.json(bridgeStatus));
    TransferModelMock.create.mockImplementation(async (value: any) => value);
    process.env.SECRET_COOKIE_PASSWORD = "transfer-creation-test-secret-at-least-32-characters";
    const candidate: ITransfer = {
      ...transfer, type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS,
      nevmAddress: `0x${privateToAddress(testKey).toString("hex")}`,
      version: "v1",
    };
    const { challenge, message } = issueTransferCreationAuthorization(candidate, origin, creationToken);
    const { v, r, s } = ecsign(hashPersonalMessage(Buffer.from(message)), testKey);
    const charge = jest.fn(async () => undefined);
    const result = await new TransferService().upsertTransfer(candidate, creationToken, {
      origin,
      authorization: { challenge, signedMessage: toRpcSig(v, r, s) },
      charge,
    });

    expect(result.transfer.version).toBe("v2");
    expect(result.writeToken).toBe(creationToken);
    expect(result.transfer).not.toHaveProperty("writeTokenHash");
    expect(charge).toHaveBeenCalledTimes(1);
    expect(TransferModelMock.create).toHaveBeenCalledWith(
      expect.objectContaining({
        id: transfer.id,
        version: "v2",
        writeTokenHash: expect.any(String),
      })
    );
  });

  it("rejects new records with a token but no wallet authorization", async () => {
    findExisting(null);
    const charge = jest.fn(async () => undefined);
    await expect(new TransferService().upsertTransfer({
      ...transfer, type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS,
    }, creationToken, {
      origin, authorization: undefined, charge,
    })).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
    expect(charge).not.toHaveBeenCalled();
    expect(TransferModelMock.create).not.toHaveBeenCalled();
  });

  it("does not create a transfer without a capability", async () => {
    findExisting(null);

    await expect(
      new TransferService().upsertTransfer(transfer)
    ).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
    expect(TransferModelMock.create).not.toHaveBeenCalled();
  });

  it("rejects creation already marked completed even with a caller's capability", async () => {
    findExisting(null);

    await expect(new TransferService().upsertTransfer({
      ...transfer, status: COMMON_STATUS.COMPLETED,
    }, "attacker-capability")).rejects.toBeInstanceOf(TransferValidationError);
    expect(TransferModelMock.create).not.toHaveBeenCalled();
  });

  it("does not persist completed status when chain verification fails", async () => {
    const writeToken = "secret-capability";
    findExisting({ ...transfer, writeTokenHash: createHash("sha256").update(writeToken).digest("hex") });
    const error = new TransferValidationError("Settlement transaction does not match this transfer");
    mockAssertTransferCompleted.mockRejectedValueOnce(error);
    const completed = { ...transfer, status: COMMON_STATUS.COMPLETED };

    await expect(new TransferService().upsertTransfer(completed, writeToken)).rejects.toBe(error);
    expect(mockAssertTransferCompleted).toHaveBeenCalledWith(completed);
    expect(TransferModelMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("waits on the original return IDs and saves one confirmation after both lock", async () => {
    const writeToken = "owner-token";
    const mint = "a".repeat(64), payout = "b".repeat(64);
    const submitted = { ...transfer, status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX, logs: [
      { status: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, date: 1, payload: { message: "mint", data: { tx: mint } } },
      { status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX, date: 2, payload: { message: "burn", data: { tx: payout } } },
    ] };
    findExisting({ ...submitted, writeTokenHash: createHash("sha256").update(writeToken).digest("hex") });
    const completed = { ...submitted, status: COMMON_STATUS.COMPLETED, logs: [...submitted.logs,
      { status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX, date: 3, payload: { message: "confirmed", data: { txid: payout } } },
    ] };
    const service = new TransferService();
    mockAssertTransferCompleted.mockRejectedValueOnce(new ReturnFinalityPending());
    await expect(service.upsertTransfer(completed, writeToken)).resolves.toMatchObject({ transfer: {
      status: COMMON_STATUS.FINALIZING, utxoFinalityPending: true, viewOnly: true, logs: submitted.logs,
    } });
    expect(TransferModelMock.findOneAndUpdate).not.toHaveBeenCalled();
    mockPendingReturnFinality.mockResolvedValueOnce([true]);
    await expect(service.getTransfer(transfer.id, writeToken)).resolves.toMatchObject({ utxoFinalityPending: true });
    await expect(service.getTransfer(transfer.id, writeToken)).resolves.toMatchObject({ ...submitted, viewOnly: false });
    TransferModelMock.findOneAndUpdate.mockResolvedValue(completed);
    await expect(service.upsertTransfer(completed, writeToken)).resolves.toMatchObject({ transfer: completed });
    expect(mockAssertTransferCompleted).toHaveBeenCalledTimes(2);
    expect(TransferModelMock.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("revalidates completion on retries instead of trusting stored status", async () => {
    const writeToken = "secret-capability";
    const completed = { ...transfer, status: COMMON_STATUS.COMPLETED };
    findExisting({ ...completed, writeTokenHash: createHash("sha256").update(writeToken).digest("hex") });
    TransferModelMock.findOneAndUpdate.mockResolvedValue(completed);

    await expect(new TransferService().upsertTransfer(completed, writeToken)).resolves.toEqual({ transfer: { ...completed, historyPublic: false }, writeToken });
    expect(mockAssertTransferCompleted).toHaveBeenCalledWith(completed);
  });

  it("rejects changing the amount even when the write capability matches", async () => {
    const writeToken = "secret-capability";
    findExisting({ ...transfer, writeTokenHash: createHash("sha256").update(writeToken).digest("hex") });

    await expect(new TransferService().upsertTransfer({ ...transfer, amount: "1000000" }, writeToken)).rejects.toBeInstanceOf(TransferValidationError);
    expect(TransferModelMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("does not persist intermediate progress rejected by chain validation", async () => {
    const writeToken = "secret-capability";
    findExisting({ ...transfer, writeTokenHash: createHash("sha256").update(writeToken).digest("hex") });
    const error = new TransferValidationError("Freeze transaction does not match this transfer");
    mockCanonicalizeTransferProgress.mockRejectedValueOnce(error);
    await expect(new TransferService().upsertTransfer(transfer, writeToken)).rejects.toBe(error);
    expect(TransferModelMock.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("persists canonical evidence rather than the client-reported payload", async () => {
    const writeToken = "secret-capability";
    const writeTokenHash = createHash("sha256").update(writeToken).digest("hex");
    findExisting({ ...transfer, writeTokenHash, __v: 3 });
    const canonical = { ...transfer, logs: [{ status: transfer.status, date: 1,
      payload: { message: "transaction", data: { hash: `0x${"a".repeat(64)}` } } }] };
    mockCanonicalizeTransferProgress.mockImplementationOnce(async (
      _transfer: ITransfer,
      _prior: ITransfer,
      emitHistoryEvidence: (evidence: TransferHistoryEvidence) => void
    ) => {
      emitHistoryEvidence(historyEvidence);
      return canonical;
    });
    TransferModelMock.findOneAndUpdate.mockResolvedValue(canonical);
    await expect(new TransferService().upsertTransfer(transfer, writeToken)).resolves.toEqual({
      transfer: { ...canonical, historyPublic: true }, writeToken,
    });
    expect(TransferModelMock.findOneAndUpdate).toHaveBeenCalledWith(
      { id: transfer.id, writeTokenHash, __v: 3 },
      { $set: expect.objectContaining({ logs: canonical.logs, historyEvidence }), $inc: { __v: 1 } }, { returnDocument: "after" }
    );
  });

  it("persists only the chain-verified outbound burn bytes with the same versioned update as the submission log", async () => {
    const token = "test-account-capability", writeTokenHash = createHash("sha256").update(token).digest("hex");
    const outbound: ITransfer = { ...transfer, type: "sys-to-nevm", status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX };
    findExisting({ ...outbound, writeTokenHash, __v: 2 });
    const pending: ITransfer = { ...outbound, status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX };
    const canonical = { ...pending, logs: [{date: 2, status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX,
      payload: {message: "Burn SYSX", data: {tx: "ab".repeat(32)}}}] };
    mockCanonicalizeTransferProgress.mockImplementationOnce(async (_input: ITransfer, _prior: ITransfer, _history: unknown, acceptRaw: (hex: string) => void) => {
      acceptRaw("aabb");
      return canonical;
    });
    TransferModelMock.findOneAndUpdate.mockResolvedValueOnce({ ...canonical, pendingOutboundBurnRaw: "aabb" });
    const result = await new TransferService().upsertTransfer({ ...pending, pendingOutboundBurnRaw: "untrusted" } as ITransfer, token);
    expect(TransferModelMock.findOneAndUpdate).toHaveBeenCalledWith(
      {id: transfer.id, writeTokenHash, __v: 2},
      expect.objectContaining({$set: expect.objectContaining({logs: canonical.logs, pendingOutboundBurnRaw: "aabb"})}),
      {returnDocument: "after"}
    );
    expect(result.transfer).not.toHaveProperty("pendingOutboundBurnRaw");
  });

  it("retains a proven account match when its unchanged source is reverified without an xpub result", async () => {
    const writeToken = "secret-capability";
    const writeTokenHash = createHash("sha256").update(writeToken).digest("hex");
    const previousEvidence = { ...historyEvidence, utxoAccountHash: "c".repeat(64),
      utxoAddresses: [...historyEvidence.utxoAddresses, "verified-account-address"] };
    findExisting({ ...transfer, writeTokenHash, historyEvidence: previousEvidence });
    mockCanonicalizeTransferProgress.mockImplementationOnce(async (
      value: ITransfer,
      _prior: ITransfer,
      emitHistoryEvidence: (evidence: TransferHistoryEvidence) => void
    ) => {
      emitHistoryEvidence(historyEvidence);
      return value;
    });
    TransferModelMock.findOneAndUpdate.mockResolvedValue(transfer);

    await new TransferService().upsertTransfer(transfer, writeToken);

    expect(TransferModelMock.findOneAndUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ $set: expect.objectContaining({ historyEvidence: previousEvidence }) }),
      { returnDocument: "after" }
    );
  });

  it("rejects a concurrent update rather than overwriting its history", async () => {
    const writeToken = "secret-capability";
    findExisting({ ...transfer, writeTokenHash: createHash("sha256").update(writeToken).digest("hex"), __v: 3 });
    TransferModelMock.findOneAndUpdate.mockResolvedValueOnce(null);
    await expect(new TransferService().upsertTransfer(transfer, writeToken)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it("retains a server-owned progress checkpoint across error states", async () => {
    const writeToken = "secret-capability";
    const priorStatus = ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX;
    findExisting({ ...transfer, status: COMMON_STATUS.ERROR, progressStatus: priorStatus,
      writeTokenHash: createHash("sha256").update(writeToken).digest("hex") });
    const errorTransfer = { ...transfer, status: COMMON_STATUS.ERROR };
    TransferModelMock.findOneAndUpdate.mockResolvedValue({ ...errorTransfer, progressStatus: priorStatus });

    const result = await new TransferService().upsertTransfer(errorTransfer, writeToken);

    expect(mockCanonicalizeTransferProgress).toHaveBeenCalledWith(errorTransfer,
      { ...transfer, status: priorStatus, historyPublic: false }, expect.any(Function), expect.any(Function), expect.any(Function));
    const update = TransferModelMock.findOneAndUpdate.mock.calls[0][1] as { $set: { progressStatus: unknown } };
    expect(update.$set.progressStatus).toBe(priorStatus);
    expect(result.transfer).not.toHaveProperty("progressStatus");
  });

  it("does not trust a checkpoint supplied by the client", async () => {
    const writeToken = "secret-capability";
    findExisting({ ...transfer, progressStatus: transfer.status,
      writeTokenHash: createHash("sha256").update(writeToken).digest("hex") });
    const supplied = { ...transfer, progressStatus: COMMON_STATUS.COMPLETED };
    TransferModelMock.findOneAndUpdate.mockResolvedValue(transfer);
    await new TransferService().upsertTransfer(supplied, writeToken);
    const update = TransferModelMock.findOneAndUpdate.mock.calls[0][1] as { $set: { progressStatus: unknown } };
    expect(update.$set.progressStatus).toBe(transfer.status);
  });
});
