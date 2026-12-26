import { Buffer } from "buffer";
import { Interface, ZeroAddress } from "ethers";
import { utils } from "syscoinjs-lib";
import { type FramePins, parseFramePins, sameFramePins } from "utils/frame-mode";
import { assertFrameTransfer, frameTxHash } from "utils/frame-transfer";
import { isValidNevmRecipient } from "utils/nevm-recipient";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { assertSerializedOutboundBurn } from "utils/wallet-burn-intent";
import type { TransferSigningIntent } from "./transfer-signing-intent";

export type FrameWallet = {
  request: (args: { method: string; params?: any[] }) => Promise<unknown>;
};
const abi = new Interface([
  "function freezeBurnP2MR(uint256,address,uint256,bytes32)",
  "function relayTx(uint64,bytes,uint256,uint256[],bytes,bytes,uint256[])",
]);

async function requireChain(wallet: FrameWallet, pins: FramePins) {
  const chainId = "0x" + pins.chainId.toString(16);
  if (await wallet.request({ method: "eth_chainId" }) !== chainId) {
    throw new Error("Switch to the selected NEVM network before continuing.");
  }
}

// Read the selected account again before each approval. Origin, genesis and
// contract checks are made independently by the wallet and by the server.
export async function connectFrame(wallet: FrameWallet, pins: FramePins) {
  const granted = await wallet.request({ method: "eth_requestAccounts", params: [] });
  if (!Array.isArray(granted) || !isValidNevmRecipient(granted[0])) throw new Error("Select a Frame account in Pali.");
  return shareFrame(wallet, pins, granted[0]);
}

export async function shareFrame(wallet: FrameWallet, pins: FramePins, expected: string) {
  await requireChain(wallet, pins);
  const accounts = await wallet.request({ method: "eth_accounts" });
  if (!Array.isArray(accounts) || typeof accounts[0] !== "string" || !isValidNevmRecipient(accounts[0]) ||
      accounts[0].toLowerCase() !== expected.toLowerCase()) {
    throw new Error("Select the NEVM account shown in the transfer, then try again.");
  }
  await requireChain(wallet, pins);
  return accounts[0];
}

type Action =
  | { action: "deposit"; intent: TransferSigningIntent }
  | { action: "relay"; intent: TransferSigningIntent; data: string; preflight: () => Promise<void> };

function frameCall(pins: FramePins, from: string, input: Action) {
  const { intent } = input;
  assertFrameTransfer(intent, pins);
  if (!sameFramePins(pins, intent.frame) || intent.nevmAddress.toLowerCase() !== from.toLowerCase()) {
    throw new Error("The Frame account or bridge network has changed.");
  }
  if (input.action === "deposit") {
    if (intent.type !== "nevm-to-sys" || intent.status !== "freeze-burn-sys" ||
        intent.returnVault?.address.toLowerCase() !== pins.vault || intent.returnVault.chainId !== pins.chainId) {
      throw new Error("The Frame deposit does not match the selected vault.");
    }
    const value = BigInt(toSyscoinBaseUnits(intent.amount)) * BigInt("10000000000");
    return { to: pins.vault, value: "0x" + value.toString(16),
      data: abi.encodeFunctionData("freezeBurnP2MR", [value, ZeroAddress, 0, "0x" + intent.paymentCommitment]) };
  }
  const fields = abi.decodeFunctionData("relayTx", input.data);
  const raw = utils.bitcoinjs.Transaction.fromBuffer(Buffer.from(fields[1].slice(2), "hex"));
  if (intent.type !== "sys-to-nevm" || intent.status !== "submit-proofs" ||
      abi.encodeFunctionData("relayTx", fields) !== input.data || raw.getId() !== intent.relaySourceHash) {
    throw new Error("The Frame relay does not match the authorized burn.");
  }
  assertSerializedOutboundBurn(raw, intent);
  return { to: pins.relay, value: "0x0", data: input.data };
}

export async function sendFrame(wallet: FrameWallet | undefined, pins: FramePins, from: string, input: Action) {
  if (!wallet || !isValidNevmRecipient(from)) throw new Error("Connect your Pali Frame account.");
  const profile = parseFramePins(pins);
  const call = frameCall(profile, from, input);
  if (input.action === "relay") await input.preflight();
  await shareFrame(wallet, profile, from);
  const chainId = "0x" + profile.chainId.toString(16);
  const result = await wallet.request({
    method: "eth_sendTransaction",
    params: [{ chainId, from, ...call }],
  });
  if (!frameTxHash(result)) throw new Error("Pali did not return a valid Frame transaction ID.");
  return result;
}
