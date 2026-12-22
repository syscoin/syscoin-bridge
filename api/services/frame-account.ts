import { concat, getCreate2Address, id, keccak256, sha256, toBeHex, toUtf8Bytes, ZeroHash } from "ethers";
import type { utils } from "syscoinjs-lib";
import type { TransactionReceipt } from "web3-core";
import web3 from "utils/get-web3";

import { implementation, implementationHash, proxy, factory, factoryHash, creationHash } from "./frame-profile";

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
