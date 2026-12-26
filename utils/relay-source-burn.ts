import type Web3 from "utils/web3";
import relayAbi from "@contexts/Transfer/relay-abi";
import { syscoinTxIdFromWitnessStrippedHex } from "./syscoin-txid";

const relayTx = relayAbi.find((item) => item.name === "relayTx")!;

export function decodeRelaySourceBurn(
  abi: Web3["eth"]["abi"], transaction: { to: string | null; input: string }, relayAddress?: string
): string | undefined {
  if (!relayAddress || transaction.to?.toLowerCase() !== relayAddress.toLowerCase() ||
    transaction.input?.slice(0, 10).toLowerCase() !== abi.encodeFunctionSignature(relayTx).toLowerCase()) return undefined;
  try {
    const call = abi.decodeParameters(relayTx.inputs!, transaction.input.slice(10));
    return syscoinTxIdFromWitnessStrippedHex(call._txBytes);
  } catch {
    return undefined;
  }
}
