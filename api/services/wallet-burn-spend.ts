import { utils as syscoinUtils } from "syscoinjs-lib";
import { CONFLICT_CONFIRMATIONS } from "./sponsor-utxo-conflict";

type ChainTx = { txid: string; hex: string; confirmations: number; vout?: { n: number; spentTxId?: string }[] };
type Outpoint = { hash: Uint8Array; index: number };
type BurnSpend = { txid?: string; conflict?: true };

async function lookup(base: string, hash: string, signal: AbortSignal, spending = false): Promise<ChainTx | undefined> {
  const response = await fetch(base + "/api/v2/tx/" + hash + (spending ? "?spending=true" : ""),
    { signal });
  if (response.status === 404) return;
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 400 && typeof result.error === "string" &&
        result.error === `Transaction '${hash}' not found`) return;
    throw new Error("Unable to look up the existing wallet burn on Blockbook");
  }
  if (result.txid !== hash || typeof result.hex !== "string" || !Number.isSafeInteger(result.confirmations) ||
      result.confirmations < 0 || syscoinUtils.bitcoinjs.Transaction.fromHex(result.hex).getId() !== hash) {
    throw new Error("Blockbook returned inconsistent wallet burn transaction data");
  }
  return result;
}

export async function findWalletBurnSpend(blockbook: string, psbt: any): Promise<BurnSpend | undefined> {
  const template = psbt.extractTransaction(true, true);
  const id = template.getId();
  const signal = AbortSignal.timeout(5000);
  // Native witness signatures leave the txid unchanged. Legacy scriptSigs change
  // it, so inspect the recorded outpoints before asking the wallet to sign again.
  if (await lookup(blockbook, id, signal)) return { txid: id };

  async function inspect(input: Outpoint): Promise<BurnSpend | undefined> {
    const prevId = Buffer.from(input.hash).reverse().toString("hex");
    const parent = await lookup(blockbook, prevId, signal, true);
    const spenderId = parent?.vout?.find(o => o.n === input.index)?.spentTxId;
    if (!spenderId || !/^[a-f0-9]{64}$/.test(spenderId)) return;
    const spender = await lookup(blockbook, spenderId, signal);
    if (!spender) return;
    const tx = syscoinUtils.bitcoinjs.Transaction.fromHex(spender.hex);
    if (!tx.ins.some((i: Outpoint) => i.index === input.index && Buffer.from(i.hash).equals(input.hash))) {
      throw new Error("Blockbook returned a spender for the wrong wallet burn input");
    }
    for (const i of tx.ins) i.script = new Uint8Array();
    if (tx.getId() === id) return { txid: spenderId };
    if (spender.confirmations >= CONFLICT_CONFIRMATIONS) return { conflict: true };
  }

  for (let start = 0; start < template.ins.length; start += 8) {
    const page = await Promise.all(template.ins.slice(start, start + 8).map(inspect));
    const found = page.find(spend => spend?.txid) ?? page.find(spend => spend?.conflict);
    if (found) return found;
  }
}
