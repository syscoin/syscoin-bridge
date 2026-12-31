import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import { AbiCoder, concat, dataSlice, decodeRlp, getCreate2Address, keccak256, toQuantity, ZeroHash } from "ethers";
import { withContractVerificationSlot } from "../contract-verification-limit";
import { verifyFrameAuthorization } from "../frame-authorization";
import { factory, implementation, proxy } from "../frame-profile";
import { TransferCreateLimitError } from "../transfer-create-quota";
import { verifier } from "../viem/ERC6492";
import birth from "./fixtures/pali-frame-birth.json";

jest.mock("../contract-verification-limit", () => ({ withContractVerificationSlot: jest.fn() }));
const slot = jest.mocked(withContractVerificationSlot);
const abi = AbiCoder.defaultAbiCoder();
const genesisHash = "0x" + "11".repeat(32);
const finalized = "0x" + "22".repeat(32);
const latest = "0x" + "33".repeat(32);
const digest = "0x" + "44".repeat(32);
const magic = "0x1626ba7e";
const gas = toQuantity(5_000_000);

// Use the public bootstrap bytes with Pali's zero deployment salt. These
// tests check the RPC inputs and results, with synthetic signature bytes.
const frames = decodeRlp(dataSlice(birth.samples[0].raw, 1))[4] as string[][];
const init = dataSlice(frames[1][5], 32);
const sender = getCreate2Address(factory, ZeroHash, keccak256(init)).toLowerCase();
const proof = "0x" + "56".repeat(80) + "ff" + "78".repeat(5776);
const wrap = (address = factory, data = concat([ZeroHash, init]), signature = proof) =>
  abi.encode(["address", "bytes", "bytes"], [address, data, signature]) + "6492".repeat(16);
const request = { sender, digest, chainId: 57, genesisHash, signature: proof };
const at = (blockHash: string) => ({ blockHash, requireCanonical: true });
const calls = jest.fn<(call: unknown, block: unknown) => string>();
let code: Record<string, string>;
let blocks: Record<string, string>;
let nonce: string;
let chain: string;

beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(process, "env", { ...process.env, NEVM_RPC_URL: "https://offline.invalid" });
  code = { [sender]: proxy, [implementation]: birth.implementationCode, [factory]: birth.factoryCode };
  blocks = { "0x0": genesisHash, finalized, latest };
  nonce = "0x0";
  chain = "0x39";
  calls.mockReturnValue(magic.padEnd(66, "0"));
  slot.mockImplementation(verify => verify(() => new AbortController().signal));
  jest.spyOn(global, "fetch").mockImplementation(async (_, options) => {
    const { method, params, id } = JSON.parse(String(options?.body));
    let result;
    switch (method) {
      case "eth_chainId": result = chain; break;
      case "eth_getBlockByNumber": result = { hash: blocks[params[0]] }; break;
      case "eth_getCode": result = code[params[0]]; break;
      case "eth_getTransactionCount": result = nonce; break;
      case "eth_call": result = calls(params[0], params[1]); break;
      default: throw new Error("Unexpected wallet RPC: " + method);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });
});
afterEach(() => { jest.restoreAllMocks(); });

it("checks the exact ERC-1271 digest and proof at both canonical snapshots under one verification lease", async () => {
  await expect(verifyFrameAuthorization(request)).resolves.toBe(true);
  expect(slot).toHaveBeenCalledTimes(1);
  const data = concat([magic, abi.encode(["bytes32", "bytes"], [digest, proof])]);
  expect(calls.mock.calls).toEqual([finalized, latest].map(hash => [{ to: sender, data, gas }, at(hash)]));
  for (const [, options] of jest.mocked(fetch).mock.calls) {
    const { method, params } = JSON.parse(String(options?.body));
    if (method === "eth_getCode") expect([at(finalized), at(latest)]).toContainEqual(params[1]);
    expect(options).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
  }
});

it("simulates a first-use ERC-6492 deployment without broadcasting and deduplicates equal heads", async () => {
  code[sender] = "0x";
  blocks.latest = finalized;
  const signature = wrap();
  calls.mockReturnValue("0x01");
  await expect(verifyFrameAuthorization({ ...request, signature })).resolves.toBe(true);
  const data = concat([verifier, abi.encode(["address", "bytes32", "bytes"], [sender, digest, signature])]);
  expect(calls.mock.calls).toEqual([[{ data, gas }, at(finalized)]]);
  const reads = jest.mocked(fetch).mock.calls.map(([, options]) => JSON.parse(String(options?.body)));
  expect(reads).toContainEqual(expect.objectContaining({ method: "eth_getCode", params: [factory, at(finalized)] }));
  expect(reads).toContainEqual(expect.objectContaining({ method: "eth_getTransactionCount", params: [sender, at(finalized)] }));
});

it.each(birth.samples)("accepts Pali first-use and deployed message encodings on $chainId", async sample => {
  chain = toQuantity(sample.chainId);
  blocks["0x0"] = sample.genesisHash;
  code[sample.sender] = "0x";
  calls.mockReturnValue("0x01");
  const input = { sender: sample.sender, chainId: sample.chainId, genesisHash: sample.genesisHash,
    digest: sample.digest, signature: sample.wrapped };
  await expect(verifyFrameAuthorization(input)).resolves.toBe(true);
  const [, , inner] = abi.decode(["address", "bytes", "bytes"], sample.wrapped.slice(0, -64));
  code[sample.sender] = proxy;
  calls.mockReturnValue(magic.padEnd(66, "0"));
  await expect(verifyFrameAuthorization({ ...input, signature: inner })).resolves.toBe(true);
  expect(calls).toHaveBeenCalledTimes(4);
});

it("rejects invalid results at either snapshot and distinguishes the two verifier return formats", async () => {
  calls.mockReturnValueOnce("0x01");
  await expect(verifyFrameAuthorization(request)).resolves.toBe(false);
  calls.mockReturnValueOnce(magic.padEnd(66, "0")).mockReturnValueOnce("0xffffffff".padEnd(66, "0"));
  await expect(verifyFrameAuthorization(request)).resolves.toBe(false);
  code[sender] = "0x";
  await expect(verifyFrameAuthorization({ ...request, signature: wrap() })).resolves.toBe(false);
});

it("rejects an unsupported account, code, factory, or occupied address before simulating", async () => {
  await expect(verifyFrameAuthorization({ ...request, chainId: 5700 })).resolves.toBe(false);
  await expect(verifyFrameAuthorization({ ...request, genesisHash: latest })).resolves.toBe(false);
  code[sender] = "0x1234";
  await expect(verifyFrameAuthorization(request)).resolves.toBe(false);
  code[sender] = "0x";
  await expect(verifyFrameAuthorization(request)).resolves.toBe(false);
  const first = { ...request, signature: wrap() };
  nonce = "0x1";
  await expect(verifyFrameAuthorization(first)).resolves.toBe(false);
  nonce = "0x0";
  code[factory] = "0x";
  await expect(verifyFrameAuthorization(first)).resolves.toBe(false);
  code[sender] = proxy;
  code[implementation] = "0x";
  await expect(verifyFrameAuthorization(request)).resolves.toBe(false);
  expect(calls).not.toHaveBeenCalled();
});

it("rejects malformed proof and CREATE2 envelopes before reserving any RPC capacity", async () => {
  const wrongSuite = proof.slice(0, 162) + "00" + proof.slice(164);
  for (const signature of [
    "0x", digest, proof + "00", wrongSuite, wrap(factory, undefined, wrongSuite), wrap(sender),
    wrap(factory, concat([digest, init])), wrap(factory, concat([ZeroHash, dataSlice(init, 0, 177), ZeroHash])),
    wrap(factory, concat([ZeroHash, "0x00", dataSlice(init, 1)])), wrap().slice(0, -2) + "00",
    wrap().slice(0, -66) + "ff" + "6492".repeat(16),
  ]) await expect(verifyFrameAuthorization({ ...request, signature })).resolves.toBe(false);
  await expect(verifyFrameAuthorization({ ...request, sender: implementation, signature: wrap() })).resolves.toBe(false);
  expect(slot).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("propagates shared contract verification capacity limits before any RPC", async () => {
  const exhausted = new TransferCreateLimitError(1);
  slot.mockRejectedValueOnce(exhausted);
  await expect(verifyFrameAuthorization(request)).rejects.toBe(exhausted);
  expect(fetch).not.toHaveBeenCalled();
});
