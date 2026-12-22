import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ETH_TO_SYS_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { randomUUID, createHash } from "node:crypto";
import mongoose from "mongoose";
import { utils } from "syscoinjs-lib";
import TransferModel from "models/transfer";
import { frameAuthorizationDomain } from "utils/api/transfer-creation-authorization";
import { configuredFramePins } from "utils/frame-mode";
import { TransferService, TransferWriteConflictError, TransferWriteUnauthorizedError } from "../transfer";
import * as eligibility from "../sponsor-utxo-eligibility";

const mongoUrl = process.env.BRIDGE_TEST_MONGO_URL;
(mongoUrl ? describe : describe.skip)("V2 freeze submission ownership", () => {
  const token = "freeze-test-capability";
  const commitment = "12".repeat(32);
  const address = utils.paymentAddressFromCommitment(commitment, utils.syscoinNetworks.mainnet);
  const transfer = { id: "freeze-transfer", version: "v2" as const, type: "nevm-to-sys" as const,
    status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS as const,
    progressStatus: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS as const, nevmAddress: "0x" + "11".repeat(20), paymentCommitment: commitment,
    utxoAddress: address, amount: "1", agreedToTerms: true, logs: [], writeTokenHash: createHash("sha256").update(token).digest("hex") };
  const first = "ab".repeat(16), second = "cd".repeat(16);
  const service = new TransferService();
  const ordinaryAddress = "sys1qtrgef9gy95ree902dkltyt4vcku8sg8ank49zp";
  const useOrdinaryDeposit = async (nullable: boolean) => {
    delete process.env.NEVM_FRAME_GENESIS_HASH;
    await TransferModel.replaceOne({ id: transfer.id }, { ...transfer,
      utxoAddress: ordinaryAddress, paymentCommitment: nullable ? null : undefined });
  };
  const network = process.env.IS_TESTNET;
  beforeAll(async () => {
    process.env.IS_TESTNET = "false";
    await mongoose.connect(mongoUrl!, { dbName: "bridge_freeze_test_" + randomUUID() });
    await TransferModel.init();
  });
  beforeEach(async () => {
    await TransferModel.deleteMany({});
    jest.replaceProperty(process, "env", { ...process.env, CHAIN_ID: "57", NEVM_RPC_URL: "https://offline.invalid",
      NEVM_FRAME_GENESIS_HASH: "0x2112327cad6deec6ada8bd7e5d33d263b57742a8495f3b641faa326b55b1c666",
      ERC20_MANAGER_CONTRACT_ADDRESS: "0x" + "22".repeat(20), RELAY_CONTRACT_ADDRESS: "0x" + "33".repeat(20) });
    const domain = frameAuthorizationDomain(configuredFramePins()!);
    await TransferModel.create({ ...transfer, utxoXpub: address, frameAuthorization: domain + ":0x" + "aa".repeat(32) });
  });
  afterEach(() => { jest.restoreAllMocks(); });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    if (network === undefined) delete process.env.IS_TESTNET; else process.env.IS_TESTNET = network;
  });

  it("blocks new legacy submissions and still permits cancellation of an earlier reservation", async () => {
    await useOrdinaryDeposit(false);
    await expect(service.updateFreezeAttempt(transfer.id, "reserve", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { freezeReservationId: first } });
    await expect(service.updateFreezeAttempt(transfer.id, "dispatch", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await service.updateFreezeAttempt(transfer.id, "cancel", first, token);
  });

  it("fences concurrent Frame dispatches and duplicate requests across reloads", async () => {
    await service.updateFreezeAttempt(transfer.id, "reserve", first, token);
    const reloaded = new TransferService();
    const reservation = await reloaded.getTransfer(transfer.id, token);
    expect(reservation).not.toHaveProperty("freezeReservationId");
    expect(reservation).not.toHaveProperty("freezeAttemptPending");
    await reloaded.updateFreezeAttempt(transfer.id, "reserve", second, token);

    const attempts = [first, second, second];
    const results = await Promise.allSettled(attempts.map(id => service.updateFreezeAttempt(transfer.id, "dispatch", id, token)));
    expect(results[0]).toMatchObject({ status: "rejected", reason: expect.any(TransferWriteConflictError) });
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const dispatched = await reloaded.getTransfer(transfer.id, token);
    expect(dispatched.freezeAttemptPending).toBe(true);
    expect(dispatched).not.toHaveProperty("freezeAttemptId");
    expect(dispatched).not.toHaveProperty("freezeReservationId");
    await expect(reloaded.updateFreezeAttempt(transfer.id, "reserve", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await expect(reloaded.updateFreezeAttempt(transfer.id, "cancel", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await reloaded.updateFreezeAttempt(transfer.id, "cancel", second, token);
    await expect(reloaded.updateFreezeAttempt(transfer.id, "dispatch", second, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await reloaded.updateFreezeAttempt(transfer.id, "reserve", first, token);
    await expect(reloaded.updateFreezeAttempt(transfer.id, "cancel", second, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it("keeps a private recovery hint without granting progress or releasing the attempt", async () => {
    const hash = "0x" + "ea".repeat(32);
    await service.updateFreezeAttempt(transfer.id, "reserve", first, token);
    await expect(service.updateFreezeAttempt(transfer.id, "record", first, token, hash)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await service.updateFreezeAttempt(transfer.id, "dispatch", first, token);
    await expect(service.updateFreezeAttempt(transfer.id, "record", second, token, hash)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await service.updateFreezeAttempt(transfer.id, "record", first, token, hash);
    await service.updateFreezeAttempt(transfer.id, "record", first, token, hash);
    await expect(service.updateFreezeAttempt(transfer.id, "record", first, token, "0x" + "ad".repeat(32))).rejects.toBeInstanceOf(TransferWriteConflictError);
    await expect(service.updateFreezeAttempt(transfer.id, "cancel", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    const reloaded = new TransferService();
    const authorized = await reloaded.getTransfer(transfer.id, token);
    expect(authorized).toMatchObject({ status: "freeze-burn-sys", logs: [], freezeAttemptPending: true, freezeSubmittedHash: hash });
    expect(authorized).not.toHaveProperty("freezeAttemptId");
    await expect(reloaded.getAuthorizedTransfer(transfer.id, "wrong")).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
  });

  it("invalidates delayed dispatch when the owner cancels before dispatch is recorded", async () => {
    await service.updateFreezeAttempt(transfer.id, "reserve", first, token);
    await expect(service.updateFreezeAttempt(transfer.id, "cancel", second, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await service.updateFreezeAttempt(transfer.id, "cancel", first, token);
    await expect(service.updateFreezeAttempt(transfer.id, "dispatch", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await service.updateFreezeAttempt(transfer.id, "reserve", second, token);
    await service.updateFreezeAttempt(transfer.id, "dispatch", second, token);
  });

  it("serializes a new reservation against dispatch from the previous reservation", async () => {
    await service.updateFreezeAttempt(transfer.id, "reserve", first, token);
    const [previousDispatch, nextReserve] = await Promise.allSettled([
      service.updateFreezeAttempt(transfer.id, "dispatch", first, token),
      service.updateFreezeAttempt(transfer.id, "reserve", second, token),
    ]);
    if (previousDispatch.status === "fulfilled") {
      expect(nextReserve).toMatchObject({ status: "rejected", reason: expect.any(TransferWriteConflictError) });
      await expect(service.updateFreezeAttempt(transfer.id, "dispatch", second, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    } else {
      expect(previousDispatch.reason).toBeInstanceOf(TransferWriteConflictError);
      expect(nextReserve.status).toBe("fulfilled");
      await service.updateFreezeAttempt(transfer.id, "dispatch", second, token);
    }
    expect((await service.getTransfer(transfer.id, token)).freezeAttemptPending).toBe(true);
  });

  it("preserves a dispatched attempt from before reservations existed", async () => {
    await TransferModel.updateOne({ id: transfer.id }, { $set: { freezeAttemptId: first } });
    for (const id of [first, second]) {
      await expect(service.updateFreezeAttempt(transfer.id, "reserve", id, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
      await expect(service.updateFreezeAttempt(transfer.id, "dispatch", id, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    }
    expect((await service.getTransfer(transfer.id, token)).freezeAttemptPending).toBe(true);
  });

  it("gives an older server's dispatched attempt precedence over a leftover reservation", async () => {
    await service.updateFreezeAttempt(transfer.id, "reserve", second, token);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { freezeAttemptId: first } });
    await expect(service.updateFreezeAttempt(transfer.id, "cancel", second, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await service.updateFreezeAttempt(transfer.id, "cancel", first, token);
    await expect(service.updateFreezeAttempt(transfer.id, "dispatch", second, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it("rejects unauthorized reservations and transfers that already advanced", async () => {
    await expect(service.updateFreezeAttempt(transfer.id, "reserve", first, "wrong")).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { progressStatus: "confirm-freeze-burn-sys" } });
    await expect(service.updateFreezeAttempt(transfer.id, "reserve", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it.each(["P2MR", "ordinary", "ordinary-null"])("advances a dispatched %s freeze through verified receipt recovery", async (format) => {
    const hash = "0x" + "ea".repeat(32);
    if (format === "P2MR") {
      await service.updateFreezeAttempt(transfer.id, "reserve", first, token);
      await service.updateFreezeAttempt(transfer.id, "dispatch", first, token);
    } else {
      await useOrdinaryDeposit(format === "ordinary-null");
      // Only attempts that were dispatched before the drain may still record a hash.
      await TransferModel.updateOne({ id: transfer.id }, { $set: { freezeAttemptId: first } });
      await service.updateFreezeAttempt(transfer.id, "record", first, token, hash);
    }
    const receipt = { transactionHash: hash } as
      Awaited<ReturnType<typeof eligibility.getVerifiedFreezeBurnReceipt>>;
    jest.spyOn(eligibility, "getVerifiedFreezeBurnReceipt").mockResolvedValue(receipt);
    const recovered = await service.recoverFreezeBurn(transfer.id, hash, token);
    expect(recovered.status).toBe("mint-sysx");
    expect(recovered).not.toHaveProperty("frameAuthorization");
    expect(await service.getAuthorizedTransfer(transfer.id, token)).toMatchObject({ status: "mint-sysx" });
    expect(recovered).not.toHaveProperty("freezeAttemptPending");
    expect(await service.getTransfer(transfer.id)).not.toHaveProperty("freezeAttemptId");
    await expect(service.updateFreezeAttempt(transfer.id, "reserve", second, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it("binds the reservation to the deposit format at authorization", async () => {
    const authorized = await service.getAuthorizedTransfer(transfer.id, token);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { paymentCommitment: null, utxoAddress: ordinaryAddress } });
    jest.spyOn(service, "getAuthorizedTransfer").mockResolvedValueOnce(authorized);
    await expect(service.updateFreezeAttempt(transfer.id, "reserve", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });

  it("refuses V1 and outbound transfers", async () => {
    await useOrdinaryDeposit(false);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { version: "v1" } });
    await expect(service.updateFreezeAttempt(transfer.id, "reserve", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
    await TransferModel.updateOne({ id: transfer.id }, { $set: { version: "v2", type: "sys-to-nevm", status: "burn-sys" } });
    await expect(service.updateFreezeAttempt(transfer.id, "reserve", first, token)).rejects.toBeInstanceOf(TransferWriteConflictError);
  });
});
