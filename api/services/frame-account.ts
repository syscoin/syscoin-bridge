import { concat, getCreate2Address, id, keccak256, sha256, toBeHex, toUtf8Bytes, ZeroHash } from "ethers";
import type { utils } from "syscoinjs-lib";
import type { TransactionReceipt } from "web3-core";
import web3 from "utils/get-web3";

// Pin the same minimal proxy, native owner implementation, and CREATE2 bootstrap as
// Pali. An ordinary type-6 transaction can authorize a different account policy.
const implementation = "0x70b7426e91eeecda5f91dccd43165d074a93e6ce";
const implementationHash = "0x595a11f9aae5625bc7f056e1477775dc956e6c35fca523e258021af91eb201f9";
const proxy = "0x363d3d373d3d3d363d73" + implementation.slice(2) + "5af43d82803e903d91602b57fd5bf3";
const factory = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
const factoryHash = "0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989";
const creationHash = "0x93be04731d88f479e84abd3b3246166900db91fbdb1b427763a6ecfed45e9d78";
const shrincs = "0x0000000000000000000000000000000000000102";
const tag = sha256(toUtf8Bytes("Syscoin/Frame/SHRINCS/AccountKey/v1"));
const rotate = id("rotateCommitment(bytes32)").slice(0, 10);
type Envelope = ReturnType<typeof utils.decodeFrameTransaction>;

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Expected a Pali native SHRINCS Frame account");
}

// Sysgeth verifies the witness and native account opening. Constrain the signed
// claim and account program to the supported single-owner profile, including
// the first transaction where the proxy does not exist in the parent block.
export async function assertPaliFrameAccount(
  { envelope, index }: { envelope: Envelope; index: number },
  receipt: TransactionReceipt
): Promise<void> {
  const { chainId, sender, nonce, frames } = envelope;
  const birth = frames.length === 5;
  const rpc = receipt as TransactionReceipt & { payer: string };
  check((birth || frames.length === 4) && index === frames.length - 1 &&
    receipt.status === true && rpc.payer.toLowerCase() === sender &&
    (chainId === BigInt(57) || chainId === BigInt(5700)));
  const proof = frames[0], verify = frames[index - 2], roll = frames[index - 1];
  const openingKey = "0x" + verify.data.slice(66, 162);
  const successor = verify.data.slice(162);
  check(proof.mode === 3 && proof.flags === 0 && proof.target === shrincs &&
    [548, 564, 580, 5777].includes((proof.data.length - 2) / 2 - 112) &&
    verify.mode === 1 && verify.flags === 3 && verify.target === null && verify.data.length === 226 &&
    proof.data.startsWith(concat([sha256(openingKey), ZeroHash, openingKey])) &&
    roll.mode === 2 && roll.flags === 0 && roll.target === null && roll.value === BigInt(0) &&
    successor !== ZeroHash.slice(2) && roll.data === rotate + successor &&
    frames[index].mode === 2 && frames[index].flags === 0);
  const at = receipt.blockNumber;
  if (birth) {
    const deploy = frames[1];
    const salt = deploy.data.slice(0, 66);
    const init = "0x" + deploy.data.slice(66);
    const owner = sha256(concat([tag, tag, toBeHex(chainId, 32), toBeHex(0, 8), verify.data.slice(0, 66), sha256(openingKey)]));
    check(nonce === BigInt(0) && deploy.mode === 0 && deploy.flags === 0 && deploy.target === factory &&
      keccak256(init.slice(0, -64)) === creationHash && init.endsWith(owner.slice(2)) &&
      getCreate2Address(factory, salt, keccak256(init)).toLowerCase() === sender &&
      keccak256(await web3.eth.getCode(factory, at)) === factoryHash);
  }
  const view = (signature: string) => web3.eth.call({ to: sender, data: id(signature).slice(0, 10) }, at);
  // A later transfer in this block may already have rolled the owner again.
  // The signed VERIFY and rotate frames bind this transaction's successor.
  const [code, runtime, validator, recovery, approval] = await Promise.all([
    web3.eth.getCode(sender, at), web3.eth.getCode(implementation, at),
    view("validator()"), view("recoveryModule()"), view("approvalCommitment()"),
  ]);
  check(code.toLowerCase() === proxy && keccak256(runtime) === implementationHash &&
    validator === ZeroHash && recovery === ZeroHash && approval === ZeroHash);
}
