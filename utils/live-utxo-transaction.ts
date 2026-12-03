import { utils as syscoinUtils } from "syscoinjs-lib";

type LiveUtxoTransaction = { txid: string; hex: string; confirmations: number };

export async function getCoreUtxoTransaction(
  blockbook: string, txid: string, signal: AbortSignal
): Promise<(LiveUtxoTransaction & { active: boolean }) | undefined> {
  if (typeof txid !== "string" || txid.length !== 64 || !/^[0-9a-f]{64}$/.test(txid)) {
    throw new Error("Invalid Syscoin transaction ID");
  }
  // Blockbook forwards tx-specific to Core, but the public CDN also caches confirmations.
  // A unique GET URL bypasses that cache without triggering a browser CORS preflight.
  const url = new URL(blockbook);
  url.pathname = url.pathname.replace(/\/$/, "") + "/api/v2/tx-specific/" + encodeURIComponent(txid);
  url.search = "";
  url.searchParams.set("live", crypto.randomUUID());
  const response = await fetch(url.toString(), {
    cache: "no-store", redirect: "error", signal,
  });
  const tx = await response.json();
  if (!response.ok) {
    if ((response.status === 400 || response.status === 404) && tx?.error === `Transaction '${txid}' not found`) return;
    throw new Error("Unable to determine the transaction's current UTXO chain status");
  }
  if (tx?.txid !== txid || typeof tx.hex !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(tx.hex) ||
      syscoinUtils.bitcoinjs.Transaction.fromHex(tx.hex).getId() !== txid) {
    throw new Error("Core returned inconsistent UTXO transaction data");
  }
  if (tx.blockhash === undefined && tx.confirmations === undefined && tx.in_active_chain === undefined) {
    return { txid, hex: tx.hex, confirmations: 0, active: true };
  }
  if (typeof tx.blockhash !== "string" || !/^[0-9a-f]{64}$/.test(tx.blockhash) ||
      /^0+$/.test(tx.blockhash) || !Number.isSafeInteger(tx.confirmations) || tx.confirmations < 0 ||
      (tx.in_active_chain !== undefined && tx.in_active_chain !== (tx.confirmations > 0))) {
    throw new Error("Core returned inconsistent UTXO confirmation data");
  }
  // An indexed transaction in a disconnected block keeps its blockhash and has zero confirmations.
  return { txid, hex: tx.hex, confirmations: tx.confirmations, active: tx.confirmations > 0 };
}

export async function getLiveUtxoTransaction(
  blockbook: string, txid: string, signal: AbortSignal
): Promise<LiveUtxoTransaction | undefined> {
  const tx = await getCoreUtxoTransaction(blockbook, txid, signal);
  if (tx?.active) return { txid, hex: tx.hex, confirmations: tx.confirmations };
}
