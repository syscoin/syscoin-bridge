import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from "@jest/globals";
import mongoose from "mongoose";
import { ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { utils } from "syscoinjs-lib";
import SponsorWalletTransactions from "models/sponsor-wallet-transactions";
import SponsorUtxoReservation from "models/sponsor-utxo-reservation";
import SponsorWalletService from "../sponsor-wallet";
import * as conflicts from "../sponsor-utxo-conflict";
import bridgeStatus from "./fixtures/blockbook-bridge-status.json";
import walletTemplate from "./fixtures/pali-p2mr-wallet-burn.json";
import payment from "./fixtures/pali-p2mr-sponsored-burn.json";

const mongoUrl = process.env.BRIDGE_TEST_MONGO_URL;
const suite = mongoUrl ? describe : describe.skip;
suite("durable sponsored UTXO submission", () => {
  const network = utils.syscoinNetworks.testnet;
  const transfer = { id: "fee-lifecycle", type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX,
    utxoAddress: payment.address, utxoXpub: payment.address, nevmAddress: "0x" + "11".repeat(20), amount: "0.1" } as ITransfer;
  let hash: string, raw: string, feeKey: string, feeAddress: string, feeParentHex: string;
  const originalNetwork = process.env.IS_TESTNET;
  beforeAll(async () => {
    process.env.IS_TESTNET = "true";
    await mongoose.connect(mongoUrl!, { dbName: "bridge_sponsor_test_" + randomUUID() });
    await Promise.all([SponsorWalletTransactions.init(), SponsorUtxoReservation.init()]);
    const psbt = utils.importPsbtFromJson({ psbt: payment.psbt, assets: "[]" }, network).psbt;
    const fee = utils.bitcoinjs.ECPair.fromPrivateKey(Buffer.alloc(32, 2), { network });
    feeAddress = utils.bitcoinjs.payments.p2wpkh({ pubkey: fee.publicKey, network }).address!;
    const tx = (await utils.signWithWIF(psbt, fee.toWIF(), network)).extractTransaction();
    const input = tx.ins.find((item: { witness: Uint8Array[] }) => item.witness.length === 2)!;
    feeKey = Buffer.from(input.hash).reverse().toString("hex") + ":" + input.index;
    const feeIndex = psbt.txInputs.findIndex((item: { hash: Uint8Array; index: number }) =>
      Buffer.from(item.hash).reverse().toString("hex") + ":" + item.index === feeKey);
    feeParentHex = utils.bitcoinjs.Transaction.fromBuffer(psbt.data.inputs[feeIndex].nonWitnessUtxo!).toHex();
    hash = tx.getId();
    raw = tx.toHex();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([SponsorWalletTransactions.deleteMany({}), SponsorUtxoReservation.deleteMany({})]);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    if (originalNetwork === undefined) delete process.env.IS_TESTNET; else process.env.IS_TESTNET = originalNetwork;
  });

  const setup = async (committed = false) => {
    const [txid, vout] = feeKey.split(":");
    const row = await SponsorWalletTransactions.create({
      transferId: transfer.id, action: "burn-sysx", status: "pending", walletId: feeAddress,
      ...(!committed && { reservationOwner: "owner", utxoReservationKey: feeKey, reservationPhase: "broadcasting" }),
      transaction: { hash, rawData: raw, p2mrPaymentSuite: "shrincs-sha256-v1", broadcastAttempted: !committed ? false : true, confirmedHash: "" },
    });
    await SponsorUtxoReservation.create({ transferId: transfer.id, reservationOwner: "owner", key: feeKey,
      txid, vout: Number(vout), broadcastHash: hash, status: committed ? "spent" : "broadcasting" });
    return row;
  };

  const backend = () => {
    let chain: "missing" | "mempool" | "mined" | "orphan" | "unavailable" = "missing";
    jest.spyOn(global, "fetch").mockImplementation(async request => {
      const url = String(request);
      if (new URL(url).pathname.endsWith("/api/v2/tx/" + feeKey.split(":")[0])) {
        return Response.json({ hex: feeParentHex });
      }
      if (new URL(url).pathname.endsWith("/api/v2/tx-specific/" + hash)) {
        if (chain === "unavailable") throw new Error("Core RPC unavailable");
        if (chain === "missing") return Response.json({ error: "Transaction '" + hash + "' not found" }, { status: 404 });
        return Response.json({ txid: hash, hex: raw, ...(chain !== "mempool" &&
          { blockhash: "77".repeat(32), confirmations: chain === "mined" ? 4 : 0 }) });
      }
      return Response.json({ ...bridgeStatus, backend: { ...bridgeStatus.backend, chain: "test", p2mr: { ...bridgeStatus.backend.p2mr,
        shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1",
        genesisHash: "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222" } } });
    });
    const send = jest.spyOn(utils, "sendRawTransaction").mockResolvedValue({ result: hash });
    return { send, set: (value: typeof chain) => { chain = value; } };
  };

  it("reopens only this transfer's durable pre-save wallet burn after service restart", async () => {
    const pending = { ...transfer, status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX, logs: [] };
    const txid = utils.importPsbtFromJson(walletTemplate, network).psbt.extractTransaction(true, true).getId();
    const lookup = jest.spyOn(global, "fetch").mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v2/") {
        return Response.json({ ...bridgeStatus, backend: { ...bridgeStatus.backend, chain: "test", p2mr: {
          ...bridgeStatus.backend.p2mr, shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1",
          genesisHash: "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222",
        } } });
      }
      const id = path.split("/").pop();
      return Response.json({ error: `Transaction '${id}' not found` }, { status: 404 });
    });
    const send = jest.spyOn(utils, "sendRawTransaction").mockRejectedValue(new Error("Unexpected broadcast"));
    const record = { transferId: pending.id, action: "burn-sysx", status: "user-funded",
      walletBurnVersion: 1, walletBurnPsbt: JSON.stringify(walletTemplate) } as const;
    await SponsorWalletTransactions.create(record);
    await expect(new SponsorWalletService().reconcileSubmittedUtxo({ ...pending, id: "other-id" }, txid))
      .rejects.toThrow("No saved wallet burn");
    await expect(new SponsorWalletService().reconcileSubmittedUtxo(pending, "af".repeat(32)))
      .rejects.toThrow("does not match");
    expect(lookup).not.toHaveBeenCalled();
    await expect(new SponsorWalletService().reconcileSubmittedUtxo(pending, txid)).resolves.toMatchObject({
      walletFunded: true, txid, psbt: walletTemplate,
    });
    expect(send).not.toHaveBeenCalled();
    expect(await SponsorWalletTransactions.findOne({ transferId: pending.id }).lean()).toMatchObject(record);
    expect(await SponsorWalletTransactions.countDocuments()).toBe(1);
  });

  it("retains the fee across acknowledgement, eviction, confirmation, and rollback", async () => {
    const chain = backend();
    const initial = await setup();
    await (new SponsorWalletService() as any).finishUtxoSponsorBroadcast(initial, transfer);
    const reconcile = () => new SponsorWalletService().reconcileSubmittedUtxo(transfer, hash);
    const assertPhase = async (status: string, feeStatus: string) => {
      expect(await SponsorWalletTransactions.findById(initial._id)).toMatchObject({
        status, reservationPhase: "submitted", reservationOwner: "owner", utxoReservationKey: feeKey,
        transaction: { hash, rawData: raw, broadcastAttempted: true },
      });
      expect(await SponsorUtxoReservation.findOne({ key: feeKey })).toMatchObject({ broadcastHash: hash, status: feeStatus });
    };
    await assertPhase("pending", "broadcasting");
    chain.set("mempool");
    await expect(reconcile()).resolves.toMatchObject({ txid: hash, status: "pending" });
    expect(chain.send).toHaveBeenCalledTimes(1);
    chain.set("missing");
    await expect(reconcile()).resolves.toMatchObject({ txid: hash, status: "pending" });
    chain.set("mined");
    await expect(reconcile()).resolves.toMatchObject({ txid: hash, status: "success" });
    await assertPhase("success", "spent");
    chain.set("orphan");
    await expect(reconcile()).resolves.toMatchObject({ txid: hash, status: "pending" });
    await assertPhase("pending", "broadcasting");
    expect(chain.send.mock.calls.map(call => call[1])).toEqual([raw, raw, raw]);
    expect(await SponsorWalletTransactions.countDocuments()).toBe(1);
    expect(await SponsorUtxoReservation.countDocuments()).toBe(1);
  });

  it.each([false, true])("reconciles the exact fee outpoint after a proven conflict (fee consumed=%s)", async sponsorOutputSpent => {
    const chain = backend();
    const initial = await setup();
    const service = new SponsorWalletService();
    await (service as any).finishUtxoSponsorBroadcast(initial, transfer);
    chain.send.mockRejectedValue(new Error("input already spent"));
    jest.spyOn(conflicts, "getConfirmedUtxoBroadcastConflict").mockResolvedValue({
      sponsorOutputSpent, spenderTxid: "66".repeat(32),
    });
    await expect(service.reconcileSubmittedUtxo(transfer, hash)).resolves.toMatchObject({ terminalConflict: true });
    expect(await SponsorWalletTransactions.findById(initial._id)).toMatchObject({
      status: "failed", utxoBroadcastConflict: { sponsoredTxid: hash, sponsorOutputSpent },
    });
    const fee = await SponsorUtxoReservation.findOne({ key: feeKey });
    if (sponsorOutputSpent) expect(fee).toMatchObject({ status: "spent" });
    else expect(fee).toBeNull();
    await expect(new SponsorWalletService().reconcileSubmittedUtxo(transfer, hash)).resolves.toMatchObject({ terminalConflict: true });
    expect(chain.send.mock.calls.map(call => call[1])).toEqual([raw, raw]);
  });

  it("finds a previous acknowledgement from its outpoint while another request is selecting fees", async () => {
    const old = await setup(true);
    const service = new SponsorWalletService() as any;
    const restored = await service.findHeldUtxoBroadcast([feeKey]);
    expect(restored._id.toString()).toBe(old._id.toString());
    expect(restored).toMatchObject({ reservationPhase: "submitted", utxoReservationKey: feeKey, transaction: { hash } });
    expect(await service.findHeldUtxoBroadcast(["aa".repeat(32) + ":0"])).toBeNull();
  });

  it("locates a deduplicated mint by the recorded freeze and UTXO transaction", async () => {
    const row = await setup();
    const source = "0x" + "a1".repeat(32);
    await SponsorWalletTransactions.updateOne({ _id: row._id }, { $set: { action: "mint-sysx", sourceTxHash: source } });
    const alias = { ...transfer, id: "alias-transfer", type: "nevm-to-sys",
      logs: [{ status: "confirm-freeze-burn-sys", payload: { data: { transactionHash: source } } },
        { status: "mint-sysx", payload: { data: { tx: hash } } }] } as ITransfer;
    const service = new SponsorWalletService() as any;
    const recover = jest.spyOn(service, "recoverUtxoSponsorBroadcast").mockResolvedValue(false);
    await expect(service.reconcileSubmittedUtxo(alias, hash)).resolves.toMatchObject({ sponsored: true, txid: hash });
    alias.logs[0].payload.data.transactionHash = "0x" + "a2".repeat(32);
    await expect(service.reconcileSubmittedUtxo(alias, hash)).resolves.toMatchObject({ sponsored: false });
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it("restores an older acknowledgement only from its exact fee journal, and holds it on ambiguous reads", async () => {
    const chain = backend();
    const old = await setup(true);
    const reconcile = () => new SponsorWalletService().reconcileSubmittedUtxo(transfer, hash);
    chain.set("unavailable");
    await expect(reconcile()).rejects.toThrow("chain status");
    expect(await SponsorWalletTransactions.findById(old._id)).not.toHaveProperty("utxoReservationKey", feeKey);
    chain.set("missing");
    await expect(reconcile()).resolves.toMatchObject({ txid: hash, status: "pending" });
    expect(await SponsorWalletTransactions.findById(old._id)).toMatchObject({
      status: "pending", reservationPhase: "submitted", utxoReservationKey: feeKey, reservationOwner: "owner",
    });
    await SponsorWalletTransactions.updateOne({ _id: old._id }, { $set: { utxoReservationKey: "ff".repeat(32) + ":99" } });
    await expect(reconcile()).rejects.toThrow("fee input");
    expect(chain.send.mock.calls.map(call => call[1])).toEqual([raw]);
    expect(await SponsorUtxoReservation.countDocuments()).toBe(1);
  });
});
