import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import SponsorWalletService from "api/services/sponsor-wallet";
import { TransferService, TransferWriteUnauthorizedError } from "api/services/transfer";
import bridgeStatus from "api/services/__tests__/fixtures/blockbook-bridge-status.json";
import paymentFixture from "api/services/__tests__/fixtures/pali-p2mr-sponsored-burn.json";
import SponsorWalletTransactions from "models/sponsor-wallet-transactions";
import SponsorUtxoReservation from "models/sponsor-utxo-reservation";
import type { NextApiRequest, NextApiResponse } from "next";
import handler from "pages/api/transfer/[id]/sponsored-utxo";
import { utils as syscoinUtils } from "syscoinjs-lib";

jest.mock("lib/mongodb", () => ({ __esModule: true, default: jest.fn() }));

const testnetGenesis = "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222";
const status = (active: boolean) => Response.json({
  ...bridgeStatus,
  backend: { ...bridgeStatus.backend, chain: "test", p2mr: { ...bridgeStatus.backend.p2mr,
    genesisHash: testnetGenesis, bridgeRequiresP2MR: active, shrincsPaymentActive: active,
    ...(active ? { paymentSignatureSuite: "shrincs-sha256-v1" } : {}) } },
});
const outbound: ITransfer = {
  id: "test-burn", type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
  utxoAddress: paymentFixture.address, utxoXpub: paymentFixture.address,
  nevmAddress: "0x" + "11".repeat(20), amount: "0.1", logs: [], createdAt: 1,
  version: "v2", agreedToTerms: true, utxoAssetType: "sysx",
};
const legacy = { ...outbound, utxoAddress: "tsys1qlegacy", utxoXpub: "tpub-legacy" };
const signed = { psbt: paymentFixture.psbt, assets: "[]" };
const paymentPsbt = syscoinUtils.importPsbtFromJson(signed, syscoinUtils.syscoinNetworks.testnet).psbt;
const paymentFeeIndex = paymentPsbt.data.inputs.findIndex((input: any) => !input.finalScriptWitness);
const paymentFeeInput = paymentPsbt.txInputs[paymentFeeIndex];
const paymentFeeTxid = Buffer.from(paymentFeeInput.hash).reverse().toString("hex");
const paymentFeeKey = `${paymentFeeTxid}:${paymentFeeInput.index}`;
const paymentFeeParent = syscoinUtils.bitcoinjs.Transaction.fromBuffer(
  paymentPsbt.data.inputs[paymentFeeIndex].nonWitnessUtxo
);
const paymentSponsorAddress = syscoinUtils.bitcoinjs.address.fromOutputScript(
  paymentFeeParent.outs[paymentFeeInput.index].script, syscoinUtils.syscoinNetworks.testnet
);
const statusWithParent = (active: boolean) => async (request: RequestInfo | URL) =>
  String(request).includes(`/api/v2/tx/${paymentFeeTxid}`)
    ? Response.json({ hex: paymentFeeParent.toHex() })
    : status(active);
const knownHash = "aa".repeat(32);
const methods = SponsorWalletService.prototype as any;
const call = async (action: "recover-mint" | "prepare-burn" | "submit-burn" | "recover-burn" | "user-fund-burn" | "prepare-wallet-burn" | "reconcile-submission", txid?: string) => {
  const res = { status: jest.fn(), json: jest.fn(), setHeader: jest.fn() };
  res.status.mockReturnValue(res);
  await handler({
    method: "POST", query: { id: outbound.id }, headers: { authorization: "Bearer test-capability" },
    body: { action, txid, transaction: signed, bridgeRequiresP2MR: false },
  } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return res;
};

describe("outbound bridge fee sponsorship at activation", () => {
  beforeEach(() => {
    process.env.IS_TESTNET = "true";
    process.env.FOUNDATION_FUNDED = "true";
    jest.spyOn(global, "fetch").mockImplementation(statusWithParent(true));
    jest.spyOn(TransferService.prototype, "getAuthorizedTransfer").mockResolvedValue(outbound);
    jest.spyOn(SponsorWalletTransactions, "findOne").mockResolvedValue(null);
    jest.spyOn(methods, "getUtxoSponsorConfig").mockImplementation(() => {
      throw new Error("Unexpected legacy sponsor configuration lookup");
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.IS_TESTNET;
    delete process.env.FOUNDATION_FUNDED;
  });

  it("looks up an already-paid mint with sponsorship offline and new legacy mints closed", async () => {
    process.env.FOUNDATION_FUNDED = "false";
    const historical = { ...legacy, type: "nevm-to-sys", status: "mint-sysx" } as ITransfer;
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(historical);
    const checked = jest.spyOn(SponsorWalletService.prototype, "getConfirmedMint").mockResolvedValue(knownHash);
    const create = jest.spyOn(SponsorWalletService.prototype, "sponsorUtxoMint");
    const res = await call("recover-mint");
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ txid: knownHash }));
    expect(checked).toHaveBeenCalledWith(historical, undefined);
    expect(create).not.toHaveBeenCalled();
    expect(methods.getUtxoSponsorConfig).not.toHaveBeenCalled();
  });

  it("reuses a saved SHA preparation only while the selected suite remains unchanged", async () => {
    jest.mocked(fetch).mockImplementation(statusWithParent(true));
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue({
      reservationOwner: "owner", reservationExpiresAt: new Date(Date.now() + 60_000),
      reservationPhase: "reserved", utxoReservationKey: paymentFeeKey,
      transaction: { rawData: JSON.stringify(signed), p2mrPaymentSuite: "shrincs-sha256-v1" },
    });
    jest.spyOn(methods, "getUtxoSponsorConfig").mockReturnValue({ sponsorAddress: paymentSponsorAddress });
    const res = await call("prepare-burn");
    expect(res.json).toHaveBeenCalledWith({ sponsored: true, status: "signature-required", psbt: signed });
    jest.mocked(fetch).mockImplementation(async () => status(false));
    expect((await call("prepare-burn")).status).toHaveBeenCalledWith(503);
  });

  it("keeps a concurrent sponsor signature in progress until its outcome is known", async () => {
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue({
      reservationOwner: "owner", reservationExpiresAt: new Date(Date.now() + 60_000),
      reservationPhase: "signing", transaction: { rawData: JSON.stringify(signed) },
    });
    expect((await call("prepare-burn")).status).toHaveBeenCalledWith(409);
    expect(methods.getUtxoSponsorConfig).not.toHaveBeenCalled();
  });

  it.each([false, true])("co-signs the Pali payment burn only with the active SHA profile (PQ active=%s)", async active => {
    jest.mocked(fetch).mockImplementation(statusWithParent(active));
    const network = syscoinUtils.syscoinNetworks.testnet;
    const { bitcoinjs } = syscoinUtils;
    const sponsor = bitcoinjs.ECPair.fromPrivateKey(Buffer.alloc(32, 2), { network });
    const sponsorAddress = bitcoinjs.payments.p2wpkh({ pubkey: sponsor.publicKey, network }).address;
    jest.spyOn(methods, "getUtxoSponsorConfig").mockReturnValue({ sponsorAddress, sponsorWif: sponsor.toWIF() });
    const psbt = syscoinUtils.importPsbtFromJson(signed, network).psbt;
    const user = psbt.data.inputs.findIndex((input: any) => input.finalScriptWitness);
    delete psbt.data.inputs[user].finalScriptWitness;
    const fee = psbt.txInputs[1 - user];
    const key = Buffer.from(fee.hash).reverse().toString("hex") + ":" + fee.index;
    const row = { _id: "row", reservationOwner: "owner", reservationPhase: "reserved", walletId: sponsorAddress,
      reservationExpiresAt: new Date(Date.now() + 60000), utxoReservationKey: key,
      transaction: { rawData: JSON.stringify({ ...signed, psbt: psbt.toBase64() }), p2mrPaymentSuite: "shrincs-sha256-v1" } };
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue(row);
    jest.spyOn(SponsorWalletTransactions, "updateMany").mockResolvedValue({} as any);
    jest.spyOn(methods, "claimSponsoredBurnSubmission").mockResolvedValue(row);
    jest.spyOn(methods, "reserveSponsorUtxo").mockResolvedValue({ key });
    jest.spyOn(methods, "beginUtxoSponsorBroadcast").mockImplementation(async (_row, raw: any) => ({
      ...row, action: "burn-sysx", transaction: { rawData: raw.rawTransaction, hash: raw.txid, broadcastAttempted: false, p2mrPaymentSuite: "shrincs-sha256-v1" },
    }));
    jest.spyOn(SponsorWalletTransactions, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    jest.spyOn(methods, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
    jest.spyOn(methods, "markSponsorUtxoSpent").mockResolvedValue(undefined);
    jest.spyOn(methods, "recordUtxoSponsorSubmission").mockResolvedValue(undefined);
    const broadcast = jest.spyOn(syscoinUtils, "sendRawTransaction").mockImplementation(async (_url, hex) => {
      const tx = bitcoinjs.Transaction.fromHex(hex);
      expect(tx.version).toBe(141);
      expect(tx.ins[user].witness.map((item: Uint8Array) => item.length)).toEqual([5777, 48, 68, 33]);
      expect(tx.ins[1 - user].witness).toHaveLength(2);
      return { result: tx.getId() };
    });
    const res = await call("submit-burn");
    if (!active) {
      expect(res.status).toHaveBeenCalledWith(503);
      expect(broadcast).not.toHaveBeenCalled();
    } else {
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ sponsored: true, status: "pending", txid: expect.stringMatching(/^[a-f0-9]{64}$/) }));
      expect(broadcast).toHaveBeenCalledTimes(1);
    }
  });

  it("recovers the original confirmed burn after a lost browser response even with new funding disabled", async () => {
    process.env.FOUNDATION_FUNDED = "false";
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(legacy);
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue({ transaction: { hash: knownHash } });
    const chain = jest.spyOn(methods, "liveSponsorTransaction")
      .mockResolvedValueOnce({ txid: knownHash, confirmations: 0 } as any)
      .mockResolvedValueOnce({ txid: knownHash, confirmations: 5 } as any);
    expect((await call("recover-burn")).json).toHaveBeenCalledWith(expect.objectContaining({ sponsored: false }));
    const recovered = await call("recover-burn");
    expect(recovered.json).toHaveBeenCalledWith({ sponsored: true, status: "success", txid: knownHash });
    expect(chain).toHaveBeenCalledWith(knownHash);
    expect(methods.getUtxoSponsorConfig).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["recover-burn", "user-fund-burn", "prepare-wallet-burn", "prepare-burn", "submit-burn"] as const)(
    "requires the transfer capability before recovering or authorizing wallet funding (%s)", async action => {
      process.env.FOUNDATION_FUNDED = "false";
      jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockRejectedValue(new TransferWriteUnauthorizedError());
      expect((await call(action)).status).toHaveBeenCalledWith(401);
      expect(SponsorWalletTransactions.findOne).not.toHaveBeenCalled();
    }
  );

  it("allows exact recorded submission reconciliation on the confirmation screen with funding disabled", async () => {
    process.env.FOUNDATION_FUNDED = "false";
    const transfer = { ...outbound, status: SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX,
      logs: [{ status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX, date: 1, payload: { message: "Burn SYSX", data: { tx: knownHash } } }] };
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(transfer);
    const recover = jest.spyOn(methods, "reconcileSubmittedUtxo").mockResolvedValue({
      sponsored: true, txid: knownHash, status: "pending",
    });
    expect((await call("reconcile-submission", knownHash)).json).toHaveBeenCalledWith({
      sponsored: true, txid: knownHash, status: "pending",
    });
    expect((await call("reconcile-submission", "bb".repeat(32))).status).toHaveBeenCalledWith(400);
    expect(recover).toHaveBeenCalledTimes(1);
    expect(methods.getUtxoSponsorConfig).not.toHaveBeenCalled();
  });

  it("rejects a post-fork legacy deposit and treats unverifiable rules as an outage", async () => {
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(legacy);
    expect((await call("prepare-burn")).status).toHaveBeenCalledWith(422);
    jest.mocked(fetch).mockResolvedValue(Response.json({ backend: { blocks: 100 } }));
    const unavailable = await call("submit-burn");
    expect(unavailable.status).toHaveBeenCalledWith(503);
    expect(unavailable.json).not.toHaveBeenCalledWith(expect.objectContaining({ sponsored: false }));
    expect(methods.getUtxoSponsorConfig).not.toHaveBeenCalled();
  });

  it("discards a mismatched unsigned preparation when the suite changes while gathering inputs", async () => {
    const psbt = syscoinUtils.importPsbtFromJson(signed, syscoinUtils.syscoinNetworks.testnet).psbt;
    const placeholder = { reservationOwner: "owner", transaction: {} };
    jest.mocked(fetch).mockResolvedValueOnce(status(true)).mockResolvedValueOnce(status(false));
    jest.spyOn(methods, "getUtxoSponsorConfig").mockReturnValue({ sponsorAddress: paymentSponsorAddress, sponsorWif: "unused" });
    jest.spyOn(methods, "getEligibleBurnInputs").mockResolvedValue([]);
    jest.spyOn(methods, "claimUtxoSponsorPlaceholder").mockResolvedValue(placeholder);
    jest.spyOn(methods, "selectPreparedSponsorUtxo").mockResolvedValue({
      txid: paymentFeeTxid, vout: paymentFeeInput.index,
      value: paymentFeeParent.outs[paymentFeeInput.index].value.toString(),
    });
    jest.spyOn(methods, "buildSponsoredBurn").mockResolvedValue({ psbt, assets: new Map() });
    const store = jest.spyOn(methods, "storePreparedUtxoBurn").mockResolvedValue(undefined);
    const release = jest.spyOn(methods, "failSponsorReservation").mockResolvedValue(undefined);
    const res = await call("prepare-burn");
    expect(res.status).toHaveBeenCalledWith(503);
    expect(store).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each(["signing", "broadcast"])("releases the fee input if the fork activates at %s", async (boundary) => {
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(legacy);
    // This phase-order fixture injects a legacy transfer around the shared PSBT
    // fixture. Signature validity is exercised independently by the signature tests.
    jest.spyOn(methods, "validatePreparedUserSignatures").mockReturnValue(undefined);
    const psbt = syscoinUtils.importPsbtFromJson(signed, syscoinUtils.syscoinNetworks.testnet).psbt;
    const user = psbt.data.inputs.findIndex((input: any) => input.finalScriptWitness);
    delete psbt.data.inputs[user].finalScriptWitness;
    const fee = psbt.txInputs[1 - user];
    const key = `${Buffer.from(fee.hash).reverse().toString("hex")}:${fee.index}`;
    const row = { _id: "row", reservationOwner: "owner", reservationPhase: "reserved",
      reservationExpiresAt: new Date(Date.now() + 60_000), utxoReservationKey: key,
      transaction: { rawData: JSON.stringify({ ...signed, psbt: psbt.toBase64() }) } };
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue(row);
    jest.spyOn(SponsorWalletTransactions, "updateMany").mockResolvedValue({} as any);
    const persist = jest.spyOn(SponsorWalletTransactions, "findOneAndUpdate").mockImplementation((async (_filter: any, update: any) => ({
      ...row, ...update.$set, transferId: outbound.id, action: "burn-sysx",
    })) as any);
    jest.spyOn(SponsorWalletTransactions, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    jest.spyOn(methods, "getUtxoSponsorConfig").mockReturnValue({ sponsorAddress: paymentSponsorAddress, sponsorWif: "unused" });
    jest.spyOn(methods, "claimSponsoredBurnSubmission").mockResolvedValue(row);
    let fullFork = false;
    jest.mocked(fetch).mockImplementation(async () => status(fullFork));
    const reserve = jest.spyOn(methods, "reserveSponsorUtxo").mockImplementation(async () => {
      fullFork = boundary === "signing";
      return { key, utxo: {} };
    });
    const sign = jest.spyOn(methods, "signPreparedUtxo").mockImplementation(async () => {
      fullFork = true;
      // The relay gate checks the serialized burn even in this phase-order fixture.
      return { txid: knownHash, rawTransaction: Buffer.from(
        paymentPsbt.data.globalMap.unsignedTx.toBuffer()).toString("hex") };
    });
    jest.spyOn(methods, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
    const releaseSigned = jest.spyOn(SponsorUtxoReservation, "deleteOne").mockResolvedValue({ acknowledged: true, deletedCount: 1 });
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction");
    const fail = jest.spyOn(methods, "failSponsorReservation").mockResolvedValue(undefined);
    const release = jest.spyOn(methods, "releaseSponsorUtxoReservation").mockResolvedValue(undefined);
    const res = await call("submit-burn");
    expect(res.status).toHaveBeenCalledWith(422);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("native P2MR") }));
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    if (boundary === "signing") {
      expect(sign).not.toHaveBeenCalled();
      expect(fail).toHaveBeenCalledWith(row);
      expect(release).toHaveBeenCalledWith(key, row);
    } else {
      expect(sign).toHaveBeenCalledTimes(1);
      expect(persist).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        $set: expect.objectContaining({ transaction: expect.objectContaining({ hash: knownHash, broadcastAttempted: false }) }),
      }), { new: true, writeConcern: { w: "majority", j: true } });
      expect(releaseSigned).toHaveBeenCalledWith(expect.objectContaining({ key, transferId: outbound.id }));
    }
  });

  it.each([0, 5])("reconciles the durable pre-fork burn with %i confirmations without sending it again", async (confirmations) => {
    // The legacy Mongo schema defaults its independent EVM attempt counter to zero.
    const row = { broadcastAttempts: 0, reservationPhase: "broadcasting", utxoReservationKey: "fee:0", status: "pending",
      transaction: { rawData: "saved", hash: knownHash } };
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue(row);
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(legacy);
    jest.spyOn(methods, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
    const commit = jest.spyOn(methods, "recordUtxoSponsorSubmission").mockResolvedValue(undefined);
    const spent = jest.spyOn(methods, "markSponsorUtxoSpent").mockResolvedValue(undefined);
    jest.spyOn(methods, "reconcileConflictedUtxoBroadcast").mockResolvedValue(false);
    jest.spyOn(methods, "liveSponsorTransaction").mockResolvedValue({ txid: knownHash, confirmations });
    jest.spyOn(SponsorWalletTransactions, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    const broadcast = jest.spyOn(syscoinUtils, "sendRawTransaction");
    const res = await call("prepare-burn");
    expect(broadcast).not.toHaveBeenCalled();
    if (confirmations > 0) {
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ sponsored: true, txid: knownHash }));
      expect(spent).toHaveBeenCalledWith(row);
      expect(commit).toHaveBeenCalledWith(row, knownHash);
    } else {
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({ message: expect.stringContaining(knownHash) });
      expect(spent).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
    }
  });

  const pendingBurn = () => ({
    _id: "row", transferId: outbound.id, action: "burn-sysx", status: "pending",
    reservationOwner: "owner", reservationPhase: "broadcasting", utxoReservationKey: "fee:0",
    transaction: { rawData: "saved", hash: knownHash, broadcastAttempted: false },
  });

  const savedPaymentBurn = async () => {
    const network = syscoinUtils.syscoinNetworks.testnet;
    const feeKey = syscoinUtils.bitcoinjs.ECPair.fromPrivateKey(Buffer.alloc(32, 2), { network });
    const psbt = syscoinUtils.importPsbtFromJson(signed, network).psbt;
    const tx = (await syscoinUtils.signWithWIF(psbt, feeKey.toWIF(), network)).extractTransaction();
    const fee = tx.ins.find((input: { witness: Uint8Array[] }) => input.witness.length === 2)!;
    return { ...pendingBurn(), walletId: paymentSponsorAddress,
      utxoReservationKey: Buffer.from(fee.hash).reverse().toString("hex") + ":" + fee.index,
      transaction: { rawData: tx.toHex(), hash: tx.getId(), broadcastAttempted: true, p2mrPaymentSuite: "shrincs-sha256-v1" as const } };
  };

  it.each(["user-fund-burn", "prepare-wallet-burn", "prepare-burn", "submit-burn"] as const)(
    "recovers the original signed P2MR burn with funding disabled for %s", async action => {
      process.env.FOUNDATION_FUNDED = "false";
      jest.mocked(fetch).mockImplementation(statusWithParent(true));
      const row = await savedPaymentBurn();
      jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue(row);
      jest.spyOn(methods, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
      jest.spyOn(methods, "markSponsorUtxoSpent").mockResolvedValue(undefined);
      jest.spyOn(methods, "recordUtxoSponsorSubmission").mockResolvedValue(undefined);
      jest.spyOn(SponsorWalletTransactions, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
      const send = jest.spyOn(syscoinUtils, "sendRawTransaction").mockResolvedValue({ result: row.transaction.hash });
      const res = await call(action);
      expect(res.json).toHaveBeenCalledWith({ sponsored: true, status: "pending", txid: row.transaction.hash });
      expect(send).toHaveBeenCalledWith(expect.any(String), row.transaction.rawData);
      expect(methods.getUtxoSponsorConfig).not.toHaveBeenCalled();
    }
  );

  it("withholds wallet funding when the original send and its chain lookup are inconclusive", async () => {
    process.env.FOUNDATION_FUNDED = "false";
    jest.mocked(fetch).mockImplementation(statusWithParent(true));
    const row = await savedPaymentBurn();
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue(row);
    jest.spyOn(methods, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
    jest.spyOn(methods, "reconcileConflictedUtxoBroadcast").mockResolvedValue(false);
    const fence = jest.spyOn(SponsorWalletTransactions, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    jest.spyOn(syscoinUtils, "sendRawTransaction").mockRejectedValue(new Error("backend timed out"));
    const res = await call("user-fund-burn");
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ message: expect.stringContaining(row.transaction.hash) });
    expect(fence).toHaveBeenCalledTimes(1);
    expect(fence.mock.calls[0][1]).toEqual({ $set: { "transaction.broadcastAttempted": true } });
  });

  it("does not broadcast or replace a saved burn whose bytes disagree with its hash", async () => {
    const row = await savedPaymentBurn();
    row.transaction.hash = knownHash;
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue(row);
    const change = jest.spyOn(SponsorWalletTransactions, "updateOne");
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction");
    expect((await call("user-fund-burn")).status).toHaveBeenCalledWith(503);
    expect(change).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("fences a fresh outbound burn to wallet funding and keeps that choice after re-enabling sponsorship", async () => {
    process.env.FOUNDATION_FUNDED = "false";
    const insert = jest.spyOn(SponsorWalletTransactions, "create").mockResolvedValue({} as never);
    jest.spyOn(methods, "prepareWalletBurn").mockResolvedValue({ sponsored: false, userFundingAuthorized: true, psbt: signed });
    const funded = await call("prepare-wallet-burn");
    expect(insert).toHaveBeenCalledWith({ transferId: outbound.id, action: "burn-sysx", status: "user-funded", walletBurnVersion: 1 });
    expect(funded.json).toHaveBeenCalledWith(expect.objectContaining({ sponsored: false, userFundingAuthorized: true }));
    process.env.FOUNDATION_FUNDED = "true";
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue({ status: "user-funded", transaction: {} });
    for (const action of ["prepare-burn", "submit-burn"] as const) {
      expect((await call(action)).json).toHaveBeenCalledWith(expect.objectContaining({ sponsored: false }));
    }
    expect(methods.getUtxoSponsorConfig).not.toHaveBeenCalled();
  });

  it("holds old clients and wallet-funded rows without a durable transaction for recovery", async () => {
    process.env.FOUNDATION_FUNDED = "false";
    expect((await call("user-fund-burn")).json).toHaveBeenCalledWith(expect.objectContaining({ sponsored: false }));
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue({ status: "user-funded", transaction: {} });
    expect((await call("prepare-wallet-burn")).status).toHaveBeenCalledWith(503);
  });

  it("withholds wallet funding when a sponsor worker wins the reservation or submission race", async () => {
    jest.spyOn(SponsorWalletTransactions, "create").mockRejectedValue({ code: 11000 });
    expect((await call("prepare-wallet-burn")).status).toHaveBeenCalledWith(409);
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue({
      _id: "row", status: "pending", reservationPhase: "reserved", transaction: { rawData: JSON.stringify(signed) },
    });
    const change = jest.spyOn(SponsorWalletTransactions, "updateOne").mockResolvedValue({ matchedCount: 0 } as any);
    expect((await call("prepare-wallet-burn")).status).toHaveBeenCalledWith(409);
    expect(change.mock.calls[0][0]).toEqual(expect.objectContaining({
      "transaction.hash": { $exists: false }, "transaction.broadcastAttempted": { $exists: false },
      $or: expect.arrayContaining([{ status: "pending", reservationPhase: "reserved" }]),
    }));
    expect(change.mock.calls[0][1]).toEqual({
      $set: { status: "user-funded", walletBurnVersion: 1 }, $unset: { reservationOwner: "", reservationExpiresAt: "", reservationPhase: "" },
    });
  });

  it("stops a saved legacy mint when the cutoff arrives before sponsor broadcast", async () => {
    const mint = { ...legacy, type: "nevm-to-sys", status: "mint-sysx" };
    const row = { ...pendingBurn(), action: "mint-sysx" };
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction");
    await expect(methods.broadcastPreparedUtxo(row, mint)).rejects.toMatchObject({ statusCode: 422 });
    expect(send).not.toHaveBeenCalled();
  });

  it("cancels a never-sent signed burn if the fork activates at broadcast and resumes interrupted cleanup", async () => {
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(legacy);
    const row = pendingBurn();
    jest.mocked(SponsorWalletTransactions.findOne).mockImplementation((async () => ({ ...row })) as any);
    jest.spyOn(methods, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
    jest.spyOn(methods, "reconcileConflictedUtxoBroadcast").mockResolvedValue(false);
    const updates = jest.spyOn(SponsorWalletTransactions, "updateOne").mockImplementation((async (filter: any, update: any) => {
      expect(filter).toEqual(expect.objectContaining({
        _id: row._id, reservationOwner: "owner", "transaction.hash": knownHash, "transaction.broadcastAttempted": false,
      }));
      if (update.$set.status) row.status = update.$set.status;
      return { matchedCount: 1 };
    }) as any);
    const release = jest.spyOn(SponsorUtxoReservation, "deleteOne")
      .mockRejectedValueOnce(new Error("interrupted lease cleanup")).mockResolvedValue({ acknowledged: true, deletedCount: 1 });
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction");
    const first = await call("prepare-burn");
    expect(first.status).toHaveBeenCalledWith(400);
    expect(row.status).toBe("failed");
    expect(updates).toHaveBeenCalledTimes(1);
    const retry = await call("prepare-burn");
    expect(retry.json).toHaveBeenCalledWith(expect.objectContaining({ sponsored: false }));
    expect(release).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({
      key: "fee:0", transferId: outbound.id, reservationOwner: { $in: [null, "owner"] },
    }));
    expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({ status: "failed" }), expect.objectContaining({
      $set: { transaction: {} }, $unset: expect.objectContaining({ utxoReservationKey: "", sourceTxHash: "" }),
    }));
    expect(send).not.toHaveBeenCalled();
  });

  it("retains the signed legacy burn if another worker already fenced its send", async () => {
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(legacy);
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue(pendingBurn());
    jest.spyOn(methods, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
    jest.spyOn(methods, "reconcileConflictedUtxoBroadcast").mockResolvedValue(false);
    jest.spyOn(SponsorWalletTransactions, "updateOne").mockResolvedValue({ matchedCount: 0 } as any);
    const release = jest.spyOn(SponsorUtxoReservation, "deleteOne");
    jest.spyOn(syscoinUtils, "fetchBackendRawTx").mockResolvedValue(undefined as any);
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction");
    expect((await call("prepare-burn")).status).toHaveBeenCalledWith(503);
    expect(release).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("writes the durable send fence before broadcasting an eligible SHA payment burn", async () => {
    const saved = await savedPaymentBurn();
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue(saved);
    jest.mocked(fetch).mockImplementation(statusWithParent(true));
    jest.spyOn(methods, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
    jest.spyOn(methods, "recordUtxoSponsorSubmission").mockResolvedValue(undefined);
    jest.spyOn(methods, "markSponsorUtxoSpent").mockResolvedValue(undefined);
    const fence = jest.spyOn(SponsorWalletTransactions, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction").mockImplementation(async () => {
      expect(fence).toHaveBeenCalledWith(expect.objectContaining({
        reservationPhase: { $in: ["broadcasting", "submitted"] }, reservationOwner: "owner", "transaction.hash": saved.transaction.hash,
      }), { $set: { "transaction.broadcastAttempted": true } }, { writeConcern: { w: "majority", j: true } });
      return { result: saved.transaction.hash };
    });
    const res = await call("submit-burn");
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ sponsored: true, txid: saved.transaction.hash }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("continues an incoming SYSX-to-SYS claim with the configured WIF sponsor", async () => {
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue({ ...legacy, type: "nevm-to-sys" });
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValue({
      reservationOwner: "owner", reservationExpiresAt: new Date(Date.now() + 60_000),
      utxoReservationKey: paymentFeeKey,
      transaction: { rawData: JSON.stringify(signed) },
    });
    jest.spyOn(methods, "getUtxoSponsorConfig").mockReturnValue({ sponsorAddress: paymentSponsorAddress, sponsorWif: "unused" });
    const res = await call("prepare-burn");
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ sponsored: true, status: "signature-required" }));
    expect(fetch).not.toHaveBeenCalled();
  });
});
