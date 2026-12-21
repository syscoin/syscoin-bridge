import { assertPaliFrameAccount } from "./frame-account";
import { getLiveUtxoTransaction } from "utils/live-utxo-transaction";
import { assertMintTransactionHash, MintTransactionProof } from "./mint-transaction-proof";
import { ERC20_MANAGER_CONTRACT_ADDRESS, RELAY_CONTRACT_ADDRESS } from "@constants";
import { historicalFreeze, historicalFreezeERC20 } from "@contexts/Transfer/abi/historical-freeze";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import relayAbi from "@contexts/Transfer/relay-abi";
import { COMMON_STATUS, ETH_TO_SYS_TRANSFER_STATUS, ITransfer, ITransferLog } from "@contexts/Transfer/types";
import { createHash } from "crypto";
import { isDeepStrictEqual } from "util";
import { SPVProof, utils as syscoinUtils } from "syscoinjs-lib";
import web3 from "utils/get-web3";
import { configuredFramePins } from "utils/frame-mode";
import { assertFrameTransfer } from "utils/frame-transfer";
import { assertFrameDeposit, assertFrameNetwork, assertFramePlacement, framePayoutLog, frameRelayCall } from "utils/frame-receipt";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { syscoinTxIdFromWitnessStrippedHex } from "utils/syscoin-txid";
import { matchesPaymentCommitment, isP2mrPaymentAddress, isValidUtxoAccount } from "utils/utxo-account";
import { toWei } from "web3-utils";
import {
  assertAccountInputs, assertAccountSysxInputs, blockbookUrl,
  encodedTransactionIndex, getDerivedUtxoAddresses, getHistoryUtxoAddresses,
  requireEvidence, sysxInputs, UtxoTransaction,
} from "./transfer-completion";
import { getCanonicalProof } from "./sponsor-proof";
import { getVerifiedFreezeBurnReceipt } from "./sponsor-utxo-eligibility";
import { TransferValidationError, transferVerificationError } from "./transfer-validation";
import { isErrorLog, routeSteps, stepForStatus, logProgressFloor } from "utils/transfer-progress";
export { verifiedTransferProgressStatus } from "utils/transfer-progress";

export interface TransferHistoryEvidence {
  sourceTransactionHash: string;
  payoutTransactionHash?: string;
  nevmAddress: string;
  utxoAddresses: string[];
  utxoAccountHash?: string;
}

type Allocation = { assetGuid: string; values: { n: number; value: { toString(): string } }[] };
const { getAllocationsFromTx, bufferUtils } = require("syscointx-js") as {
  getAllocationsFromTx: (transaction: any) => Allocation[] | null;
  bufferUtils: {
    deserializeAllocationBurn: (payload: Buffer, extractMemo: boolean) => {
      allocation: Allocation[]; ethaddress: Buffer;
    };
    deserializeMintSyscoin: (payload: Buffer) => MintTransactionProof & {
      allocation: Allocation[]; blockhash: Buffer; txpath: Buffer;
    };
  };
};

const sameAddress = (left?: string | null, right?: string | null) =>
  Boolean(left && right && left.toLowerCase() === right.toLowerCase());
const isHash = (hash: unknown, nevm = false): hash is string =>
  typeof hash === "string" && (nevm ? /^0x[a-f0-9]{64}$/i : /^[a-f0-9]{64}$/i).test(hash);
const hashUtxoAccount = (xpub: string) => createHash("sha256").update(xpub).digest("hex");

// Chain payloads are refreshed from trusted providers. Compare their stable
// identity, not changing confirmation counts, object key order or Mongo log IDs.
const logIdentity = (log: ITransferLog) => {
  const data = log.payload.data;
  const chainReference = data.tx ?? data.txid ?? data.hash ?? data.transactionHash ??
    (log.status === "generate-proofs" && typeof data.transaction === "string"
      ? syscoinTxIdFromWitnessStrippedHex(data.transaction) : undefined);
  return {
    status: log.status, date: log.date, message: log.payload.message,
    previousStatus: log.payload.previousStatus,
    data: chainReference ? String(chainReference).toLowerCase() : data,
  };
};

const assertHistory = (transfer: ITransfer, existing?: ITransfer) => {
  if (!existing) return;
  requireEvidence(transfer.logs.length >= existing.logs.length, "Transfer history cannot be removed");
  existing.logs.forEach((log, index) => requireEvidence(
    isDeepStrictEqual(logIdentity(log), logIdentity(transfer.logs[index])),
    "Transfer history cannot be rewritten"
  ));
  const steps = routeSteps(transfer);
  const from = Math.max(logProgressFloor(existing), steps.indexOf(stepForStatus(existing, existing.status)));
  const to = steps.indexOf(stepForStatus(transfer, transfer.status));
  requireEvidence(transfer.status === COMMON_STATUS.ERROR || to >= from, "Transfer progress cannot move backwards");
  requireEvidence(existing.status !== COMMON_STATUS.COMPLETED || transfer.status === COMMON_STATUS.COMPLETED,
    "Completed transfers cannot be reopened");
};

/** Authorize progress from actual chain evidence, not client status/receipt claims. */
export const canonicalizeTransferProgress = async (
  transfer: ITransfer, existing?: ITransfer, onHistoryEvidence?: (evidence: TransferHistoryEvidence) => void,
  onPendingOutboundBurn?: (hex: string) => void,
  reconcileMint?: (txid: string, source: string) => Promise<void>
): Promise<ITransfer> => {
  try {
    requireEvidence(!isP2mrPaymentAddress(transfer.utxoXpub) || transfer.utxoXpub === transfer.utxoAddress,
      "Single-address UTXO account does not match the transfer address");
    const pins = configuredFramePins();
    if (pins) assertFrameTransfer(transfer, pins);
    assertHistory(transfer, existing);
    const steps = routeSteps(transfer);
    requireEvidence(steps.includes(transfer.status) || transfer.status === COMMON_STATUS.ERROR ||
      transfer.status === "switch", "Invalid transfer progress");
    requireEvidence(transfer.status === COMMON_STATUS.ERROR ||
      steps.indexOf(stepForStatus(transfer, transfer.status)) >= logProgressFloor(transfer),
    "Transfer progress cannot return to an already submitted transaction");
    const refs = new Map<string, string>();
    const addReference = (stage: string, value: unknown, nevm = false) => {
      requireEvidence(isHash(value, nevm), `Invalid ${stage} transaction`);
      const hash = (value as string).toLowerCase();
      requireEvidence(!refs.has(stage) || refs.get(stage) === hash, `Conflicting ${stage} transactions`);
      refs.set(stage, hash);
    };
    for (const log of transfer.logs) {
      const data = log.payload.data;
      if (isErrorLog(log)) {
        requireEvidence(["error", "burn-sys", "burn-sysx", "mint-sysx", "freeze-burn-sys", "submit-proofs"].includes(log.status),
          "Error diagnostics cannot impersonate confirmation or proof logs");
        continue;
      }
      if (["burn-sys", "burn-sysx", "mint-sysx"].includes(log.status)) {
        requireEvidence(steps.includes(log.status), "Transaction log does not belong to this route");
        if (data.tx !== undefined) addReference(log.status, data.tx);
        if (data.txid !== undefined) addReference(log.status, data.txid);
      } else if (log.status === "freeze-burn-sys" || log.status === "submit-proofs") {
        requireEvidence(steps.includes(log.status), "Transaction log does not belong to this route");
        addReference(log.status, data.hash, true);
      } else if (log.status === "confirm-freeze-burn-sys") {
        requireEvidence(transfer.type === "nevm-to-sys", "Receipt does not belong to this route");
        addReference("freeze-burn-sys", data.transactionHash, true);
      } else if (log.status === "finalizing" && transfer.type === "sys-to-nevm") {
        addReference("submit-proofs", data.transactionHash, true);
      }
    }
    const reference = (stage: string) => {
      const hash = refs.get(stage);
      const field = stage === "freeze-burn-sys" || stage === "submit-proofs" ? "hash" : "tx";
      requireEvidence(hash && transfer.logs.some((log) => log.status === stage &&
        typeof log.payload.data[field] === "string" && log.payload.data[field].toLowerCase() === hash),
      `Missing ${stage} transaction`);
      return hash!;
    };
    const amount = toSyscoinBaseUnits(transfer.amount);
    let accountAddresses: ReturnType<typeof getDerivedUtxoAddresses> | undefined;
    const lookupAccount = (xpub: string) => accountAddresses ??= getDerivedUtxoAddresses(xpub);
    const historyAccountAddresses = async () => {
      const xpub = transfer.utxoXpub;
      if (!xpub) return new Set<string>();
      try {
        return await (accountAddresses ?? getHistoryUtxoAddresses(
          xpub, transfer.type === "nevm-to-sys" ? "derived" : "used"
        ));
      } catch {
        // Address-based history remains available during an account lookup failure.
        return new Set<string>();
      }
    };
    const rawTransactions = new Map<string, Promise<UtxoTransaction | null>>();
    const validatedTransactions = new Map<string, Promise<UtxoTransaction>>();
    const nevmTransactions = new Map<string, ReturnType<typeof web3.eth.getTransaction>>();
    const nevmReceipts = new Map<string, ReturnType<typeof web3.eth.getTransactionReceipt>>();
    const getNevmTransaction = (hash: string) => {
      if (!nevmTransactions.has(hash)) nevmTransactions.set(hash, web3.eth.getTransaction(hash));
      return nevmTransactions.get(hash)!;
    };
    const getReceipt = (hash: string) => {
      if (!nevmReceipts.has(hash)) nevmReceipts.set(hash, web3.eth.getTransactionReceipt(hash));
      return nevmReceipts.get(hash)!;
    };
    const hasFreezeConfirmation = transfer.logs.some((log) =>
      log.status === "confirm-freeze-burn-sys" && !isErrorLog(log));
    let confirmedFreeze: ReturnType<typeof getVerifiedFreezeBurnReceipt> | undefined;
    const freezeReceipt = () => confirmedFreeze ??= (async () => {
      requireEvidence(transfer.paymentCommitment === undefined || pins !== undefined,
        "P2MR return deposits require a verified NEVM Frame receipt.");
      const hash = reference("freeze-burn-sys");
      requireEvidence(hasFreezeConfirmation, "Freeze and burn must be confirmed before minting SYSX");
      return getVerifiedFreezeBurnReceipt(transfer, hash);
    })();

    const utxoTransaction = async (stage: string, confirmations = 0): Promise<UtxoTransaction> => {
      const hash = reference(stage);
      if (!validatedTransactions.has(stage)) validatedTransactions.set(stage, (async () => {
        // Before the first saved mint log, the normal confirmation poll cannot recover a dropped submission.
        if (reconcileMint && stage === "mint-sysx" && existing?.status === "mint-sysx" &&
            transfer.type === "nevm-to-sys" && transfer.status === "confirm-mint-sysx") {
          await reconcileMint(hash, (await freezeReceipt()).transactionHash);
        }
        if (!rawTransactions.has(hash)) rawTransactions.set(hash,
          syscoinUtils.fetchBackendRawTx(blockbookUrl(), hash) as unknown as Promise<UtxoTransaction | null>);
        const tx = await rawTransactions.get(hash)!;
        if (tx == null) {
          // Blockbook can lag a successful broadcast. A 503 retries the saved PATCH without signing again.
          if (stage === "burn-sysx") {
            throw new TransferValidationError(
              "The SYSX burn is not visible yet. Retry saving this transfer without signing again.", 503);
          }
          throw new TransferValidationError("Transfer transaction is not available on Syscoin; retry saving once it propagates");
        }
        requireEvidence(tx.txid?.toLowerCase() === hash && Number.isSafeInteger(tx.confirmations) &&
          tx.confirmations >= 0 && Array.isArray(tx.vin) && Array.isArray(tx.vout) && typeof tx.hex === "string",
        "Transfer transaction is not available on Syscoin; retry saving once it propagates");
        const raw = syscoinUtils.bitcoinjs.Transaction.fromHex(tx.hex);
        requireEvidence(raw.getId().toLowerCase() === hash, "Syscoin transaction bytes do not match its ID");
        const opReturnIndex = raw.outs.findIndex((output: { script: Uint8Array }) =>
          syscoinUtils.bitcoinjs.script.decompile(output.script)?.[0] === 0x6a);
        const payload = opReturnIndex >= 0
          ? syscoinUtils.bitcoinjs.script.decompile(raw.outs[opReturnIndex].script)?.[1] : undefined;
        requireEvidence(payload instanceof Uint8Array, "Syscoin transfer payload is missing");
        const sysxAmount = (allocations?: Allocation[] | null, outputIndex?: number) =>
          allocations?.some((allocation) => String(allocation.assetGuid) === SYSX_ASSET_GUID &&
            allocation.values.some((value) => value.value.toString() === amount &&
              (outputIndex === undefined || value.n === outputIndex)));
        if (stage === "burn-sys") {
          requireEvidence(raw.version === 139 && tx.tokenType === "SPTSyscoinBurnToAssetAllocation", "Not a SYS to SYSX conversion");
          const destination = syscoinUtils.bitcoinjs.address.toOutputScript(transfer.utxoAddress!,
            process.env.IS_TESTNET === "true" ? syscoinUtils.syscoinNetworks.testnet : syscoinUtils.syscoinNetworks.mainnet);
          const mismatch = "SYS conversion does not match this transfer's recipient and amount";
          // Coin selection can fund the fee with a SYSX-bearing input and merge
          // its existing SYSX into the same allocation as the converted amount.
          const inputAmount = sysxInputs(tx).reduce((total, input) => {
            const value = input.assetInfo!.value;
            requireEvidence(typeof value === "string" && /^[0-9]+$/.test(value), mismatch);
            return total + BigInt(value);
          }, BigInt(0));
          const outputIndices = new Set<number>();
          let recipientAmount = BigInt(0);
          for (const allocation of getAllocationsFromTx(raw) ?? []) {
            if (String(allocation.assetGuid) !== SYSX_ASSET_GUID) continue;
            for (const { n, value } of allocation.values) {
              requireEvidence(raw.outs[n] && !outputIndices.has(n), mismatch);
              outputIndices.add(n);
              if (Buffer.from(raw.outs[n].script).equals(destination)) {
                recipientAmount += BigInt(value.toString());
              }
            }
          }
          requireEvidence(raw.outs[opReturnIndex].value.toString() === amount &&
            recipientAmount - inputAmount === BigInt(amount), mismatch);
          await assertAccountInputs(transfer, tx.vin, undefined, lookupAccount);
        } else if (stage === "mint-sysx") {
          requireEvidence(transfer.type === "nevm-to-sys" && raw.version === 140 && tx.tokenType === "SPTAssetAllocationMint", "Not a SYSX mint");
          const receipt = await freezeReceipt();
          const proof = bufferUtils.deserializeMintSyscoin(Buffer.from(payload));
          if (transfer.paymentCommitment) assertMintTransactionHash(proof, receipt.transactionHash);
          requireEvidence(sameAddress(`0x${proof.blockhash.toString("hex")}`, receipt.blockHash) &&
            proof.txpath.toString("hex") === encodedTransactionIndex(receipt.transactionIndex),
          "SYSX mint does not prove this freeze-burn transaction");
          const destination = syscoinUtils.bitcoinjs.address.toOutputScript(transfer.utxoAddress!,
            process.env.IS_TESTNET === "true" ? syscoinUtils.syscoinNetworks.testnet : syscoinUtils.syscoinNetworks.mainnet);
          requireEvidence(proof.allocation?.some((allocation) => String(allocation.assetGuid) === SYSX_ASSET_GUID &&
            allocation.values.some((value) => value.value.toString() === amount && raw.outs[value.n] &&
              Buffer.from(raw.outs[value.n].script).equals(Uint8Array.from(destination)))),
          "SYSX mint does not match this transfer's recipient and amount");
        } else {
          const toNevm = transfer.type === "sys-to-nevm";
          requireEvidence(raw.version === (toNevm ? 141 : 138) && tx.tokenType ===
            (toNevm ? "SPTAssetAllocationBurnToNEVM" : "SPTAssetAllocationBurnToSyscoin"), "Not this route's SYSX burn");
          const burn = bufferUtils.deserializeAllocationBurn(Buffer.from(payload), true);
          requireEvidence(sysxAmount(burn.allocation, opReturnIndex), "SYSX burn amount does not match this transfer");
          if (toNevm) {
            requireEvidence(sameAddress(`0x${burn.ethaddress.toString("hex")}`, transfer.nevmAddress),
              "SYSX burn recipient does not match this transfer");
          } else {
            const destination = syscoinUtils.bitcoinjs.address.toOutputScript(transfer.utxoAddress!,
              process.env.IS_TESTNET === "true" ? syscoinUtils.syscoinNetworks.testnet : syscoinUtils.syscoinNetworks.mainnet);
            const payout = raw.outs[0];
            requireEvidence(burn.ethaddress.length === 0 && payout &&
              payout.value.toString() === amount && Buffer.from(payout.script).equals(Uint8Array.from(destination)),
            "SYSX conversion recipient does not match this transfer");
          }
          await assertAccountSysxInputs(transfer, tx, lookupAccount);
        }
        if (stage === "mint-sysx" || stage === "burn-sysx") {
          const live = await getLiveUtxoTransaction(blockbookUrl(), hash, AbortSignal.timeout(5_000));
          if (!live && stage === "burn-sysx" && transfer.type === "sys-to-nevm" &&
              transfer.status === "confirm-burn-sysx") {
            throw new TransferValidationError(
              "The SYSX burn is not live on Syscoin yet. Retry saving this transfer without signing again.", 503);
          }
          requireEvidence(live, "Transfer transaction is not live on Syscoin; retry once it propagates");
          return { ...tx, confirmations: live!.confirmations, hex: live!.hex };
        }
        return tx;
      })());
      const tx = await validatedTransactions.get(stage)!;
      requireEvidence(tx.confirmations >= confirmations, "Transfer transaction is not confirmed on Syscoin");
      return tx;
    };

    let networkCheck: Promise<void> | undefined;
    const freezeSubmission = async () => {
      requireEvidence(transfer.paymentCommitment === undefined ||
        matchesPaymentCommitment(transfer.utxoAddress, transfer.paymentCommitment), "Payment commitment does not match destination");
      requireEvidence(transfer.paymentCommitment === undefined || pins !== undefined,
        "P2MR return deposits require a verified NEVM Frame receipt.");
      const hash = reference("freeze-burn-sys");
      if (hasFreezeConfirmation) {
        const receipt = await freezeReceipt();
        return { hash: receipt.transactionHash };
      }
      const tx = await getNevmTransaction(hash);
      if (!tx) throw new TransferValidationError("Freeze transaction is unavailable or does not match this transfer");
      if (pins) {
        await (networkCheck ??= assertFrameNetwork(web3.eth, pins));
        assertFrameDeposit(web3.eth.abi, tx, hash, pins, {
          manager: pins.vault, sender: transfer.nevmAddress, destination: transfer.utxoAddress,
          amount: transfer.amount, paymentCommitment: transfer.paymentCommitment,
        });
        return { hash };
      }
      requireEvidence(sameAddress(tx.hash, hash) && sameAddress(tx.to, ERC20_MANAGER_CONTRACT_ADDRESS) &&
        sameAddress(tx.from, transfer.nevmAddress) && tx.value === toWei(transfer.amount, "ether"),
      "Freeze transaction is unavailable or does not match this transfer");
      if (tx.input.slice(0, 10).toLowerCase() === web3.eth.abi.encodeFunctionSignature(historicalFreeze).toLowerCase()) {
        const call = web3.eth.abi.decodeParameters(historicalFreeze.inputs!, tx.input.slice(10));
        requireEvidence(call.value === tx.value && sameAddress(call.assetAddr, "0x0000000000000000000000000000000000000000") &&
          call.tokenId === "0" && call.syscoinAddr === transfer.utxoAddress,
        "Freeze call does not match this transfer");
      } else if (tx.input.slice(0, 10).toLowerCase() === web3.eth.abi.encodeFunctionSignature(historicalFreezeERC20).toLowerCase()) {
        const call = web3.eth.abi.decodeParameters(historicalFreezeERC20.inputs!, tx.input.slice(10));
        requireEvidence(call.value === tx.value && call.assetGuid === SYSX_ASSET_GUID &&
          call.syscoinAddr === transfer.utxoAddress, "Freeze call does not match this transfer");
      } else {
        // Older manager methods remain compatible once their actual matching
        // freeze event is available; unknown pending calls are not trusted.
        await freezeReceipt();
      }
      return { hash };
    };
    let canonicalProof: Promise<SPVProof> | undefined;
    const proofData = () => canonicalProof ??= (async () => {
      const hash = reference("burn-sysx");
      await utxoTransaction("burn-sysx", 1);
      const proofs = transfer.logs.filter((log) => log.status === "generate-proofs" && !isErrorLog(log));
      requireEvidence(proofs.length > 0, "Missing generated proof");
      for (const log of proofs) requireEvidence(typeof log.payload.data.transaction === "string" &&
        syscoinTxIdFromWitnessStrippedHex(log.payload.data.transaction) === hash,
      "Generated proof does not match this transfer's source burn");
      const { proof, sourceTxHash } = await getCanonicalProof(proofs[0].payload.data as SPVProof);
      const isHex = (value: unknown) => typeof value === "string" && /^(?:[a-f0-9]{2})+$/i.test(value);
      requireEvidence(sourceTxHash === hash && isHex(proof.transaction) && isHex(proof.header) && isHex(proof.coinbase) &&
        isHash(proof.blockhash) && isHash(proof.nevm_blockhash) && Number.isSafeInteger(proof.index) && proof.index >= 0 &&
        Array.isArray(proof.siblings) && proof.siblings.every((sibling) => isHash(sibling)), "Canonical SPV proof is unavailable");
      return proof;
    })();
    let relayCall: ReturnType<typeof frameRelayCall> | undefined;
    const relaySubmission = async () => {
      await proofData();
      const hash = reference("submit-proofs");
      const tx = await getNevmTransaction(hash);
      if (pins) {
        await (networkCheck ??= assertFrameNetwork(web3.eth, pins));
        relayCall ??= frameRelayCall(web3.eth.abi, tx, hash, pins, pins.relay, transfer.nevmAddress);
        requireEvidence(relayCall.burn === reference("burn-sysx"), "Frame relay does not match this transfer's source burn");
        return { hash };
      }
      const method = relayAbi.find((item) => item.name === "relayTx")!;
      requireEvidence(tx && sameAddress(tx.hash, hash) && sameAddress(tx.to, RELAY_CONTRACT_ADDRESS) &&
        tx.input.slice(0, 10).toLowerCase() === web3.eth.abi.encodeFunctionSignature(method).toLowerCase(),
      "Proof submission is unavailable or does not call the bridge relay");
      const call = web3.eth.abi.decodeParameters(method.inputs!, tx.input.slice(10));
      requireEvidence(syscoinTxIdFromWitnessStrippedHex(call._txBytes) === reference("burn-sysx"),
        "Proof submission does not match this transfer's source burn");
      return { hash };
    };

    const logs: ITransferLog[] = [];
    for (const log of transfer.logs) {
      let data = log.payload.data;
      if (!isErrorLog(log)) {
        if (["burn-sys", "burn-sysx", "mint-sysx"].includes(log.status)) {
          const isConfirmation = data.txid !== undefined;
          const confirmations = isConfirmation && (log.status === "burn-sysx" || log.status === "mint-sysx") ? 1 : 0;
          const tx = await utxoTransaction(log.status, confirmations);
          if (!isConfirmation && log.status === "burn-sysx" && transfer.type === "sys-to-nevm" &&
              transfer.status === "confirm-burn-sysx") onPendingOutboundBurn?.(tx.hex);
          data = isConfirmation ? tx : { tx: tx.txid };
        } else if (log.status === "freeze-burn-sys") data = await freezeSubmission();
        else if (log.status === "confirm-freeze-burn-sys") data = await freezeReceipt();
        else if (log.status === "generate-proofs") {
          requireEvidence(transfer.type === "sys-to-nevm", "Proof does not belong to this route");
          data = await proofData();
        } else if (log.status === "submit-proofs") data = await relaySubmission();
        else if (log.status === "finalizing" && transfer.type === "sys-to-nevm") {
          const { hash } = await relaySubmission();
          const receipt = await getReceipt(hash);
          if (pins) {
            const { call } = relayCall!;
            framePayoutLog(web3.eth.abi, call, receipt, pins.vault, transfer.nevmAddress, amount);
            await assertPaliFrameAccount(call, receipt);
            await assertFramePlacement(web3.eth, receipt);
          } else {
            requireEvidence(receipt && sameAddress(receipt.transactionHash, hash) &&
              receipt.status === true && receipt.blockNumber != null && sameAddress(receipt.to, RELAY_CONTRACT_ADDRESS),
            "Proof submission is not confirmed on NEVM");
          }
          data = receipt;
        } else if (log.status === "switch") {
          const address = transfer.type === "sys-to-nevm" ? transfer.nevmAddress : transfer.utxoAddress;
          requireEvidence(data.address === address, "Switch address does not match this transfer");
          data = { address };
        } else throw new TransferValidationError("Invalid progress log; use an error diagnostic for failed transactions");
      }
      logs.push({ ...log, payload: { ...log.payload, data } });
    }
    const result = { ...transfer, logs };
    // Each displayed step means the preceding work exists, not that the next
    // transaction has already been broadcast. Preserve both zero-conf steps.
    const stage = stepForStatus(transfer, transfer.status);
    const reached = (step: string) => steps.indexOf(stage) > steps.indexOf(step) && steps.includes(step);
    if (transfer.type === "sys-to-nevm") {
      if (reached("burn-sys")) await utxoTransaction("burn-sys");
      if (reached("burn-sysx")) await utxoTransaction("burn-sysx", reached("confirm-burn-sysx") ? 1 : 0);
      if (reached("generate-proofs")) await proofData();
      if (reached("submit-proofs")) await relaySubmission();
    } else {
      if (reached("freeze-burn-sys")) await freezeSubmission();
      if (reached("confirm-freeze-burn-sys")) await freezeReceipt();
      if (reached("mint-sysx")) await utxoTransaction("mint-sysx", reached("confirm-mint-sysx") ? 1 : 0);
      if (reached("burn-sysx")) await utxoTransaction("burn-sysx", reached("confirm-burn-sysx") ? 1 : 0);
    }

    if (onHistoryEvidence && transfer.type === "sys-to-nevm") {
      const burn = await validatedTransactions.get("burn-sysx");
      if (burn && burn.confirmations >= 1) {
        const derived = await historyAccountAddresses();
        // A script that reports multiple addresses does not uniquely attribute the spend.
        const sourceAddresses = sysxInputs(burn).map((input) =>
          input.addresses?.length === 1 ? input.addresses[0] : undefined);
        const utxoAddresses = new Set(sourceAddresses.filter((address): address is string => Boolean(address)));
        const xpub = transfer.utxoXpub;
        const verifiedAccount = xpub && sourceAddresses.length > 0 &&
          sourceAddresses.every((address) => address && derived.has(address));
        if (verifiedAccount && transfer.utxoAddress && derived.has(transfer.utxoAddress)) {
          utxoAddresses.add(transfer.utxoAddress);
        }
        onHistoryEvidence({
          sourceTransactionHash: burn.txid.toLowerCase(),
          nevmAddress: transfer.nevmAddress!.toLowerCase(),
          utxoAddresses: Array.from(utxoAddresses),
          ...(verifiedAccount ? { utxoAccountHash: hashUtxoAccount(xpub) } : {}),
        });
      }
    } else if (onHistoryEvidence && confirmedFreeze) {
      const receipt = await confirmedFreeze;
      const destination = transfer.utxoAddress!;
      const derived = await historyAccountAddresses();
      const xpub = transfer.utxoXpub;
      onHistoryEvidence({
        sourceTransactionHash: receipt.transactionHash.toLowerCase(),
        nevmAddress: transfer.nevmAddress!.toLowerCase(),
        utxoAddresses: [destination],
        ...(xpub && derived.has(destination) ? { utxoAccountHash: hashUtxoAccount(xpub) } : {}),
      });
    }
    return result;
  } catch (error) {
    throw transferVerificationError(error, "Unable to verify transfer progress; retry saving once its transactions are available");
  }
};

/** Reverify historical records from their source logs without processing settlement. */
export const verifyTransferHistoryEvidence = async (transfer: ITransfer): Promise<TransferHistoryEvidence | undefined> => {
  const sourceStages = transfer.type === "sys-to-nevm"
    ? ["burn-sysx"] : ["freeze-burn-sys", "confirm-freeze-burn-sys"];
  const logs = transfer.logs
    .filter((log) => sourceStages.includes(log.status) && log.payload?.data && !isErrorLog(log))
    .map((log) => log.status === "freeze-burn-sys" && typeof log.payload.data === "string"
      ? { ...log, payload: { ...log.payload, data: { hash: log.payload.data } } }
      : log);
  const validAccount = isValidUtxoAccount(transfer.utxoXpub);
  requireEvidence(validAccount || !isP2mrPaymentAddress(transfer.utxoXpub),
    "Invalid UTXO payment account for this network");
  const utxoXpub = validAccount ? transfer.utxoXpub : undefined;
  let historyEvidence: TransferHistoryEvidence | undefined;
  await canonicalizeTransferProgress({ ...transfer, utxoXpub, status: COMMON_STATUS.ERROR, logs }, undefined, (evidence) => {
    historyEvidence = evidence;
  });
  return historyEvidence;
};

/** Verify an already-paid mint from a wallet receipt or sponsor journal, without preparing another claim. */
export async function verifyConfirmedTransferMint(transfer: ITransfer, hash: string) {
  const live = await getLiveUtxoTransaction(blockbookUrl(), hash, AbortSignal.timeout(5_000));
  if (!live || live.confirmations < 1) return;
  await canonicalizeTransferProgress({
    ...transfer, status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX,
    logs: [...transfer.logs, { status: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, date: Date.now(),
      payload: { message: "Mint SYSX", data: { tx: hash } } }],
  }, transfer);
  return hash;
}
