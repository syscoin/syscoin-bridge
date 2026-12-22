import { FRAME_CLIENT_REQUIRED, FRAME_PROOF_HEADER, FRAME_PROOF_PROFILE } from "utils/frame-sdk";
import { frameDeploymentConfigured } from "utils/frame-mode";
import { checkFrameReadiness } from "api/services/frame-readiness";
import {
  TransferNotFoundError,
  TransferService,
  TransferWriteUnauthorizedError,
} from "api/services/transfer";
import { TransferValidationError } from "api/services/transfer-validation";
import { submittedBurnHash } from "api/services/transfer-completion";
import { BridgeActivationError, checkBridgeDepositAccount, checkBridgeMintPayout, getBridgeActivation, isBridgeDepositSigningStep } from "api/services/bridge-activation";
import { assertFreezeBurnMatchesTransfer } from "api/services/sponsor-utxo-eligibility";
import type { TransferSigningIntent } from "components/Bridge/transfer-signing-intent";
import { isP2mrPaymentAddress, matchesPaymentCommitment } from "utils/utxo-account";
import { checkReturnDepositFormat } from "api/services/vault-activation";
import dbConnect from "lib/mongodb";
import type { NextApiHandler } from "next";
import { getTransferWriteTokens } from "utils/api/transfer-write-capability";

const transferService = new TransferService();

const handler: NextApiHandler = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ message: "Method not allowed" });
  }

  const { id } = req.query;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id)) {
    return res.status(400).json({ message: "Invalid transfer ID" });
  }
  const tokens = getTransferWriteTokens(req);
  if (tokens.length === 0) {
    return res.status(401).json({ message: "Transfer write is not authorized" });
  }

  try {
    await dbConnect();
    const transfer = await transferService.getAuthorizedTransfer(id, tokens);
    const {
      amount,
      nevmAddress,
      status,
      type,
      useSysx,
      utxoAddress,
      paymentCommitment,
      utxoAssetType,
      utxoXpub,
    } = transfer;
    if (!nevmAddress || !utxoAddress) {
      throw new TransferValidationError("Transfer addresses are missing");
    }
    const rules = isBridgeDepositSigningStep(transfer) ? await checkBridgeDepositAccount(transfer) : undefined;
    if (rules && type === "nevm-to-sys" && !isP2mrPaymentAddress(utxoAddress, rules.isTestnet)) {
      throw new BridgeActivationError(422, "Legacy NEVM deposits are closed. Recover an existing deposit with its transaction hash.");
    }
    if (rules && type === "nevm-to-sys" &&
        !matchesPaymentCommitment(utxoAddress, paymentCommitment)) {
      throw new TransferValidationError("Payment commitment does not match destination");
    }
    const returnVault = rules && type === "nevm-to-sys"
      ? await checkReturnDepositFormat(rules) : undefined;
    if (returnVault && frameDeploymentConfigured() && req.headers[FRAME_PROOF_HEADER] !== FRAME_PROOF_PROFILE) {
      throw new BridgeActivationError(422, FRAME_CLIENT_REQUIRED);
    }
    const minting = type === "nevm-to-sys" && status === "mint-sysx";
    // Mint eligibility remains mandatory. An existing payout only needs a fee estimate.
    const feeRules = minting ? await checkBridgeMintPayout(transfer)
      : type === "nevm-to-sys" && status === "burn-sysx" && paymentCommitment && utxoAddress === utxoXpub
        ? await getBridgeActivation().catch(() => undefined) : undefined;
    // A historical UTXO payout can still convert locally. A relay signs a new NEVM transaction.
    const frame = rules || minting || status === "submit-proofs" || frameDeploymentConfigured()
      ? await checkFrameReadiness(transfer, rules ?? feeRules, returnVault) : undefined;
    const paymentStatus = type === "sys-to-nevm" && (status === "burn-sys" || (frame && status === "burn-sysx")) &&
      utxoAddress === utxoXpub && isP2mrPaymentAddress(utxoAddress, rules?.isTestnet)
      ? rules?.paymentStatus : paymentCommitment && feeRules?.paymentStatus;
    let mintSourceHash;
    if (minting && paymentCommitment) {
      try {
        const freeze = await assertFreezeBurnMatchesTransfer(transfer);
        mintSourceHash = freeze.transactionHash;
      } catch (error) {
        throw new BridgeActivationError(503, error instanceof Error ? error.message : "Unable to verify the deposit transaction");
      }
    }
    const relaySourceHash = frame && type === "sys-to-nevm" && status === "submit-proofs"
      ? submittedBurnHash(transfer) : undefined;
    const intent: TransferSigningIntent = {
      ...(frame && { frame }),
      ...(relaySourceHash && { relaySourceHash }),
      id: transfer.id,
      amount,
      nevmAddress,
      status,
      type,
      useSysx,
      utxoAddress,
      paymentCommitment,
      utxoAssetType,
      utxoXpub,
      ...(returnVault && { returnVault }),
      ...(mintSourceHash && { mintSourceHash }),
      ...(paymentStatus && { paymentStatus }),
      ...(rules && { bridgeRequiresP2MR: rules.bridgeRequiresP2MR }),
    };
    return res.status(200).json(intent);
  } catch (error) {
    if (error instanceof BridgeActivationError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    if (error instanceof TransferWriteUnauthorizedError) {
      return res.status(401).json({ message: error.message });
    }
    if (error instanceof TransferNotFoundError) {
      return res.status(404).json({ message: error.message });
    }
    if (error instanceof TransferValidationError) {
      return res.status(409).json({ message: error.message });
    }
    throw error;
  }
};

export default handler;
