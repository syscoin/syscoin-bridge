import { historicalFreezeEvent } from "@contexts/Transfer/abi/historical-freeze";
import { utils as syscoinUtils } from "syscoinjs-lib";
import type { Log, Transaction, TransactionReceipt } from "web3-core";
import type Web3 from "utils/web3";
import managerAbi from "@contexts/Transfer/abi/SyscoinERC20Manager";
import relayAbi from "@contexts/Transfer/relay-abi";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import type { FramePins } from "./frame-mode";
import { toSyscoinBaseUnits } from "./syscoin-amount";
import { isSysxPayoutLog, unfreezeEvent } from "./sysx-payout-log";
import { syscoinTxIdFromWitnessStrippedHex } from "./syscoin-txid";
import { isP2mrPaymentAddress, matchesPaymentCommitment } from "./utxo-account";

type Abi = Web3["eth"]["abi"];
type Envelope = ReturnType<typeof syscoinUtils.decodeFrameTransaction>;
type RpcFrame = {
  mode: string; flags: string; target: string | null; limits: { execution: string; state: string };
  value: string; data: string;
};
type Outcome = { status: string; gasUsed: { execution: string; state: string }; logs: Log[] };
type FrameCall = { tx: Transaction; envelope: Envelope; index: number; frame: Envelope["frames"][number] };
type FrameNetwork = Pick<FramePins, "chainId" | "genesisHash">;
export type FrameDeposit = {
  amount: string; manager?: string; sender?: string; paymentCommitment?: string; destination?: string;
};

const VERIFY = 1, SENDER = 2;
const ZERO = "0x" + "00".repeat(20);
const same = (left: unknown, right: string) => typeof left === "string" && left.toLowerCase() === right.toLowerCase();
const hash32 = (value: unknown): value is string => typeof value === "string" && /^0x[\da-f]{64}$/i.test(value);
const address = (value: unknown): value is string =>
  typeof value === "string" && /^0x[\da-f]{40}$/i.test(value) && value !== ZERO;
const index = (value: number) => Number.isSafeInteger(value) && value >= 0;

function check(valid: unknown, message: string): asserts valid {
  if (!valid) throw new Error(message);
}

// Web3 1.x formats only the outer transaction and receipt. The nested RPC
// quantities (including each frame's own log positions) remain hexadecimal.
function quantity(value: unknown) {
  if (typeof value === "number" && index(value)) return BigInt(value);
  check(typeof value === "string" && /^(?:0x(?:0|[1-9a-f][0-9a-f]*)|0|[1-9]\d*)$/i.test(value),
    "Invalid Frame quantity");
  return BigInt(value);
}

export async function assertFrameNetwork(rpc: Web3["eth"], network: FrameNetwork) {
  check([57, 5700].includes(network.chainId) && hash32(network.genesisHash) &&
    BigInt(network.genesisHash) !== BigInt(0), "NEVM Frame network is not configured");
  const [chain, genesis] = await Promise.all([rpc.getChainId(), rpc.getBlock(0, false)]);
  check(chain === network.chainId && genesis?.number === 0 && same(genesis.hash, network.genesisHash),
    "NEVM Frame network does not match the configured chain and genesis");
}

export async function assertFramePlacement(rpc: Web3["eth"], receipt: TransactionReceipt) {
  const block = await rpc.getBlock(receipt.blockNumber, false);
  check(block?.number === receipt.blockNumber && same(block.hash, receipt.blockHash) &&
    same(block.transactions?.[receipt.transactionIndex], receipt.transactionHash),
  "Frame transaction is not included in the canonical NEVM block");
}

// A type-6 transaction ID commits to elided proof claims and witness digests.
// keccak256(raw) and the hash of the type-stripped RLP are both different.
export function decodeBridgeFrame(raw: string): Envelope {
  check(syscoinUtils.decodeFrameTransaction, "Frame-capable Syscoin SDK required");
  return syscoinUtils.decodeFrameTransaction(raw);
}

export function senderFrame(tx: Transaction, hash: string, network: FrameNetwork, target?: string, sender?: string): FrameCall {
  const rpc = tx as Transaction & {
    type: number; frameProfile: string; raw: string; sender: string; frames: RpcFrame[]; maxTotalFee: string;
  };
  check(address(target) && hash32(hash) && rpc && quantity(rpc.type) === BigInt(6) &&
    rpc.frameProfile === "eip8141" && rpc.to === null && rpc.input === "0x" && same(rpc.hash, hash),
  "Expected a type-6 Frame transaction");
  const envelope = decodeBridgeFrame(rpc.raw);
  check(same(envelope.hash, hash) && quantity(rpc.chainId) === envelope.chainId &&
    envelope.chainId === BigInt(network.chainId) && quantity(rpc.nonce) === envelope.nonce &&
    quantity(rpc.maxTotalFee) === envelope.maxFee && quantity(rpc.maxPriorityFeePerGas) === envelope.tip &&
    same(rpc.sender, envelope.sender) && same(rpc.from, envelope.sender) &&
    (sender === undefined || same(sender, envelope.sender)) &&
    Array.isArray(rpc.frames) && rpc.frames.length === envelope.frames.length,
  "Frame transaction does not match the signed envelope");
  let selected = -1;
  let total = BigInt(0);
  envelope.frames.forEach((frame, i) => {
    const view = rpc.frames[i];
    check(quantity(view.mode) === BigInt(frame.mode) && quantity(view.flags) === BigInt(frame.flags) &&
      (frame.target === null ? view.target === null : same(view.target, frame.target)) &&
      quantity(view.limits.execution) === frame.executionGas && quantity(view.limits.state) === frame.stateGas &&
      quantity(view.value) === frame.value && same(view.data, frame.data), "Inconsistent Frame RPC projection");
    const recipient = frame.target ?? envelope.sender;
    if (recipient !== envelope.sender) total += frame.value;
    if (same(recipient, target)) {
      check(selected === -1 && frame.mode === SENDER, "Expected a unique SENDER call to the bridge target");
      selected = i;
    }
  });
  check(selected !== -1 && quantity(rpc.value) === total, "Missing or inconsistent Frame call");
  const verifiers = envelope.frames.slice(0, selected).filter(frame => frame.mode === VERIFY);
  check(verifiers.some(frame => frame.flags & 2) && verifiers.some(frame => frame.flags & 1),
    "Missing Frame execution or payment approval");
  return { tx, envelope, index: selected, frame: envelope.frames[selected] };
}

function matchLog(log: Log, nested: Log, receipt: TransactionReceipt, position: number) {
  for (const view of [log, nested]) {
    check(view?.removed === false && same(view.transactionHash, receipt.transactionHash) &&
      same(view.blockHash, receipt.blockHash) && quantity(view.blockNumber) === BigInt(receipt.blockNumber) &&
      quantity(view.transactionIndex) === BigInt(receipt.transactionIndex) &&
      quantity(view.logIndex) === BigInt(position), "Invalid Frame log placement");
  }
  check(/^0x[\da-f]{40}$/i.test(log.address) && same(nested.address, log.address) &&
    /^0x(?:[\da-f]{2})*$/i.test(log.data) && same(nested.data, log.data) && Array.isArray(log.topics) &&
    Array.isArray(nested.topics) && log.topics.length <= 4 && log.topics.length === nested.topics.length &&
    log.topics.every((topic, i) => hash32(topic) && same(nested.topics[i], topic)),
  "Frame receipt logs do not agree");
}

export class BridgeFrameExecutionFailed extends Error {
  constructor() {
    super("Bridge Frame call did not succeed");
    Object.setPrototypeOf(this, BridgeFrameExecutionFailed.prototype);
  }
}

export function matchedFrameLogs(call: FrameCall, receipt: TransactionReceipt): Log[] {
  const { tx, envelope, index: selected } = call;
  const rpc = receipt as TransactionReceipt & { type: string; payer: string; frameReceipts: Outcome[] };
  check(rpc && quantity(rpc.type) === BigInt(6) && receipt.to === null && same(receipt.from, envelope.sender) &&
    address(rpc.payer) && same(receipt.transactionHash, envelope.hash) && hash32(receipt.blockHash) &&
    same(tx.blockHash, receipt.blockHash) && index(receipt.blockNumber) && receipt.blockNumber === tx.blockNumber &&
    index(receipt.transactionIndex) && receipt.transactionIndex === tx.transactionIndex &&
    Array.isArray(receipt.logs) && Array.isArray(rpc.frameReceipts) && rpc.frameReceipts.length === envelope.frames.length,
  "Frame receipt does not match the transaction");

  check(envelope.frames.slice(0, selected).some(frame => frame.mode === VERIFY && (frame.flags & 1) &&
    same(rpc.payer, frame.target ?? envelope.sender)), "Frame receipt payer has no matching approval");
  check(syscoinUtils.validateFrameReceipts, "Frame-capable Syscoin SDK required");
  check(syscoinUtils.validateFrameReceipts(envelope, rpc.frameReceipts) === receipt.status, "Invalid Frame receipt summary");
  const selectedLogs: Log[] = [];
  let cursor = 0;
  const first = receipt.logs[0]?.logIndex ?? 0;
  check(index(first), "Invalid Frame log index");
  rpc.frameReceipts.forEach((outcome, i) => {
    for (const nested of outcome.logs) {
      const log = receipt.logs[cursor];
      matchLog(log, nested, receipt, first + cursor);
      if (i === selected) selectedLogs.push(log);
      cursor++;
    }
  });
  check(cursor === receipt.logs.length, "Unexpected logs in Frame receipt");
  // SYSCOIN: report a failed call only after validating the entire receipt.
  // An atomic suffix can roll back this call, but a separate group cannot.
  for (let i = selected; ; i++) {
    if (quantity(rpc.frameReceipts[i].status) !== BigInt(1)) throw new BridgeFrameExecutionFailed();
    if (!(envelope.frames[i].flags & 4)) break;
  }
  return selectedLogs;
}

function paymentLog(call: FrameCall, receipt: TransactionReceipt, manager: string, signatures: string[]) {
  const selected = matchedFrameLogs(call, receipt);
  const payments = receipt.logs.filter((log) => same(log.address, manager) && signatures.includes(log.topics[0]?.toLowerCase()));
  check(payments.length === 1 && selected.includes(payments[0]), "Expected exactly one payment event in the bridge Frame");
  return payments[0];
}

export function assertFrameDeposit(
  abi: Abi, tx: Transaction, hash: string, network: FrameNetwork, deposit: FrameDeposit, receipt?: TransactionReceipt
) {
  const { sender, manager, paymentCommitment, destination, amount } = deposit;
  check(address(sender) && address(manager) && paymentCommitment && /^[0-9a-f]{64}$/.test(paymentCommitment) &&
    !/^0+$/.test(paymentCommitment) && isP2mrPaymentAddress(destination, network.chainId === 5700) &&
    matchesPaymentCommitment(destination, paymentCommitment), "Frame deposit requires the matching P2MR payment address");
  const call = senderFrame(tx, hash, network, manager, sender);
  const sats = toSyscoinBaseUnits(amount);
  const wei = BigInt(sats) * BigInt("10000000000");
  const commitment = "0x" + paymentCommitment;
  const method = managerAbi.find((entry) => entry.name === "freezeBurnP2MR")!;
  check(call.frame.value === wei && same(call.frame.data, abi.encodeFunctionCall(method, [wei.toString(), ZERO, "0", commitment])),
    "Frame freeze call does not match this transfer");
  if (!receipt) return call;
  const signature = abi.encodeEventSignature(managerAbi.find(entry => entry.name === "TokenFreezeP2MR")!);
  const log = paymentLog(call, receipt, manager, [signature, abi.encodeEventSignature(historicalFreezeEvent)]);
  check(log.topics.length === 3 && same(log.topics[0], signature) &&
    same(log.topics[1], abi.encodeParameter("uint64", SYSX_ASSET_GUID)) &&
    same(log.topics[2], abi.encodeParameter("address", sender.toLowerCase())) &&
    same(log.data, abi.encodeParameters(["uint256", "bytes32"], [sats, commitment])),
  "Frame freeze event does not match this transfer");
  return call;
}

export function frameRelayCall(
  abi: Abi, tx: Transaction, hash: string, network: FrameNetwork, relay?: string, sender?: string
) {
  const call = senderFrame(tx, hash, network, relay, sender);
  const method = relayAbi.find((entry) => entry.name === "relayTx")!;
  const input = call.frame.data;
  check(!call.frame.value && same(input.slice(0, 10), abi.encodeFunctionSignature(method)),
    "Expected a Frame bridge relay call");
  const decoded = abi.decodeParameters(method.inputs!, input.slice(10));
  check(same(input, abi.encodeFunctionCall(method, method.inputs!.map((_, i) => decoded[i]))),
    "Noncanonical Frame relay call");
  return { call, burn: syscoinTxIdFromWitnessStrippedHex(decoded._txBytes) };
}

export function framePayoutLog(
  abi: Abi, call: FrameCall, receipt: TransactionReceipt, manager: string | undefined, recipient: string | undefined, sats: string
) {
  check(address(manager), "Missing NEVM manager");
  const log = paymentLog(call, receipt, manager, [abi.encodeEventSignature(unfreezeEvent)]);
  check(isSysxPayoutLog(abi, log, manager, recipient, sats), "Frame payout does not match this transfer");
  return log;
}
