import { createHash } from "node:crypto";
import { findCoin } from "@sidhujag/sysweb3-network";
import { describe, expect, it } from "@jest/globals";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { createShrincsPaymentInputVerifier } from "../p2mr-payment-signature";
import { SHRINCS_PAYMENT_BASE64 } from "../p2mr-shrincs-worker-bytes";
import coreVectors from "./fixtures/core-shrincs-0xc4-payments.json";

const { Psbt, Transaction, script, opcodes } = syscoinUtils.bitcoinjs as typeof import("bitcoinjs-lib");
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
    const scripts = [paymentScript, Uint8Array.of(opcodes.OP_TRUE)];
    const amounts = [BigInt(100_000), BigInt(10_000)];
    parents.forEach((parent, i) => {
      parent.addInput(new Uint8Array(32).fill(i + 1), 0);
      parent.addOutput(scripts[i], amounts[i]);
    });
    const psbt = new Psbt({ network: syscoinUtils.syscoinNetworks.testnet });
    psbt.setVersion(2);
    parents.forEach((parent, i) => psbt.addInput({
      hash: parent.getId(),
      index: 0,
      nonWitnessUtxo: parent.toBuffer(),
      witnessUtxo: { script: scripts[i], value: amounts[i] },
    }));
    psbt.addOutput({ script: Uint8Array.of(opcodes.OP_TRUE), value: BigInt(105_000) });
    const unsigned = Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
    const digest = unsigned.hashForWitnessV1(0, scripts, amounts, Transaction.SIGHASH_DEFAULT, leafHash);
    memory().fill(7, worker.seed_address(), worker.seed_address() + 48);
    memory().set(digest, worker.digest_address());
    expect(worker.run_payment(1, 0)).toBe(1);
    const signature = Uint8Array.from(memory().subarray(worker.signature_address(), worker.signature_address() + 5777));
    const witness = [signature, publicKey, leaf, control];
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
