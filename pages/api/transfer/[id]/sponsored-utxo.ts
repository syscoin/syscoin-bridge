import { frameDeploymentConfigured } from "utils/frame-mode";
import { ETH_TO_SYS_TRANSFER_STATUS, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { BridgeActivationError } from "api/services/bridge-activation";
import SponsorWalletService, {
  SponsorNonceRecoveryError,
  SponsorUnavailableError,
  SponsorshipInProgressError,
} from "api/services/sponsor-wallet";
import {
  assertSponsoredMintEligible,
  assertSponsoredUtxoTransfer,
} from "api/services/sponsor-utxo-eligibility";
import {
  TransferService,
  TransferWriteUnauthorizedError,
} from "api/services/transfer";
import dbConnect from "lib/mongodb";
import { NextApiHandler } from "next";
import { UTXOTransaction } from "syscoinjs-lib";
import { applyApiCors } from "utils/api/cors";
import { getTransferWriteTokens } from "utils/api/transfer-write-capability";

type SponsoredUtxoRequest = {
  action?: "mint" | "recover-mint" | "prepare-burn" | "submit-burn" | "recover-burn" | "user-fund-burn" | "prepare-wallet-burn" | "reconcile-submission";
  txid?: string;
  transaction?: UTXOTransaction;
};

const transferService = new TransferService();
const sponsorWalletService = new SponsorWalletService();

const handler: NextApiHandler = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  if (applyApiCors(req, res)) {
    return;
  }
  if (req.method !== "POST") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  const { id } = req.query;
  if (!id || Array.isArray(id)) {
    return res.status(400).json({ message: "Missing id" });
  }
  const { action, transaction, txid } = (req.body ?? {}) as SponsoredUtxoRequest;
  const fundingEnabled = !frameDeploymentConfigured() && process.env.FOUNDATION_FUNDED === "true";
  const fundingUnavailable = { sponsored: false, reason: "Foundation funding is not available" };
  if (!fundingEnabled && action === "mint") return res.status(200).json(fundingUnavailable);

  try {
    await dbConnect();
    const transfer = await transferService.getAuthorizedTransfer(
      id,
      getTransferWriteTokens(req)
    );
    if (action === "reconcile-submission") {
      const awaitingFirstSave = transfer.type === "sys-to-nevm" && transfer.status === "burn-sysx" &&
        !transfer.logs.some(log => log.status === "burn-sysx");
      const recorded = transfer.logs.some(log => (log.status === "mint-sysx" || log.status === "burn-sysx") &&
        log.payload?.data?.tx === txid);
      if (typeof txid !== "string" || !/^[a-f0-9]{64}$/.test(txid) || (!recorded && !awaitingFirstSave)) {
        return res.status(400).json({ message: "Missing recorded sponsored transaction hash" });
      }
      return res.status(200).json(await sponsorWalletService.reconcileSubmittedUtxo(transfer, txid, transaction));
    }
    if (action === "user-fund-burn" || action === "prepare-wallet-burn" || (!fundingEnabled && transfer.type === "sys-to-nevm" &&
        (action === "prepare-burn" || action === "submit-burn"))) {
      if (transfer.type !== "sys-to-nevm" || transfer.status !== SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX) {
        throw new Error("Transfer is not at its outbound SYSX burn step");
      }
      return res.status(200).json(await sponsorWalletService.selectUserFundedOutboundBurn(transfer, action === "prepare-wallet-burn"));
    }

    if (action === "recover-mint") {
      if (txid !== undefined && (typeof txid !== "string" || !/^[0-9a-f]{64}$/.test(txid))) {
        return res.status(400).json({ message: "Invalid Syscoin mint transaction ID" });
      }
      const confirmed = await sponsorWalletService.getConfirmedMint(transfer, txid);
      return res.status(200).json(confirmed
        ? { sponsored: false, reason: "Mint already confirmed", txid: confirmed }
        : { sponsored: false, reason: "No confirmed mint was found for this transfer." });
    }

    if (action === "recover-burn") {
      if (transfer.type !== "sys-to-nevm" || transfer.status !== SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX) {
        throw new Error("Transfer is not at its outbound SYSX burn step");
      }
      const txid = await sponsorWalletService.getConfirmedOutboundBurn(transfer.id);
      return res.status(200).json(txid
        ? { sponsored: true, status: "success", txid }
        : { sponsored: false, reason: "No confirmed sponsored burn is recorded for this transfer." });
    }

    if (!fundingEnabled) {
      return res.status(200).json(fundingUnavailable);
    }
    if (action === "mint") {
      if (transfer.status !== ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX) {
        throw new Error("Transfer is not ready to mint SYSX");
      }
      const { transactionHash } = await assertSponsoredMintEligible(transfer);
      return res
        .status(200)
        .json(
          await sponsorWalletService.sponsorUtxoMint(
            transfer,
            transactionHash
          )
        );
    }

    assertSponsoredUtxoTransfer(transfer);
    if (transfer.status !== ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX) {
      throw new Error("Transfer is not ready to burn SYSX");
    }
    if (action === "prepare-burn") {
      return res
        .status(200)
        .json(await sponsorWalletService.prepareSponsoredUtxoBurn(transfer));
    }
    if (action === "submit-burn") {
      if (!transaction?.psbt || typeof transaction.assets !== "string") {
        throw new Error("Missing Pali-signed transaction");
      }
      return res
        .status(200)
        .json(
          await sponsorWalletService.submitSponsoredUtxoBurn(
            transfer,
            transaction
          )
        );
    }

    return res.status(400).json({ message: "Invalid sponsorship action" });
  } catch (error) {
    if (error instanceof BridgeActivationError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    if (error instanceof TransferWriteUnauthorizedError) {
      return res.status(401).json({ message: error.message });
    }
    if (error instanceof SponsorUnavailableError) {
      return res.status(200).json({
        sponsored: false,
        reason: error.message,
      });
    }
    const message = error instanceof Error ? error.message : "Unknown error";
    const status =
      error instanceof SponsorshipInProgressError
        ? 409
        : error instanceof SponsorNonceRecoveryError
          ? 503
          : 400;
    return res
      .status(status)
      .json({ message });
  }
};

export default handler;
