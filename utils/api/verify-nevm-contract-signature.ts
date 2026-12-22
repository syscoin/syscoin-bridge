import { hashPersonalMessage } from "ethereumjs-util";
import { contractRPC } from "api/services/contract-rpc";
import Web3 from "utils/web3";
import { withContractVerificationSlot } from "api/services/contract-verification-limit";
import { normalizeEvmChainId } from "utils/network-config";

const abi = new Web3().eth.abi;

const verifyNevmContractSignature = async (
  address: string,
  message: string,
  signature: string,
  chainId: string
): Promise<boolean> => {
  const endpoint = process.env.NEVM_RPC_URL;
  if (!endpoint) return false;
  return withContractVerificationSlot(async beforeRpc => {
    const request = contractRPC(endpoint, beforeRpc);
    if (normalizeEvmChainId(await request("eth_chainId", [])) !== chainId) return false;
    const hash = `0x${hashPersonalMessage(Buffer.from(message, "utf8")).toString("hex")}`;
    const args = abi.encodeParameters(["bytes32", "bytes"], [hash, signature]);
    const data = `0x1626ba7e${args.slice(2)}`;
    const result = await request("eth_call", [{ to: address, data, gas: Web3.utils.numberToHex(250_000) }, "latest"]);
    return typeof result === "string" && /^0x1626ba7e(?:0{56})?$/i.test(result);
  });
};

export default verifyNevmContractSignature;
