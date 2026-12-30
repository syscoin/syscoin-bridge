// Run with Node 26.15.1 and a clean Pali checkout as the first argument.
// All inputs are public test data. Never fund these accounts or submit these transactions.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AbiCoder, ZeroHash, concat, getBytes, hexlify, id, keccak256, sha256 } from "ethers";

const pinned = "8194f315df9a267c0f589e6c69e3622f118f2b83";
const root = resolve(process.argv[2]);
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
assert.equal(git("rev-parse", "HEAD"), pinned);
assert.equal(git("status", "--porcelain", "--", "source", "scripts/shrincs-dev"), "");
const load = path => import(pathToFileURL(resolve(root, path)).href);
const { nevmFixture } = await load("scripts/shrincs-dev/nevm-frame-fixture.mjs");
const { createFixtureSigner } = await load("scripts/shrincs-dev/development-signer.mjs");
const { prepareNativeAccountDeployment } = await load("source/wallet/eip8141NativeAccount.mjs");
const wasm = await WebAssembly.compile(readFileSync(resolve(root, "scripts/shrincs-dev/private-signer.wasm")));
const abi = AbiCoder.defaultAbiCoder();
const samples = [];
let shared;
for (const chainId of [57, 5700]) {
  const { fixture, profile } = await nevmFixture(chainId);
  const common = { implementationCode: fixture.implementationCode, factoryCode: fixture.factoryCode };
  if (shared) assert.deepEqual(common, shared);
  shared = common;
  // The transaction fixture uses a nonzero test salt. ERC-6492 uses a separate
  // zero-salt account whose owner commits to its stateless message key.
  const signer = name => createFixtureSigner(wasm,
    createHash("sha384").update("Syscoin/Bridge/Fixture/" + name + "/" + chainId).digest(), false, "zksys");
  const account = await signer("Payment");
  const message = await signer("Message");
  const { data, sender } = prepareNativeAccountDeployment(profile, ZeroHash, {
    publicKey: hexlify(account.publicKey), salt: sha256(message.publicKey),
  }, BigInt(chainId));
  const digest = id("Syscoin/Bridge/Offline/ERC6492/" + chainId);
  const auth = keccak256(abi.encode(["bytes32", "uint256", "address", "uint64", "bytes32"],
    [id("Syscoin/Frame/SHRINCS/Message/v1"), chainId, sender, 0, digest]));
  const signature = concat([sha256(account.publicKey), message.publicKey, message.sign(getBytes(auth))]);
  const wrapped = abi.encode(["address", "bytes", "bytes"], [fixture.factory, data, signature]) + "6492".repeat(16);
  const [birth, , deposit] = fixture.transactions;
  assert.equal(birth.kind, "birth");
  assert.equal(deposit.kind, "deposit");
  samples.push({ chainId, genesisHash: fixture.genesisHash, raw: birth.raw, deposit: deposit.raw,
    sender: sender.toLowerCase(), digest, wrapped });
}
console.log(JSON.stringify({ source: "syscoin/pali-wallet@" + pinned, ...shared, samples }, null, 2));
