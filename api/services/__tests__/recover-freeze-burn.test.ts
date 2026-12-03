import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import Web3 from "web3";
import { utils as syscoinUtils } from "syscoinjs-lib";
import managerAbi from "@contexts/Transfer/abi/SyscoinERC20Manager";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { ITransfer } from "@contexts/Transfer/types";
import { createHash } from "crypto";

const mockWeb3 = { eth: { abi: new Web3().eth.abi,
  getTransaction: jest.fn<any>(), getTransactionReceipt: jest.fn<any>(),
  getChainId: jest.fn<any>(), getBlock: jest.fn<any>() } };
const mockModel = { findOne: jest.fn<any>(), findOneAndUpdate: jest.fn<any>(), find: jest.fn<any>() };
jest.mock("utils/get-web3", () => ({ __esModule: true, default: mockWeb3 }));
jest.mock("models/transfer", () => ({ __esModule: true, default: mockModel }));
jest.mock("lib/mongodb", () => jest.fn());
jest.mock("utils/api/admin-session-guard", () => ({ __esModule: true, default: (handler: unknown) => handler }));
jest.mock("utils/api/admin-authorization", () => ({
  authorizeAdminTransferAction: jest.fn(async () => true),
  isAdminTransferId: (id: unknown) => typeof id === "string",
}));
jest.mock("../sponsor-wallet", () => ({ SponsorWalletService: jest.fn().mockImplementation(() => ({
  updateSponsorWalletTransactionStatus: jest.fn(), updateUtxoSponsorWalletTransactionStatus: jest.fn(),
})) }));
jest.mock("@constants", () => ({ ERC20_MANAGER_CONTRACT_ADDRESS: "0x2222222222222222222222222222222222222222", MIN_AMOUNT: 0.01 }));

import { TransferService, TransferWriteConflictError, TransferWriteUnauthorizedError } from "../transfer";
import { getVerifiedFreezeBurnReceipt } from "../sponsor-utxo-eligibility";
import { TransferValidationError } from "../transfer-validation";
import adminTransferHandler from "pages/api/admin/transfer/[id]";
import { getRequest, patchRequest } from "pages/api/transfer/[id]";
import type { NextApiRequest, NextApiResponse } from "next";

const manager = "0x2222222222222222222222222222222222222222";
const owner = "0x1111111111111111111111111111111111111111";
const hash = `0x${"a".repeat(64)}`, blockHash = `0x${"b".repeat(64)}`;
const token = "recovery-capability", tokenHash = createHash("sha256").update(token).digest("hex");
const transfer: ITransfer = {
  id: "e8d6267c-f818-41b3-9ee0-09b71179c438", type: "nevm-to-sys", version: "v2",
  status: "freeze-burn-sys" as ITransfer["status"], amount: "1", createdAt: 1, logs: [],
  utxoAddress: "sys1qtrgef9gy95ree902dkltyt4vcku8sg8ank49zp", nevmAddress: owner,
  agreedToTerms: true, useSysx: false, utxoAssetType: "sys",
};
const freeze = () => ({ hash, from: owner, to: manager, value: "1000000000000000000",
  blockHash, blockNumber: 100, transactionIndex: 2,
  input: mockWeb3.eth.abi.encodeFunctionCall(managerAbi.find((v) => v.name === "freezeBurn")!,
    ["1000000000000000000", "0x0000000000000000000000000000000000000000", "0", transfer.utxoAddress!]),
});
const receipt = (amount = "100000000", recipient = transfer.utxoAddress!, asset = SYSX_ASSET_GUID) => ({
  transactionHash: hash, status: true, to: manager, from: owner, blockHash, blockNumber: 100, transactionIndex: 2,
  logs: [{ address: manager, topics: [
    mockWeb3.eth.abi.encodeEventSignature(managerAbi.find((v) => v.name === "TokenFreeze")!),
    mockWeb3.eth.abi.encodeParameter("uint64", asset), mockWeb3.eth.abi.encodeParameter("address", owner),
  ], data: mockWeb3.eth.abi.encodeParameters(["uint256", "string"], [amount, recipient]) }],
});
let stored: any;
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const response = () => {
  const res = { status: jest.fn(), json: jest.fn(), setHeader: jest.fn() };
  res.status.mockReturnValue(res);
  return res as unknown as NextApiResponse & typeof res;
};
beforeEach(() => {
  jest.clearAllMocks(); process.env.IS_TESTNET = "false";
  stored = { ...transfer, logs: [], writeTokenHash: tokenHash, __v: 3, progressStatus: transfer.status };
  mockModel.findOne.mockImplementation(() => ({ select: async () => clone(stored) }));
  mockModel.find.mockImplementation(() => ({ select: () => ({ sort: () => ({
    skip: () => ({ limit: () => ({ maxTimeMS: async () => [{ ...clone(stored), logs: undefined }] }) }),
  }) }) }));
  mockModel.findOneAndUpdate.mockImplementation(async (filter: any, update: any) => {
    if (filter.__v !== stored.__v) return null;
    stored = { ...stored, ...update.$set, __v: stored.__v + 1 };
    return clone(stored);
  });
  mockWeb3.eth.getTransaction.mockResolvedValue(freeze());
  mockWeb3.eth.getTransactionReceipt.mockResolvedValue(receipt());
  mockWeb3.eth.getChainId.mockResolvedValue(57);
  mockWeb3.eth.getBlock.mockResolvedValue({ number: 100, hash: blockHash, transactions: [blockHash, blockHash, hash] });
});

describe("capability-authorized existing freeze recovery", () => {
  it.each(["direct", "constructor", "intermediary", "multiple deposits"])("validates a %s P2MR return before recovery", async route => {
    const commitment = "12".repeat(32);
    const address = syscoinUtils.paymentAddressFromCommitment(commitment, syscoinUtils.syscoinNetworks.mainnet);
    Object.assign(stored, { paymentCommitment: commitment, utxoAddress: address, utxoXpub: address });
    const tx = freeze();
    tx.input = mockWeb3.eth.abi.encodeFunctionCall(managerAbi.find(v => v.name === "freezeBurnP2MR")!,
      [tx.value, "0x0000000000000000000000000000000000000000", "0", "0x" + commitment]);
    const confirmed = receipt();
    confirmed.logs[0].topics[0] = mockWeb3.eth.abi.encodeEventSignature(managerAbi.find(v => v.name === "TokenFreezeP2MR")!);
    confirmed.logs[0].data = mockWeb3.eth.abi.encodeParameters(["uint256", "bytes32"], ["100000000", "0x" + commitment]);
    const to = route === "constructor" ? null : route === "intermediary" ? owner : manager;
    if (route === "multiple deposits") confirmed.logs.push(confirmed.logs[0]);
    mockWeb3.eth.getTransaction.mockResolvedValue({ ...tx, to });
    mockWeb3.eth.getTransactionReceipt.mockResolvedValue({ ...confirmed, to });
    const recovery = new TransferService().recoverFreezeBurn(transfer.id, hash, token);
    if (route !== "direct") {
      await expect(recovery).rejects.toThrow("does not match");
      expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
      return;
    }
    const result = await recovery;
    expect(result).toMatchObject({ status: "mint-sysx", paymentCommitment: commitment, utxoAddress: address, amount: "1" });
  });

  it("records only verified canonical evidence and advances through the normal CAS writer", async () => {
    const result = await new TransferService().recoverFreezeBurn(transfer.id, hash.toUpperCase().replace("0X", "0x"), token);
    expect(result.status).toBe("mint-sysx");
    expect(result.logs.map((log) => log.status)).toEqual(["freeze-burn-sys", "confirm-freeze-burn-sys"]);
    expect(result.logs[0].payload.data).toEqual({ hash });
    expect(result.logs[1].payload.data).toEqual(receipt());
    expect(result).not.toHaveProperty("writeTokenHash");
    expect(result).not.toHaveProperty("freezeRecoveryAllowed");
    expect(mockModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mockModel.findOneAndUpdate.mock.calls[0][0]).toEqual({ id: transfer.id, writeTokenHash: tokenHash, __v: 3 });
    expect((mockModel.findOneAndUpdate.mock.calls[0][1] as { $set: unknown }).$set).not.toHaveProperty("freezeRecoveryAllowed");
    expect(mockWeb3.eth.getTransaction.mock.calls.every(([value]) => value === hash)).toBe(true);
  });
  it.each([undefined, "wrong-capability"])("refuses unauthorized recovery before chain reads", async (capability) => {
    await expect(new TransferService().recoverFreezeBurn(transfer.id, hash, capability)).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
    expect(mockWeb3.eth.getTransaction).not.toHaveBeenCalled();
    expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it("is idempotent after recovery and does not reset later progress or add dates/logs", async () => {
    const service = new TransferService(); await service.recoverFreezeBurn(transfer.id, hash, token);
    stored.status = "completed"; const snapshot = clone(stored);
    jest.clearAllMocks();
    const result = await service.recoverFreezeBurn(transfer.id, hash, token);
    expect(result.status).toBe("completed"); expect(stored).toEqual(snapshot);
    expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(mockWeb3.eth.getTransaction).not.toHaveBeenCalled();
  });
  it("recovers an early persisted error at the freeze checkpoint", async () => {
    stored.status = "error";
    expect((await new TransferService().getTransfer(transfer.id, token)).freezeRecoveryAllowed).toBe(true);
    const result = await new TransferService().recoverFreezeBurn(transfer.id, hash, token);
    expect(result.status).toBe("mint-sysx");
    expect(result.logs).toHaveLength(2);
  });
  it.each(["confirm-mint-sysx", "burn-sysx", "confirm-burn-sysx", "finalizing", "completed"])(
    "keeps a repeated recovery at the server-owned %s error checkpoint", async (checkpoint) => {
      const service = new TransferService();
      await service.recoverFreezeBurn(transfer.id, hash, token);
      stored.status = "error"; stored.progressStatus = checkpoint;
      const snapshot = clone(stored);
      jest.clearAllMocks();
      const result = await service.recoverFreezeBurn(transfer.id, hash, token);
      expect(result.status).toBe(checkpoint);
      expect(stored).toEqual(snapshot);
      expect(result).not.toHaveProperty("progressStatus");
      expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(mockWeb3.eth.getTransaction).not.toHaveBeenCalled();
    }
  );
  it("returns the later error checkpoint on a public read without leaking hidden state", async () => {
    const service = new TransferService();
    await service.recoverFreezeBurn(transfer.id, hash, token);
    stored.status = "error"; stored.progressStatus = "burn-sysx";
    const value = await service.getTransfer(transfer.id);
    expect(value.historyPublic).toBe(true);
    expect(value.status).toBe("burn-sysx");
    expect(value).not.toHaveProperty("progressStatus");
    expect(value).not.toHaveProperty("writeTokenHash");
  });
  it("projects list and authorized reads from hidden progress when logs still reflect only freeze", async () => {
    const service = new TransferService(); await service.recoverFreezeBurn(transfer.id, hash, token);
    stored.status = "error"; stored.progressStatus = "burn-sysx";
    const authorized = await service.getAuthorizedTransfer(transfer.id, token);
    const history = await service.getAll({ nevmAddress: owner });
    expect(authorized.logs.map((log) => log.status)).toEqual(["freeze-burn-sys", "confirm-freeze-burn-sys"]);
    expect(history[0].logs).toEqual([]);
    for (const value of [authorized, ...history]) {
      expect(value.status).toBe("burn-sysx");
      expect(value).not.toHaveProperty("progressStatus");
      expect(value).not.toHaveProperty("writeTokenHash");
      expect(value).not.toHaveProperty("__v");
    }
    expect(stored.status).toBe("error");
  });
  it.each([undefined, null, "error", "unknown-checkpoint"])(
    "does not release an error from logs or a forged recovery flag without a known checkpoint (%s)", async (checkpoint) => {
    const service = new TransferService(); await service.recoverFreezeBurn(transfer.id, hash, token);
    stored.status = "error"; stored.progressStatus = checkpoint;
    stored.freezeRecoveryAllowed = true;
    stored.logs.push({ status: "mint-sysx", date: 3, payload: { message: "Mint", data: { tx: "c".repeat(64) } } });
    const snapshot = clone(stored);
    jest.clearAllMocks();
    for (const value of [await service.getTransfer(transfer.id),
      await service.getAuthorizedTransfer(transfer.id, token), ...(await service.getAll({ nevmAddress: owner }))]) {
      expect(value.status).toBe("error");
      expect(value.freezeRecoveryAllowed).toBe(false);
      expect(value).not.toHaveProperty("progressStatus");
      expect(value).not.toHaveProperty("writeTokenHash");
      expect(value).not.toHaveProperty("__v");
    }
    await expect(service.recoverFreezeBurn(transfer.id, hash, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    expect(stored).toEqual(snapshot);
    expect(mockWeb3.eth.getTransaction).not.toHaveBeenCalled();
    expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it("honors an actual signed admin stop across GET/list/auth, recovery and capability PATCH", async () => {
    const service = new TransferService(); await service.recoverFreezeBurn(transfer.id, hash, token);
    stored.status = "burn-sysx"; stored.progressStatus = "burn-sysx";
    const document = { ...clone(stored),
      set: jest.fn((key: string, value: unknown) => { document[key] = value; }),
      increment: jest.fn(() => { document.__v += 1; }),
      save: jest.fn<any>().mockImplementation(async () => { stored = clone(document); return stored; }),
    } as any;
    mockModel.findOne.mockReturnValueOnce(Promise.resolve(document));
    const stopped = response();
    await adminTransferHandler({ method: "POST", query: { id: transfer.id },
      session: { user: { address: owner } }, body: { signedMessage: "verified-admin-signature",
        changes: [{ property: "status", from: "burn-sysx", to: "error" }] },
    } as unknown as NextApiRequest, stopped);
    expect(stopped.status).toHaveBeenCalledWith(200);
    expect(document.set).toHaveBeenCalledWith("progressStatus", undefined);
    expect(stored.progressStatus).toBeUndefined();
    const snapshot = clone(stored);
    jest.clearAllMocks();
    const read = response();
    await getRequest({ query: { id: transfer.id } } as unknown as NextApiRequest, read);
    const values = [read.json.mock.calls[0][0] as ITransfer,
      await service.getAuthorizedTransfer(transfer.id, token), ...(await service.getAll({ nevmAddress: owner }))];
    for (const value of values) {
      expect(value.status).toBe("error"); expect(value.freezeRecoveryAllowed).toBe(false);
      expect(value).not.toHaveProperty("progressStatus");
      expect(value).not.toHaveProperty("writeTokenHash"); expect(value).not.toHaveProperty("__v");
    }
    await expect(service.recoverFreezeBurn(transfer.id, hash, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    for (const status of ["error", "mint-sysx", "burn-sysx"]) {
      const patched = response();
      await patchRequest({ query: { id: transfer.id }, headers: { authorization: `Bearer ${token}` },
        body: { ...values[0], status, progressStatus: "burn-sysx", freezeRecoveryAllowed: true },
      } as unknown as NextApiRequest, patched);
      expect(patched.status).toHaveBeenCalledWith(409);
      expect(patched.setHeader).not.toHaveBeenCalled();
    }
    expect(stored).toEqual(snapshot);
    expect(mockWeb3.eth.getTransaction).not.toHaveBeenCalled();
    expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it("preserves prior error history", async () => {
    stored.logs.push({ status: "freeze-burn-sys", date: 1, payload: { message: "Failed", data: { error: "RPC disconnected" } } });
    const first = clone(stored.logs[0]);
    const result = await new TransferService().recoverFreezeBurn(transfer.id, hash, token);
    expect(result.logs).toHaveLength(3); expect(result.logs[0]).toEqual(first);
  });
  it("refuses a conflicting already-recorded original", async () => {
    stored.logs.push({ status: "freeze-burn-sys", date: 1, payload: { message: "Existing", data: { hash: `0x${"c".repeat(64)}` } } });
    await expect(new TransferService().recoverFreezeBurn(transfer.id, hash, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it("fails closed on a concurrent version change", async () => {
    mockModel.findOneAndUpdate.mockResolvedValueOnce(null);
    await expect(new TransferService().recoverFreezeBurn(transfer.id, hash, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });
  it("refuses malformed hashes and another route without writing", async () => {
    const service = new TransferService();
    await expect(service.recoverFreezeBurn(transfer.id, "not-a-hash", token)).rejects.toBeInstanceOf(TransferValidationError);
    stored.type = "sys-to-nevm"; stored.status = "burn-sys";
    await expect(service.recoverFreezeBurn(transfer.id, hash, token)).rejects.toBeInstanceOf(TransferValidationError);
    expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it.each([
    ["pending", () => mockWeb3.eth.getTransactionReceipt.mockResolvedValue(null)],
    ["failed", () => mockWeb3.eth.getTransactionReceipt.mockResolvedValue({ ...receipt(), status: false })],
    ["wrong sender", () => mockWeb3.eth.getTransaction.mockResolvedValue({ ...freeze(), from: manager })],
    ["wrong value", () => mockWeb3.eth.getTransaction.mockResolvedValue({ ...freeze(), value: "1" })],
    ["wrong manager", () => mockWeb3.eth.getTransaction.mockResolvedValue({ ...freeze(), to: owner })],
    ["wrong recipient", () => mockWeb3.eth.getTransactionReceipt.mockResolvedValue(receipt("100000000", "other"))],
    ["wrong amount", () => mockWeb3.eth.getTransactionReceipt.mockResolvedValue(receipt("1"))],
    ["wrong asset", () => mockWeb3.eth.getTransactionReceipt.mockResolvedValue(receipt("100000000", transfer.utxoAddress!, "999"))],
    ["wrong hash", () => mockWeb3.eth.getTransactionReceipt.mockResolvedValue({ ...receipt(), transactionHash: blockHash })],
    ["different block", () => mockWeb3.eth.getTransaction.mockResolvedValue({ ...freeze(), blockHash: hash })],
    ["missing block", () => mockWeb3.eth.getTransaction.mockResolvedValue({ ...freeze(), blockNumber: null })],
    ["wrong call", () => mockWeb3.eth.getTransaction.mockResolvedValue({ ...freeze(), input: "0x12345678" })],
    ["wrong chain", () => mockWeb3.eth.getChainId.mockResolvedValue(5700)],
    ["orphaned block", () => mockWeb3.eth.getBlock.mockResolvedValue({ number: 100, hash, transactions: [blockHash, blockHash, hash] })],
    ["wrong block number", () => mockWeb3.eth.getBlock.mockResolvedValue({ number: 99, hash: blockHash, transactions: [blockHash, blockHash, hash] })],
    ["missing canonical membership", () => mockWeb3.eth.getBlock.mockResolvedValue({ number: 100, hash: blockHash, transactions: [] })],
    ["wrong transaction index", () => mockWeb3.eth.getBlock.mockResolvedValue({ number: 100, hash: blockHash, transactions: [hash] })],
  ] as [string, () => void][])("rejects %s evidence before persistence", async (_name, change) => {
    change();
    await expect(new TransferService().recoverFreezeBurn(transfer.id, hash, token)).rejects.toBeInstanceOf(TransferValidationError);
    expect(mockModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
  it("keeps the shared mint verifier bound to the supplied canonical hash", async () => {
    mockWeb3.eth.getTransaction.mockResolvedValue({ ...freeze(), hash: blockHash });
    await expect(getVerifiedFreezeBurnReceipt(transfer, hash)).rejects.toThrow("does not match");
  });
});
