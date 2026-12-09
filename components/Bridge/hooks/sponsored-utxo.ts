import { ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { TransferAccessError } from "utils/transfer-access";
import { UTXOTransaction } from "syscoinjs-lib";
import { buildApiUrl } from "utils/api-base-url";
import { getTransferWriteToken } from "utils/transfer-write-token";
import { TransferSigningIntentError, verifyTransferSigningIntent } from "../transfer-signing-intent";

export type SponsoredUtxoResponse =
  | {
      sponsored: true;
      status: "signature-required" | "pending" | "success";
      txid?: string;
      psbt?: UTXOTransaction;
    }
  | { sponsored: false; reason: string; walletFunded?: boolean; terminalConflict?: boolean; userFundingAuthorized?: boolean; psbt?: UTXOTransaction; txid?: string };

export const requestSponsoredUtxo = async (
  transferId: string,
  action: "mint" | "recover-mint" | "prepare-burn" | "submit-burn" | "recover-burn" | "user-fund-burn" | "prepare-wallet-burn" | "reconcile-submission",
  transaction?: UTXOTransaction,
  txid?: string
): Promise<SponsoredUtxoResponse> => {
  const writeToken = getTransferWriteToken(transferId);
  const response = await fetch(
    buildApiUrl(
      `/api/transfer/${encodeURIComponent(transferId)}/sponsored-utxo`
    ),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(writeToken ? { Authorization: `Bearer ${writeToken}` } : {}),
      },
      body: JSON.stringify({ action, transaction, txid }),
    }
  );
  if (response.status === 401) throw new TransferAccessError(transferId);
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.message ?? "UTXO sponsorship request failed");
  }
  return body as SponsoredUtxoResponse;
};

export async function getBurnSigningIntentOrConfirmedTxid(transfer: ITransfer) {
  try {
    return await verifyTransferSigningIntent(transfer);
  } catch (error) {
    if (!(error instanceof TransferSigningIntentError && error.statusCode === 422 &&
          transfer.type === "sys-to-nevm" && transfer.status === SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX)) throw error;
    // A pre-fork sponsor may have broadcast successfully before the browser
    // saved its hash. Recover that receipt without asking for another signature.
    const recorded = await requestSponsoredUtxo(transfer.id, "recover-burn");
    if (recorded.sponsored && recorded.txid && /^[a-f0-9]{64}$/.test(recorded.txid)) return recorded.txid;
    throw error;
  }
}
