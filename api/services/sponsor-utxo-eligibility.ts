import { ERC20_MANAGER_CONTRACT_ADDRESS, MIN_AMOUNT } from "@constants";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import SyscoinERC20ManagerABI from "@contexts/Transfer/abi/SyscoinERC20Manager";
import {
  ETH_TO_SYS_TRANSFER_STATUS,
  ITransfer,
} from "@contexts/Transfer/types";
import web3 from "utils/get-web3";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { matchesPaymentCommitment, assertMatchingPaymentAddress } from "utils/utxo-account";
import Web3 from "web3";
import type { TransactionReceipt } from "web3-core";
import { AbiItem, toWei } from "web3-utils";
import { assertV2ActivationBlock } from "./sponsor-eligibility";
import { getBridgeActivation } from "./bridge-activation";
import { getSyscoinChainId, normalizeEvmChainId, resolveExpectedEvmChainId } from "utils/network-config";

const getTokenFreezeAbi = (name: string) => SyscoinERC20ManagerABI.find(
  (item) => item.type === "event" && item.name === name
) as AbiItem | undefined;

const normalizeAddress = (address: string) => address.toLowerCase();
const getTopicAddress = (topic: string) =>
  `0x${topic.slice(-40)}`.toLowerCase();

const topicMatchesAssetGuid = (topic: string) => {
  try {
    return BigInt(topic).toString() === SYSX_ASSET_GUID;
  } catch {
    return false;
  }
};

const isSuccessfulReceiptStatus = (status: unknown) =>
  status === true || status === "0x1" || status === "1" || status === 1;

export const assertSponsoredUtxoTransfer = (transfer: ITransfer) => {
  if (transfer.version !== "v2") {
    throw new Error("UTXO sponsorship is only available for V2 transfers");
  }
  if (!transfer.utxoAddress || !transfer.utxoXpub || !transfer.nevmAddress) {
    throw new Error("Missing transfer addresses");
  }
  assertMatchingPaymentAddress(transfer.utxoXpub, transfer.utxoAddress);
  const amountBaseUnits = BigInt(toSyscoinBaseUnits(transfer.amount));
  const minimumBaseUnits = BigInt(toSyscoinBaseUnits(MIN_AMOUNT.toString()));
  if (amountBaseUnits < minimumBaseUnits) {
    throw new Error("Transfer amount is below the bridge minimum");
  }
};

export const assertFreezeBurnMatchesTransfer = async (
  transfer: ITransfer
) => {
  const confirmedFreezeBurn = transfer.logs.find(
    (log) =>
      log.status === ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS &&
      Boolean(log.payload?.data?.transactionHash)
  );
  if (!confirmedFreezeBurn) {
    throw new Error("Freeze and burn must be confirmed before minting SYSX");
  }
  const receipt = await getVerifiedFreezeBurnReceipt(
    transfer, String(confirmedFreezeBurn.payload.data.transactionHash)
  );
  return { blockNumber: receipt.blockNumber, transactionHash: receipt.transactionHash.toLowerCase(),
    ...(receipt.freezeLogIndex !== undefined && { freezeLogIndex: receipt.freezeLogIndex, firstFreezeLogIndex: receipt.firstFreezeLogIndex }) };
};

const entryPoint = "0x433709009b8330fda32311df1c2afa402ed8d009";
const opEvent = Web3.utils.keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");
const beforeExecution = Web3.utils.keccak256("BeforeExecution()");

export type FreezeSelector = { freezeLogIndex?: number; userOpHash?: string };
export function savedFreezeSelector(transfer: ITransfer): FreezeSelector {
  const selector: FreezeSelector = {};
  for (const log of transfer.logs) {
    if (log.status !== ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS && log.status !== ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS) continue;
    const { userOpHash, freezeLogIndex } = log.payload.data ?? {};
    if (freezeLogIndex !== undefined) {
      if (selector.freezeLogIndex !== undefined && selector.freezeLogIndex !== freezeLogIndex) throw new Error("Conflicting freeze event index");
      selector.freezeLogIndex = freezeLogIndex;
    }
    if (userOpHash !== undefined) {
      if (typeof userOpHash !== "string" || (selector.userOpHash && selector.userOpHash !== userOpHash.toLowerCase())) {
        throw new Error("Conflicting UserOperation reference");
      }
      selector.userOpHash = userOpHash.toLowerCase();
    }
  }
  return selector;
}

async function resolveUserOperation(hash: string, sender: string) {
  const tip = await web3.eth.getBlockNumber();
  const logs = await web3.eth.getPastLogs({ address: entryPoint, fromBlock: Math.max(0, tip - 2047), toBlock: tip,
    topics: [opEvent, hash, "0x" + sender.slice(2).toLowerCase().padStart(64, "0")] });
  if (logs.length !== 1 || !/^0x[0-9a-f]{64}$/i.test(logs[0].transactionHash)) {
    throw new Error("No confirmed UserOperation found. Retry after inclusion or enter the containing transaction hash.");
  }
  return logs[0].transactionHash.toLowerCase();
}

// EntryPoint emits BeforeExecution after all validations, then UserOperationEvent at the
// end of each operation. These array positions are receipt-local, while RPC logIndex is block-global.
function userOperationRange(receipt: TransactionReceipt, hash: string, sender: string) {
  if (receipt.to?.toLowerCase() !== entryPoint) {
    throw new Error("UserOperation was not included by the configured EntryPoint");
  }
  const senderTopic = "0x" + sender.slice(2).padStart(64, "0");
  let previousBoundary = -1;
  let range: { lower: number; upper: number } | undefined;
  for (let index = 0; index < receipt.logs.length; index++) {
    const log = receipt.logs[index];
    if (log.address?.toLowerCase() !== entryPoint) continue;
    if (log.topics[0] === beforeExecution) previousBoundary = index;
    if (log.topics[0] !== opEvent) continue;
    if (log.topics[1]?.toLowerCase() === hash.toLowerCase()) {
      // The event data contains nonce, success, actualGasCost and actualGasUsed.
      const success = /^0x[0-9a-f]{256}$/i.test(log.data) && BigInt("0x" + log.data.slice(66, 130)) === BigInt(1);
      if (range || previousBoundary < 0 || log.topics.length !== 4 ||
          log.topics[2]?.toLowerCase() !== senderTopic || !success) {
        throw new Error("UserOperation did not successfully execute for this transfer's account");
      }
      range = { lower: previousBoundary, upper: index };
    }
    previousBoundary = index;
  }
  if (!range) throw new Error("UserOperation is missing from the canonical receipt");
  return range;
}

/** Read only the configured chain; never trust a caller-supplied receipt or RPC. */
export const getVerifiedFreezeBurnReceipt = async (
  transfer: ITransfer, suppliedHash: string, selector: FreezeSelector = savedFreezeSelector(transfer)
) => {
  if (transfer.type !== "nevm-to-sys") {
    throw new Error("Freeze and burn is only available for NEVM to SYS");
  }
  const payment = transfer.paymentCommitment !== undefined;
  if (payment && !matchesPaymentCommitment(transfer.utxoAddress, transfer.paymentCommitment)) throw new Error("Payment commitment does not match destination");
  const tokenFreezeAbi = getTokenFreezeAbi(payment ? "TokenFreezeP2MR" : "TokenFreeze");
  const tokenFreezeSignature = tokenFreezeAbi && web3.eth.abi.encodeEventSignature(tokenFreezeAbi);
  if (!ERC20_MANAGER_CONTRACT_ADDRESS || !tokenFreezeAbi || !tokenFreezeSignature) {
    throw new Error("ERC20 manager contract is not configured");
  }

  if (!/^0x[0-9a-f]{64}$/i.test(suppliedHash)) {
    throw new Error("Invalid freeze and burn transaction hash");
  }
  let transactionHash = suppliedHash.toLowerCase();
  let { userOpHash } = selector;
  const { freezeLogIndex } = selector;
  if ((userOpHash !== undefined && !/^0x[0-9a-f]{64}$/i.test(userOpHash)) ||
      (freezeLogIndex !== undefined && (!Number.isSafeInteger(freezeLogIndex) || freezeLogIndex < 0 || freezeLogIndex > 0xffffffff))) {
    throw new Error("Invalid vault event selector");
  }
  const chainId = await web3.eth.getChainId();
  const expectedChain = resolveExpectedEvmChainId(
    process.env.CHAIN_ID || process.env.NEXT_PUBLIC_CHAIN_ID,
    getSyscoinChainId((process.env.IS_TESTNET ?? process.env.NEXT_PUBLIC_IS_TESTNET) === "true")
  );
  if (!expectedChain || normalizeEvmChainId(chainId) !== expectedChain) {
    throw new Error("NEVM RPC chain does not match the configured network");
  }
  let transaction = await web3.eth.getTransaction(transactionHash);
  if (!transaction && payment) {
    if (userOpHash && userOpHash.toLowerCase() !== transactionHash) throw new Error("Conflicting UserOperation reference");
    userOpHash = transactionHash;
    transactionHash = await resolveUserOperation(userOpHash, transfer.nevmAddress!);
    transaction = await web3.eth.getTransaction(transactionHash);
  }
  const receipt = await web3.eth.getTransactionReceipt(transactionHash);
  if (!transaction || !receipt) {
    throw new Error("Freeze and burn transaction was not found on NEVM");
  }
  const managerAddress = normalizeAddress(ERC20_MANAGER_CONTRACT_ADDRESS);
  const nevmAddress = normalizeAddress(transfer.nevmAddress!);
  const amountWei = toWei(transfer.amount.toString(), "ether");
  const direct = transaction.to?.toLowerCase() === managerAddress;
  // A successful creation has no outer recipient. Its P2MR payout is bound by the vault event below.
  const contractCreation = payment && transaction.to === null && receipt.to === null &&
    typeof receipt.contractAddress === "string" && /^0x[0-9a-f]{40}$/i.test(receipt.contractAddress);
  const matchingRecipient = typeof transaction.to === "string" && /^0x[0-9a-f]{40}$/i.test(transaction.to) &&
    typeof receipt.to === "string" && normalizeAddress(receipt.to) === normalizeAddress(transaction.to);
  if (
    transaction.hash?.toLowerCase() !== transactionHash ||
    receipt.transactionHash?.toLowerCase() !== transactionHash ||
    !/^0x[0-9a-f]{64}$/i.test(receipt.blockHash || "") ||
    transaction.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase() ||
    !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 ||
    transaction.blockNumber !== receipt.blockNumber ||
    !Number.isSafeInteger(receipt.transactionIndex) || receipt.transactionIndex < 0 ||
    transaction.transactionIndex !== receipt.transactionIndex ||
    (!contractCreation && !matchingRecipient) ||
    (!direct && !payment) || (direct && (normalizeAddress(transaction.from) !== nevmAddress || transaction.value !== amountWei)) ||
    !isSuccessfulReceiptStatus(receipt.status)
  ) {
    throw new Error("Freeze and burn transaction does not match this transfer");
  }
  const block = await web3.eth.getBlock(receipt.blockNumber, false);
  if (!block || block.number !== receipt.blockNumber ||
    block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase() ||
    typeof block.transactions?.[receipt.transactionIndex] !== "string" ||
    block.transactions[receipt.transactionIndex].toLowerCase() !== transactionHash) {
    throw new Error("Freeze and burn is not included in the canonical NEVM block");
  }

  if (direct) {
    const freezeMethod = SyscoinERC20ManagerABI.find(
      (item) => item.type === "function" && item.name === (payment ? "freezeBurnP2MR" : "freezeBurn")
    ) as AbiItem;
    const legacyMethod: AbiItem = {
      type: "function", name: "freezeBurnERC20", inputs: [
        { name: "value", type: "uint256" }, { name: "assetGuid", type: "uint64" },
        { name: "syscoinAddr", type: "string" },
      ],
    };
    const selector = transaction.input.slice(0, 10).toLowerCase();
    const method = (payment ? [freezeMethod] : [freezeMethod, legacyMethod]).find(
      (item) => web3.eth.abi.encodeFunctionSignature(item).toLowerCase() === selector
    );
    if (!method) throw new Error("Transaction is not a supported freeze and burn call");
    const call = web3.eth.abi.decodeParameters(method.inputs!, transaction.input.slice(10));
    if (call.value !== amountWei || (payment ? call.paymentCommitment !== "0x" + transfer.paymentCommitment : call.syscoinAddr !== transfer.utxoAddress) ||
      (method === freezeMethod
        ? normalizeAddress(call.assetAddr) !== "0x0000000000000000000000000000000000000000" || call.tokenId !== "0"
        : call.assetGuid !== SYSX_ASSET_GUID)) {
      throw new Error("Freeze and burn call does not match this transfer");
    }
  } else {
    const rules = await getBridgeActivation();
    const { bridgeActivationHeight: activation, nevmStartHeight: start } = rules;
    if (activation === undefined || start === undefined || !Number.isSafeInteger(activation) || !Number.isSafeInteger(start) ||
        activation <= 0 || start < 0 || activation < start || receipt.blockNumber < activation - start + 1) {
      throw new Error("Smart-account bridge deposits require post-activation P2MR vault events");
    }
  }

  const amountSats = toSyscoinBaseUnits(transfer.amount);
  const legacyTopic = web3.eth.abi.encodeEventSignature(getTokenFreezeAbi("TokenFreeze")!);
  const paymentTopic = web3.eth.abi.encodeEventSignature(getTokenFreezeAbi("TokenFreezeP2MR")!);
  if (!payment && receipt.logs.length > 10) throw new Error("Legacy freeze receipt exceeds ten logs");
  const assetTopic = "0x" + BigInt(SYSX_ASSET_GUID).toString(16).padStart(64, "0");
  const freezerTopic = "0x" + nevmAddress.slice(2).padStart(64, "0");
  const firstFreezeLogIndex = receipt.logs.findIndex(log => log.address?.toLowerCase() === managerAddress &&
    (log.topics?.[0] === legacyTopic || log.topics?.[0] === paymentTopic));
  const { lower, upper } = userOpHash
    ? userOperationRange(receipt, userOpHash, nevmAddress)
    : { lower: -1, upper: receipt.logs.length };
  const matchingEvents = receipt.logs.flatMap((log, i) => {
    if (
      !log.address ||
      (!payment && i !== firstFreezeLogIndex) || i <= lower || i >= upper || (freezeLogIndex !== undefined && i !== freezeLogIndex) ||
      log.topics.length !== 3 || (payment && !/^0x[0-9a-f]{128}$/i.test(log.data)) ||
      normalizeAddress(log.address) !== managerAddress ||
      log.topics[0] !== tokenFreezeSignature ||
      (payment
        ? log.topics[1]?.toLowerCase() !== assetTopic || log.topics[2]?.toLowerCase() !== freezerTopic
        : !topicMatchesAssetGuid(log.topics[1]) || getTopicAddress(log.topics[2]) !== nevmAddress)
    ) {
      return [];
    }

    const decoded = web3.eth.abi.decodeLog(
      tokenFreezeAbi.inputs?.filter((input) => !input.indexed) ?? [],
      log.data,
      []
    ) as { satoshiValue?: string; syscoinAddr?: string; paymentCommitment?: string };
    return (
      decoded.satoshiValue?.toString() === amountSats &&
      (payment ? decoded.paymentCommitment === "0x" + transfer.paymentCommitment : decoded.syscoinAddr === transfer.utxoAddress)
    ) ? [i] : [];
  });
  if (!matchingEvents.length) {
    throw new Error("Freeze and burn event does not match this transfer");
  }

  if (matchingEvents.length > 1) throw new Error("Multiple matching vault deposits. Specify the receipt-local freeze event index.");
  return { ...receipt,
    ...(payment && { freezeLogIndex: matchingEvents[0], firstFreezeLogIndex }),
    ...(userOpHash && { userOpHash: userOpHash.toLowerCase() }) };
};

export const assertSponsoredMintEligible = async (
  transfer: ITransfer
) => {
  assertSponsoredUtxoTransfer(transfer);
  const source = await assertFreezeBurnMatchesTransfer(transfer);
  assertV2ActivationBlock(source.blockNumber);
  return source;
};
