import type { ITransfer } from "@contexts/Transfer/types";
import { Network, UTXOTransaction, utils } from "syscoinjs-lib";
import { assertWalletBurnIntent } from "utils/wallet-burn-intent";
import { requestSponsoredUtxo } from "./hooks/sponsored-utxo";
import type { IPaliWalletV2Context } from "@contexts/PaliWallet/V2Provider";
import { returnPaymentStatus, verifyTransferSigningIntent } from "./transfer-signing-intent";

export async function checkWalletFundedBurn(transferId: string, txid: string) {
  const recovery = await requestSponsoredUtxo(transferId, "reconcile-submission", undefined, txid);
  if (recovery.sponsored || !recovery.walletFunded || recovery.txid !== txid) {
    throw new Error("The saved wallet burn no longer matches this transfer");
  }
  if (recovery.terminalConflict) throw new Error(recovery.reason);
  return recovery.psbt;
}

export async function retryWalletFundedBurn(
  transfer: ITransfer, txid: string, network: Network,
  signTransaction: (psbt: UTXOTransaction, account?: string) => Promise<UTXOTransaction>,
  wallet?: IPaliWalletV2Context,
): Promise<void> {
  const intent = await verifyTransferSigningIntent(transfer);
  const template = await checkWalletFundedBurn(transfer.id, txid);
  if (!template) return;
  if (!intent.utxoXpub) throw new Error("The transfer has no saved funding account");
  assertWalletBurnIntent(template, intent, network);
  if (transfer.status === "burn-sysx") {
    const { psbt } = utils.importPsbtFromJson(template, network);
    if (psbt.extractTransaction(true, true).getId() !== txid) {
      throw new Error("The saved transaction ID changed. Do not sign another burn.");
    }
    if (intent.frame) {
      if (!wallet) throw new Error("Connect the original P2MR account in Pali.");
      returnPaymentStatus(intent, wallet, network);
    }
  }
  const signed = await signTransaction(template, intent.utxoXpub);
  const raw = utils.importPsbtFromJson(signed, network).psbt.extractTransaction();
  if (raw.getId() !== txid) throw new Error("Pali signed a different transaction id from the recorded wallet burn");
  const sent = await requestSponsoredUtxo(transfer.id, "reconcile-submission", signed, txid);
  if (sent.sponsored || !sent.walletFunded || sent.txid !== txid || sent.psbt || sent.terminalConflict) {
    throw new Error("The recorded wallet burn could not be resubmitted");
  }
}
