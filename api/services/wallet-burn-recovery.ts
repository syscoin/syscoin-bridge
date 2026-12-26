import type { ITransfer } from "@contexts/Transfer/types";
import TransferModel from "models/transfer";
import { Network, UTXOTransaction, utils } from "syscoinjs-lib";
import { assertWalletBurnIntent } from "utils/wallet-burn-intent";
import { checkBridgeDepositAccount } from "./bridge-activation";
import { getCoreUtxoTransaction, getLiveUtxoTransaction } from "utils/live-utxo-transaction";
import { findWalletBurnSpend } from "./wallet-burn-spend";

export async function reconcileWalletFundedBurn(
  transfer: ITransfer, txid: string, stored: string, blockbook: string, network: Network,
  signed?: UTXOTransaction
) {
  const reason = "This outbound burn uses wallet funding";
  const wallet = { sponsored: false as const, walletFunded: true as const, txid, reason };
  const template: UTXOTransaction = JSON.parse(stored);
  assertWalletBurnIntent(template, transfer, network);
  const psbt = utils.importPsbtFromJson(template, network).psbt;
  const expectedTemplateId = psbt.extractTransaction(true, true).getId();
  // Native witness signatures preserve the transaction ID. Do not use an
  // unacknowledged browser ID to look up or broadcast an unrelated transaction.
  if (transfer.status === "burn-sysx" && expectedTemplateId !== txid) {
    throw new Error("The transaction ID does not match this transfer's saved wallet burn");
  }
  const known = await getCoreUtxoTransaction(blockbook, txid, AbortSignal.timeout(5_000));
  const archived = known ? undefined : await TransferModel.findOne({ id: transfer.id }).select("+pendingOutboundBurnRaw").lean();
  const signedHex = known?.hex ?? archived?.pendingOutboundBurnRaw ??
    (signed && utils.importPsbtFromJson(signed, network).psbt.extractTransaction().toHex());
  if (signedHex) {
    const tx = utils.bitcoinjs.Transaction.fromHex(signedHex);
    if (tx.getId() !== txid) throw new Error("Signed wallet burn does not match the recorded transaction id");
    for (const input of tx.ins) input.script = new Uint8Array();
    if (tx.getId() !== expectedTemplateId) throw new Error("Signed wallet burn differs from its saved inputs or outputs");
    if (known?.active) return wallet;
  }
  const spend = await findWalletBurnSpend(blockbook, psbt);
  if (spend?.conflict) return { ...wallet, terminalConflict: true,
    reason: "Another confirmed transaction spent an input of this recorded wallet burn." };
  if (spend?.txid) {
    if (spend.txid !== txid) throw new Error("A different transaction id spends this saved wallet burn");
    return wallet;
  }

  await checkBridgeDepositAccount(transfer);
  if (!signedHex) return { ...wallet, psbt: template };
  try {
    const sent = await utils.sendRawTransaction(blockbook, signedHex);
    if (sent?.result !== txid) throw new Error("The wallet burn broadcast returned an unexpected transaction id");
  } catch (error) {
    if (!await getLiveUtxoTransaction(blockbook, txid, AbortSignal.timeout(5_000))) throw error;
  }
  return wallet;
}
