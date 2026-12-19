import { createHash } from "node:crypto";
import * as secp256k1 from "@bitcoinerlab/secp256k1";
import { ECPairFactory } from "ecpair";
import SponsorWalletTransactions from "models/sponsor-wallet-transactions";
import SponsorWalletService from "../sponsor-wallet";
import status from "./fixtures/blockbook-bridge-status.json";
import { findCoin } from "@sidhujag/sysweb3-network";
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { createShrincsPaymentInputVerifier } from "../p2mr-payment-signature";
import { SHRINCS_PAYMENT_BASE64 } from "../p2mr-shrincs-worker-bytes";
import coreVectors from "./fixtures/core-shrincs-0xc4-payments.json";
import walletBurn from "./fixtures/pali-p2mr-wallet-burn.json";

const { Psbt, Transaction, script, opcodes } = syscoinUtils.bitcoinjs as typeof import("bitcoinjs-lib");
const network = syscoinUtils.syscoinNetworks.testnet;
const active = { shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" } as const;
const taggedHash = (tag: string, ...parts: Uint8Array[]) => {
  const domain = Uint8Array.from(createHash("sha256").update(tag).digest());
  const hash = createHash("sha256").update(domain).update(domain);
  parts.forEach(part => hash.update(part));
  return Uint8Array.from(hash.digest());
};
const leafHashOf = (leaf: Uint8Array, version = 0xc4) => taggedHash("TapLeaf", Uint8Array.of(version, leaf.length), leaf);
const fromHex = (value: string) => Uint8Array.from(Buffer.from(value, "hex"));
type Worker = {
  memory: WebAssembly.Memory;
  public_address(): number;
  digest_address(): number;
  signature_address(): number;
  seed_address(): number;
  run_payment(wantSignature: number, domain: number): number;
  verify_short(length: number, domain: number): number;
  verify_payment(domain: number): number;
};
const makeWorker = () => new WebAssembly.Instance(new WebAssembly.Module(
  Uint8Array.from(Buffer.from(SHRINCS_PAYMENT_BASE64, "base64"))
)).exports as unknown as Worker;

const makePaymentPsbt = (outbound = false) => {
    // Test-only public seed and synthetic parents; no funds, wallet, signing
    // service, or network. Only the pinned artifact creates this fixture.
    const worker = makeWorker();
    const memory = () => new Uint8Array(worker.memory.buffer);
    memory().fill(7, worker.seed_address(), worker.seed_address() + 48);
    expect(worker.run_payment(0, 0)).toBe(1);
    const publicKey = Uint8Array.from(memory().subarray(worker.public_address(), worker.public_address() + 48));
    const genesis = fromHex(findCoin({ name: "Syscoin Testnet" }).hashGenesisBlock).reverse();
    const commitment = taggedHash("Syscoin/P2MR/SHRINCS/PaymentKey/dev", genesis, publicKey);
    const leaf = script.compile([opcodes.OP_3, genesis, commitment, opcodes.OP_CHECKSIG]);
    const leafHash = leafHashOf(leaf);
    const sibling = fromHex(coreVectors.control).subarray(1);
    const control = fromHex(coreVectors.control);
    const root = taggedHash("TapBranch", ...[leafHash, sibling].sort(Buffer.compare));
    const paymentScript = script.compile([opcodes.OP_2, root]);
    const parents = [new Transaction(), new Transaction()];
    const sponsor = ECPairFactory(secp256k1).fromPrivateKey(new Uint8Array(32).fill(2), { network });
    const fee = syscoinUtils.bitcoinjs.payments.p2wpkh({ pubkey: sponsor.publicKey, network });
    const scripts = [paymentScript, fee.output!];
    const amounts = [BigInt(100_000), BigInt(10_000)];
    parents.forEach((parent, i) => {
      parent.addInput(new Uint8Array(32).fill(i + 1), 0);
      parent.addOutput(scripts[i], amounts[i]);
    });
    const psbt = new Psbt({ network: syscoinUtils.syscoinNetworks.testnet });
    psbt.setVersion(outbound ? 141 : 2);
    parents.forEach((parent, i) => psbt.addInput({
      hash: parent.getId(),
      index: 0,
      nonWitnessUtxo: parent.toBuffer(),
      witnessUtxo: { script: scripts[i], value: amounts[i] },
    }));
    psbt.addOutput({ script: Uint8Array.of(opcodes.OP_TRUE), value: BigInt(105_000) });
    if (outbound) {
      const burnScript = syscoinUtils.importPsbtFromJson(walletBurn, network).psbt.txOutputs
        .find((output: { script: Uint8Array }) => output.script[0] === opcodes.OP_RETURN)?.script;
      if (!burnScript) throw new Error("Missing burn fixture payload");
      psbt.addOutput({ script: burnScript, value: BigInt(0) });
    }
    const unsigned = Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
    const digest = unsigned.hashForWitnessV1(0, scripts, amounts, Transaction.SIGHASH_DEFAULT, leafHash);
    memory().fill(7, worker.seed_address(), worker.seed_address() + 48);
    memory().set(digest, worker.digest_address());
    expect(worker.run_payment(1, 0)).toBe(1);
    const signature = Uint8Array.from(memory().subarray(worker.signature_address(), worker.signature_address() + 5777));

    return { psbt, witness: [signature, publicKey, leaf, control], sponsor, sponsorAddress: fee.address!,
      genesis: findCoin({ name: "Syscoin Testnet" }).hashGenesisBlock,
      paymentAddress: syscoinUtils.bitcoinjs.address.toBech32(root, 2, network.bech32) as string };
};

const serializeWitness = (items: Uint8Array[]) => {
  const sizes = items.map(item => item.length < 253 ? [item.length] : [253, item.length & 255, item.length >>> 8]);
  return Uint8Array.from([items.length, ...items.flatMap((item, i) => [...sizes[i], ...Array.from(item)])]);
};

describe("canonical SHRINCS 0xc4 payment inputs", () => {
  it("matches Core's reference vectors for both signature forms and rejects wrong context/digest", () => {
    const worker = makeWorker();
    const spending = new Transaction();
    spending.version = 2;
    const outpoint = new Uint8Array(32);
    outpoint[0] = 0x2a;
    spending.addInput(outpoint, 0);
    spending.addOutput(Uint8Array.of(opcodes.OP_TRUE), BigInt(98_000));
    const digest = spending.hashForWitnessV1(0, [fromHex(coreVectors.spk)], [BigInt(100_000)],
      Transaction.SIGHASH_DEFAULT, leafHashOf(fromHex(coreVectors.leaf)));
    const memory = () => new Uint8Array(worker.memory.buffer);
    memory().set(fromHex(coreVectors.key), worker.public_address());
    memory().set(digest, worker.digest_address());
    for (const form of ["stateful", "stateless"] as const) {
      const signature = fromHex(coreVectors[form]);
      memory().set(signature, worker.signature_address());
      const verify = (domain = 0) => form === "stateful" ? worker.verify_short(signature.length, domain) : worker.verify_payment(domain);
      expect(verify()).toBe(1);
      expect(verify(1)).toBe(0);
      expect(verify(2)).toBe(0);
      memory()[worker.digest_address()] ^= 1;
      expect(verify()).toBe(0);
      memory()[worker.digest_address()] ^= 1;
      memory()[worker.signature_address() + signature.length - 1] ^= 1;
      expect(verify()).toBe(0);
    }
  });

  it("verifies a real two-parent PSBT witness only with the exact active suite, genesis, outputs and prevouts", () => {
    const { psbt, witness } = makePaymentPsbt();
    const [signature, publicKey, leaf, control] = witness;
    const verify = createShrincsPaymentInputVerifier(psbt, true, active);
    expect(verify(0, witness)).toBe(true);
    expect(verify(1, witness)).toBe(false);
    expect(createShrincsPaymentInputVerifier(psbt, false, active)(0, witness)).toBe(false);
    expect(createShrincsPaymentInputVerifier(psbt, true,
      { ...active, shrincsPaymentActive: false } as unknown as typeof active)(0, witness)).toBe(false);
    expect(createShrincsPaymentInputVerifier(psbt, true,
      { ...active, paymentSignatureSuite: "slh-dsa-shake-128s" } as unknown as typeof active)(0, witness)).toBe(false);
    const oldControl = control.slice();
    oldControl[0] = 0xc3;
    expect(verify(0, [signature, publicKey, leaf, oldControl])).toBe(false);
    const wrongRole = leaf.slice();
    wrongRole[0] = opcodes.OP_1;
    expect(verify(0, [signature, publicKey, wrongRole, control])).toBe(false);
    expect(verify(0, [signature.subarray(0, -1), publicKey, leaf, control])).toBe(false);
    const alteredSig = Uint8Array.from(signature);
    alteredSig[alteredSig.length - 1] ^= 1;
    expect(verify(0, [alteredSig, publicKey, leaf, control])).toBe(false);

    const alteredMetadata = psbt.clone();
    alteredMetadata.data.inputs[1].witnessUtxo!.value++;
    expect(createShrincsPaymentInputVerifier(alteredMetadata, true, active)(0, witness)).toBe(false);
    const missingParent = psbt.clone();
    delete missingParent.data.inputs[1].nonWitnessUtxo;
    expect(createShrincsPaymentInputVerifier(missingParent, true, active)(0, witness)).toBe(false);
    const alteredOutput = psbt.clone();
    alteredOutput.addOutput({ script: Uint8Array.of(opcodes.OP_TRUE), value: BigInt(1) });
    expect(createShrincsPaymentInputVerifier(alteredOutput, true, active)(0, witness)).toBe(false);
  }, 20_000);
});


describe("sponsored burn payment profiles", () => {
  const oldTestnet = process.env.IS_TESTNET;
  afterEach(() => {
    if (oldTestnet === undefined) delete process.env.IS_TESTNET;
    else process.env.IS_TESTNET = oldTestnet;
    jest.restoreAllMocks();
  });

  it.each([
    ["sys-to-nevm", "accepted"], ["nevm-to-sys", "accepted"],
    ["sys-to-nevm", "before-fee-signing"], ["nevm-to-sys", "before-fee-signing"],
    ["sys-to-nevm", "before-relay"], ["nevm-to-sys", "before-relay"],
  ])(
    "checks the 0xc4 payment profile through sponsored %s burns (%s)",
    async (type, scenario) => {
      process.env.IS_TESTNET = "true";
      syscoinUtils.bitcoinjs.initEccLib(secp256k1);
      const { psbt, witness, sponsor, sponsorAddress, genesis, paymentAddress } = makePaymentPsbt(type === "sys-to-nevm");
      const user = psbt.clone();
      user.updateInput(0, { finalScriptWitness: serializeWitness(witness) });
      const toJson = (value: typeof psbt) => ({ psbt: value.toBase64(), assets: "[]" });
      const fee = psbt.txInputs[1];
      const feeTxid = Buffer.from(fee.hash).reverse().toString("hex");
      const sponsorKey = `${feeTxid}:${fee.index}`;
      const feeParent = Transaction.fromBuffer(psbt.data.inputs[1].nonWitnessUtxo!);
      let reads = 0;
      jest.spyOn(global, "fetch").mockImplementation(async request => {
        if (String(request).includes(`/api/v2/tx/${feeTxid}`)) {
          return Response.json({ hex: feeParent.toHex() });
        }
        reads++;
        const gone = scenario === "before-fee-signing" && reads === 2 || scenario === "before-relay" && reads === 4;
        return Response.json({
          ...status, backend: {
            ...status.backend, chain: "test", p2mr: { ...status.backend.p2mr, genesisHash: genesis,
              bridgeRequiresP2MR: true, shrincsPaymentActive: !gone,
              ...(gone ? {} : { paymentSignatureSuite: "shrincs-sha256-v1" }) },
          },
        });
      });
      const placeholder = { _id: "fixture", action: "burn-sysx", reservationOwner: "synthetic",
        walletId: sponsorAddress,
        reservationExpiresAt: new Date(Date.now() + 60_000), utxoReservationKey: sponsorKey,
        transaction: { rawData: JSON.stringify(toJson(psbt)), p2mrPaymentSuite: "shrincs-sha256-v1" } };
      jest.spyOn(SponsorWalletTransactions, "findOne").mockResolvedValue(placeholder as any);
      jest.spyOn(SponsorWalletTransactions, "updateMany").mockResolvedValue({ matchedCount: 0 } as any);
      const fence = jest.spyOn(SponsorWalletTransactions, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
      const service = new SponsorWalletService() as any;
      jest.spyOn(service, "getUtxoSponsorConfig").mockReturnValue({ sponsorAddress, sponsorWif: sponsor.toWIF() });
      jest.spyOn(service, "claimSponsoredBurnSubmission").mockResolvedValue(placeholder);
      jest.spyOn(service, "reserveSponsorUtxo").mockResolvedValue({ key: sponsorKey });
      const sign = jest.spyOn(service, "signPreparedUtxo");
      const verify = jest.spyOn(service, "validatePreparedUserSignatures");
      const fail = jest.spyOn(service, "failSponsorReservation").mockResolvedValue(undefined);
      const release = jest.spyOn(service, "releaseSponsorUtxoReservation").mockResolvedValue(undefined);
      jest.spyOn(service, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
      jest.spyOn(service, "recordUtxoSponsorSubmission").mockResolvedValue(undefined);
      let savedHash: string | undefined;
      const begin = jest.spyOn(service, "beginUtxoSponsorBroadcast").mockImplementation(
        async (_row, signed: any, _key, _source, outbound, suite) => {
          expect(outbound).toBe(type === "sys-to-nevm");
          savedHash = signed.txid;
          expect(suite).toBe("shrincs-sha256-v1");
          return { ...placeholder, transaction: { hash: signed.txid, rawData: signed.rawTransaction,
            ...(outbound ? { broadcastAttempted: false } : {}), p2mrPaymentSuite: suite } };
        });
      const send = jest.spyOn(syscoinUtils, "sendRawTransaction").mockImplementation(async (_url, hex) => {
        const signed = Transaction.fromHex(hex);
        expect(signed.ins[0].witness.map(item => item.length)).toEqual([5777, 48, 68, 33]);
        expect(signed.ins[1].witness).toHaveLength(2);
        return { result: signed.getId() };
      });
      const result = service.submitSponsoredUtxoBurn({ id: "fixture", type,
        utxoAddress: paymentAddress, utxoXpub: paymentAddress,
        ...(type === "sys-to-nevm" ? { nevmAddress: "0X" + "11".repeat(20), amount: "0.1" } : {}) }, toJson(user));
      if (scenario === "accepted") {
        await expect(result).resolves.toMatchObject({ sponsored: true, status: "pending" });
        expect(savedHash).toMatch(/^[0-9a-f]{64}$/);
        expect(reads).toBe(4);
        expect(send).toHaveBeenCalledTimes(1);
      } else {
        await expect(result).rejects.toMatchObject({ statusCode: 503 });
        expect(send).not.toHaveBeenCalled();
        if (scenario === "before-fee-signing") {
          expect(sign).not.toHaveBeenCalled();
          expect(begin).not.toHaveBeenCalled();
          expect(fail).toHaveBeenCalledTimes(1);
          expect(release).toHaveBeenCalledTimes(1);
        } else {
          expect(savedHash).toMatch(/^[0-9a-f]{64}$/);
          if (type === "sys-to-nevm") {
            expect(fence).toHaveBeenCalledTimes(1);
            expect(fence).toHaveBeenCalledWith(expect.anything(),
              { $set: { "transaction.broadcastAttempted": true } }, { writeConcern: { w: "majority", j: true } });
          } else {
            expect(fence).not.toHaveBeenCalled();
          }
          expect(fail).not.toHaveBeenCalled();
          expect(release).not.toHaveBeenCalled();
        }
      }
      expect(verify).toHaveBeenCalledTimes(1);
    },
    20_000,
  );
  it.each([
    ["sys-to-nevm", "confirmed"], ["nevm-to-sys", "confirmed"],
    ["sys-to-nevm", "confirmed-without-p2mr"], ["nevm-to-sys", "confirmed-without-p2mr"],
    ["sys-to-nevm", "mempool"], ["nevm-to-sys", "mempool"], ["sys-to-nevm", "unsent"],
  ])(
    "reconciles only an already confirmed %s burn after the capability changes (%s)",
    async (type, scenario) => {
      process.env.IS_TESTNET = "true";
      syscoinUtils.bitcoinjs.initEccLib(secp256k1);
      const { psbt, witness, sponsor, genesis, paymentAddress } = makePaymentPsbt(type === "sys-to-nevm");
      psbt.updateInput(0, { finalScriptWitness: serializeWitness(witness) });
      const fee = psbt.txInputs[1];
      const sponsorKey = `${Buffer.from(fee.hash).reverse().toString("hex")}:${fee.index}`;
      const service = new SponsorWalletService() as any;
      const signed = await service.signPreparedUtxo(psbt, sponsor.toWIF(), { isTestnet: true, suite: "shrincs-sha256-v1" });
      const record = { _id: "saved", action: "burn-sysx", status: "pending", reservationPhase: "broadcasting",
        reservationOwner: "synthetic", utxoReservationKey: sponsorKey,
        transaction: { hash: signed.txid, rawData: signed.rawTransaction, p2mrPaymentSuite: "shrincs-sha256-v1",
          ...(type === "sys-to-nevm" ? { broadcastAttempted: scenario !== "unsent" } : {}) } };
      const confirmed = scenario === "confirmed" || scenario === "confirmed-without-p2mr";
      const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(async request => {
        if (String(request).includes("/tx-specific/")) {
          expect(String(request)).toContain(signed.txid);
          return Response.json({ txid: signed.txid, hex: signed.rawTransaction,
            ...(confirmed ? { blockhash: "1".repeat(64), confirmations: 1, in_active_chain: true } : {}) });
        }
        if (scenario === "confirmed-without-p2mr") {
          const { p2mr: _omitted, ...backend } = status.backend;
          return Response.json({ ...status, backend });
        }
        return Response.json({ ...status, backend: { ...status.backend, chain: "test", p2mr: { ...status.backend.p2mr,
          genesisHash: genesis, bridgeRequiresP2MR: true, shrincsPaymentActive: false } } });
      });
      jest.spyOn(SponsorWalletTransactions, "findOne").mockResolvedValue(record as any);
      const promote = jest.spyOn(service, "recordUtxoSponsorSubmission").mockResolvedValue(undefined);
      const finalize = jest.spyOn(service, "confirmUtxoSponsorTransaction").mockResolvedValue(undefined);
      jest.spyOn(service, "markSponsorUtxoBroadcasting").mockResolvedValue(undefined);
      const send = jest.spyOn(syscoinUtils, "sendRawTransaction").mockRejectedValue(new Error("unexpected relay"));
      const result = service.reconcileSubmittedUtxo({ id: "saved", type,
        utxoAddress: paymentAddress, utxoXpub: paymentAddress,
        ...(type === "sys-to-nevm" ? { nevmAddress: "0X" + "11".repeat(20), amount: "0.1" } : {}) }, signed.txid);
      if (confirmed) {
        await expect(result).resolves.toEqual({ sponsored: true, status: "success", txid: signed.txid });
        expect(promote).toHaveBeenCalledWith(record, signed.txid);
        expect(finalize).toHaveBeenCalledWith(record);
      } else {
        await expect(result).rejects.toMatchObject({ statusCode: 503 });
        expect(promote).not.toHaveBeenCalled();
        expect(finalize).not.toHaveBeenCalled();
      }
      expect(fetch).toHaveBeenCalledTimes(scenario === "unsent" ? 1 : 2);
      expect(send).not.toHaveBeenCalled();
    },
    20_000,
  );

});
