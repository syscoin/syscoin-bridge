import { assertPaliFrameAccount } from "./frame-account";
import { ERC20_MANAGER_CONTRACT_ADDRESS, MIN_AMOUNT } from "@constants";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import SyscoinERC20ManagerABI from "@contexts/Transfer/abi/SyscoinERC20Manager";
import {
  ETH_TO_SYS_TRANSFER_STATUS,
  ITransfer,
} from "@contexts/Transfer/types";
import web3 from "utils/get-web3";
import { configuredFramePins } from "utils/frame-mode";
import { assertFrameDeposit, assertFrameNetwork, assertFramePlacement } from "utils/frame-receipt";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { matchesPaymentCommitment, assertMatchingPaymentAddress } from "utils/utxo-account";
import { AbiItem, toWei } from "web3-utils";
import { assertV2ActivationBlock } from "./sponsor-eligibility";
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
): Promise<{ blockNumber: number; transactionHash: string }> => {
  const receipt = await getConfirmedFreezeReceipt(transfer);
  return { blockNumber: receipt.blockNumber, transactionHash: receipt.transactionHash.toLowerCase() };
};

export const getConfirmedFreezeReceipt = async (transfer: ITransfer) => {
  const confirmedFreezeBurn = transfer.logs.find(
    (log) =>
      log.status === ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS &&
      Boolean(log.payload?.data?.transactionHash)
  );
  if (!confirmedFreezeBurn) {
    throw new Error("Freeze and burn must be confirmed before minting SYSX");
  }
  return getVerifiedFreezeBurnReceipt(transfer, String(confirmedFreezeBurn.payload.data.transactionHash));
};

/** Read only the configured chain; never trust a caller-supplied receipt or RPC. */
export const getVerifiedFreezeBurnReceipt = async (
  transfer: ITransfer, suppliedHash: string
) => {
  if (transfer.type !== "nevm-to-sys") {
    throw new Error("Freeze and burn is only available for NEVM to SYS");
  }
  const payment = transfer.paymentCommitment !== undefined;
  if (payment && !matchesPaymentCommitment(transfer.utxoAddress, transfer.paymentCommitment)) throw new Error("Payment commitment does not match destination");
  const tokenFreezeAbi = getTokenFreezeAbi("TokenFreeze");
  const tokenFreezeSignature = tokenFreezeAbi && web3.eth.abi.encodeEventSignature(tokenFreezeAbi);
  if (!ERC20_MANAGER_CONTRACT_ADDRESS || !tokenFreezeAbi || !tokenFreezeSignature) {
    throw new Error("ERC20 manager contract is not configured");
  }

  if (!/^0x[0-9a-f]{64}$/i.test(suppliedHash)) {
    throw new Error("Invalid freeze and burn transaction hash");
  }
  const transactionHash = suppliedHash.toLowerCase();
  const pins = configuredFramePins();
  if (pins) {
    await assertFrameNetwork(web3.eth, pins);
    const [transaction, receipt] = await Promise.all([
      web3.eth.getTransaction(transactionHash), web3.eth.getTransactionReceipt(transactionHash),
    ]);
    if (!transaction || !receipt) throw new Error("Frame deposit was not found on NEVM");
    const call = assertFrameDeposit(web3.eth.abi, transaction, transactionHash, pins, {
      manager: pins.vault, sender: transfer.nevmAddress, destination: transfer.utxoAddress,
      amount: transfer.amount, paymentCommitment: transfer.paymentCommitment,
    }, receipt);
    await assertPaliFrameAccount(call, receipt);
    await assertFramePlacement(web3.eth, receipt);
    return receipt;
  }
  if (payment) throw new Error("P2MR return deposits require a verified NEVM Frame receipt.");
  const [transaction, receipt, chainId] = await Promise.all([
    web3.eth.getTransaction(transactionHash),
    web3.eth.getTransactionReceipt(transactionHash),
    web3.eth.getChainId(),
  ]);
  const expectedChain = resolveExpectedEvmChainId(
    process.env.CHAIN_ID || process.env.NEXT_PUBLIC_CHAIN_ID,
    getSyscoinChainId((process.env.IS_TESTNET ?? process.env.NEXT_PUBLIC_IS_TESTNET) === "true")
  );
  if (!expectedChain || normalizeEvmChainId(chainId) !== expectedChain) {
    throw new Error("NEVM RPC chain does not match the configured network");
  }
  if (!transaction || !receipt) {
    throw new Error("Freeze and burn transaction was not found on NEVM");
  }
  const managerAddress = normalizeAddress(ERC20_MANAGER_CONTRACT_ADDRESS);
  const nevmAddress = normalizeAddress(transfer.nevmAddress!);
  const amountWei = toWei(transfer.amount.toString(), "ether");
  if (
    transaction.hash?.toLowerCase() !== transactionHash ||
    receipt.transactionHash?.toLowerCase() !== transactionHash ||
    !/^0x[0-9a-f]{64}$/i.test(receipt.blockHash || "") ||
    transaction.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase() ||
    !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 ||
    transaction.blockNumber !== receipt.blockNumber ||
    !Number.isSafeInteger(receipt.transactionIndex) || receipt.transactionIndex < 0 ||
    transaction.transactionIndex !== receipt.transactionIndex ||
    !transaction.to ||
    normalizeAddress(transaction.to) !== managerAddress ||
    normalizeAddress(transaction.from) !== nevmAddress ||
    transaction.value !== amountWei ||
    !isSuccessfulReceiptStatus(receipt.status) ||
    !receipt.to ||
    normalizeAddress(receipt.to) !== managerAddress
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

  const freezeMethod = SyscoinERC20ManagerABI.find(
    (item) => item.type === "function" && item.name === "freezeBurn"
  ) as AbiItem;
  const legacyMethod: AbiItem = {
    type: "function", name: "freezeBurnERC20", inputs: [
      { name: "value", type: "uint256" }, { name: "assetGuid", type: "uint64" },
      { name: "syscoinAddr", type: "string" },
    ],
  };
  const selector = transaction.input.slice(0, 10).toLowerCase();
  const method = [freezeMethod, legacyMethod].find(
    (item) => web3.eth.abi.encodeFunctionSignature(item).toLowerCase() === selector
  );
  if (!method) throw new Error("Transaction is not a supported freeze and burn call");
  const call = web3.eth.abi.decodeParameters(method.inputs!, transaction.input.slice(10));
  if (call.value !== amountWei || call.syscoinAddr !== transfer.utxoAddress ||
    (method === freezeMethod
      ? normalizeAddress(call.assetAddr) !== "0x0000000000000000000000000000000000000000" || call.tokenId !== "0"
      : call.assetGuid !== SYSX_ASSET_GUID)) {
    throw new Error("Freeze and burn call does not match this transfer");
  }

  const amountSats = toSyscoinBaseUnits(transfer.amount);
  const paymentTopic = web3.eth.abi.encodeEventSignature(getTokenFreezeAbi("TokenFreezeP2MR")!);
  const freezes = receipt.logs.filter(log => log.address?.toLowerCase() === managerAddress &&
    (log.topics?.[0] === tokenFreezeSignature || log.topics?.[0] === paymentTopic));
  const event = freezes[0];
  if (receipt.logs.length > 10) throw new Error("Legacy freeze receipt exceeds ten logs");
  const matchesTopics = event?.topics.length === 3 && event.topics[0] === tokenFreezeSignature &&
    topicMatchesAssetGuid(event.topics[1]) && getTopicAddress(event.topics[2]) === nevmAddress;
  if (!matchesTopics) throw new Error("Freeze and burn event does not match this transfer");

  const decoded = web3.eth.abi.decodeLog(
    tokenFreezeAbi.inputs?.filter(input => !input.indexed) ?? [], event.data, []
  );
  if (decoded.satoshiValue?.toString() !== amountSats ||
      decoded.syscoinAddr !== transfer.utxoAddress) {
    throw new Error("Freeze and burn event does not match this transfer");
  }

  return receipt;
};

export const assertSponsoredMintEligible = async (
  transfer: ITransfer
): Promise<{ blockNumber: number; transactionHash: string }> => {
  assertSponsoredUtxoTransfer(transfer);
  const source = await assertFreezeBurnMatchesTransfer(transfer);
  assertV2ActivationBlock(source.blockNumber);
  return source;
};
