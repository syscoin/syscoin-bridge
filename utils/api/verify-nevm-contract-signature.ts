import { hashPersonalMessage } from "ethereumjs-util";
import Web3 from "web3";
import { withContractVerificationSlot } from "api/services/contract-verification-limit";
import { normalizeEvmChainId } from "utils/network-config";

const abi = new Web3().eth.abi;

async function rpc(url: URL, headers: Headers, method: string, params: unknown[], signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal, cache: "no-store",
  });
  if (!response.ok) throw new Error("NEVM verification RPC unavailable");
  const reply = await response.json();
  if (reply?.id !== 1 || reply.jsonrpc !== "2.0" || reply.error || !Object.hasOwn(reply, "result")) {
    throw new Error("Invalid NEVM verification RPC response");
  }
  return reply.result;
}

const verifyNevmContractSignature = async (
  address: string,
  message: string,
  signature: string,
  chainId: string
): Promise<boolean> => {
  const endpoint = process.env.NEVM_RPC_URL;
  if (!endpoint) return false;
  return withContractVerificationSlot(async beforeRpc => {
    const url = new URL(endpoint);
    const headers = new Headers({ "Content-Type": "application/json" });
    if (url.username || url.password) {
      const credentials = decodeURIComponent(url.username) + ":" + decodeURIComponent(url.password);
      headers.set("Authorization", "Basic " + Buffer.from(credentials).toString("base64"));
      url.username = url.password = "";
    }
    if (normalizeEvmChainId(await rpc(url, headers, "eth_chainId", [], beforeRpc())) !== chainId) return false;
    const hash = `0x${hashPersonalMessage(Buffer.from(message, "utf8")).toString("hex")}`;
    const args = abi.encodeParameters(["bytes32", "bytes"], [hash, signature]);
    const data = `0x1626ba7e${args.slice(2)}`;
    // Larger multisig proofs cost more to verify as well as to transmit. Cap the work of each RPC.
    const calldataBytes = (data.length - 2) / 2;
    const gas = Math.min(3_000_000, 250_000 + 100 * calldataBytes);
    const result = await rpc(url, headers, "eth_call", [{ to: address, data, gas: Web3.utils.numberToHex(gas) }, "latest"], beforeRpc());
    return typeof result === "string" && /^0x1626ba7e(?:0{56})?$/i.test(result);
  });
};

export default verifyNevmContractSignature;
