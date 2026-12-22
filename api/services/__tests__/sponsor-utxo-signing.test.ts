import * as secp256k1 from "@bitcoinerlab/secp256k1";
import { afterEach, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { ECPairFactory } from "ecpair";
import { syscoin, utils as syscoinUtils } from "syscoinjs-lib";
import SponsorWalletService, { SponsorNonceRecoveryError, SponsorUnavailableError } from "../sponsor-wallet";
import { createShrincsPaymentInputVerifier } from "../p2mr-payment-signature";
import SponsorUtxoReservation from "models/sponsor-utxo-reservation";
import SponsorWalletTransactions from "models/sponsor-wallet-transactions";
import { exportPsbtWithPrevouts } from "utils/psbt-prevouts";
import { MAX_PREVOUT_RESPONSE_BYTES } from "utils/prevout-response";
import paymentFixture from "./fixtures/pali-p2mr-sponsored-burn.json";
import walletBurn from "./fixtures/pali-p2mr-wallet-burn.json";

const ECPair = ECPairFactory(secp256k1);
const network = syscoinUtils.syscoinNetworks.testnet;
const shaPayment = { suite: "shrincs-sha256-v1", isTestnet: true };

const makePartiallySignedPsbt = () => {
  const user = ECPair.fromPrivateKey(Uint8Array.from(Buffer.alloc(32, 1)), {
    network,
  });
  const sponsor = ECPair.fromPrivateKey(Uint8Array.from(Buffer.alloc(32, 2)), {
    network,
  });
  const userScript = syscoinUtils.bitcoinjs.payments.p2wpkh({
    pubkey: user.publicKey,
    network,
  }).output!;
  const sponsorScript = syscoinUtils.bitcoinjs.payments.p2wpkh({
    pubkey: sponsor.publicKey,
    network,
  }).output!;
  const psbt = new syscoinUtils.bitcoinjs.Psbt({ network });
  psbt.addInput({
    hash: Buffer.alloc(32, 3),
    index: 0,
    witnessUtxo: { script: userScript, value: BigInt(10_000) },
  });
  psbt.addInput({
    hash: Buffer.alloc(32, 4),
    index: 1,
    witnessUtxo: { script: sponsorScript, value: BigInt(10_000) },
  });
  psbt.addOutput({ script: userScript, value: BigInt(18_000) });
  psbt.signInput(0, user);
  psbt.finalizeInput(0);
  return { psbt, sponsor };
};

const makeNativeSponsorFundingPsbt = (listedValue: number, sponsorChange: number) => {
  const { bitcoinjs } = syscoinUtils;
  const sponsor = ECPair.fromPrivateKey(Uint8Array.from(Buffer.alloc(32, 2)), { network });
  const user = ECPair.fromPrivateKey(Uint8Array.from(Buffer.alloc(32, 1)), { network });
  const sponsorAddress = bitcoinjs.payments.p2pkh({ pubkey: sponsor.publicKey, network }).address!;
  const sponsorScript = bitcoinjs.address.toOutputScript(sponsorAddress, network);
  const userScript = bitcoinjs.payments.p2pkh({ pubkey: user.publicKey, network }).output!;
  const parent = (script: Uint8Array, amount: number, tag: number) => {
    const tx = new bitcoinjs.Transaction();
    tx.addInput(Buffer.alloc(32, tag), 0);
    tx.addOutput(script, BigInt(amount));
    return tx;
  };
  const userParent = parent(userScript, 15_000, 1);
  const sponsorParent = parent(sponsorScript, 50_000, 2);
  const psbt = new bitcoinjs.Psbt({ network });
  psbt.setVersion(141);
  psbt.addInput({ hash: userParent.getHash(), index: 0, nonWitnessUtxo: userParent.toBuffer() });
  psbt.addInput({ hash: sponsorParent.getHash(), index: 0, nonWitnessUtxo: sponsorParent.toBuffer() });
  const burnScript = syscoinUtils.importPsbtFromJson(walletBurn, network).psbt.txOutputs
    .find((output: { script: Uint8Array }) => output.script[0] === bitcoinjs.opcodes.OP_RETURN)?.script;
  if (!burnScript) throw new Error("Missing burn fixture payload");
  psbt.addOutput({ script: sponsorScript, value: BigInt(sponsorChange) });
  psbt.addOutput({ script: burnScript, value: BigInt(0) });
  psbt.addOutput({ script: userScript, value: BigInt(5_000) });
  return {
    psbt,
    user,
    sponsor,
    sponsorParent,
    sponsorAddress,
    sponsorWif: sponsor.toWIF(),
    sponsorUtxo: { txid: sponsorParent.getId(), vout: 0, value: String(listedValue) },
    sponsorKey: `${sponsorParent.getId()}:0`,
  };
};

const signedNativeSponsorFunding = (listedValue: number, sponsorChange: number) => {
  const fixture = makeNativeSponsorFundingPsbt(listedValue, sponsorChange);
  const signed = fixture.psbt.clone();
  signed.signInput(0, fixture.user);
  signed.signInput(1, fixture.sponsor);
  signed.finalizeAllInputs();
  const transaction = signed.extractTransaction();
  return { ...fixture, transaction, row: {
    _id: "saved-signed-burn", action: "burn-sysx", walletId: fixture.sponsorAddress,
    reservationPhase: "broadcasting", reservationOwner: "owner",
    utxoReservationKey: fixture.sponsorKey, status: "pending",
    transaction: { hash: transaction.getId(), rawData: transaction.toHex(), broadcastAttempted: false },
  } };
};

describe("mixed-owner sponsored PSBT signing", () => {
  afterEach(() => { jest.restoreAllMocks(); });
  beforeAll(() => {
    process.env.IS_TESTNET = "true";
    syscoinUtils.bitcoinjs.initEccLib(secp256k1);
  });

  it.each([
    { listedValue: 60_000, sponsorChange: 59_000, allowed: false },
    { listedValue: 50_000, sponsorChange: 49_000, allowed: true },
  ])("caps sponsor change by the txid-bound parent, not the listing ($allowed)",
    ({ listedValue, sponsorChange, allowed }) => {
      const { psbt, sponsorAddress, sponsorKey } = makeNativeSponsorFundingPsbt(listedValue, sponsorChange);
      const service = new SponsorWalletService() as any;
      const check = () => service.assertAuthenticatedSponsorFunding(psbt, sponsorKey, sponsorAddress);
      if (allowed) expect(check).not.toThrow();
      else expect(check).toThrow("must use the user-funded path");
    });

  it.each([
    { listedValue: 60_000, sponsorChange: 59_000, allowed: false },
    { listedValue: 50_000, sponsorChange: 49_000, allowed: true },
  ])("checks the authenticated fee amount before offering a fresh burn ($allowed)",
    async ({ listedValue, sponsorChange, allowed }) => {
      const { psbt, sponsorAddress, sponsorWif, sponsorUtxo } =
        makeNativeSponsorFundingPsbt(listedValue, sponsorChange);
      const service = new SponsorWalletService() as any;
      const transfer = { id: "parent-value", type: "nevm-to-sys", utxoAddress: "user",
        utxoXpub: "legacy-xpub", nevmAddress: "0x" + "11".repeat(20) };
      jest.spyOn(service, "getExistingUtxoSponsorship").mockResolvedValue(null);
      jest.spyOn(service, "checkSponsoredBurnProfile").mockResolvedValue(undefined);
      jest.spyOn(service, "getUtxoSponsorConfig").mockReturnValue({ sponsorAddress, sponsorWif });
      jest.spyOn(service, "getEligibleBurnInputs").mockResolvedValue([]);
      jest.spyOn(service, "claimUtxoSponsorPlaceholder").mockResolvedValue({ transaction: {} });
      jest.spyOn(service, "selectPreparedSponsorUtxo").mockResolvedValue(sponsorUtxo);
      jest.spyOn(service, "buildSponsoredBurn").mockResolvedValue({ psbt, assets: [] });
      const store = jest.spyOn(service, "storePreparedUtxoBurn").mockResolvedValue(undefined);
      jest.spyOn(service, "failSponsorReservation").mockResolvedValue(undefined);

      const prepared = service.prepareSponsoredUtxoBurn(transfer);
      if (allowed) {
        await expect(prepared).resolves.toMatchObject({ status: "signature-required" });
        expect(store).toHaveBeenCalledTimes(1);
      } else {
        await expect(prepared).rejects.toThrow("must use the user-funded path");
        expect(store).not.toHaveBeenCalled();
      }
    });

  it("checks an older saved preparation before returning it to the wallet", async () => {
    const { psbt, sponsorAddress, sponsorWif, sponsorKey } = makeNativeSponsorFundingPsbt(60_000, 59_000);
    const service = new SponsorWalletService() as any;
    const saved = syscoinUtils.exportPsbtToJson(psbt, []);
    jest.spyOn(service, "getExistingUtxoSponsorship").mockResolvedValue({
      status: "pending", utxoReservationKey: sponsorKey, transaction: { rawData: JSON.stringify(saved) },
      reservationOwner: "owner", reservationExpiresAt: new Date(Date.now() + 60_000),
    });
    jest.spyOn(service, "checkSponsoredBurnProfile").mockResolvedValue(undefined);
    jest.spyOn(service, "getUtxoSponsorConfig").mockReturnValue({ sponsorAddress, sponsorWif });
    await expect(service.prepareSponsoredUtxoBurn({ id: "saved", utxoAddress: "user",
      utxoXpub: "legacy-xpub", nevmAddress: "0x" + "11".repeat(20) }))
      .rejects.toThrow("must use the user-funded path");
  });

  it("checks a legacy canonical preparation again before sponsor signing", async () => {
    const { psbt, sponsorAddress, sponsorWif, sponsorKey } = makeNativeSponsorFundingPsbt(60_000, 59_000);
    const service = new SponsorWalletService() as any;
    const saved = syscoinUtils.exportPsbtToJson(psbt, []);
    jest.spyOn(SponsorWalletTransactions, "findOne").mockResolvedValue({
      status: "pending", utxoReservationKey: sponsorKey, transaction: { rawData: JSON.stringify(saved) },
      reservationOwner: "owner", reservationExpiresAt: new Date(Date.now() + 60_000),
    } as any);
    jest.spyOn(service, "checkSponsoredBurnProfile").mockResolvedValue(undefined);
    jest.spyOn(service, "getUtxoSponsorConfig").mockReturnValue({ sponsorAddress, sponsorWif });
    const sign = jest.spyOn(service, "signPreparedUtxo");
    await expect(service.submitSponsoredUtxoBurn({ id: "saved" }, saved))
      .rejects.toThrow("must use the user-funded path");
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([undefined, false, true])(
    "keeps a signed burn with attempted=%s when its listed fee value exceeds the real parent",
    async broadcastAttempted => {
    const { row, sponsorParent } = signedNativeSponsorFunding(60_000, 59_000);
    (row.transaction as { broadcastAttempted?: boolean }).broadcastAttempted = broadcastAttempted;
    const savedHash = row.transaction.hash;
    const savedBytes = row.transaction.rawData;
    const service = new SponsorWalletService() as any;
    jest.spyOn(service, "checkSponsoredBurnProfile").mockResolvedValue(undefined);
    jest.spyOn(service, "liveSponsorTransaction").mockResolvedValue(undefined);
    jest.spyOn(syscoinUtils, "fetchBackendRawTx").mockResolvedValue({ hex: sponsorParent.toHex() } as any);
    const attempted = jest.spyOn(SponsorWalletTransactions, "updateOne");
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction");
    const clear = jest.spyOn(service, "reconcileConflictedUtxoBroadcast");
    const release = jest.spyOn(SponsorUtxoReservation, "deleteOne");

    await expect(service.finishUtxoSponsorBroadcast(row, { type: "sys-to-nevm", nevmAddress: "0x" + "11".repeat(20), amount: "0.1" }))
      .rejects.toBeInstanceOf(SponsorNonceRecoveryError);
    expect(attempted).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(row.transaction.hash).toBe(savedHash);
    expect(row.transaction.rawData).toBe(savedBytes);
    expect(row.transaction.broadcastAttempted).toBe(broadcastAttempted);
  });

  it("relays a truthful saved burn after checking its parent", async () => {
    const { row, sponsorParent } = signedNativeSponsorFunding(50_000, 49_000);
    const service = new SponsorWalletService() as any;
    jest.spyOn(service, "checkSponsoredBurnProfile").mockResolvedValue(undefined);
    const parent = jest.spyOn(syscoinUtils, "fetchBackendRawTx")
      .mockResolvedValue({ hex: sponsorParent.toHex() } as any);
    const attempted = jest.spyOn(SponsorWalletTransactions, "updateOne")
      .mockResolvedValue({ matchedCount: 1 } as any);
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction")
      .mockResolvedValue({ result: row.transaction.hash } as any);

    await expect(service.broadcastPreparedUtxo(row, { type: "sys-to-nevm", nevmAddress: "0x" + "11".repeat(20), amount: "0.1" }))
      .resolves.toBe(false);
    expect(parent).toHaveBeenCalledWith(expect.any(String), sponsorParent.getId(), expect.any(Object));
    expect(attempted).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps a saved burn for retry if the SDK gets an oversized parent", async () => {
    const { row, sponsorParent } = signedNativeSponsorFunding(50_000, 49_000);
    const service = new SponsorWalletService() as any;
    jest.spyOn(service, "checkSponsoredBurnProfile").mockResolvedValue(undefined);
    jest.spyOn(service, "liveSponsorTransaction").mockResolvedValue(undefined);
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(Response.json({
      hex: sponsorParent.toHex(),
    }, { headers: { "content-length": String(MAX_PREVOUT_RESPONSE_BYTES + 1) } }));
    const attempted = jest.spyOn(SponsorWalletTransactions, "updateOne");
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction");

    await expect(service.broadcastPreparedUtxo(row, {
      type: "sys-to-nevm", nevmAddress: "0x" + "11".repeat(20), amount: "0.1",
    })).rejects.toBeInstanceOf(SponsorNonceRecoveryError);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining(sponsorParent.getId()),
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(attempted).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { problem: "v138", attempted: false },
    { problem: "v138", attempted: true },
    { problem: "wrong recipient", attempted: false },
    { problem: "wrong recipient", attempted: true },
    { problem: "zero recipient", attempted: false },
    { problem: "zero recipient", attempted: true },
  ])("does not relay a saved $problem outbound burn (attempted=$attempted)", async ({ problem, attempted }) => {
    const { row } = signedNativeSponsorFunding(50_000, 49_000);
    if (problem === "v138") {
      const legacy = syscoinUtils.bitcoinjs.Transaction.fromHex(row.transaction.rawData);
      legacy.version = 138;
      row.transaction.rawData = legacy.toHex();
      row.transaction.hash = legacy.getId();
    }
    row.transaction.broadcastAttempted = attempted;
    const service = new SponsorWalletService() as any;
    const cancel = jest.spyOn(service, "cancelUnsentOutboundBurn").mockResolvedValue(!attempted);
    const live = jest.spyOn(service, "liveSponsorTransaction").mockResolvedValue(undefined);
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction");
    const recipient = problem === "wrong recipient" ? "0X" + "22".repeat(20) :
      problem === "zero recipient" ? "0X" + "00".repeat(20) : "0X" + "11".repeat(20);
    const result = service.broadcastPreparedUtxo(row, { type: "sys-to-nevm", nevmAddress: recipient, amount: "0.1" });
    await expect(result).rejects.toBeInstanceOf(attempted ? SponsorNonceRecoveryError : SponsorUnavailableError);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(live).toHaveBeenCalledTimes(attempted ? 1 : 0);
    expect(send).not.toHaveBeenCalled();
  });

  it("reconciles an already confirmed exact saved burn despite a missing parent response", async () => {
    const { row } = signedNativeSponsorFunding(60_000, 59_000);
    const service = new SponsorWalletService() as any;
    jest.spyOn(service, "checkSponsoredBurnProfile").mockResolvedValue(undefined);
    jest.spyOn(syscoinUtils, "fetchBackendRawTx").mockResolvedValue(null as any);
    jest.spyOn(service, "liveSponsorTransaction")
      .mockResolvedValue({ txid: row.transaction.hash, confirmations: 1 });
    const send = jest.spyOn(syscoinUtils, "sendRawTransaction");

    await expect(service.broadcastPreparedUtxo(row, { type: "sys-to-nevm", nevmAddress: "0x" + "11".repeat(20), amount: "0.1" }))
      .resolves.toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([true, false, "mismatch", "invalid"] as const)("sizes only sponsored burns from the configured P2PKH key (%s)", async mode => {
    const key = ECPair.fromPrivateKey(new Uint8Array(32).fill(2), { network, compressed: mode !== false });
    const pubkey = mode === "mismatch" ? ECPair.fromPrivateKey(new Uint8Array(32).fill(3)).publicKey : key.publicKey;
    const address = syscoinUtils.bitcoinjs.payments.p2pkh({ pubkey, network }).address;
    jest.replaceProperty(process, "env", { ...process.env, UTXO_SPONSOR_ADDRESS: address, UTXO_SPONSOR_WIF: mode === "invalid" ? "invalid" : key.toWIF() });
    const service = new SponsorWalletService() as any;
    const transfer = { id: "fee", type: "sys-to-nevm", amount: "0.1", utxoXpub: "xpub",
      utxoAddress: paymentFixture.address, nevmAddress: "0x" + "11".repeat(20) };
    const utxo = { txid: "01".repeat(32), vout: 0, value: "90000" };
    jest.spyOn(require("../bridge-activation"), "checkBridgeMintPayout").mockResolvedValue({});
    jest.spyOn(service, "getExistingUtxoSponsorship").mockResolvedValue(null);
    jest.spyOn(service, "claimUtxoSponsorPlaceholder").mockResolvedValue({});
    jest.spyOn(service, "reserveSponsorUtxo").mockResolvedValue({ key: utxo.txid + ":0", utxo });
    jest.spyOn(service, "releaseSponsorUtxoReservation").mockResolvedValue(undefined);
    jest.spyOn(service, "failSponsorReservation").mockResolvedValue(undefined);
    jest.spyOn(service, "checkSponsoredBurnProfile").mockResolvedValue(undefined);
    jest.spyOn(service, "getEligibleBurnInputs").mockResolvedValue([]);
    jest.spyOn(service, "selectPreparedSponsorUtxo").mockResolvedValue(utxo);
    const stop = new Error("stop before proof lookup or signing");
    const mint = jest.spyOn(syscoin.prototype, "assetAllocationMint").mockRejectedValue(stop);
    const burn = jest.spyOn(syscoin.prototype, "assetAllocationBurn").mockRejectedValue(stop);
    await expect(service.sponsorUtxoMint(transfer, "source")).rejects.toThrow("legacy deposit");
    expect(mint).not.toHaveBeenCalled();
    await expect(service.prepareSponsoredUtxoBurn(transfer)).rejects.toBe(stop);
    expect(burn.mock.calls[0][1]).toEqual({ rbf: true, p2pkhFunding: { address, compressed: mode === true } });
  });

  it("preserves Pali's finalized user input and signs the sponsor input", async () => {
    const { psbt, sponsor } = makePartiallySignedPsbt();
    const service = new SponsorWalletService() as any;
    const signed = await service.signPreparedUtxo(psbt, sponsor.toWIF());
    const transaction = syscoinUtils.bitcoinjs.Transaction.fromHex(
      signed.rawTransaction
    );

    expect(transaction.ins[0].witness).toHaveLength(2);
    expect(transaction.ins[1].witness).toHaveLength(2);
    expect(transaction.getId()).toBe(signed.txid);
  });

  it("rejects a tampered finalized user witness", async () => {
    const { psbt, sponsor } = makePartiallySignedPsbt();
    const witness = Buffer.from(psbt.data.inputs[0].finalScriptWitness!);
    witness[witness.length - 1] ^= 1;
    psbt.data.inputs[0].finalScriptWitness = witness;

    const service = new SponsorWalletService() as any;
    await expect(
      service.signPreparedUtxo(psbt, sponsor.toWIF())
    ).rejects.toThrow("invalid signature");
  });

  it("checks the user's signatures before signing the funding input", () => {
    const { psbt } = makePartiallySignedPsbt();
    const sponsorKey = `${"04".repeat(32)}:1`;
    const service = new SponsorWalletService() as any;
    expect(() => service.validatePreparedUserSignatures(psbt, sponsorKey)).not.toThrow();

    const witness = Buffer.from(psbt.data.inputs[0].finalScriptWitness!);
    witness[witness.length - 1] ^= 1;
    psbt.data.inputs[0].finalScriptWitness = witness;
    expect(() => service.validatePreparedUserSignatures(psbt, sponsorKey)).toThrow("invalid user signature");
  });

  // Pali's payment keyring signed this testnet burn with a disposable key. The
  // fixture contains only the public address, full parents and finalized user witness.
  const paliBurn = () => syscoinUtils.importPsbtFromJson({ psbt: paymentFixture.psbt, assets: "[]" }, network).psbt;
  const sponsor = ECPair.fromPrivateKey(Uint8Array.from(Buffer.alloc(32, 2)), { network });
  const sponsorAddress = syscoinUtils.bitcoinjs.payments.p2wpkh({ pubkey: sponsor.publicKey, network }).address;
  const inputKey = (input: { hash: Uint8Array; index: number }) =>
    `${Buffer.from(input.hash).reverse().toString("hex")}:${input.index}`;

  it("authenticates the unsigned transaction and prevouts once per P2MR verification pass", () => {
    const psbt = paliBurn();
    const index = psbt.data.inputs.findIndex((input: any) => input.finalScriptWitness);
    const service = new SponsorWalletService() as any;
    const witness = service.readWitnessStack(psbt.data.inputs[index].finalScriptWitness);
    const decode = jest.spyOn(syscoinUtils.bitcoinjs.Transaction, "fromBuffer");
    const verifyInput = createShrincsPaymentInputVerifier(psbt, true, { shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" });
    expect(verifyInput(index, witness)).toBe(true);
    const decodes = decode.mock.calls.length;
    expect(decodes).toBe(1 + psbt.txInputs.length);
    expect(verifyInput(index, witness)).toBe(true);
    expect(decode).toHaveBeenCalledTimes(decodes);
  });

  it.each(["0x", "0X"])("prepares a %s address-funded burn and co-signs Pali's real payment witness", async prefix => {
    const wallet = paliBurn();
    const parents = wallet.data.inputs.map((input: { nonWitnessUtxo: Uint8Array }) =>
      syscoinUtils.bitcoinjs.Transaction.fromBuffer(input.nonWitnessUtxo));
    const utxos = parents.map((tx: any) => ({
      txid: tx.getId(), vout: 0, value: tx.outs[0].value.toString(), confirmations: 6,
    }));
    const userIndex = wallet.data.inputs.findIndex((input: any) => input.finalScriptWitness);
    const funding = utxos[1 - userIndex];
    const assetInfo = { assetGuid: "123456", value: "10000000" };
    const user = { ...utxos[userIndex], assetInfo };
    const transfer = { type: "sys-to-nevm", amount: "0.1", utxoXpub: paymentFixture.address,
      utxoAddress: paymentFixture.address, nevmAddress: prefix + "11".repeat(20) };
    const service = new SponsorWalletService() as any;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith(`/api/v2/utxo/${paymentFixture.address}?confirmed=true`)) {
        // The address endpoint can omit address and path.
        return Response.json([{ ...user, address: sponsorAddress, assetInfo: { ...assetInfo, value: "20000000" } }, user]);
      }
      if (String(url).endsWith(`/api/v2/utxo/${sponsorAddress}`)) {
        return Response.json([funding, { ...funding, txid: "bb".repeat(32), value: "10000" }]);
      }
      throw new Error("Unexpected Blockbook endpoint");
    });
    const available = jest.spyOn(SponsorUtxoReservation, "find").mockReturnValue({ select: async () => [] } as any);
    const selected = await service.getEligibleBurnInputs(transfer);
    expect(selected).toEqual([{ ...user, address: paymentFixture.address }]);
    const sponsorUtxo = await service.selectPreparedSponsorUtxo(sponsorAddress, "funded-transfer", selected);
    const sponsorKey = inputKey(wallet.txInputs[1 - userIndex]);
    expect(sponsorUtxo).toEqual(funding);
    expect(available).toHaveBeenCalledWith(expect.objectContaining({ key: { $in: [sponsorKey] } }));
    const paymentStatus = { chain: "test", blocks: 100, p2mr: {
      genesisHash: "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222", nextBlockHeight: 101, preparationActive: true,
      shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1",
    } };
    const built = await service.buildSponsoredBurn(
      transfer, { address: sponsorAddress, compressed: true }, sponsorUtxo, selected, paymentStatus
    );
    const prepared = await exportPsbtWithPrevouts(built.psbt, built.assets, async (id) =>
      parents.find((tx: any) => tx.getId() === id)?.toHex());
    const canonical = syscoinUtils.importPsbtFromJson(prepared, network).psbt;
    service.assertAuthenticatedSponsorFunding(canonical, sponsorKey, sponsorAddress);
    service.checkSponsoredPaymentParents(canonical, sponsorKey, sponsorAddress, paymentFixture.address);
    service.mergeUserSignatures(canonical, wallet, sponsorKey);
    service.validatePreparedUserSignatures(canonical, sponsorKey, shaPayment);
    const signed = await service.signPreparedUtxo(canonical, sponsor.toWIF(), shaPayment);
    const tx = syscoinUtils.bitcoinjs.Transaction.fromHex(signed.rawTransaction);
    expect(tx.ins[userIndex].witness.map((item: Uint8Array) => item.length)).toEqual([5777, 48, 68, 33]);
    expect(tx.ins[1 - userIndex].witness).toHaveLength(2);
    expect(tx.virtualSize()).toBe(1716);
    expect(canonical.getFee()).toBe(BigInt(17240));
    expect(signed.txid).toBe(tx.getId());
    await expect(service.getEligibleBurnInputs({ ...transfer, utxoAddress: sponsorAddress })).rejects.toThrow("transfer address");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["ECDSA asset source", "wrong fee parent", "asset-bearing fee"] as const)(
    "rejects a sponsored payment burn with %s", (change) => {
      const { bitcoinjs } = syscoinUtils;
      const psbt = new bitcoinjs.Psbt({ network });
      const feeScript = bitcoinjs.address.toOutputScript(sponsorAddress, network);
      const paymentScript = bitcoinjs.address.toOutputScript(paymentFixture.address, network);
      const parent = (script: Uint8Array, asset: boolean, tag: number) => {
        const tx = new bitcoinjs.Transaction();
        tx.addInput(Buffer.alloc(32, tag), 0);
        tx.addOutput(script, BigInt(50000));
        if (asset) {
          tx.version = 142;
          const payload = require("syscointx-js").bufferUtils.serializeAssetAllocations([
            { assetGuid: "123456", values: [{ n: 0, value: new syscoinUtils.BN(1000) }] },
          ]);
          tx.addOutput(bitcoinjs.script.compile([0x6a, payload]), BigInt(0));
        }
        return tx;
      };
      const user = parent(change === "ECDSA asset source" ? feeScript : paymentScript, true, 1);
      const fee = parent(feeScript, change === "asset-bearing fee", 2);
      psbt.addInput({ hash: user.getHash(), index: 0, nonWitnessUtxo: user.toBuffer() });
      psbt.addInput({ hash: change === "wrong fee parent" ? Buffer.alloc(32, 9) : fee.getHash(),
        index: 0, nonWitnessUtxo: fee.toBuffer() });
      const service = new SponsorWalletService() as any;
      expect(() => service.checkSponsoredPaymentParents(psbt, inputKey(psbt.txInputs[1]), sponsorAddress, paymentFixture.address))
        .toThrow(change === "asset-bearing fee" ? "only native SYS" : "does not match");
    }
  );

  it.each(["signature", "public key", "leaf", "control", "sponsor prevout"] as const)(
    "rejects a payment with a changed %s before claiming sponsor funds", (changed) => {
      const psbt = paliBurn();
      const user = psbt.data.inputs.findIndex((input: any) => input.finalScriptWitness);
      const sponsorIndex = 1 - user;
      if (changed === "sponsor prevout") {
        psbt.data.inputs[sponsorIndex].witnessUtxo.value += BigInt(1);
      } else {
        const witness = psbt.data.inputs[user].finalScriptWitness;
        const offsets = { signature: 4, "public key": 5782, leaf: 5831, control: witness.length - 1 };
        witness[offsets[changed]] ^= 1;
      }
      const service = new SponsorWalletService() as any;
      expect(() => service.validatePreparedUserSignatures(psbt, inputKey(psbt.txInputs[sponsorIndex]), shaPayment))
        .toThrow("invalid user signature");
    }
  );
});
