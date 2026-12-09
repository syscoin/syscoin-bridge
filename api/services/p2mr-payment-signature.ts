import { findCoin } from "@sidhujag/sysweb3-network";
import type { Psbt } from "bitcoinjs-lib";
import { createHash, createPublicKey, verify } from "crypto";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { SHRINCS_PAYMENT_BASE64 } from "./p2mr-shrincs-worker-bytes";

const taggedHash = (tag: string, ...fields: Uint8Array[]): Uint8Array => {
  const tagHash = Uint8Array.from(createHash("sha256").update(tag).digest());
  const hash = createHash("sha256").update(tagHash).update(tagHash);
  for (const field of fields) hash.update(field);
  return Uint8Array.from(hash.digest());
};

const leafVersion = 0xc2;
const sibling = taggedHash("TapLeaf", Uint8Array.of(0xc0, 1, 0x6a)); // OP_RETURN sibling
const controlBlock = Buffer.concat([Uint8Array.of(leafVersion | 1), sibling]);
const spendContext = Buffer.from("SYS_P2MR_SLH128S_SPEND_V1");

function authenticatedPrevouts(psbt: Psbt) {
  const { Transaction } = syscoinUtils.bitcoinjs as typeof import("bitcoinjs-lib");
  const tx = Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
  const scripts: Uint8Array[] = [];
  const amounts: bigint[] = [];
  for (let i = 0; i < tx.ins.length; ++i) {
    const { nonWitnessUtxo, witnessUtxo } = psbt.data.inputs[i];
    if (!nonWitnessUtxo) return undefined;
    const parent = Transaction.fromBuffer(nonWitnessUtxo);
    const outpoint = tx.ins[i];
    const output = parent.outs[outpoint.index];
    if (!output || !Buffer.from(parent.getHash()).equals(outpoint.hash) ||
        (witnessUtxo && (witnessUtxo.value !== output.value ||
          !Buffer.from(witnessUtxo.script).equals(output.script)))) return undefined;
    scripts.push(output.script);
    amounts.push(output.value);
  }
  return { tx, scripts, amounts };
}

export type P2mrPaymentInputVerifier = (index: number, witness: Uint8Array[]) => boolean;

/** Prepare once per verification pass after the PSBT's unsigned transaction is fixed. */
export function createP2mrPaymentInputVerifier(psbt: Psbt, isTestnet: boolean): P2mrPaymentInputVerifier {
  let genesis: Uint8Array | undefined;
  // Legacy-only passes need no P2MR context. Build it lazily and keep failures
  // cached as well; do not reuse this verifier across signing phases.
  let parents: ReturnType<typeof authenticatedPrevouts> | null = null;
  return (index, witness) => {
    const [signature, publicKey, script, control] = witness;
    const input = psbt.data.inputs[index];
    if (!input || witness.length !== 4 || signature.length !== 7856 || publicKey.length !== 32 ||
        script.length !== 68 || !controlBlock.equals(control) || input.finalScriptSig?.length ||
        (input.sighashType !== undefined && input.sighashType !== 0)) return false;

    const { Transaction, script: bitcoinScript, opcodes } = syscoinUtils.bitcoinjs as typeof import("bitcoinjs-lib");
    genesis ??= Uint8Array.from(Buffer.from(findCoin({ name: isTestnet ? "Syscoin Testnet" : "Syscoin Mainnet" }).hashGenesisBlock, "hex")).reverse();
    const commitment = taggedHash("Syscoin/P2MR/SLH128s/PaymentKey/v1", genesis, publicKey);
    // OP_3 <genesis> <payment key commitment> OP_CHECKSIG
    const paymentLeaf = bitcoinScript.compile([opcodes.OP_3, genesis, commitment, opcodes.OP_CHECKSIG]);
    if (!Buffer.from(script).equals(paymentLeaf)) return false;
    const leafHash = taggedHash("TapLeaf", Uint8Array.of(leafVersion, script.length), script);
    const root = taggedHash("TapBranch", ...[leafHash, sibling].sort(Buffer.compare));
    const prevoutScript = bitcoinScript.compile([opcodes.OP_2, root]);

    if (parents === null) parents = authenticatedPrevouts(psbt);
    if (!parents) return false;
    const { tx, scripts, amounts } = parents;
    if (!Buffer.from(scripts[index]).equals(prevoutScript)) return false;
    const digest = tx.hashForWitnessV1(index, scripts, amounts, Transaction.SIGHASH_DEFAULT, leafHash);
    const key = createPublicKey({
      format: "jwk",
      key: { kty: "AKP", alg: "SLH-DSA-SHAKE-128s", pub: Buffer.from(publicKey).toString("base64url") },
    });
    const options = { key, context: spendContext };
    return verify(null, digest, options, signature);
  };
}


/**
 * Positive, independently authenticated next-block capability required from
 * the caller. Do not infer it from an address or from an untrusted witness.
 */
export type ActiveShrincsPaymentProfile = Readonly<{
  shrincsPaymentActive: true;
  paymentSignatureSuite: "shrincs-sha256-v1";
}>;

type ShrincsPaymentWorker = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  public_address(): number;
  digest_address(): number;
  signature_address(): number;
  verify_payment(domain: number): number;
  verify_short(length: number, domain: number): number;
};
const shrincsPaymentLeafVersion = 0xc4;
const shrincsControlBlock = Buffer.concat([Uint8Array.of(shrincsPaymentLeafVersion | 1), sibling]);
const pinnedPaymentWorkerSha256 = "9bb6a07ac81e8249a609c9478ef28c30d8de4c6ff2e5503be051fa0d5cbd4276";
const syscoinPaymentDomain = 0; // Core's SYS_P2MR_SHRINCS_DEV, not the owner or zkSYS domain.
let shrincsPaymentWorker: WebAssembly.Module | undefined;

function verifyShrincsPayment(key: Uint8Array, digest: Uint8Array, signature: Uint8Array): boolean {
  if (!shrincsPaymentWorker) {
    const bytes = Uint8Array.from(Buffer.from(SHRINCS_PAYMENT_BASE64, "base64"));
    if (createHash("sha256").update(bytes).digest("hex") !== pinnedPaymentWorkerSha256) return false;
    shrincsPaymentWorker = new WebAssembly.Module(bytes);
  }
  const worker = new WebAssembly.Instance(shrincsPaymentWorker).exports as ShrincsPaymentWorker;
  const memory = new Uint8Array(worker.memory.buffer);
  memory.set(key, worker.public_address());
  memory.set(digest, worker.digest_address());
  memory.set(signature, worker.signature_address());
  return signature[0] === 0xff
    ? worker.verify_payment(syscoinPaymentDomain) === 1
    : worker.verify_short(signature.length, syscoinPaymentDomain) === 1;
}

/**
 * 0xc4 candidate for an explicitly selected SHA-256 release profile. No fallback
 * to 0xc2 or ordinary signatures. Current compact support matches exactly the
 * pinned worker's supported depths (1 through 3); software payment accounts
 * use its stateless path. This factory does not change sponsor route admission.
 */
export function createShrincsPaymentInputVerifier(
  psbt: Psbt,
  isTestnet: boolean,
  profile: ActiveShrincsPaymentProfile,
): P2mrPaymentInputVerifier {
  if (profile?.shrincsPaymentActive !== true || profile.paymentSignatureSuite !== "shrincs-sha256-v1") {
    return () => false;
  }
  let genesis: Uint8Array | undefined;
  let parents: ReturnType<typeof authenticatedPrevouts> | null = null;
  return (index, witness) => {
    try {
      if (witness.length !== 4) return false;
      const [signature, publicKey, script, control] = witness;
      const input = psbt.data.inputs[index];
      const depth = 0xff - signature[0];
      const exactShape = depth === 0
        ? signature.length === 5777
        : depth >= 1 && depth <= 3 && signature.length === 532 + (16 * depth);
      if (!input || !exactShape || publicKey.length !== 48 || script.length !== 68 ||
          !shrincsControlBlock.equals(control) || input.finalScriptSig?.length ||
          (input.sighashType !== undefined && input.sighashType !== 0)) return false;

      const { Transaction, script: bitcoinScript, opcodes } = syscoinUtils.bitcoinjs as typeof import("bitcoinjs-lib");
      genesis ??= Uint8Array.from(Buffer.from(findCoin({ name: isTestnet ? "Syscoin Testnet" : "Syscoin Mainnet" }).hashGenesisBlock, "hex")).reverse();
      const commitment = taggedHash("Syscoin/P2MR/SHRINCS/PaymentKey/dev", genesis, publicKey);
      const paymentLeaf = bitcoinScript.compile([opcodes.OP_3, genesis, commitment, opcodes.OP_CHECKSIG]);
      if (!Buffer.from(script).equals(paymentLeaf)) return false;
      const leafHash = taggedHash("TapLeaf", Uint8Array.of(shrincsPaymentLeafVersion, script.length), script);
      const root = taggedHash("TapBranch", ...[leafHash, sibling].sort(Buffer.compare));
      const prevoutScript = bitcoinScript.compile([opcodes.OP_2, root]);
      if (parents === null) parents = authenticatedPrevouts(psbt);
      if (!parents || !Buffer.from(parents.scripts[index]).equals(prevoutScript)) return false;
      const { tx, scripts, amounts } = parents;
      const digest = tx.hashForWitnessV1(index, scripts, amounts, Transaction.SIGHASH_DEFAULT, leafHash);
      return verifyShrincsPayment(publicKey, digest, signature);
    } catch {
      // Invalid serialization or an unavailable verifier never authorizes a fee input.
      return false;
    }
  };
}
