import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { randomUUID, createHash } from "node:crypto";
import mongoose from "mongoose";
import { utils } from "syscoinjs-lib";
import TransferModel from "models/transfer";
import { TransferService, TransferWriteConflictError, TransferWriteUnauthorizedError } from "../transfer";
import * as eligibility from "../sponsor-utxo-eligibility";

const mongoUrl = process.env.BRIDGE_TEST_MONGO_URL;
(mongoUrl ? describe : describe.skip)("V2 freeze submission ownership", () => {
  const token = "freeze-test-capability";
  const commitment = "12".repeat(32);
  const address = utils.paymentAddressFromCommitment(commitment, utils.syscoinNetworks.mainnet);
  const transfer = { id: "freeze-transfer", version: "v2", type: "nevm-to-sys", status: "freeze-burn-sys",
    progressStatus: "freeze-burn-sys", nevmAddress: "0x" + "11".repeat(20), paymentCommitment: commitment,
    utxoAddress: address, amount: "1", agreedToTerms: true, logs: [], writeTokenHash: createHash("sha256").update(token).digest("hex") };
  const first = "ab".repeat(16), second = "cd".repeat(16);
  const service = new TransferService();
  const ordinaryAddress = "sys1qtrgef9gy95ree902dkltyt4vcku8sg8ank49zp";
  const useOrdinaryDeposit = async (nullable: boolean) => {
    await TransferModel.updateOne({ id: transfer.id }, nullable
      ? { $set: { utxoAddress: ordinaryAddress, paymentCommitment: null } }
      : { $set: { utxoAddress: ordinaryAddress }, $unset: { paymentCommitment: 1 } });
  };
  const network = process.env.IS_TESTNET;
  beforeAll(async () => {
    process.env.IS_TESTNET = "false";
    await mongoose.connect(mongoUrl!, { dbName: "bridge_freeze_test_" + randomUUID() });
    await TransferModel.init();
  });
  beforeEach(async () => {
    await TransferModel.deleteMany({});
    await TransferModel.create(transfer);
  });
  afterEach(() => { jest.restoreAllMocks(); });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    if (network === undefined) delete process.env.IS_TESTNET; else process.env.IS_TESTNET = network;
  });

  it.each(["P2MR", "ordinary"])("allows a single %s winner across requests, including replays of the same nonce", async (format) => {
    if (format === "ordinary") await useOrdinaryDeposit(false);
    const attempts = [first, second, first];
    const results = await Promise.allSettled(attempts.map(id => service.updateFreezeAttempt(transfer.id, "claim", id, token)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const winner = attempts[results.findIndex(result => result.status === "fulfilled")];
    const other = winner === first ? second : first;
    expect(await service.getTransfer(transfer.id, token)).toMatchObject({ freezeAttemptPending: true });
    expect(await service.getTransfer(transfer.id, token)).not.toHaveProperty("freezeAttemptId");
    await expect(service.updateFreezeAttempt(transfer.id, "cancel", other, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await service.updateFreezeAttempt(transfer.id, "cancel", winner, token);
    expect(await service.getTransfer(transfer.id, token)).not.toHaveProperty("freezeAttemptPending");
    await service.updateFreezeAttempt(transfer.id, "claim", other, token);
    await expect(service.updateFreezeAttempt(transfer.id, "cancel", winner, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it("rejects unauthorized claims and transfers that already advanced", async () => {
    await expect(service.updateFreezeAttempt(transfer.id, "claim", first, "wrong")).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { progressStatus: "confirm-freeze-burn-sys" } });
    await expect(service.updateFreezeAttempt(transfer.id, "claim", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it.each(["P2MR", "ordinary", "ordinary-null"])("advances a claimed %s freeze through verified receipt recovery", async (format) => {
    if (format !== "P2MR") await useOrdinaryDeposit(format === "ordinary-null");
    await service.updateFreezeAttempt(transfer.id, "claim", first, token);
    const hash = "0x" + "ea".repeat(32);
    const receipt = { transactionHash: hash, ...(format === "P2MR" && { freezeLogIndex: 1, firstFreezeLogIndex: 1 }) } as
      Awaited<ReturnType<typeof eligibility.getVerifiedFreezeBurnReceipt>>;
    jest.spyOn(eligibility, "getVerifiedFreezeBurnReceipt").mockResolvedValue(receipt);
    const recovered = await service.recoverFreezeBurn(transfer.id, hash, token);
    expect(recovered.status).toBe("mint-sysx");
    expect(recovered).not.toHaveProperty("freezeAttemptPending");
    expect(await service.getTransfer(transfer.id)).not.toHaveProperty("freezeAttemptId");
    await expect(service.updateFreezeAttempt(transfer.id, "claim", second, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it("binds the claim to the deposit format at authorization", async () => {
    await useOrdinaryDeposit(false);
    const ordinary = await service.getAuthorizedTransfer(transfer.id, token);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { paymentCommitment: commitment, utxoAddress: address } });
    jest.spyOn(service, "getAuthorizedTransfer").mockResolvedValueOnce(ordinary);
    await expect(service.updateFreezeAttempt(transfer.id, "claim", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it("refuses V1 and outbound transfers", async () => {
    await useOrdinaryDeposit(false);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { version: "v1" } });
    await expect(service.updateFreezeAttempt(transfer.id, "claim", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { version: "v2", type: "sys-to-nevm", status: "burn-sys" } });
    await expect(service.updateFreezeAttempt(transfer.id, "claim", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });
});
