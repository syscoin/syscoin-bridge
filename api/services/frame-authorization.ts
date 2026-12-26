import { AbiCoder, concat, dataLength, dataSlice, getCreate2Address, keccak256, toQuantity, ZeroHash } from "ethers";
import { FRAME_SIGNATURE_BYTES, isFrameSignature } from "utils/frame-transfer";
import { contractRPC } from "./contract-rpc";
import { withContractVerificationSlot } from "./contract-verification-limit";
import { creationHash, factory, factoryHash, implementation, implementationHash, proxy } from "./frame-profile";
import { verifier } from "./viem/ERC6492";

const abi = AbiCoder.defaultAbiCoder();
const envelope = ["address", "bytes", "bytes"];
const magic = "0x1626ba7e";
const gas = toQuantity(5_000_000);

function validProof(proof: string) {
  return dataLength(proof) === FRAME_SIGNATURE_BYTES && dataSlice(proof, 80, 81) === "0xff";
}

// ERC-6492 is evaluated only for Pali's pinned CREATE2 birth, including its
// immutable implementation. A transfer cannot supply a verifier or factory.
function validBirth(sender: string, signed: string) {
  if (!signed.endsWith("6492".repeat(16))) return false;
  const body = signed.slice(0, -64);
  const [deployer, data, proof] = abi.decode(envelope, body);
  if (deployer.toLowerCase() !== factory || dataLength(data) !== 32 + 177 + 32 ||
      !validProof(proof) || abi.encode(envelope, [deployer, data, proof]) !== body) return false;
  const init = dataSlice(data, 32);
  return dataSlice(data, 0, 32) === ZeroHash && dataSlice(init, 177) !== ZeroHash &&
    keccak256(dataSlice(init, 0, 177)) === creationHash &&
    getCreate2Address(factory, ZeroHash, keccak256(init)).toLowerCase() === sender;
}

export async function verifyFrameAuthorization(request: {
  sender: string; signature: string; digest: string; chainId: number; genesisHash: string;
}): Promise<boolean> {
  const endpoint = process.env.NEVM_RPC_URL;
  const { sender, signature, digest, chainId, genesisHash } = request;
  if (!endpoint || (chainId !== 57 && chainId !== 5700) || !isFrameSignature(signature) ||
      !/^0x(?!0{40}$)[a-f0-9]{40}$/.test(sender) || !/^0x[a-f0-9]{64}$/.test(digest)) return false;
  const proof = signature.toLowerCase();
  const first = dataLength(proof) !== FRAME_SIGNATURE_BYTES;
  try {
    if (!(first ? validBirth(sender, proof) : validProof(proof))) return false;
  } catch { return false; }

  return withContractVerificationSlot(async beforeRpc => {
    const rpc = contractRPC(endpoint, beforeRpc);
    const blockHash = async (tag: string) => {
      const block = await rpc("eth_getBlockByNumber", [tag, false]) as { hash?: string } | null;
      if (!block?.hash || !/^0x[0-9a-f]{64}$/i.test(block.hash) || block.hash === ZeroHash) throw Error("Missing NEVM block.");
      return block.hash.toLowerCase();
    };
    if (await rpc("eth_chainId", []) !== toQuantity(chainId) || await blockHash("0x0") !== genesisHash) return false;
    const call = first
      ? { gas, data: concat([verifier, abi.encode(["address", "bytes32", "bytes"], [sender, digest, proof])]) }
      : { gas, to: sender, data: concat([magic, abi.encode(["bytes32", "bytes"], [digest, proof])]) };

    // The wallet reviews one finalized owner. Do not authorize an account
    // whose current policy no longer validates that same signature.
    const finalized = await blockHash("finalized");
    const current = await blockHash("latest");
    for (const hash of Array.from(new Set([finalized, current]))) {
      const at = { blockHash: hash, requireCanonical: true };
      const code = async (address: string) => {
        const hex = await rpc("eth_getCode", [address, at]);
        if (typeof hex !== "string") throw Error("Missing NEVM code.");
        return hex.toLowerCase();
      };
      if (keccak256(await code(implementation)) !== implementationHash) return false;
      const account = await code(sender);
      if (account === "0x") {
        if (!first || keccak256(await code(factory)) !== factoryHash ||
            await rpc("eth_getTransactionCount", [sender, at]) !== "0x0") return false;
      } else if (account !== proxy) return false;
      const result = await rpc("eth_call", [call, at]);
      if (result !== (first ? "0x01" : magic.padEnd(66, "0"))) return false;
    }
    return true;
  });
}
