import { assertPaliFrameAccount } from "./frame-account";
import { ERC20_MANAGER_CONTRACT_ADDRESS, RELAY_CONTRACT_ADDRESS } from "@constants";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { ITransfer } from "@contexts/Transfer/types";
import { utils as syscoinUtils } from "syscoinjs-lib";
import web3 from "utils/get-web3";
import { getLiveUtxoTransaction } from "utils/live-utxo-transaction";
import { getCoreChainLocks } from "utils/core-chainlock";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { getNevmPayoutFinality } from "utils/nevm-payout-finality";
import { isSysxPayoutLog } from "utils/sysx-payout-log";
import { decodeRelaySourceBurn } from "utils/relay-source-burn";
import { MAINNET_BLOCKBOOK_URL, resolveUtxoBlockbookUrl } from "utils/syscoin-urls";
import { isP2mrPaymentAddress } from "utils/utxo-account";
import { assertMintTransactionHash, MintTransactionProof } from "./mint-transaction-proof";
import { assertFreezeBurnMatchesTransfer, getConfirmedFreezeReceipt } from "./sponsor-utxo-eligibility";
import { configuredFramePins } from "utils/frame-mode";
import { assertFrameNetwork, assertFramePlacement, framePayoutLog, frameRelayCall } from "utils/frame-receipt";
import { ReturnFinalityPending, TransferValidationError, transferVerificationError } from "./transfer-validation";

// The Syscoin decoder is the same dependency used internally by syscoinjs-lib.
const { bufferUtils } = require("syscointx-js") as {
  bufferUtils: {
    deserializeMintSyscoin: (payload: Buffer) => MintTransactionProof & { blockhash: Buffer; txpath: Buffer };
  };
};

// This existing backend utility is omitted from the local syscoinjs-lib typings.
type UtxoAccount = { tokens?: { type: string; name: string }[] };
const { fetchBackendAccount } = syscoinUtils as typeof syscoinUtils & {
  fetchBackendAccount: (
    url: string, xpub: string, options: string, isXpub: boolean
  ) => Promise<UtxoAccount | undefined>;
};

export type UtxoEntry = {
  txid?: string;
  vout?: number;
  n: number;
  addresses?: string[];
  value: string;
  assetInfo?: { assetGuid: string; value: string };
};
export type UtxoTransaction = {
  txid: string;
  confirmations: number;
  tokenType: string;
  hex: string;
  vin: UtxoEntry[];
  vout: UtxoEntry[];
};

type AccountAddressLookup = (xpub: string) => Promise<ReadonlySet<string>>;

export const requireEvidence = (valid: unknown, message: string): void => {
  if (!valid) {
    throw new TransferValidationError(message);
  }
};
const sameAddress = (left?: string | null, right?: string | null) =>
  Boolean(left && right && left.toLowerCase() === right.toLowerCase());
const successful = (status: unknown) =>
  status === true || status === 1 || status === "1" || status === "0x1";

const transactionHash = (
  transfer: ITransfer,
  status: string,
  field: "tx" | "hash"
): string => {
  const hash = transfer.logs.find(
    (log) => log.status === status && typeof log.payload?.data?.[field] === "string"
  )?.payload.data[field];
  const pattern = field === "tx" ? /^[a-f0-9]{64}$/i : /^0x[a-f0-9]{64}$/i;
  requireEvidence(typeof hash === "string" && pattern.test(hash), `Missing ${status} transaction`);
  return hash.toLowerCase();
};

export const blockbookUrl = () => resolveUtxoBlockbookUrl(process.env.UTXO_RPC_URL) ??
    resolveUtxoBlockbookUrl(process.env.UTXO_EXPLORER) ?? MAINNET_BLOCKBOOK_URL;

const derivedAddresses = (account?: UtxoAccount) => new Set(
  (account?.tokens ?? []).filter((token) => token.type === "XPUBAddress").map((token) => token.name)
);

export const getDerivedUtxoAddresses = async (account: string) =>
  isP2mrPaymentAddress(account) ? new Set([account]) :
    derivedAddresses(await fetchBackendAccount(blockbookUrl(), account, "details=tokens&tokens=used", true));

export const getHistoryUtxoAddresses = async (account: string, tokens: "used" | "derived") => {
  if (isP2mrPaymentAddress(account)) return new Set([account]);
  const response = await fetch(
    `${blockbookUrl()}/api/v2/xpub/${encodeURIComponent(account)}?details=tokens&tokens=${tokens}`,
    { signal: AbortSignal.timeout(2_000) }
  );
  return derivedAddresses(response.ok ? await response.json() as UtxoAccount : undefined);
};

const fetchUtxoTransaction = async (hash: string, tokenType: string) => {
  const [tx, live] = await Promise.all([
    syscoinUtils.fetchBackendRawTx(blockbookUrl(), hash) as unknown as Promise<UtxoTransaction>,
    getLiveUtxoTransaction(blockbookUrl(), hash, AbortSignal.timeout(5_000)),
  ]);
  requireEvidence(
    live && live.confirmations >= 1 && tx && tx.txid?.toLowerCase() === hash &&
      tx.tokenType === tokenType && Array.isArray(tx.vin) && Array.isArray(tx.vout),
    "Transfer transaction is not confirmed on Syscoin"
  );
  return { ...tx, confirmations: live!.confirmations, hex: live!.hex };
};

const isSysx = (entry: UtxoEntry, amount?: string) =>
  String(entry.assetInfo?.assetGuid) === SYSX_ASSET_GUID &&
  (amount === undefined || entry.assetInfo?.value === amount);

export const assertAccountInputs = async (
  transfer: ITransfer, inputs: UtxoEntry[],
  message = "Source transaction does not match the transfer account",
  lookupAccount: AccountAddressLookup = getDerivedUtxoAddresses
) => {
  if (isP2mrPaymentAddress(transfer.utxoXpub)) {
    requireEvidence(transfer.utxoXpub === transfer.utxoAddress && inputs.length > 0 &&
      inputs.every((input) => input.addresses?.length === 1 && input.addresses[0] === transfer.utxoAddress),
    message);
    return;
  }
  const addresses = new Set([transfer.utxoAddress]);
  const matches = () => inputs.length > 0 && inputs.every((input) =>
    input.addresses?.some((address) => addresses.has(address))
  );
  if (matches()) return;
  if (transfer.utxoXpub) {
    (await lookupAccount(transfer.utxoXpub)).forEach((address) => addresses.add(address));
  }
  requireEvidence(matches(), message);
};

export const sysxInputs = (burn: UtxoTransaction) => burn.vin.filter((input) => isSysx(input));

export const assertAccountSysxInputs = async (
  transfer: ITransfer, burn: UtxoTransaction, lookupAccount?: AccountAddressLookup
) =>
  assertAccountInputs(transfer, sysxInputs(burn), "SYSX source burn does not match the transfer account", lookupAccount);

export const relaySourceBurn = (transaction: { to: string | null; input: string }) => {
  const burn = decodeRelaySourceBurn(web3.eth.abi, transaction, RELAY_CONTRACT_ADDRESS);
  if (!burn) throw new TransferValidationError("Proof submission does not call the bridge relay");
  return burn;
};

export { unfreezeEvent } from "utils/sysx-payout-log";

export const payoutMatches = (
  log: { address: string; topics: string[]; data: string }, recipient: string, amount: string
) => isSysxPayoutLog(web3.eth.abi, log, ERC20_MANAGER_CONTRACT_ADDRESS, recipient, amount);

export const successfulRelayReceipt = (
  receipt: { status: unknown; blockNumber: number; to: string; transactionHash: string } | null, hash: string
) => Boolean(receipt && successful(receipt.status) && receipt.blockNumber != null &&
  sameAddress(receipt.to, RELAY_CONTRACT_ADDRESS) && sameAddress(receipt.transactionHash, hash));

// A restored confirmation can precede the submission. It must agree with
// the saved transaction, but cannot authorize a relay by itself.
export const submittedBurnHash = (transfer: ITransfer): string => {
  const hash = transactionHash(transfer, "burn-sysx", "tx");
  for (const log of transfer.logs) {
    if (log.status !== "burn-sysx") continue;
    const { tx, txid } = log.payload.data;
    requireEvidence([tx, txid].every(value => value === undefined ||
      (typeof value === "string" && value.toLowerCase() === hash)), "Conflicting burn-sysx transactions");
  }
  return hash;
};

const assertSysToNevmCompleted = async (transfer: ITransfer, amount: string, observedHash?: string) => {
  const hash = observedHash ?? transactionHash(transfer, "submit-proofs", "hash");
  const burnHash = submittedBurnHash(transfer);
  const [receipt, transaction, burn] = await Promise.all([
    web3.eth.getTransactionReceipt(hash),
    web3.eth.getTransaction(hash),
    fetchUtxoTransaction(burnHash, "SPTAssetAllocationBurnToNEVM"),
  ]);
  const pins = configuredFramePins();
  let payoutLog;
  if (pins) {
    await assertFrameNetwork(web3.eth, pins);
    // A third party may have already claimed the exact burn on the recipient's
    // behalf. Only the user's own submission is bound to their Frame sender.
    const relay = frameRelayCall(web3.eth.abi, transaction, hash, pins, pins.relay,
      observedHash ? undefined : transfer.nevmAddress);
    requireEvidence(relay.burn === burnHash, "Frame relay does not match the source burn");
    payoutLog = framePayoutLog(web3.eth.abi, relay.call, receipt, pins.vault, transfer.nevmAddress, amount);
    if (!observedHash) await assertPaliFrameAccount(relay.call, receipt);
    await assertFramePlacement(web3.eth, receipt);
  } else {
    requireEvidence(successfulRelayReceipt(receipt, hash) && transaction && sameAddress(transaction.to, RELAY_CONTRACT_ADDRESS),
      "Proof submission is not a successful bridge transaction");
    requireEvidence(relaySourceBurn(transaction) === burnHash, "Proof submission does not match the source burn");
    payoutLog = receipt.logs.find((log) => payoutMatches(log, transfer.nevmAddress!, amount));
  }
  await assertAccountSysxInputs(transfer, burn);
  requireEvidence(payoutLog, "Bridge payout does not match the transfer recipient and amount");
  const finality = await getNevmPayoutFinality(web3.eth, receipt, payoutLog);
  if (finality === "confirming") {
    throw new TransferValidationError("Waiting for NEVM to finalize the payout.", 503);
  }
  requireEvidence(finality === "finalized", "The payout receipt is no longer on the canonical NEVM chain");
};

// Syscoin mint proofs contain the RLP transaction index, not the NEVM txid.
export const encodedTransactionIndex = (index: number): string => {
  requireEvidence(Number.isSafeInteger(index) && index >= 0, "Invalid freeze-burn transaction index");
  if (index === 0) return "80";
  const hex = index.toString(16).padStart(Math.ceil(index.toString(16).length / 2) * 2, "0");
  return index < 128 ? hex : (128 + hex.length / 2).toString(16) + hex;
};

const assertNevmToSysCompleted = async (transfer: ITransfer, amount: string) => {
  // Keep the exact checked Frame receipt. Its aggregate status can be zero
  // when the deposit succeeded but another independent call failed.
  const frameReceipt = configuredFramePins() ? await getConfirmedFreezeReceipt(transfer) : undefined;
  const freezeHash = frameReceipt?.transactionHash ?? (await assertFreezeBurnMatchesTransfer(transfer)).transactionHash;
  const mintHash = transactionHash(transfer, "mint-sysx", "tx");
  const burnHash = transactionHash(transfer, "burn-sysx", "tx");
  const [receipt, mint, burn] = await Promise.all([
    frameReceipt ?? web3.eth.getTransactionReceipt(freezeHash),
    fetchUtxoTransaction(mintHash, "SPTAssetAllocationMint"),
    fetchUtxoTransaction(burnHash, "SPTAssetAllocationBurnToSyscoin"),
  ]);
  const mintTransaction = syscoinUtils.bitcoinjs.Transaction.fromHex(mint.hex);
  const mintPayload = mintTransaction.outs.map((output: { script: Uint8Array }) =>
    syscoinUtils.bitcoinjs.script.decompile(output.script)
  ).find((script: unknown[]) => script?.[0] === 0x6a && script[1] instanceof Uint8Array)?.[1];
  requireEvidence(mintPayload, "SYSX mint proof is missing");
  const mintProof = bufferUtils.deserializeMintSyscoin(Buffer.from(mintPayload));
  requireEvidence(
    receipt && (frameReceipt || successful(receipt.status)) && mintProof &&
      sameAddress(`0x${mintProof.blockhash.toString("hex")}`, receipt.blockHash) &&
      mintProof.txpath.toString("hex") === encodedTransactionIndex(receipt.transactionIndex),
    "SYSX mint does not prove this freeze-burn transaction"
  );
  if (transfer.paymentCommitment) assertMintTransactionHash(mintProof, freezeHash);
  const mintedOutputs = mint.vout.filter(
    (output) => isSysx(output, amount) && output.addresses?.includes(transfer.utxoAddress!)
  );
  // Conversion pays native SYS in output zero, which can also carry SYSX change.
  requireEvidence(
    mintedOutputs.length > 0 &&
      burn.vout.some((output) => isSysx(output, amount)) &&
      burn.vout.some((output) => output.n === 0 && output.value === amount &&
        output.addresses?.includes(transfer.utxoAddress!)),
    "SYSX conversion does not match this transfer's mint, recipient and amount"
  );
  // SYSX is fungible: wallet coin selection can consume older account outputs.
  await assertAccountSysxInputs(transfer, burn);
  let locks: ReadonlyMap<string, boolean>;
  try {
    locks = await getCoreChainLocks([mintHash, burnHash]);
  } catch {
    throw new TransferValidationError("Syscoin finality is unavailable; retry without signing again.", 503);
  }
  if (!locks.get(mintHash) || !locks.get(burnHash)) {
    throw new ReturnFinalityPending();
  }
};

/** Client logs identify transactions only; completion is checked against the chains. */
export const assertTransferCompleted = async (transfer: ITransfer, observedHash?: string): Promise<void> => {
  if (transfer.status !== "completed") return;
  try {
    const amount = toSyscoinBaseUnits(transfer.amount);
    if (transfer.type === "sys-to-nevm") {
      await assertSysToNevmCompleted(transfer, amount, observedHash);
    } else {
      await assertNevmToSysCompleted(transfer, amount);
    }
  } catch (error) {
    throw transferVerificationError(error, "Unable to verify transfer completion; retry once its transactions are confirmed");
  }
};
