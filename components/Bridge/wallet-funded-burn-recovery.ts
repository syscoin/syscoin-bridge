import type { ITransfer } from "@contexts/Transfer/types";
import { Network, UTXOTransaction, utils } from "syscoinjs-lib";
import { assertWalletBurnIntent } from "utils/wallet-burn-intent";
import { requestSponsoredUtxo } from "./hooks/sponsored-utxo";
import { verifyTransferSigningIntent } from "./transfer-signing-intent";

export async function retryWalletFundedBurn(
  transfer: ITransfer, txid: string, network: Network,
  signTransaction: (psbt: UTXOTransaction, account?: string) => Promise<UTXOTransaction>
): Promise<void> {
  const intent = await verifyTransferSigningIntent(transfer);
  const recovery = await requestSponsoredUtxo(transfer.id, "reconcile-submission", undefined, txid);
  if (recovery.sponsored || !recovery.walletFunded || recovery.txid !== txid || !intent.utxoXpub) {
    throw new Error("The saved wallet burn no longer matches this transfer");
  }
  if (recovery.terminalConflict) throw new Error(recovery.reason);
  if (!recovery.psbt) return;
  assertWalletBurnIntent(recovery.psbt, intent, network);
  const signed = await signTransaction(recovery.psbt, intent.utxoXpub);
  const raw = utils.importPsbtFromJson(signed, network).psbt.extractTransaction();
  if (raw.getId() !== txid) throw new Error("Pali signed a different transaction id from the recorded wallet burn");
  const sent = await requestSponsoredUtxo(transfer.id, "reconcile-submission", signed, txid);
  if (sent.sponsored || !sent.walletFunded || sent.txid !== txid || sent.psbt || sent.terminalConflict) {
    throw new Error("The recorded wallet burn could not be resubmitted");
  }
}
