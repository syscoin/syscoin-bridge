import { mongoNumberType } from "models/mongo-number-type";
import burnSysx from "@contexts/Transfer/functions/burnSysx";
import { getLiveUtxoTransaction } from "utils/live-utxo-transaction";
import { reconcileWalletFundedBurn } from "./wallet-burn-recovery";
import { findWalletBurnSpend } from "./wallet-burn-spend";
import { paymentProofOptions } from "utils/bridge-payment";
import { ETH_TO_SYS_TRANSFER_STATUS, ITransfer } from "@contexts/Transfer/types";
import { verifyConfirmedTransferMint } from "./transfer-progress";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import * as secp256k1 from "@bitcoinerlab/secp256k1";
import { createHash, randomUUID } from "crypto";
import SponsorUtxoReservation, { ISponsorUtxoReservation } from "models/sponsor-utxo-reservation";
import SponsorWalletTransactions, {
  ISponsorWalletTransaction,
  SponsorWalletTransactionAction,
} from "models/sponsor-wallet-transactions";
import { syscoin, UTXOTransaction, utils as syscoinUtils } from "syscoinjs-lib";
import web3 from "utils/get-web3";
import { exportPsbtWithPrevouts } from "utils/psbt-prevouts";
import { fetchPrevoutResponse, PREVOUT_TIMEOUT_MS } from "utils/prevout-response";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { getUtxoBlockbookUrl } from "utils/syscoin-urls";
import { TransactionConfig } from "web3-core";
import { BridgeActivationError, checkBridgeDepositAccount, checkBridgeMintPayout, getBridgeActivation } from "./bridge-activation";
import { getConfirmedUtxoBroadcastConflict } from "./sponsor-utxo-conflict";
import { createShrincsPaymentInputVerifier, type P2mrPaymentInputVerifier } from "./p2mr-payment-signature";
import { assertMatchingPaymentAddress, isP2mrPaymentAddress } from "utils/utxo-account";
import { nevmRecipientBytes } from "utils/nevm-recipient";
import { assertOutboundBurnPayload, assertSerializedOutboundBurn } from "utils/wallet-burn-intent";
export { syscoinTxIdFromWitnessStrippedHex } from "utils/syscoin-txid";

type PaymentStatus = Awaited<ReturnType<typeof getBridgeActivation>>["paymentStatus"];
type SponsorPaymentProfile = { isTestnet: boolean; suite: "shrincs-sha256-v1"; paymentStatus?: PaymentStatus };
type SponsorPaymentSuite = SponsorPaymentProfile["suite"];

function fetchBlockbookPrevout(blockbook: string, txid: string) {
  // The SDK shares the caller's deadline across retries and body reads.
  return syscoinUtils.fetchBackendRawTx(blockbook, txid, {
    fetch: fetchPrevoutResponse,
    signal: AbortSignal.timeout(PREVOUT_TIMEOUT_MS),
  });
}

function assertPreparedSponsorProfile(
  current: SponsorPaymentProfile | undefined,
  saved: SponsorPaymentSuite | undefined,
) {
  if (current?.suite !== saved) {
    throw new BridgeActivationError(503, "Sponsored burn payment suite changed. Do not sign or retry the saved burn.");
  }
}

const SUBMIT_PROOFS_ACTION: SponsorWalletTransactionAction = "submit-proofs";
const UTXO_MINT_ACTION: SponsorWalletTransactionAction = "mint-sysx";
const UTXO_BURN_ACTION: SponsorWalletTransactionAction = "burn-sysx";
const DEFAULT_UTXO_FEE_RATE = 10;
const SPONSOR_RESERVATION_LEASE_MS = 10 * 60_000;
const MAX_SPONSORED_BURN_INPUTS = 24;
const MAX_SPONSOR_UTXO_CANDIDATES = 24;
const MAX_PROOF_RECOVERY_BATCH = 16;
const SPONSOR_PROTOCOL_VERSION = 2;
const SPONSOR_DURABLE_WRITE = { w: "majority", j: true } as const;

export class SponsorshipInProgressError extends Error {
  constructor() {
    super("Sponsorship is already in progress");
    this.name = "SponsorshipInProgressError";
    Object.setPrototypeOf(this, SponsorshipInProgressError.prototype);
  }
}

export class SponsorNonceRecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SponsorNonceRecoveryError";
    Object.setPrototypeOf(this, SponsorNonceRecoveryError.prototype);
  }
}

export class SponsorUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SponsorUnavailableError";
    Object.setPrototypeOf(this, SponsorUnavailableError.prototype);
  }
}

type SponsorUtxo = {
  address?: string;
  txid?: string;
  txId?: string;
  vout: number;
  value: string | number;
  confirmations?: number;
  assetInfo?: unknown;
};

type SysxUtxo = SponsorUtxo & { assetInfo: { value: string } };

export type SponsoredUtxoResult = {
  sponsored: true;
  status: "signature-required" | "pending" | "success";
  txid?: string;
  psbt?: UTXOTransaction;
};

type SponsorPlaceholderResult = {
  created: boolean;
  transaction: ISponsorWalletTransaction;
};

const duplicateKeyCode = 11000;

const getUtxoNetwork = () =>
  process.env.IS_TESTNET === "true"
    ? syscoinUtils.syscoinNetworks.testnet
    : syscoinUtils.syscoinNetworks.mainnet;

const sponsorFunding = (address: string, wif: string) => {
  const { ECPair, payments } = syscoinUtils.bitcoinjs;
  const network = getUtxoNetwork();
  let compressed = false;
  try {
    const key = ECPair.fromWIF(wif, network);
    compressed = key.compressed === true && payments.p2pkh({ pubkey: key.publicKey, network }).address === address;
  } catch {
    // Keep the larger P2PKH estimate if the configured key cannot be verified.
  }
  return { address, compressed };
};

const isDuplicateKeyError = (error: unknown) => {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: number }).code === duplicateKeyCode
  );
};

const isInsufficientFundsError = (error: unknown) => {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const value = error as { code?: string; error?: string; message?: string };
  return (
    value.code === "INSUFFICIENT_FUNDS" ||
    value.error === "INSUFFICIENT_FUNDS" ||
    value.message?.toLowerCase().includes("insufficient funds") === true
  );
};

export class SponsorWalletService {
  public async getExistingProofSponsorship(
    transferId: string,
    sourceTxHash: string
  ): Promise<ISponsorWalletTransaction | null> {
    const normalizedSource = sourceTxHash.toLowerCase();
    const existing = await SponsorWalletTransactions.findOne({
      action: SUBMIT_PROOFS_ACTION,
      $or: [{ transferId }, { sourceTxHash: normalizedSource }],
    });
    if (!existing?.transaction?.hash) {
      return null;
    }

    await this.recoverExistingSponsorTransaction(
      existing,
      SUBMIT_PROOFS_ACTION,
      normalizedSource
    );
    return existing;
  }

  public async sponsorTransaction(
    transferId: string,
    transactionConfig: Omit<TransactionConfig, "nonce">,
    action: SponsorWalletTransactionAction = SUBMIT_PROOFS_ACTION,
    sourceTxHash?: string
  ): Promise<ISponsorWalletTransaction> {
    if (action === SUBMIT_PROOFS_ACTION) {
      if (!sourceTxHash) {
        throw new Error(
          "sourceTxHash is required for submit-proofs sponsorship"
        );
      }
    }

    const normalizedSource = sourceTxHash?.toLowerCase();

    const reservationQuery = {
      action,
      $or: [
        { transferId },
        ...(normalizedSource ? [{ sourceTxHash: normalizedSource }] : []),
      ],
    };
    const existingTransaction = await SponsorWalletTransactions.findOne(
      reservationQuery
    );

    if (existingTransaction?.transaction?.hash) {
      await this.recoverExistingSponsorTransaction(
        existingTransaction,
        action,
        normalizedSource
      );
      return existingTransaction;
    }

    let placeholder: ISponsorWalletTransaction | null = null;
    if (
      existingTransaction?.status === "pending" &&
      !existingTransaction.transaction?.hash
    ) {
      placeholder = await this.acquireStaleSponsorPlaceholder(
        transferId,
        action,
        normalizedSource
      );
      if (!placeholder) {
        throw new SponsorshipInProgressError();
      }
    }

    const privateKey = process.env.NEVM_SPONSOR_PRIVATE_KEY;
    if (!privateKey) {
      throw new Error("NEVM sponsor wallet is not configured");
    }

    const sender = web3.eth.accounts.privateKeyToAccount(privateKey);
    await this.assertNoUnsafeLegacySponsorTransactions(sender.address);

    // Reserve (transferId, action) and (action, sourceTxHash) before nonce /
    // estimate / sign so concurrent aliases of the same burn cannot each mint
    // a sponsor signature.
    if (!placeholder) {
      const placeholderResult = await this.createSponsorPlaceholder(
        transferId,
        action,
        sender.address,
        normalizedSource
      );
      placeholder = placeholderResult.transaction;

      if (placeholder.transaction?.hash) {
        await this.recoverExistingSponsorTransaction(
          placeholder,
          action,
          normalizedSource
        );
        return placeholder;
      }

      if (!placeholderResult.created && placeholder.status === "pending") {
        const stalePlaceholder = await this.acquireStaleSponsorPlaceholder(
          transferId,
          action,
          normalizedSource
        );
        if (!stalePlaceholder) {
          throw new SponsorshipInProgressError();
        }
        placeholder = stalePlaceholder;
      }

      if (!placeholderResult.created && placeholder.status === "failed") {
        const retryPlaceholder = await this.acquireFailedSponsorPlaceholder(
          transferId,
          action,
          normalizedSource
        );
        if (!retryPlaceholder) {
          const inFlight = await SponsorWalletTransactions.findOne(
            reservationQuery
          );
          if (inFlight?.transaction?.hash) {
            await this.recoverExistingSponsorTransaction(
              inFlight,
              action,
              normalizedSource
            );
            return inFlight;
          }
          throw new SponsorshipInProgressError();
        }
        placeholder = retryPlaceholder;
      }

      if (
        !placeholderResult.created &&
        placeholder.status !== "pending" &&
        placeholder.status !== "failed"
      ) {
        throw new Error("Sponsorship reservation is incomplete");
      }
    }

    let committedTransaction: ISponsorWalletTransaction | null = null;
    try {
      const nonce = await this.recoverSponsorNonceQueue(sender.address);
      const gasPrice = await web3.eth.getGasPrice();
      let gas: number;
      try {
        gas = await web3.eth.estimateGas({
          ...transactionConfig,
          from: sender.address,
        });
      } catch (e) {
        console.error("estimateGas error", e);
        throw e instanceof Error
          ? e
          : new Error("Gas estimation failed; refusing to sponsor transaction");
      }

      const signedTransaction = await sender.signTransaction({
        ...transactionConfig,
        from: sender.address,
        gasPrice: web3.utils.toHex(gasPrice),
        gas: web3.utils.toHex(gas),
        nonce,
      });

      if (
        signedTransaction.rawTransaction === undefined ||
        signedTransaction.transactionHash === undefined
      ) {
        throw new Error("Raw transaction is undefined");
      }

      committedTransaction = await this.commitSignedSponsorTransaction(
        placeholder,
        normalizedSource,
        signedTransaction.transactionHash,
        signedTransaction.rawTransaction,
        nonce
      );
      await this.broadcastSponsorTransaction(committedTransaction);
      return committedTransaction;
    } catch (error) {
      if (!committedTransaction) {
        await this.failSponsorReservation(placeholder);
      }
      if (isDuplicateKeyError(error)) {
        throw new SponsorshipInProgressError();
      }
      throw error;
    }
  }

  public async getConfirmedMint(transfer: ITransfer, candidate?: string) {
    if (transfer.type !== "nevm-to-sys" || transfer.status !== ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX) {
      throw new Error("Transfer is not at the SYSX mint step");
    }
    const hash = candidate ?? (await this.getExistingUtxoSponsorship(transfer.id, UTXO_MINT_ACTION))?.transaction?.hash;
    if (!hash) return;
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid Syscoin mint transaction ID");
    return verifyConfirmedTransferMint(transfer, hash);
  }

  public async reconcilePendingMint(transfer: ITransfer, txid: string, source: string) {
    // A second transfer for the same verified deposit may share the original sponsor record.
    const row = await this.getExistingUtxoSponsorship(transfer.id, UTXO_MINT_ACTION, source);
    if (row?.transaction?.hash === txid && row.sourceTxHash?.toLowerCase() === source.toLowerCase() &&
        (row.status === "pending" || row.status === "success") &&
        (!row.reservationPhase || row.reservationPhase === "submitted")) {
      await this.recoverSubmittedUtxo(row, transfer);
    }
  }

  public async sponsorUtxoMint(
    transfer: ITransfer,
    transactionHash: string
  ): Promise<SponsoredUtxoResult> {
    if (!transfer.utxoAddress) {
      throw new Error("Missing UTXO address");
    }

    try {
      await checkBridgeMintPayout(transfer);
    } catch (error) {
      if (error instanceof BridgeActivationError && error.statusCode === 422 && !transfer.paymentCommitment) {
        const txid = await this.getConfirmedMint(transfer);
        if (txid) return { sponsored: true, status: "success", txid };
      }
      throw error;
    }
    const { sponsorAddress, sponsorWif } = this.getUtxoSponsorConfig();
    const existing = await this.getExistingUtxoSponsorship(
      transfer.id,
      UTXO_MINT_ACTION,
      transactionHash
    );
    const checkSource = (row?: ISponsorWalletTransaction | null) => {
      if (row?.sourceTxHash && row.sourceTxHash.toLowerCase() !== transactionHash.toLowerCase()) {
        throw new SponsorNonceRecoveryError("Saved mint sponsorship belongs to a different deposit transaction");
      }
    };
    checkSource(existing);
    if (existing?.transaction?.hash) {
      const confirmed = await this.recoverUtxoSponsorBroadcast(existing, transfer);
      return {
        sponsored: true,
        status: confirmed ? "success" : "pending",
        txid: existing.transaction.hash,
      };
    }

    const placeholder = await this.claimUtxoSponsorPlaceholder(
      transfer.id,
      UTXO_MINT_ACTION,
      sponsorAddress,
      transactionHash,
      existing
    );
    checkSource(placeholder);
    if (placeholder.transaction?.hash) {
      const confirmed = await this.recoverUtxoSponsorBroadcast(placeholder, transfer);
      return {
        sponsored: true,
        status: confirmed ? "success" : "pending",
        txid: placeholder.transaction.hash,
      };
    }
    let reservation: { key: string; utxo: SponsorUtxo } | undefined;
    let broadcastStarted = false;
    try {
      reservation = await this.reserveSponsorUtxo(
        sponsorAddress,
        placeholder
      );
      const prepared = await this.prepareSponsoredMint(
        transfer,
        transactionHash,
        sponsorFunding(sponsorAddress, sponsorWif),
        reservation.utxo
      );
      const signed = await this.signPreparedUtxo(prepared.psbt, sponsorWif);
      const broadcasting = await this.beginUtxoSponsorBroadcast(
        placeholder,
        signed,
        reservation.key
      );
      broadcastStarted = true;
      await this.markSponsorUtxoBroadcasting(broadcasting);
      await this.finishUtxoSponsorBroadcast(broadcasting, transfer);
      return { sponsored: true, status: "pending", txid: signed.txid };
    } catch (error) {
      if (!broadcastStarted) {
        await this.failSponsorReservation(placeholder);
      }
      throw error;
    } finally {
      if (reservation && !broadcastStarted) {
        await this.releaseSponsorUtxoReservation(reservation.key, placeholder);
      }
    }
  }

  public async prepareSponsoredUtxoBurn(
    transfer: ITransfer
  ): Promise<SponsoredUtxoResult> {
    if (!transfer.utxoAddress || !transfer.utxoXpub || !transfer.nevmAddress) {
      throw new Error("Missing transfer addresses");
    }

    const existing = await this.getExistingUtxoSponsorship(
      transfer.id,
      UTXO_BURN_ACTION
    );
    if (existing?.status === "user-funded") {
      throw new SponsorUnavailableError("This outbound burn uses wallet funding");
    }
    if (existing?.transaction?.hash) {
      const confirmed = await this.recoverUtxoSponsorBroadcast(existing, transfer);
      return {
        sponsored: true,
        status: confirmed ? "success" : "pending",
        txid: existing.transaction.hash,
      };
    }
    const paymentProfile = await this.checkSponsoredBurnProfile(transfer);
    if (existing?.reservationPhase === "signing" && this.hasLiveReservation(existing)) {
      throw new SponsorshipInProgressError();
    }
    const { sponsorAddress, sponsorWif } = this.getUtxoSponsorConfig();
    if (existing?.transaction?.rawData && this.hasLiveReservation(existing)) {
      assertPreparedSponsorProfile(paymentProfile, existing.transaction.p2mrPaymentSuite);
      if (!existing.utxoReservationKey) {
        throw new SponsorNonceRecoveryError("Saved sponsored burn is missing its fee input reservation");
      }
      const saved = JSON.parse(existing.transaction.rawData) as UTXOTransaction;
      const savedPsbt = syscoinUtils.importPsbtFromJson(saved, getUtxoNetwork()).psbt;
      if (transfer.type === "sys-to-nevm") assertOutboundBurnPayload(savedPsbt, transfer);
      this.assertAuthenticatedSponsorFunding(savedPsbt, existing.utxoReservationKey, sponsorAddress);
      return {
        sponsored: true,
        status: "signature-required",
        psbt: saved,
      };
    }

    const userUtxos = await this.getEligibleBurnInputs(transfer);
    const placeholder = await this.claimUtxoSponsorPlaceholder(
      transfer.id,
      UTXO_BURN_ACTION,
      sponsorAddress,
      undefined,
      existing
    );
    if (placeholder.transaction?.hash) {
      const confirmed = await this.recoverUtxoSponsorBroadcast(placeholder, transfer);
      return {
        sponsored: true,
        status: confirmed ? "success" : "pending",
        txid: placeholder.transaction.hash,
      };
    }
    let preparedStored = false;
    try {
      const sponsorUtxo = await this.selectPreparedSponsorUtxo(sponsorAddress, transfer.id, userUtxos);
      const sponsorKey = this.psbtInputKeyFromReservation(sponsorUtxo);
      const prepared = await this.buildSponsoredBurn(
        transfer,
        sponsorFunding(sponsorAddress, sponsorWif),
        sponsorUtxo,
        userUtxos,
        paymentProfile?.paymentStatus
      );
      if (transfer.type === "sys-to-nevm") assertOutboundBurnPayload(prepared.psbt, transfer);
      const exported = await exportPsbtWithPrevouts(
        prepared.psbt,
        prepared.assets,
        (txid) => fetchBlockbookPrevout(getUtxoBlockbookUrl(), txid)
      );
      this.assertAuthenticatedSponsorFunding(prepared.psbt, sponsorKey, sponsorAddress);
      assertPreparedSponsorProfile(await this.checkSponsoredBurnProfile(transfer), paymentProfile?.suite);
      await this.storePreparedUtxoBurn(
        placeholder,
        sponsorKey,
        exported,
        ...(paymentProfile ? [paymentProfile.suite] : [])
      );
      preparedStored = true;
      return {
        sponsored: true,
        status: "signature-required",
        psbt: exported,
      };
    } catch (error) {
      if (!preparedStored) {
        await this.failSponsorReservation(placeholder);
      }
      if (isDuplicateKeyError(error)) {
        throw new SponsorshipInProgressError();
      }
      throw error;
    }
  }

  public async submitSponsoredUtxoBurn(
    transfer: ITransfer,
    signedTransaction: UTXOTransaction
  ): Promise<SponsoredUtxoResult> {
    const placeholder = await SponsorWalletTransactions.findOne({
      transferId: transfer.id,
      action: UTXO_BURN_ACTION,
    });
    if (placeholder?.status === "user-funded") {
      throw new SponsorUnavailableError("This outbound burn uses wallet funding");
    }
    if (placeholder?.transaction?.hash) {
      const confirmed = await this.recoverUtxoSponsorBroadcast(placeholder, transfer);
      return {
        sponsored: true,
        status: confirmed ? "success" : "pending",
        txid: placeholder.transaction.hash,
      };
    }
    const paymentProfile = await this.checkSponsoredBurnProfile(transfer);
    const { sponsorAddress, sponsorWif } = this.getUtxoSponsorConfig();
    if (
      !placeholder?.transaction?.rawData ||
      !placeholder.utxoReservationKey ||
      !this.hasLiveReservation(placeholder)
    ) {
      throw new Error("Sponsored burn preparation expired; prepare it again");
    }

    assertPreparedSponsorProfile(paymentProfile, placeholder.transaction.p2mrPaymentSuite);
    const canonicalJson = JSON.parse(
      placeholder.transaction.rawData
    ) as UTXOTransaction;
    const canonical = syscoinUtils.importPsbtFromJson(
      canonicalJson,
      getUtxoNetwork()
    ).psbt;
    const signed = syscoinUtils.importPsbtFromJson(
      signedTransaction,
      getUtxoNetwork()
    ).psbt;
    if (transfer.type === "sys-to-nevm") assertOutboundBurnPayload(canonical, transfer);
    this.assertAuthenticatedSponsorFunding(canonical, placeholder.utxoReservationKey, sponsorAddress);
    this.mergeUserSignatures(
      canonical,
      signed,
      placeholder.utxoReservationKey
    );
    const sponsorKey = placeholder.utxoReservationKey;
    if (isP2mrPaymentAddress(transfer.utxoXpub)) {
      this.checkSponsoredPaymentParents(canonical, sponsorKey, sponsorAddress, transfer.utxoXpub);
    }
    this.validatePreparedUserSignatures(canonical, sponsorKey, paymentProfile);
    const sourceTxHash = this.getUserInputFingerprint(canonical, sponsorKey);
    const submission = await this.claimSponsoredBurnSubmission(placeholder);
    let reservation: { key: string; utxo: SponsorUtxo } | undefined;
    let broadcastStarted = false;
    try {
      // Older unsigned preparations claimed this key before validating the
      // user's signatures. Only a signed transaction may retain the claim.
      await SponsorWalletTransactions.updateMany(
        { action: UTXO_BURN_ACTION, sourceTxHash, "transaction.hash": { $exists: false } },
        { $unset: { sourceTxHash: "" } }
      );
      reservation = await this.reserveSponsorUtxo(
        sponsorAddress,
        submission,
        sponsorKey
      );
      const freshPaymentProfile = await this.checkSponsoredBurnProfile(transfer);
      assertPreparedSponsorProfile(freshPaymentProfile, paymentProfile?.suite);
      const sponsorSigned = await this.signPreparedUtxo(canonical, sponsorWif, freshPaymentProfile);
      const broadcasting = await this.beginUtxoSponsorBroadcast(
        submission,
        sponsorSigned,
        sponsorKey,
        sourceTxHash,
        transfer.type === "sys-to-nevm",
        ...(freshPaymentProfile ? [freshPaymentProfile.suite] : [])
      );
      broadcastStarted = true;
      await this.markSponsorUtxoBroadcasting(broadcasting);
      await this.finishUtxoSponsorBroadcast(broadcasting, transfer);
      return { sponsored: true, status: "pending", txid: sponsorSigned.txid };
    } catch (error) {
      if (!broadcastStarted) {
        await this.failSponsorReservation(submission);
      }
      if (isDuplicateKeyError(error)) {
        throw new SponsorshipInProgressError();
      }
      throw error;
    } finally {
      if (reservation && !broadcastStarted) {
        await this.releaseSponsorUtxoReservation(reservation.key, submission);
      }
    }
  }

  private async checkSponsoredBurnProfile(transfer: ITransfer): Promise<SponsorPaymentProfile | undefined> {
    // A reverse burn spends an existing payout. Only a new deposit needs the deposit gate.
    const deposit = transfer.type === "sys-to-nevm" ? await checkBridgeDepositAccount(transfer) : undefined;
    if (!isP2mrPaymentAddress(transfer.utxoXpub)) return undefined;
    const rules = deposit ?? await getBridgeActivation();
    if (!isP2mrPaymentAddress(transfer.utxoXpub, rules.isTestnet) || !rules.preparationActive ||
        rules.paymentProfile === "unavailable") {
      throw new BridgeActivationError(503, "Unable to verify the active P2MR sponsor payment suite.");
    }
    return { isTestnet: rules.isTestnet, suite: rules.paymentProfile, paymentStatus: rules.paymentStatus };
  }

  private makeSponsorPaymentVerifier(psbt: any, profile?: SponsorPaymentProfile): P2mrPaymentInputVerifier {
    if (profile?.suite === "shrincs-sha256-v1") {
      return createShrincsPaymentInputVerifier(psbt, profile.isTestnet, {
        shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1",
      });
    }
    return () => false;
  }

  public async selectUserFundedOutboundBurn(transfer: ITransfer, prepareWallet = false) {
    const existing = await this.getExistingUtxoSponsorship(transfer.id, UTXO_BURN_ACTION);
    const hash = existing?.transaction?.hash;
    if (hash) {
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new SponsorNonceRecoveryError("Invalid saved sponsored burn hash");
      try {
        if (existing.reservationPhase === "broadcasting" &&
            syscoinUtils.bitcoinjs.Transaction.fromHex(existing.transaction.rawData).getId() !== hash) {
          throw new SponsorNonceRecoveryError("The saved burn bytes differ from its recorded transaction id.");
        }
        const confirmed = await this.recoverUtxoSponsorBroadcast(existing, transfer);
        return { sponsored: true, status: confirmed ? "success" : "pending", txid: hash };
      } catch (error) {
        // A proven conflict or cancellation may release the row. Re-read it
        // on retry before granting the wallet exclusive funding for this burn.
        if (error instanceof SponsorUnavailableError) throw new SponsorshipInProgressError();
        if (error instanceof SponsorshipInProgressError || error instanceof BridgeActivationError ||
            error instanceof SponsorNonceRecoveryError) throw error;
        throw new SponsorNonceRecoveryError(`Unable to verify the broadcast of saved burn ${hash}. Please retry.`);
      }
    }

    if (!prepareWallet) return { sponsored: false, reason: "Refresh the bridge to prepare a wallet-funded burn." };
    const policy = transfer.type === "sys-to-nevm" ? await checkBridgeDepositAccount(transfer) : undefined;
    const status = isP2mrPaymentAddress(transfer.utxoXpub) ? policy?.paymentStatus : undefined;
    if (existing?.status === "user-funded") {
      if (existing.walletBurnVersion !== 1) {
        throw new SponsorNonceRecoveryError("This transfer predates wallet burn tracking. Recover its existing wallet transaction hash.");
      }
      return this.prepareWalletBurn(transfer, status, existing.walletBurnPsbt);
    }
    if (!existing) {
      // The unique (transferId, action) index arbitrates with a concurrent sponsor preparation.
      try {
        await SponsorWalletTransactions.create({ transferId: transfer.id, action: UTXO_BURN_ACTION, status: "user-funded", walletBurnVersion: 1 });
      } catch (error) {
        if (isDuplicateKeyError(error)) throw new SponsorshipInProgressError();
        throw error;
      }
    } else {
      // A sponsor submission must claim the reserved row, then persist its
      // hash before sending. Only take over a provably unsigned reservation.
      const result = await SponsorWalletTransactions.updateOne({
        _id: existing._id, "transaction.hash": { $exists: false },
        "transaction.broadcastAttempted": { $exists: false },
        $or: [
          { status: "pending", reservationPhase: "reserved" },
          { status: "pending", reservationPhase: "signing", reservationExpiresAt: { $lte: new Date() } },
          { status: "failed", reservationPhase: { $exists: false } },
        ],
      }, {
        $set: { status: "user-funded", walletBurnVersion: 1 },
        $unset: { reservationOwner: "", reservationExpiresAt: "", reservationPhase: "" },
      });
      if (result.matchedCount !== 1) throw new SponsorshipInProgressError();
    }
    return this.prepareWalletBurn(transfer, status);
  }

  private async prepareWalletBurn(transfer: ITransfer, status?: PaymentStatus, stored?: string) {
    const authorized = { sponsored: false, userFundingAuthorized: true, reason: "This outbound burn uses wallet funding" };
    const filter = { transferId: transfer.id, action: UTXO_BURN_ACTION, status: "user-funded", walletBurnVersion: 1 } as const;
    const blockbook = getUtxoBlockbookUrl();
    const network = getUtxoNetwork();
    if (stored) {
      const psbt = JSON.parse(stored) as UTXOTransaction;
      const canonical = syscoinUtils.importPsbtFromJson(psbt, network).psbt;
      assertOutboundBurnPayload(canonical, transfer);
      const spend = await findWalletBurnSpend(blockbook, canonical)
        .catch(() => { throw new SponsorNonceRecoveryError("Unable to verify the existing wallet burn. Please retry."); });
      if (spend?.txid) return { ...authorized, txid: spend.txid };
      if (!spend?.conflict) return { ...authorized, psbt };
      // Only a confirmed competing spend invalidates the old input set. A stale
      // reader cannot clear another worker's replacement preparation.
      const released = await SponsorWalletTransactions.updateOne({ ...filter, walletBurnPsbt: stored }, { $unset: { walletBurnPsbt: "" } });
      if (released.matchedCount !== 1) throw new SponsorshipInProgressError();
    }
    const walletPsbt = await burnSysx(new syscoin(null, blockbook, network), transfer.amount, SYSX_ASSET_GUID,
      transfer.utxoAddress!, transfer.utxoXpub!, nevmRecipientBytes(transfer.nevmAddress).toString("hex"),
      txid => fetchBlockbookPrevout(blockbook, txid), status);
    const encoded = JSON.stringify(walletPsbt);
    const persisted = await SponsorWalletTransactions.updateOne({ ...filter, walletBurnPsbt: { $exists: false } },
      { $set: { walletBurnPsbt: encoded } }, { writeConcern: { w: "majority", j: true } });
    if (persisted.matchedCount !== 1) throw new SponsorshipInProgressError();
    return { ...authorized, psbt: walletPsbt };
  }

  public async getConfirmedOutboundBurn(transferId: string): Promise<string | undefined> {
    const existing = await this.getExistingUtxoSponsorship(transferId, UTXO_BURN_ACTION);
    const hash = existing?.transaction?.hash;
    if (hash && /^[a-f0-9]{64}$/.test(hash) && await this.isConfirmedUtxoTransaction(hash)) return hash;
    if (existing?.status === "user-funded" && existing.walletBurnPsbt) {
      const psbt = syscoinUtils.importPsbtFromJson(JSON.parse(existing.walletBurnPsbt), getUtxoNetwork()).psbt;
      const spend = await findWalletBurnSpend(getUtxoBlockbookUrl(), psbt);
      if (spend?.txid && spend.confirmations > 0) return spend.txid;
    }
  }

  private async isConfirmedUtxoTransaction(hash: string) {
    return ((await this.liveSponsorTransaction(hash))?.confirmations ?? 0) > 0;
  }

  private async liveSponsorTransaction(hash: string) {
    try {
      return await getLiveUtxoTransaction(getUtxoBlockbookUrl(), hash, AbortSignal.timeout(5_000));
    } catch {
      throw new SponsorNonceRecoveryError(`Unable to establish the chain status of saved transaction ${hash}. Please retry.`);
    }
  }

  public async reconcileSubmittedUtxo(transfer: ITransfer, txid: string, signed?: UTXOTransaction) {
    const attempts = [{ "transaction.hash": txid }, { "utxoBroadcastConflict.sponsoredTxid": txid }];
    const reads = { readConcern: { level: "majority" as const }, readPreference: "primary" as const };
    let row = await SponsorWalletTransactions.findOne({
      transferId: transfer.id, action: { $in: [UTXO_BURN_ACTION, UTXO_MINT_ACTION] }, $or: attempts,
    }, null, reads);
    // Mint preparation deduplicates by deposit transaction across transfer IDs.
    // An alias can resume only the mint already recorded for that same deposit.
    if (!row && transfer.type === "nevm-to-sys" &&
        transfer.logs.some(log => log.status === UTXO_MINT_ACTION && log.payload?.data?.tx === txid)) {
      const receipt = transfer.logs.find(log => log.status === ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS)?.payload?.data;
      if (typeof receipt?.transactionHash === "string") {
        const source = receipt.transactionHash.toLowerCase();
        row = await SponsorWalletTransactions.findOne({ action: UTXO_MINT_ACTION, sourceTxHash: source, $or: attempts }, null, reads);
      }
    }
    if (!row) {
      if (transfer.type === "sys-to-nevm" && transfer.status === "confirm-burn-sysx" &&
          transfer.logs.some(log => log.status === UTXO_BURN_ACTION && log.payload?.data?.tx === txid)) {
        const funding = await this.getExistingUtxoSponsorship(transfer.id, UTXO_BURN_ACTION);
        if (funding?.status === "user-funded" && funding.walletBurnVersion === 1 && funding.walletBurnPsbt) {
          return reconcileWalletFundedBurn(transfer, txid, funding.walletBurnPsbt, getUtxoBlockbookUrl(), getUtxoNetwork(), signed);
        }
      }
      return { sponsored: false, reason: "No sponsored transaction is recorded for this hash." };
    }
    const conflict = { sponsored: false, terminalConflict: true,
      reason: "A confirmed transaction spent an input of this transfer. Contact bridge support with the transaction ID." };
    if (row.utxoBroadcastConflict?.sponsoredTxid === txid) {
      if (row.reservationPhase === "conflicted") await this.clearConflictedUtxoBroadcast(row);
      return conflict;
    }
    try {
      const confirmed = await this.recoverUtxoSponsorBroadcast(row, transfer);
      return { sponsored: true, txid, status: confirmed ? "success" : "pending" };
    } catch (error) {
      if (error instanceof SponsorUnavailableError && await SponsorWalletTransactions.exists({
        _id: row._id, "utxoBroadcastConflict.sponsoredTxid": txid,
      })) return conflict;
      throw error;
    }
  }

  private async claimSponsoredBurnSubmission(placeholder: ISponsorWalletTransaction) {
    const claimed = await SponsorWalletTransactions.findOneAndUpdate(
      {
        _id: placeholder._id,
        status: "pending",
        reservationOwner: placeholder.reservationOwner,
        reservationExpiresAt: { $gt: new Date() },
        reservationPhase: "reserved",
        "transaction.hash": { $exists: false },
      },
      { $set: { reservationOwner: randomUUID(), reservationPhase: "signing" } },
      { returnDocument: "after" }
    );
    if (!claimed) throw new SponsorshipInProgressError();
    return claimed;
  }

  private getUtxoSponsorConfig() {
    const sponsorAddress = process.env.UTXO_SPONSOR_ADDRESS;
    const sponsorWif = process.env.UTXO_SPONSOR_WIF;
    if (!sponsorAddress || !sponsorWif) {
      throw new SponsorUnavailableError(
        "UTXO sponsor wallet is not configured"
      );
    }
    return { sponsorAddress, sponsorWif };
  }

  private hasLiveReservation(transaction: ISponsorWalletTransaction) {
    return Boolean(
      transaction.reservationOwner &&
        transaction.reservationExpiresAt &&
        transaction.reservationExpiresAt.getTime() > Date.now()
    );
  }

  private async getExistingUtxoSponsorship(
    transferId: string,
    action: SponsorWalletTransactionAction,
    sourceTxHash?: string
  ) {
    // A previous worker can lose the acknowledgement of its prepared PSBT.
    // Only hand a saved transaction to the wallet once its record is durable.
    return SponsorWalletTransactions.findOne({
      action,
      $or: [
        { transferId },
        ...(sourceTxHash
          ? [{ sourceTxHash: sourceTxHash.toLowerCase() }]
          : []),
      ],
    }, null, { readConcern: { level: "majority" }, readPreference: "primary" });
  }

  private async claimUtxoSponsorPlaceholder(
    transferId: string,
    action: SponsorWalletTransactionAction,
    sponsorAddress: string,
    sourceTxHash?: string,
    existing?: ISponsorWalletTransaction | null
  ): Promise<ISponsorWalletTransaction> {
    if (existing?.reservationPhase === "broadcasting") {
      throw new SponsorshipInProgressError();
    }
    if (existing?.status === "pending") {
      if (this.hasLiveReservation(existing)) {
        throw new SponsorshipInProgressError();
      }
      const stale = await this.acquireStaleSponsorPlaceholder(
        transferId,
        action,
        sourceTxHash
      );
      if (!stale) {
        throw new SponsorshipInProgressError();
      }
      return stale;
    }
    if (existing?.status === "failed") {
      const retry = await this.acquireFailedSponsorPlaceholder(
        transferId,
        action,
        sourceTxHash
      );
      if (!retry) {
        throw new SponsorshipInProgressError();
      }
      return retry;
    }

    const result = await this.createSponsorPlaceholder(
      transferId,
      action,
      sponsorAddress,
      sourceTxHash?.toLowerCase()
    );
    if (!result.created) {
      if (result.transaction.transaction?.hash) {
        return result.transaction;
      }
      throw new SponsorshipInProgressError();
    }
    return result.transaction;
  }

  private async prepareSponsoredMint(
    transfer: ITransfer,
    sourceTxHash: string,
    p2pkhFunding: ReturnType<typeof sponsorFunding>,
    sponsorUtxo: SponsorUtxo
  ) {
    const sponsorAddress = p2pkhFunding.address;
    const syscoinInstance = new syscoin(
      null,
      getUtxoBlockbookUrl(),
      getUtxoNetwork()
    );
    let result;
    try {
      result = await syscoinInstance.assetAllocationMint(
        {
          web3url:
            process.env.NEVM_RPC_URL ??
            process.env.NEXT_PUBLIC_NEVM_RPC_URL ??
            "https://rpc.syscoin.org",
          ethtxid: sourceTxHash,
          ...paymentProofOptions(transfer),
        },
        { rbf: true, p2pkhFunding },
        null,
        sponsorAddress,
        new syscoinUtils.BN(DEFAULT_UTXO_FEE_RATE),
        sponsorAddress,
        {
          utxos: [{ ...sponsorUtxo, address: sponsorAddress }],
          assets: [],
        }
      );
    } catch (error) {
      if (isInsufficientFundsError(error)) {
        throw new SponsorUnavailableError("UTXO sponsor has insufficient funds");
      }
      throw error;
    }
    if (!result?.psbt) {
      throw new SponsorUnavailableError("Unable to fund sponsored mint");
    }
    return { syscoinInstance, psbt: result.psbt };
  }

  private async buildSponsoredBurn(
    transfer: ITransfer,
    p2pkhFunding: ReturnType<typeof sponsorFunding>,
    sponsorUtxo: SponsorUtxo,
    userUtxos: SysxUtxo[],
    paymentStatus?: PaymentStatus
  ) {
    const sponsorAddress = p2pkhFunding.address;
    const syscoinInstance = new syscoin(
      null,
      getUtxoBlockbookUrl(),
      getUtxoNetwork()
    );
    const assetMap = new Map([
      [
        SYSX_ASSET_GUID,
        {
          changeAddress: transfer.utxoAddress,
          outputs: [
            {
              value: new syscoinUtils.BN(toSyscoinBaseUnits(transfer.amount)),
              address: transfer.utxoAddress,
            },
          ],
        },
      ],
    ]);
    let result;
    try {
      result = await syscoinInstance.assetAllocationBurn(
        {
          ethaddress: transfer.type === "sys-to-nevm"
            ? nevmRecipientBytes(transfer.nevmAddress)
            : Buffer.alloc(0),
        },
        {
          rbf: true,
          p2pkhFunding,
          ...(paymentStatus && { shrincsPayment: { status: paymentStatus, addresses: [transfer.utxoXpub!] } }),
        },
        assetMap,
        sponsorAddress,
        new syscoinUtils.BN(DEFAULT_UTXO_FEE_RATE),
        transfer.utxoXpub,
        {
          utxos: [
            ...userUtxos,
            { ...sponsorUtxo, address: sponsorAddress },
          ],
          assets: [
            {
              assetGuid: SYSX_ASSET_GUID,
              maxSupply: "0",
              decimals: 8,
            },
          ],
        }
      );
    } catch (error) {
      if (isInsufficientFundsError(error)) {
        throw new SponsorUnavailableError("UTXO sponsor has insufficient funds");
      }
      throw error;
    }
    if (!result?.psbt) {
      throw new SponsorUnavailableError("Unable to fund sponsored SYSX burn");
    }

    const sponsorKey = this.psbtInputKeyFromReservation(sponsorUtxo);
    const selectedInputs = result.psbt.txInputs.map((input: any) =>
      this.psbtInputKey(input)
    );
    if (!selectedInputs.includes(sponsorKey)) {
      throw new SponsorUnavailableError(
        "SYSX input already carries enough native SYS for its fee"
      );
    }

    this.assertSponsorDoesNotReceiveUserNative(
      result.psbt,
      sponsorAddress,
      sponsorUtxo
    );

    return { psbt: result.psbt, assets: result.assets };
  }

  private assertSponsorDoesNotReceiveUserNative(
    psbt: any,
    sponsorAddress: string,
    sponsorUtxo: SponsorUtxo
  ) {
    const sponsorScript = syscoinUtils.bitcoinjs.address.toOutputScript(
      sponsorAddress,
      getUtxoNetwork()
    );
    const sponsorScriptHex = Buffer.from(sponsorScript).toString("hex");
    const sponsorOutputSats = psbt.txOutputs.reduce(
      (total: bigint, output: any) =>
        Buffer.from(output.script).toString("hex") === sponsorScriptHex
          ? total + BigInt(output.value)
          : total,
      BigInt(0)
    );
    if (sponsorOutputSats > BigInt(sponsorUtxo.value)) {
      throw new SponsorUnavailableError(
        "SYSX inputs contain native SYS and must use the user-funded path"
      );
    }
  }

  private assertAuthenticatedSponsorFunding(psbt: any, sponsorKey: string, sponsorAddress: string) {
    const { Transaction, address } = syscoinUtils.bitcoinjs;
    const sponsorScript = address.toOutputScript(sponsorAddress, getUtxoNetwork());
    const sponsorIndexes = psbt.txInputs.flatMap((input: any, index: number) =>
      this.psbtInputKey(input) === sponsorKey ? [index] : []);
    if (sponsorIndexes.length !== 1) {
      throw new SponsorUnavailableError("Sponsored burn must use exactly one reserved fee input");
    }

    const index = sponsorIndexes[0];
    const input = psbt.txInputs[index];
    const metadata = psbt.data.inputs[index];
    if (!metadata?.nonWitnessUtxo) {
      throw new SponsorUnavailableError("Sponsored burn fee parent is missing");
    }
    const parent = Transaction.fromBuffer(metadata.nonWitnessUtxo);
    const output = parent.outs[input.index];
    if (!output || !Buffer.from(parent.getHash()).equals(input.hash) ||
        !Buffer.from(output.script).equals(sponsorScript) ||
        (metadata.witnessUtxo && (output.value !== metadata.witnessUtxo.value ||
          !Buffer.from(output.script).equals(metadata.witnessUtxo.script)))) {
      throw new SponsorUnavailableError("Sponsored burn fee input does not match its parent");
    }

    const sponsorOutputSats = psbt.txOutputs.reduce((total: bigint, txOutput: any) =>
      Buffer.from(txOutput.script).equals(sponsorScript)
        ? total + BigInt(txOutput.value)
        : total, BigInt(0));
    // The listing is only a selector; the txid-bound parent fixes what the fee input contributes.
    if (sponsorOutputSats > BigInt(output.value)) {
      throw new SponsorUnavailableError("SYSX inputs contain native SYS and must use the user-funded path");
    }
  }

  private async getEligibleBurnInputs(transfer: ITransfer): Promise<SysxUtxo[]> {
    const account = transfer.utxoXpub!;
    const singleAddress = isP2mrPaymentAddress(account);
    assertMatchingPaymentAddress(account, transfer.utxoAddress);
    const response = await fetch(
      `${getUtxoBlockbookUrl()}/api/v2/utxo/${encodeURIComponent(account)}?confirmed=true`,
      { signal: AbortSignal.timeout(5_000) }
    );
    if (!response.ok) {
      throw new Error("Unable to fetch SYSX inputs");
    }
    const body = (await response.json()) as
      | SponsorUtxo[]
      | { utxos?: SponsorUtxo[] };
    const utxos = Array.isArray(body) ? body : body.utxos;
    if (!Array.isArray(utxos)) {
      throw new Error("Invalid SYSX UTXO response");
    }
    const candidates = utxos.filter((utxo): utxo is SysxUtxo => {
      const asset = utxo?.assetInfo as { assetGuid?: string; value?: string } | undefined;
      return Boolean(
        (!singleAddress || utxo?.address === undefined || utxo.address === account) &&
        String(asset?.assetGuid) === SYSX_ASSET_GUID &&
        typeof asset?.value === "string" && /^\d{1,20}$/.test(asset.value) &&
        this.isUsableOutpoint(utxo) &&
        Number.isSafeInteger(utxo.confirmations) && utxo.confirmations! > 0
      );
    });
    candidates.sort((left, right) => {
      const leftAmount = BigInt(left.assetInfo.value);
      const rightAmount = BigInt(right.assetInfo.value);
      return leftAmount === rightAmount ? 0 : leftAmount > rightAmount ? -1 : 1;
    });
    const required = BigInt(toSyscoinBaseUnits(transfer.amount));
    const selected = new Map<string, SysxUtxo>();
    let available = BigInt(0);
    for (const utxo of candidates) {
      const key = this.psbtInputKeyFromReservation(utxo);
      if (selected.has(key)) continue;
      // Blockbook omits the address on single-address UTXOs. Keep it on each
      // user input when combining them with the sponsor's funding input.
      selected.set(key, singleAddress ? { ...utxo, address: account } : utxo);
      available += BigInt(utxo.assetInfo.value);
      if (available >= required) return Array.from(selected.values());
      if (selected.size >= MAX_SPONSORED_BURN_INPUTS) break;
    }
    throw new SponsorUnavailableError("Insufficient confirmed SYSX inputs for sponsored burn");
  }

  private async storePreparedUtxoBurn(
    placeholder: ISponsorWalletTransaction,
    utxoReservationKey: string,
    psbt: UTXOTransaction,
    p2mrPaymentSuite?: SponsorPaymentSuite
  ) {
    if (!placeholder.reservationOwner) {
      throw new SponsorshipInProgressError();
    }
    const stored = await SponsorWalletTransactions.findOneAndUpdate(
      {
        _id: placeholder._id,
        status: "pending",
        reservationOwner: placeholder.reservationOwner,
        reservationExpiresAt: { $gt: new Date() },
        "transaction.hash": { $exists: false },
      },
      {
        $set: {
          utxoReservationKey,
          transaction: {
            rawData: JSON.stringify(psbt),
            ...(p2mrPaymentSuite ? { p2mrPaymentSuite } : {}),
            nonce: 0,
            confirmedHash: "",
          },
        },
      },
      { returnDocument: "after" }
    );
    if (!stored) {
      throw new SponsorshipInProgressError();
    }
  }

  private getUserInputFingerprint(psbt: any, sponsorKey: string) {
    const userInputs = psbt.txInputs
      .map((input: any) => this.psbtInputKey(input))
      .filter((key: string) => key !== sponsorKey)
      .sort();
    if (userInputs.length === 0) {
      throw new Error("Sponsored burn is missing the user SYSX input");
    }
    return createHash("sha256").update(userInputs.join("|")).digest("hex");
  }

  private psbtInputKey(input: { hash: Uint8Array; index: number }) {
    return `${Buffer.from(input.hash).reverse().toString("hex")}:${input.index}`;
  }

  private psbtInputKeyFromReservation(utxo: SponsorUtxo) {
    const txid = utxo.txid ?? utxo.txId;
    if (!txid) {
      throw new Error("Sponsor UTXO is missing its transaction id");
    }
    return `${txid}:${utxo.vout}`;
  }

  private unsignedPsbtFingerprint(psbt: any) {
    return JSON.stringify({
      version: psbt.version,
      locktime: psbt.locktime,
      inputs: psbt.txInputs.map((input: any) => ({
        key: this.psbtInputKey(input),
        sequence: input.sequence,
      })),
      outputs: psbt.txOutputs.map((output: any) => ({
        script: Buffer.from(output.script).toString("hex"),
        value: output.value.toString(),
      })),
    });
  }

  private mergeUserSignatures(canonical: any, signed: any, sponsorKey: string) {
    if (
      this.unsignedPsbtFingerprint(canonical) !==
      this.unsignedPsbtFingerprint(signed)
    ) {
      throw new Error("Signed transaction does not match sponsor preparation");
    }

    canonical.txInputs.forEach((input: any, index: number) => {
      if (this.psbtInputKey(input) === sponsorKey) {
        return;
      }
      const source = signed.data.inputs[index];
      const signatureFields = {
        ...(source.partialSig ? { partialSig: source.partialSig } : {}),
        ...(source.tapKeySig ? { tapKeySig: source.tapKeySig } : {}),
        ...(source.tapScriptSig ? { tapScriptSig: source.tapScriptSig } : {}),
        ...(source.finalScriptSig
          ? { finalScriptSig: source.finalScriptSig }
          : {}),
        ...(source.finalScriptWitness
          ? { finalScriptWitness: source.finalScriptWitness }
          : {}),
      };
      if (Object.keys(signatureFields).length === 0) {
        throw new Error("Pali did not sign every user-owned SYSX input");
      }
      canonical.updateInput(index, signatureFields);
    });
  }

  // In the sponsored builder the reserved fee outpoint is the only native-only
  // input. Every other input was selected from the transfer's SYSX account.
  private checkSponsoredPaymentParents(psbt: any, sponsorKey: string, sponsorAddress: string, paymentAddress: string) {
    const { Transaction, address } = syscoinUtils.bitcoinjs;
    const network = getUtxoNetwork();
    const feeScript = address.toOutputScript(sponsorAddress, network);
    const assetScript = address.toOutputScript(paymentAddress, network);
    let feeInputs = 0;
    const inputs = psbt.txInputs;
    for (let index = 0; index < inputs.length; index++) {
      const input = inputs[index];
      const metadata = psbt.data.inputs[index];
      if (!metadata.nonWitnessUtxo) throw new Error("Missing sponsored burn parent");
      const parent = Transaction.fromBuffer(metadata.nonWitnessUtxo);
      const output = parent.outs[input.index];
      const isFee = this.psbtInputKey(input) === sponsorKey;
      if (!output || !Buffer.from(parent.getHash()).equals(input.hash) ||
          !Buffer.from(output.script).equals(isFee ? feeScript : assetScript) ||
          (metadata.witnessUtxo && (output.value !== metadata.witnessUtxo.value ||
            !Buffer.from(output.script).equals(metadata.witnessUtxo.script)))) {
        throw new Error("Sponsored burn input does not match its funding account and parent");
      }
      if (isFee) {
        feeInputs++;
        // These are the allocation-bearing Syscoin transaction versions, including mints.
        if (parent.version >= 138 && parent.version <= 142) {
          const allocations = require("syscointx-js").getAllocationsFromOutputs(parent.outs);
          if (!allocations || allocations.some((asset: { values: { n: number }[] }) =>
            asset.values.some(value => value.n === input.index))) {
            throw new Error("The sponsor fee input must contain only native SYS");
          }
        }
      }
    }
    if (feeInputs !== 1 || psbt.txInputs.length < 2) throw new Error("Invalid sponsored burn funding inputs");
  }

  private validatePreparedUserSignatures(psbt: any, sponsorKey: string, profile?: SponsorPaymentProfile) {
    const copy = psbt.clone();
    const verifyPaymentInput = this.makeSponsorPaymentVerifier(copy, profile);
    copy.txInputs.forEach((input: { hash: Uint8Array; index: number }, index: number) => {
      if (this.psbtInputKey(input) === sponsorKey) return;
      const metadata = copy.data.inputs[index];
      if (!metadata.finalScriptSig && !metadata.finalScriptWitness) {
        copy.finalizeInput(index);
      }
      if (!this.validateFinalizedInput(copy, index, verifyPaymentInput)) {
        throw new Error("Sponsored UTXO transaction has an invalid user signature");
      }
    });
  }

  private readWitnessStack(buffer: Uint8Array): Uint8Array[] {
    const source = Buffer.from(buffer);
    let offset = 0;
    const readCompactSize = () => {
      const prefix = source[offset++];
      if (prefix < 0xfd) {
        return prefix;
      }
      if (prefix === 0xfd) {
        const value = source.readUInt16LE(offset);
        offset += 2;
        return value;
      }
      if (prefix === 0xfe) {
        const value = source.readUInt32LE(offset);
        offset += 4;
        return value;
      }
      const value = Number(source.readBigUInt64LE(offset));
      offset += 8;
      return value;
    };
    const count = readCompactSize();
    const stack: Uint8Array[] = [];
    for (let i = 0; i < count; i += 1) {
      const length = readCompactSize();
      if (length > source.length - offset) throw new Error("Invalid finalized witness encoding");
      stack.push(buffer.subarray(offset, offset + length));
      offset += length;
    }
    if (offset !== source.length) {
      throw new Error("Invalid finalized witness encoding");
    }
    return stack;
  }

  private validateFinalizedInput(psbt: any, inputIndex: number, verifyPaymentInput: P2mrPaymentInputVerifier) {
    const metadata = psbt.data.inputs[inputIndex];
    const script = metadata.witnessUtxo?.script ?? (metadata.nonWitnessUtxo &&
      syscoinUtils.bitcoinjs.Transaction.fromBuffer(metadata.nonWitnessUtxo).outs[psbt.txInputs[inputIndex].index]?.script);
    if (script?.length === 34 && script[0] === 0x52 && script[1] === 32) {
      return Boolean(metadata.finalScriptWitness && verifyPaymentInput(inputIndex, this.readWitnessStack(metadata.finalScriptWitness)));
    }
    const clone = psbt.clone();
    const validator = (
      publicKey: Uint8Array,
      hash: Uint8Array,
      signature: Uint8Array
    ) =>
      publicKey.length === 32
        ? secp256k1.verifySchnorr(hash, publicKey, signature)
        : secp256k1.verify(hash, publicKey, signature);

    if (metadata.finalScriptWitness) {
      const witness = this.readWitnessStack(metadata.finalScriptWitness);
      clone.clearFinalizedInput(inputIndex);
      if (witness.length === 2) {
        clone.updateInput(inputIndex, {
          partialSig: [{ signature: witness[0], pubkey: witness[1] }],
        });
      } else if (witness.length === 1) {
        clone.updateInput(inputIndex, { tapKeySig: witness[0] });
      } else {
        return false;
      }
    } else if (metadata.finalScriptSig) {
      const chunks = syscoinUtils.bitcoinjs.script.decompile(
        metadata.finalScriptSig
      );
      if (
        !chunks ||
        chunks.length !== 2 ||
        !(chunks[0] instanceof Uint8Array) ||
        !(chunks[1] instanceof Uint8Array)
      ) {
        return false;
      }
      clone.clearFinalizedInput(inputIndex);
      clone.updateInput(inputIndex, {
        partialSig: [{ signature: chunks[0], pubkey: chunks[1] }],
      });
    } else {
      return false;
    }

    try {
      return clone.validateSignaturesOfInput(inputIndex, validator);
    } catch {
      return false;
    }
  }
  private async signPreparedUtxo(psbt: any, sponsorWif: string, profile?: SponsorPaymentProfile) {
    const signed = await syscoinUtils.signWithWIF(
      psbt,
      sponsorWif,
      getUtxoNetwork()
    );
    const verifyPaymentInput = this.makeSponsorPaymentVerifier(signed, profile);
    for (let index = 0; index < signed.txInputs.length; index += 1) {
      if (!this.validateFinalizedInput(signed, index, verifyPaymentInput)) {
        throw new Error("Sponsored UTXO transaction has an invalid signature");
      }
    }
    const transaction = signed.extractTransaction();
    const rawTransaction = transaction.toHex();
    return { txid: transaction.getId(), rawTransaction };
  }

  private async broadcastPreparedUtxo(
    transaction: ISponsorWalletTransaction,
    transfer: ITransfer
  ) {
    const { rawData: rawTransaction, hash: expectedTxid } = transaction.transaction;
    if (transaction.action === UTXO_BURN_ACTION && transfer.type === "sys-to-nevm") {
      try {
        assertSerializedOutboundBurn(syscoinUtils.bitcoinjs.Transaction.fromHex(rawTransaction), transfer);
      } catch {
        if (await this.cancelUnsentOutboundBurn(transaction)) {
          throw new SponsorUnavailableError("The saved outbound burn has the wrong destination or format. Prepare it again.");
        }
        const known = await this.liveSponsorTransaction(expectedTxid);
        if (known) return known.confirmations > 0;
        throw new SponsorNonceRecoveryError(
          `The saved outbound burn ${expectedTxid} has the wrong destination or format. Keep it for reconciliation.`
        );
      }
    }
    // Proof construction and fee signing may have crossed the mint cutoff.
    if (transaction.action === UTXO_MINT_ACTION) await checkBridgeMintPayout(transfer);
    let paymentProfile: SponsorPaymentProfile | undefined;
    try {
      if (transaction.action !== UTXO_MINT_ACTION) {
        paymentProfile = await this.checkSponsoredBurnProfile(transfer);
        assertPreparedSponsorProfile(paymentProfile, transaction.transaction.p2mrPaymentSuite);
      }
    } catch (error) {
      // A gated relay is distinct from observing an already-confirmed exact
      // attempt whose submission acknowledgment was lost.
      if (error instanceof BridgeActivationError && error.statusCode === 503 &&
          transaction.action !== UTXO_MINT_ACTION && transaction.transaction.broadcastAttempted !== false) {
        this.verifySubmittedUtxo(transaction, transaction.utxoReservationKey ?? "");
        if (await this.isConfirmedUtxoTransaction(expectedTxid).catch(() => false)) return true;
      }
      if (!(error instanceof SponsorUnavailableError ||
            (error instanceof BridgeActivationError && error.statusCode === 422))) throw error;
      if (await this.cancelUnsentOutboundBurn(transaction)) throw error;
      // Recovery can reach this point after an earlier broadcast succeeded
      // but its acknowledgement was lost. Reconcile a confirmed pre-fork burn.
      if (await this.isConfirmedUtxoTransaction(expectedTxid)) return true;
      throw new SponsorNonceRecoveryError(
        `The saved sponsored burn ${expectedTxid} requires confirmation before retrying with user funding.`
      );
    }
    this.verifySubmittedUtxo(transaction, transaction.utxoReservationKey ?? "");
    if (transaction.action === UTXO_BURN_ACTION) {
      try {
        await this.assertSignedSponsorFunding(transaction);
      } catch {
        // A signed attempt may already be in the mempool despite a lost send reply.
        const known = await this.liveSponsorTransaction(expectedTxid);
        if (known) return known.confirmations > 0;
        throw new SponsorNonceRecoveryError(
          `Cannot verify the fee parent of saved sponsored burn ${expectedTxid}. Keep its signed attempt for reconciliation.`
        );
      }
    }
    if (transfer.type === "sys-to-nevm") {
      // Fence the first possible send against cancellation on another worker.
      const attempt = await SponsorWalletTransactions.updateOne(
        { _id: transaction._id, status: { $in: ["pending", "success"] }, reservationPhase: { $in: ["broadcasting", "submitted"] },
          reservationOwner: transaction.reservationOwner, "transaction.hash": expectedTxid },
        { $set: { "transaction.broadcastAttempted": true } },
        { writeConcern: SPONSOR_DURABLE_WRITE }
      );
      if (attempt.matchedCount !== 1) throw new SponsorshipInProgressError();
    }
    if (paymentProfile) {
      // If the chain switched while the send fence was being stored, freeze
      // the exact saved attempt; do not relay, rewrite, or release its fee.
      assertPreparedSponsorProfile(await this.checkSponsoredBurnProfile(transfer), paymentProfile.suite);
    }
    try {
      const response = await syscoinUtils.sendRawTransaction(
        getUtxoBlockbookUrl(),
        rawTransaction
      );
      if (!response?.result || response.result !== expectedTxid) {
        throw new Error(
          response?.error
            ? JSON.stringify(response.error)
            : "UTXO RPC returned an unexpected transaction id"
        );
      }
    } catch (error) {
      const known = await this.liveSponsorTransaction(expectedTxid);
      if (!known) throw error;
      return known.confirmations > 0;
    }
    return false;
  }

  private async assertSignedSponsorFunding(transaction: ISponsorWalletTransaction) {
    const { Transaction } = syscoinUtils.bitcoinjs;
    const sponsorKey = transaction.utxoReservationKey;
    const sponsorAddress = transaction.walletId || process.env.UTXO_SPONSOR_ADDRESS;
    if (!sponsorKey || !sponsorAddress) throw new Error("Missing saved sponsor fee identity");
    const signed = Transaction.fromHex(transaction.transaction.rawData);
    const sponsorIndexes = signed.ins.flatMap((input: { hash: Uint8Array; index: number }, index: number) =>
      this.psbtInputKey(input) === sponsorKey ? [index] : []);
    if (sponsorIndexes.length !== 1) throw new Error("Invalid saved sponsor fee input");
    const sponsorIndex = sponsorIndexes[0];
    const txid = this.psbtInputKey(signed.ins[sponsorIndex]).split(":")[0];
    const response = await fetchBlockbookPrevout(getUtxoBlockbookUrl(), txid);
    if (typeof response?.hex !== "string") throw new Error("Saved sponsor fee parent is unavailable");
    const parent = Transaction.fromHex(response.hex);
    this.assertAuthenticatedSponsorFunding({
      txInputs: signed.ins,
      txOutputs: signed.outs,
      data: { inputs: signed.ins.map((_: unknown, index: number) =>
        index === sponsorIndex ? { nonWitnessUtxo: parent.toBuffer() } : {}) },
    }, sponsorKey, sponsorAddress);
  }

  private verifySubmittedUtxo(transaction: ISponsorWalletTransaction, feeKey: string) {
    try {
      const signed = syscoinUtils.bitcoinjs.Transaction.fromHex(transaction.transaction.rawData);
      if (signed.getId() === transaction.transaction.hash &&
          signed.ins.some((input: { hash: Uint8Array; index: number }) =>
            Buffer.from(input.hash).reverse().toString("hex") + ":" + input.index === feeKey)) return;
    } catch {
      throw new SponsorNonceRecoveryError("Cannot decode the saved sponsored transaction.");
    }
    throw new SponsorNonceRecoveryError("The saved sponsored bytes disagree with the transaction hash or fee input.");
  }

  private async restoreSubmittedFee(row: ISponsorWalletTransaction, fee: ISponsorUtxoReservation) {
    const hash = row.transaction.hash;
    this.verifySubmittedUtxo(row, fee.key);
    const restored = await SponsorWalletTransactions.findOneAndUpdate({
      _id: row._id, reservationPhase: { $exists: false }, status: { $in: ["pending", "success"] },
      "transaction.hash": hash,
    }, { $set: { reservationPhase: "submitted", utxoReservationKey: fee.key, reservationOwner: fee.reservationOwner } },
      { returnDocument: "after" });
    if (!restored) throw new SponsorshipInProgressError();
    return restored;
  }

  private async recoverSubmittedUtxo(row: ISponsorWalletTransaction, transfer: ITransfer) {
    const hash = row.transaction.hash;
    const known = await this.liveSponsorTransaction(hash);
    // Earlier acknowledgements removed the operation's lease fields but left the
    // fee journal indexed by transfer and bound to this exact transaction hash.
    if (!row.reservationPhase) {
      const fee = await SponsorUtxoReservation.findOne({ transferId: row.transferId, broadcastHash: hash,
        status: { $in: ["spent", "broadcasting"] } });
      if (!fee) {
        if (known && known.confirmations > 0) return true;
        throw new SponsorNonceRecoveryError(`Cannot reconcile the fee reservation for saved transaction ${hash}.`);
      }
      row = await this.restoreSubmittedFee(row, fee);
    }
    if (!row.utxoReservationKey) throw new SponsorNonceRecoveryError("Missing submitted sponsor fee reservation");
    this.verifySubmittedUtxo(row, row.utxoReservationKey);
    if (known && known.confirmations > 0) {
      await this.confirmUtxoSponsorTransaction(row);
      return true;
    }
    if (row.status === "success") {
      const reopened = await SponsorWalletTransactions.updateOne({
        _id: row._id, reservationPhase: "submitted", status: "success", "transaction.hash": hash,
      }, { $set: { status: "pending", "transaction.confirmedHash": "" } });
      if (reopened.matchedCount !== 1) throw new SponsorshipInProgressError();
    }
    // A disconnected confirmation still belongs to this attempt. Reclaim only
    // its own fee journal, including a spent marker written before a crash.
    await this.markSponsorUtxoBroadcasting(row);
    if (known) return false;
    return this.finishUtxoSponsorBroadcast(row, transfer);
  }

  private async recoverUtxoSponsorBroadcast(
    transaction: ISponsorWalletTransaction, transfer: ITransfer
  ) {
    if (transaction.reservationPhase === "conflicted") {
      await this.clearConflictedUtxoBroadcast(transaction);
      throw new SponsorUnavailableError("A confirmed transaction conflicts with the sponsored transaction");
    }
    if (transaction.reservationPhase === "submitted" || !transaction.reservationPhase) {
      return this.recoverSubmittedUtxo(transaction, transfer);
    }
    if (transaction.reservationPhase !== "broadcasting") throw new SponsorshipInProgressError();
    if (transaction.status === "failed" && await this.cancelUnsentOutboundBurn(transaction)) {
      throw new SponsorUnavailableError("The unsent outbound burn was cancelled. Use the user-funded path.");
    }
    const { hash, rawData } = transaction.transaction;
    if (!hash || !rawData || !transaction.utxoReservationKey) {
      throw new SponsorNonceRecoveryError(
        "Sponsored UTXO broadcast is missing durable transaction data"
      );
    }
    try {
      await this.markSponsorUtxoBroadcasting(transaction);
    } catch (error) {
      if (!(error instanceof SponsorshipInProgressError)) {
        throw error;
      }
      if (transaction.transaction.broadcastAttempted === false && transfer.type === "sys-to-nevm") {
        // Its original lease expired or a concurrent fork check released it.
        // A worker holding this stale row must never recreate the cancelled lease.
        if (await this.cancelUnsentOutboundBurn(transaction)) {
          throw new SponsorUnavailableError("The unused sponsor fee reservation expired. Prepare the burn again.");
        }
        throw error;
      }
      const known = await this.liveSponsorTransaction(hash);
      if (known) {
        const [txid, vout] = transaction.utxoReservationKey.split(":");
        await SponsorUtxoReservation.updateOne(
          { ...this.utxoBroadcastLeaseFilter(transaction), status: { $in: ["broadcasting", "spent"] } },
          { $setOnInsert: { key: transaction.utxoReservationKey, txid, vout: Number(vout),
            transferId: transaction.transferId, status: "broadcasting", reservationOwner: transaction.reservationOwner,
            broadcastHash: hash } }, { upsert: true }
        );
        await this.recordUtxoSponsorSubmission(transaction, hash);
        if (known.confirmations > 0) await this.confirmUtxoSponsorTransaction(transaction);
        return known.confirmations > 0;
      }
      if (await this.reconcileConflictedUtxoBroadcast(transaction)) {
        throw new SponsorUnavailableError("A confirmed transaction conflicts with the sponsored transaction");
      }
      try {
        const sponsorAddress = transaction.walletId || process.env.UTXO_SPONSOR_ADDRESS;
        if (!sponsorAddress) throw new SponsorUnavailableError("UTXO sponsor address is not configured");
        await this.reserveSponsorUtxo(sponsorAddress, transaction, transaction.utxoReservationKey);
      } catch (reserveError) {
        if (reserveError instanceof SponsorUnavailableError) {
          throw new SponsorNonceRecoveryError(`Unable to reconcile the fee input for saved transaction ${hash}.`);
        }
        throw reserveError;
      }
      await this.markSponsorUtxoBroadcasting(transaction);
    }
    return this.finishUtxoSponsorBroadcast(transaction, transfer);
  }

  private async finishUtxoSponsorBroadcast(transaction: ISponsorWalletTransaction, transfer: ITransfer) {
    const { hash } = transaction.transaction;
    let confirmed;
    try {
      confirmed = await this.broadcastPreparedUtxo(transaction, transfer);
    } catch (error) {
      if (error instanceof BridgeActivationError || error instanceof SponsorUnavailableError ||
          error instanceof SponsorNonceRecoveryError) throw error;
      if (await this.reconcileConflictedUtxoBroadcast(transaction)) {
        throw new SponsorUnavailableError("A confirmed transaction conflicts with the sponsored transaction");
      }
      throw error;
    }
    await this.recordUtxoSponsorSubmission(transaction, hash);
    if (confirmed) await this.confirmUtxoSponsorTransaction(transaction);
    return confirmed;
  }

  private async confirmUtxoSponsorTransaction(transaction: ISponsorWalletTransaction) {
    await this.markSponsorUtxoSpent(transaction);
    const recorded = await SponsorWalletTransactions.updateOne({
      _id: transaction._id, reservationPhase: "submitted", status: { $in: ["pending", "success"] },
      "transaction.hash": transaction.transaction.hash,
    }, { $set: { status: "success", "transaction.confirmedHash": transaction.transaction.hash } });
    if (recorded.matchedCount !== 1) throw new SponsorshipInProgressError();
  }

  private async cancelUnsentOutboundBurn(transaction: ISponsorWalletTransaction) {
    // Only rows written under this send fence can prove their bytes never left the bridge.
    if (transaction.transaction.broadcastAttempted !== false || !transaction.utxoReservationKey) return false;
    const fence = {
      _id: transaction._id, action: UTXO_BURN_ACTION, reservationPhase: "broadcasting" as const,
      reservationOwner: transaction.reservationOwner, "transaction.hash": transaction.transaction.hash,
      "transaction.broadcastAttempted": false,
    };
    const cancelled = await SponsorWalletTransactions.updateOne(
      { ...fence, status: { $in: ["pending", "failed"] } }, { $set: { status: "failed" } }
    );
    if (cancelled.matchedCount !== 1) return false;
    // Retain the hash and owner until the exact lease is released. A retry
    // after a crash can finish both writes without touching a replacement.
    await SponsorUtxoReservation.deleteOne({
      ...this.utxoBroadcastLeaseFilter(transaction), status: { $in: ["reserved", "broadcasting"] },
    });
    await SponsorWalletTransactions.updateOne(
      { ...fence, status: "failed" },
      { $set: { transaction: {} }, $unset: {
        reservationPhase: "", reservationOwner: "", reservationExpiresAt: "",
        utxoReservationKey: "", sourceTxHash: "",
      } }
    );
    return true;
  }

  private async reconcileConflictedUtxoBroadcast(transaction: ISponsorWalletTransaction) {
    if (transaction.reservationPhase === "conflicted") {
      return this.clearConflictedUtxoBroadcast(transaction);
    }
    if (transaction.status === "failed" && await this.cancelUnsentOutboundBurn(transaction)) return "released";
    const { hash, rawData } = transaction.transaction;
    if (!transaction.utxoReservationKey) return false;
    const conflict = await getConfirmedUtxoBroadcastConflict(
      getUtxoBlockbookUrl(), rawData, hash, transaction.utxoReservationKey
    ).catch(() => null);
    if (!conflict) return false;

    const recorded = await SponsorWalletTransactions.findOneAndUpdate(
      {
        _id: transaction._id,
        status: { $in: ["pending", "success"] },
        reservationPhase: { $in: ["broadcasting", "submitted"] },
        "transaction.hash": hash,
      },
      { $set: {
        status: "failed",
        reservationPhase: "conflicted",
        utxoBroadcastConflict: { ...conflict, sponsoredTxid: hash },
      } },
      { returnDocument: "after" }
    );
    if (!recorded) return false;
    return this.clearConflictedUtxoBroadcast(recorded);
  }

  private async clearConflictedUtxoBroadcast(transaction: ISponsorWalletTransaction) {
    const conflict = transaction.utxoBroadcastConflict;
    if (!conflict || !transaction.utxoReservationKey ||
      conflict.sponsoredTxid !== transaction.transaction.hash) {
      throw new SponsorNonceRecoveryError("Sponsored UTXO conflict record is incomplete");
    }
    const lease = this.utxoBroadcastLeaseFilter(transaction);
    if (conflict.sponsorOutputSpent) {
      await SponsorUtxoReservation.updateOne(
        lease,
        { $set: { status: "spent" }, $unset: { expiresAt: "" } }
      );
    } else {
      await SponsorUtxoReservation.deleteOne(lease);
    }
    // Keep the competing spend in the journal. Clear the signed attempt only
    // after its output lease is reconciled, allowing cleanup to resume on retry.
    await SponsorWalletTransactions.updateOne(
      {
        _id: transaction._id,
        reservationPhase: "conflicted",
        "transaction.hash": conflict.sponsoredTxid,
      },
      {
        $set: { transaction: {} },
        $unset: {
          reservationOwner: "",
          reservationExpiresAt: "",
          reservationPhase: "",
          utxoReservationKey: "",
          ...(transaction.action === UTXO_BURN_ACTION ? { sourceTxHash: "" } : {}),
        },
      }
    );
    return conflict.sponsorOutputSpent ? "spent" : "released";
  }

  public async updateSponsorWalletTransactionStatus(transactionHash: string) {
    const transaction = await SponsorWalletTransactions.findOne({
      "transaction.hash": transactionHash,
    });

    if (!transaction || transaction.status !== "pending") {
      return;
    }

    const receipt = await web3.eth.getTransactionReceipt(transactionHash);
    if (!receipt?.blockNumber) {
      return;
    }

    transaction.status = receipt.status ? "success" : "failed";
    transaction.transaction.confirmedHash = receipt.transactionHash;
    await transaction.save();
  }

  public async updateUtxoSponsorWalletTransactionStatus(txid: string) {
    const transaction = await SponsorWalletTransactions.findOne({
      "transaction.hash": txid,
      action: { $in: [UTXO_MINT_ACTION, UTXO_BURN_ACTION] },
    });

    if (!transaction || transaction.status !== "pending" || !await this.isConfirmedUtxoTransaction(txid)) return;
    if (transaction.reservationPhase === "submitted" || transaction.reservationPhase === "broadcasting") {
      if (transaction.reservationPhase === "broadcasting") await this.recordUtxoSponsorSubmission(transaction, txid);
      await this.confirmUtxoSponsorTransaction(transaction);
    } else if (!transaction.reservationPhase) {
      await SponsorWalletTransactions.updateOne(
        { _id: transaction._id, status: "pending", reservationPhase: { $exists: false }, "transaction.hash": txid },
        { $set: { status: "success", "transaction.confirmedHash": txid } }
      );
    }
  }

  private async createSponsorPlaceholder(
    transferId: string,
    action: SponsorWalletTransactionAction,
    walletId: string,
    sourceTxHash?: string
  ): Promise<SponsorPlaceholderResult> {
    const reservationOwner = randomUUID();
    const placeholder = new SponsorWalletTransactions({
      transferId,
      action,
      sourceTxHash,
      sponsorProtocolVersion: SPONSOR_PROTOCOL_VERSION,
      walletId,
      status: "pending",
      transaction: {},
      reservationOwner,
      reservationExpiresAt: new Date(
        Date.now() + SPONSOR_RESERVATION_LEASE_MS
      ),
      reservationPhase: "reserved",
    });

    return placeholder
      .save()
      .then((transaction) => ({ created: true, transaction }))
      .catch(async (error) => {
        if (!isDuplicateKeyError(error)) {
          throw error;
        }

        const duplicate = await SponsorWalletTransactions.findOne({
          action,
          $or: [
            { transferId },
            ...(sourceTxHash ? [{ sourceTxHash }] : []),
          ],
        });
        if (!duplicate) {
          throw error;
        }

        return { created: false, transaction: duplicate };
      });
  }

  private async acquireFailedSponsorPlaceholder(
    transferId: string,
    action: SponsorWalletTransactionAction,
    sourceTxHash?: string
  ): Promise<ISponsorWalletTransaction | null> {
    const reservationOwner = randomUUID();
    return SponsorWalletTransactions.findOneAndUpdate(
      {
        action,
        status: "failed",
        "transaction.hash": { $exists: false },
        $or: [
          { transferId },
          ...(sourceTxHash ? [{ sourceTxHash }] : []),
        ],
      },
      {
        $set: {
          status: "pending",
          transaction: {},
          sponsorProtocolVersion: SPONSOR_PROTOCOL_VERSION,
          reservationOwner,
          reservationExpiresAt: new Date(
            Date.now() + SPONSOR_RESERVATION_LEASE_MS
          ),
          reservationPhase: "reserved",
        },
        $unset: {
          utxoReservationKey: "",
        },
      },
      { returnDocument: "after" }
    );
  }

  private async acquireStaleSponsorPlaceholder(
    transferId: string,
    action: SponsorWalletTransactionAction,
    sourceTxHash?: string
  ): Promise<ISponsorWalletTransaction | null> {
    const now = new Date();
    const leaseCutoff = new Date(Date.now() - SPONSOR_RESERVATION_LEASE_MS);
    const reservationOwner = randomUUID();

    return SponsorWalletTransactions.findOneAndUpdate(
      {
        action,
        status: "pending",
        "transaction.hash": { $exists: false },
        $and: [
          {
            $or: [
              { transferId },
              ...(sourceTxHash ? [{ sourceTxHash }] : []),
            ],
          },
          {
            $or: [
              { reservationExpiresAt: { $lte: now } },
              {
                reservationExpiresAt: { $exists: false },
                updatedAt: { $lte: leaseCutoff },
              },
            ],
          },
        ],
      },
      {
        $set: {
          status: "pending",
          transaction: {},
          sponsorProtocolVersion: SPONSOR_PROTOCOL_VERSION,
          reservationOwner,
          reservationExpiresAt: new Date(
            Date.now() + SPONSOR_RESERVATION_LEASE_MS
          ),
          reservationPhase: "reserved",
          updatedAt: now,
        },
        $unset: {
          utxoReservationKey: "",
        },
      },
      { returnDocument: "after" }
    );
  }

  private async assertNoUnsafeLegacySponsorTransactions(walletId: string) {
    const unsafeRows = await SponsorWalletTransactions.countDocuments({
      walletId,
      "transaction.rawData": { $type: "string" },
      "transaction.nonce": { $type: mongoNumberType },
      $or: [
        { action: { $exists: false } },
        {
          action: SUBMIT_PROOFS_ACTION,
          sourceTxHash: { $exists: false },
        },
        {
          action: SUBMIT_PROOFS_ACTION,
          sourceTxHash: null,
        },
      ],
    });

    if (unsafeRows > 0) {
      throw new SponsorNonceRecoveryError(
        "Foundation funding blocked: reconcile legacy signed sponsor rows before V2 sponsorship"
      );
    }
  }

  private async recoverExistingSponsorTransaction(
    sponsorTransaction: ISponsorWalletTransaction,
    action: SponsorWalletTransactionAction,
    normalizedSource?: string
  ): Promise<void> {
    if (
      action === SUBMIT_PROOFS_ACTION &&
      sponsorTransaction.sourceTxHash?.toLowerCase() !== normalizedSource
    ) {
      throw new SponsorNonceRecoveryError(
        "Legacy or mismatched signed sponsorship cannot be reused in V2"
      );
    }
    if (!sponsorTransaction.walletId) {
      throw new SponsorNonceRecoveryError(
        "Signed sponsorship is missing its sponsor wallet identity"
      );
    }

    if (sponsorTransaction.status !== "pending") {
      return;
    }

    const { hash, nonce } = sponsorTransaction.transaction;
    if (!Number.isSafeInteger(nonce) || nonce < 0) {
      throw new SponsorNonceRecoveryError("Signed sponsorship is missing its nonce");
    }
    const known = await this.getKnownSponsorTransaction(hash);
    const mined = known?.blockNumber != null;
    const pendingNonce = mined ? undefined : await web3.eth.getTransactionCount(
      sponsorTransaction.walletId, "pending"
    );
    // A queued transaction can be visible while a lower nonce is missing.
    // The pending nonce must have advanced past it before it is ready to mine.
    if (pendingNonce !== undefined && pendingNonce <= nonce) {
      await this.recoverSponsorNonceQueue(sponsorTransaction.walletId, {
        pendingNonce, targetNonce: nonce, targetHash: hash,
      });
      return;
    }
    if (!known) {
      throw this.sponsorNonceConflict(hash, nonce);
    }
    if (!sponsorTransaction.broadcastAt) {
      await SponsorWalletTransactions.updateOne(
        { _id: sponsorTransaction._id, "transaction.hash": hash },
        { $set: { broadcastAt: new Date() } }
      );
    }
  }

  private async getKnownSponsorTransaction(hash: string) {
    const transaction = await web3.eth.getTransaction(hash);
    return transaction?.hash?.toLowerCase() === hash.toLowerCase() ? transaction : undefined;
  }

  private sponsorNonceConflict(hash: string, nonce: number) {
    return new SponsorNonceRecoveryError(
      `Sponsor transaction ${hash} was replaced or is unavailable at nonce ${nonce}; manual reconciliation is required`
    );
  }

  private async commitSignedSponsorTransaction(
    placeholder: ISponsorWalletTransaction,
    sourceTxHash: string | undefined,
    transactionHash: string,
    rawTransaction: string,
    nonce: number
  ): Promise<ISponsorWalletTransaction> {
    if (!placeholder.reservationOwner) {
      throw new SponsorshipInProgressError();
    }

    const committed = await SponsorWalletTransactions.findOneAndUpdate(
      {
        _id: placeholder._id,
        status: "pending",
        reservationOwner: placeholder.reservationOwner,
        reservationExpiresAt: { $gt: new Date() },
        "transaction.hash": { $exists: false },
      },
      {
        $set: {
          sourceTxHash,
          sponsorProtocolVersion: SPONSOR_PROTOCOL_VERSION,
          status: "pending",
          transaction: {
            hash: transactionHash,
            rawData: rawTransaction,
            nonce,
            confirmedHash: "",
          },
        },
        $unset: {
          reservationOwner: "",
          reservationExpiresAt: "",
          reservationPhase: "",
          utxoReservationKey: "",
        },
      },
      { returnDocument: "after" }
    );

    if (!committed) {
      throw new SponsorshipInProgressError();
    }

    return committed;
  }

  private async beginUtxoSponsorBroadcast(
    placeholder: ISponsorWalletTransaction,
    signed: { txid: string; rawTransaction: string },
    utxoReservationKey: string,
    sourceTxHash?: string,
    outboundBurn = false,
    p2mrPaymentSuite?: SponsorPaymentSuite
  ): Promise<ISponsorWalletTransaction> {
    if (!placeholder.reservationOwner) {
      throw new SponsorshipInProgressError();
    }

    const renewed = await SponsorWalletTransactions.findOneAndUpdate(
      {
        _id: placeholder._id,
        status: "pending",
        reservationOwner: placeholder.reservationOwner,
        reservationExpiresAt: { $gt: new Date() },
        "transaction.hash": { $exists: false },
      },
      {
        $set: {
          ...(sourceTxHash ? { sourceTxHash } : {}),
          reservationPhase: "broadcasting",
          utxoReservationKey,
          transaction: {
            hash: signed.txid,
            rawData: signed.rawTransaction,
            ...(outboundBurn ? { broadcastAttempted: false } : {}),
            ...(p2mrPaymentSuite ? { p2mrPaymentSuite } : {}),
            nonce: 0,
            confirmedHash: "",
          },
        },
      },
      { returnDocument: "after", writeConcern: SPONSOR_DURABLE_WRITE }
    );

    if (!renewed) {
      throw new SponsorshipInProgressError();
    }

    return renewed;
  }

  private async recordUtxoSponsorSubmission(
    placeholder: ISponsorWalletTransaction,
    transactionHash: string
  ): Promise<ISponsorWalletTransaction> {
    const submitted = await SponsorWalletTransactions.findOneAndUpdate(
      { _id: placeholder._id, status: { $in: ["pending", "success"] }, reservationOwner: placeholder.reservationOwner,
        reservationPhase: { $in: ["broadcasting", "submitted"] }, "transaction.hash": transactionHash },
      { $set: { reservationPhase: "submitted" }, $unset: { reservationExpiresAt: "" } },
      { returnDocument: "after" }
    );
    if (!submitted) throw new SponsorshipInProgressError();
    return submitted;
  }

  private async failSponsorReservation(
    placeholder: ISponsorWalletTransaction
  ): Promise<void> {
    if (!placeholder.reservationOwner) {
      return;
    }

    await SponsorWalletTransactions.updateOne(
      {
        _id: placeholder._id,
        reservationOwner: placeholder.reservationOwner,
        "transaction.hash": { $exists: false },
      },
      {
        $set: { status: "failed" },
        $unset: {
          reservationOwner: "",
          reservationExpiresAt: "",
          reservationPhase: "",
        },
      }
    ).catch(() => undefined);
  }

  private async recoverSponsorNonceQueue(
    walletId: string,
    retry?: { pendingNonce: number; targetNonce: number; targetHash: string }
  ): Promise<number> {
    let pendingNonce = retry?.pendingNonce ?? await web3.eth.getTransactionCount(walletId, "pending");
    const queue = SponsorWalletTransactions.find({
      action: SUBMIT_PROOFS_ACTION,
      walletId,
      sourceTxHash: { $type: "string" },
      "transaction.rawData": { $type: "string" },
      "transaction.nonce": retry
        ? { $type: mongoNumberType, $gte: pendingNonce, $lte: retry.targetNonce }
        : { $type: mongoNumberType },
    }).sort({ "transaction.nonce": 1 });
    const pendingTransactions = await (retry ? queue.limit(MAX_PROOF_RECOVERY_BATCH) : queue);

    for (const pendingTransaction of pendingTransactions) {
      const { nonce: storedNonce, hash } = pendingTransaction.transaction;
      if (retry && storedNonce === retry.targetNonce && hash?.toLowerCase() !== retry.targetHash.toLowerCase()) {
        throw this.sponsorNonceConflict(retry.targetHash, retry.targetNonce);
      }
      if (storedNonce < pendingNonce) {
        const knownTransaction = retry
          ? await this.getKnownSponsorTransaction(hash)
          : await web3.eth.getTransaction(hash);
        if (!knownTransaction) {
          throw new SponsorNonceRecoveryError(
            `Sponsor transaction ${hash} was replaced at nonce ${storedNonce}; manual reconciliation is required`
          );
        }
        continue;
      }
      if (storedNonce > pendingNonce) {
        throw new SponsorNonceRecoveryError(
          `Sponsor nonce recovery blocked: missing durable transaction for nonce ${pendingNonce}`
        );
      }

      await this.broadcastSponsorTransaction(pendingTransaction);
      const refreshedNonce = await web3.eth.getTransactionCount(
        walletId,
        "pending"
      );
      if (refreshedNonce <= storedNonce) {
        throw new SponsorshipInProgressError();
      }
      pendingNonce = refreshedNonce;
      if (retry && pendingNonce > retry.targetNonce) {
        // Filling a gap can also promote the already queued target. Prove
        // its exact hash is available if we did not broadcast it ourselves.
        if (storedNonce !== retry.targetNonce && !(await this.getKnownSponsorTransaction(retry.targetHash))) {
          throw this.sponsorNonceConflict(retry.targetHash, retry.targetNonce);
        }
        return pendingNonce;
      }
    }

    if (retry) {
      if (pendingTransactions.length === MAX_PROOF_RECOVERY_BATCH) {
        throw new SponsorshipInProgressError();
      }
      throw new SponsorNonceRecoveryError(
        `Sponsor nonce recovery blocked: missing durable transaction for nonce ${pendingNonce}`
      );
    }
    return pendingNonce;
  }

  private async broadcastSponsorTransaction(
    sponsorTransaction: ISponsorWalletTransaction
  ): Promise<void> {
    const { hash, rawData, nonce } = sponsorTransaction.transaction ?? {};
    if (
      !hash ||
      !rawData ||
      typeof nonce !== "number" ||
      !sponsorTransaction.walletId
    ) {
      throw new SponsorNonceRecoveryError(
        "Signed sponsor transaction is incomplete and cannot be broadcast"
      );
    }

    await SponsorWalletTransactions.updateOne(
      { _id: sponsorTransaction._id, "transaction.hash": hash },
      { $inc: { broadcastAttempts: 1 } }
    );

    try {
      await this.sendRawSponsorTransaction(rawData, hash);
    } catch (error) {
      const [knownTransaction, pendingNonce] = await Promise.all([
        this.getKnownSponsorTransaction(hash).catch(() => undefined),
        web3.eth
          .getTransactionCount(sponsorTransaction.walletId, "pending")
          .catch(() => undefined),
      ]);
      if (knownTransaction) {
        // Re-broadcasts are idempotent; an "already known" RPC error is safe.
      } else if (pendingNonce !== undefined && pendingNonce > nonce) {
        throw new SponsorNonceRecoveryError(
          `Sponsor transaction ${hash} was replaced at nonce ${nonce}; manual reconciliation is required`
        );
      } else {
        throw error;
      }
    }

    await SponsorWalletTransactions.updateOne(
      { _id: sponsorTransaction._id, "transaction.hash": hash },
      { $set: { broadcastAt: new Date() } }
    );
  }

  private async sendRawSponsorTransaction(
    rawTransaction: string,
    expectedHash: string
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (!settled) {
          settled = true;
          callback();
        }
      };

      try {
        const promiEvent = web3.eth.sendSignedTransaction(rawTransaction);
        promiEvent
          .once("transactionHash", (value: string | { hash?: string }) => {
            const hash = typeof value === "string" ? value : value?.hash;
            if (!hash || hash.toLowerCase() !== expectedHash.toLowerCase()) {
              finish(() =>
                reject(
                  new Error(
                    "Sponsor RPC returned an unexpected transaction hash"
                  )
                )
              );
              return;
            }
            finish(resolve);
          })
          .on("error", (error: Error) => finish(() => reject(error)));
        void promiEvent.catch((error: Error) =>
          finish(() => reject(error))
        );
      } catch (error) {
        finish(() =>
          reject(
            error instanceof Error
              ? error
              : new Error("Unable to broadcast sponsor transaction")
          )
        );
      }
    });
  }

  private async findHeldUtxoBroadcast(keys: string[]) {
    const held = await SponsorWalletTransactions.findOne({ utxoReservationKey: { $in: keys },
      reservationPhase: { $in: ["broadcasting", "submitted", "conflicted"] } });
    if (held) return held;
    const fee = await SponsorUtxoReservation.findOne({ key: { $in: keys }, status: "spent", broadcastHash: { $type: "string" } });
    if (!fee) return null;
    const old = await SponsorWalletTransactions.findOne({ transferId: fee.transferId, action: { $in: [UTXO_BURN_ACTION, UTXO_MINT_ACTION] },
      status: { $in: ["pending", "success"] }, reservationPhase: { $exists: false }, "transaction.hash": fee.broadcastHash });
    if (!old) return null;
    return this.restoreSubmittedFee(old, fee);
  }

  private async reserveSponsorUtxo(
    sponsorAddress: string,
    placeholder: ISponsorWalletTransaction,
    requiredKey?: string
  ): Promise<{ key: string; utxo: SponsorUtxo }> {
    const utxos = this.eligibleSponsorUtxos(await this.getSponsorUtxos(sponsorAddress));
    const expiresAt = new Date(Date.now() + SPONSOR_RESERVATION_LEASE_MS);
    const candidates = requiredKey
      ? utxos.filter((utxo) => this.psbtInputKeyFromReservation(utxo) === requiredKey)
      : utxos.slice(0, MAX_SPONSOR_UTXO_CANDIDATES);
    let attemptedReconciliation = false;
    for (const utxo of candidates) {
      const key = this.psbtInputKeyFromReservation(utxo);
      const create = async () => {
        try {
          await SponsorUtxoReservation.create({
            key,
            transferId: placeholder.transferId,
            reservationOwner: placeholder.reservationOwner,
            txid: utxo.txid ?? utxo.txId,
            vout: utxo.vout,
            status: "reserved",
            expiresAt,
          });
          return true;
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;
          return false;
        }
      };
      if (await create()) {
        return { key, utxo };
      }

      const expired = await SponsorUtxoReservation.deleteOne({
        key,
        status: "reserved",
        expiresAt: { $lte: new Date() },
      });
      if (expired.deletedCount > 0 && await create()) {
        return { key, utxo };
      }
      if (!attemptedReconciliation && !["broadcasting", "submitted"].includes(placeholder.reservationPhase ?? "")) {
        const stuck = await this.findHeldUtxoBroadcast([key]);
        if (stuck) {
          attemptedReconciliation = true;
          if (await this.reconcileConflictedUtxoBroadcast(stuck) === "released" && await create()) return { key, utxo };
        }
      }
    }

    throw new SponsorUnavailableError("No free UTXO sponsor outputs available");
  }

  private isUsableOutpoint(utxo: SponsorUtxo) {
    return /^[a-f0-9]{64}$/.test(utxo.txid ?? utxo.txId ?? "") &&
      Number.isSafeInteger(utxo.vout) && utxo.vout >= 0 && utxo.vout < 0xffffffff;
  }

  private eligibleSponsorUtxos(utxos: SponsorUtxo[]) {
    return utxos.filter((utxo) => utxo && !utxo.assetInfo && this.isUsableOutpoint(utxo) &&
      Number.isSafeInteger(Number(utxo.value)) && Number(utxo.value) > 0);
  }

  private async selectPreparedSponsorUtxo(sponsorAddress: string, transferId: string, userInputs: SysxUtxo[]) {
    const available = this.eligibleSponsorUtxos(await this.getSponsorUtxos(sponsorAddress))
      .slice(0, MAX_SPONSOR_UTXO_CANDIDATES);
    if (available.length === 0) {
      throw new SponsorUnavailableError("No UTXO sponsor outputs available");
    }
    const { coinSelect } = require("syscointx-js");
    const inputVbytes = userInputs.reduce((sum, input) => sum + (isP2mrPaymentAddress(input.address)
      ? coinSelect.utils.inputBytes({ type: "P2MR" }).toNumber() : 150), 0);
    const minimumFeeFunds = (200 + inputVbytes) * DEFAULT_UTXO_FEE_RATE;
    const funded = available.filter((utxo) => Number(utxo.value) >= minimumFeeFunds);
    const candidates = funded.length ? funded : available.slice(0, 1);

    // An unsigned PSBT cannot claim a shared wallet output. Distribute
    // independent preparations over the funded outputs until users sign.
    const start = createHash("sha256").update(transferId).digest().readUInt32BE(0) % candidates.length;
    const keys = candidates.map((utxo) => this.psbtInputKeyFromReservation(utxo));
    const occupied = await SponsorUtxoReservation.find({
      key: { $in: keys },
      $or: [{ status: { $ne: "reserved" } }, { expiresAt: { $gt: new Date() } }],
    }).select("key");
    const occupiedKeys = new Set(occupied.map(({ key }) => key));
    for (let offset = 0; offset < candidates.length; offset += 1) {
      const index = (start + offset) % candidates.length;
      if (!occupiedKeys.has(keys[index])) {
        return candidates[index];
      }
    }
    // Recovery is bounded to one stale signed attempt per request.
    const stuck = await this.findHeldUtxoBroadcast(keys);
    if (stuck && await this.reconcileConflictedUtxoBroadcast(stuck) === "released" &&
      !await SponsorUtxoReservation.exists({ key: stuck.utxoReservationKey })) {
      const released = candidates.find((utxo) => this.psbtInputKeyFromReservation(utxo) === stuck.utxoReservationKey);
      if (released) return released;
    }
    throw new SponsorUnavailableError("No free UTXO sponsor outputs available");
  }

  private utxoBroadcastLeaseFilter(transaction: ISponsorWalletTransaction) {
    return {
      key: transaction.utxoReservationKey,
      transferId: transaction.transferId,
      reservationOwner: { $in: [null, transaction.reservationOwner ?? null] },
      $or: [
        { broadcastHash: transaction.transaction.hash },
        { broadcastHash: { $exists: false } },
      ],
    };
  }

  private async markSponsorUtxoSpent(transaction: ISponsorWalletTransaction) {
    const result = await SponsorUtxoReservation.updateOne(
      { ...this.utxoBroadcastLeaseFilter(transaction), status: { $in: ["broadcasting", "spent"] } },
      {
        $set: { status: "spent" },
        $unset: { expiresAt: "" },
      }
    );
    if ((result.matchedCount ?? result.modifiedCount) !== 1) {
      throw new Error("UTXO sponsor reservation was lost after broadcast");
    }
  }

  private async markSponsorUtxoBroadcasting(transaction: ISponsorWalletTransaction) {
    const result = await SponsorUtxoReservation.updateOne(
      {
        ...this.utxoBroadcastLeaseFilter(transaction),
        status: { $in: ["reserved", "broadcasting", "spent"] },
      },
      {
        $set: { status: "broadcasting", broadcastHash: transaction.transaction.hash },
        $unset: { expiresAt: "" },
      }
    );
    if ((result.matchedCount ?? result.modifiedCount) === 1) {
      return;
    }

    throw new SponsorshipInProgressError();
  }

  private async releaseSponsorUtxoReservation(
    key: string,
    placeholder: ISponsorWalletTransaction
  ) {
    await SponsorUtxoReservation.deleteOne({
      key,
      transferId: placeholder.transferId,
      reservationOwner: placeholder.reservationOwner,
      status: "reserved",
    });
  }

  private async getSponsorUtxos(sponsorAddress: string): Promise<SponsorUtxo[]> {
    const response = await fetch(
      `${getUtxoBlockbookUrl()}/api/v2/utxo/${encodeURIComponent(sponsorAddress)}`,
      { signal: AbortSignal.timeout(5_000) }
    );

    if (!response.ok) {
      throw new Error("Unable to fetch UTXO sponsor outputs");
    }

    const utxos = (await response.json()) as SponsorUtxo[];
    if (!Array.isArray(utxos)) {
      throw new Error("Invalid UTXO sponsor output response");
    }

    return [...utxos].sort((a, b) => Number(b.value) - Number(a.value));
  }

}

export default SponsorWalletService;
