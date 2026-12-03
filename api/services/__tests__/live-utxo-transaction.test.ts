import { afterEach, expect, it, jest } from "@jest/globals";
import { utils } from "syscoinjs-lib";
import { getLiveUtxoTransaction } from "utils/live-utxo-transaction";

const tx = new utils.bitcoinjs.Transaction();
tx.addInput(Buffer.alloc(32, 1), 1);
tx.addOutput(Buffer.from([81]), BigInt(1000));
const txid = tx.getId();
const data = { txid, hex: tx.toHex() };
const blockhash = "ab".repeat(32);
const read = () => getLiveUtxoTransaction("https://blockbook.example", txid, AbortSignal.timeout(5000));
afterEach(() => { jest.restoreAllMocks(); });

it("rejects invalid transaction IDs before reading from the configured Blockbook", async () => {
  const fetch = jest.spyOn(global, "fetch");
  for (const invalid of ["", "not-a-txid", txid + "/extra"]) {
    await expect(getLiveUtxoTransaction("https://blockbook.example", invalid, AbortSignal.timeout(5000)))
      .rejects.toThrow("Invalid Syscoin transaction ID");
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("distinguishes Core mempool, active-chain, disconnected and missing transactions", async () => {
  const fetch = jest.spyOn(global, "fetch");
  fetch.mockResolvedValueOnce(Response.json(data));
  await expect(read()).resolves.toEqual({ ...data, confirmations: 0 });
  fetch.mockResolvedValueOnce(Response.json({ ...data, blockhash, confirmations: 1, in_active_chain: true }));
  await expect(read()).resolves.toEqual({ ...data, confirmations: 1 });
  fetch.mockResolvedValueOnce(Response.json({ ...data, blockhash, confirmations: 0 }));
  await expect(read()).resolves.toBeUndefined();
  fetch.mockResolvedValueOnce(Response.json({ ...data, blockhash, confirmations: 0, in_active_chain: false }));
  await expect(read()).resolves.toBeUndefined();
  fetch.mockResolvedValueOnce(Response.json({ error: `Transaction '${txid}' not found` }, { status: 400 }));
  await expect(read()).resolves.toBeUndefined();
  const keys = fetch.mock.calls.map(([url, options]) => {
    const request = new URL(String(url));
    expect(request.origin + request.pathname).toBe(`https://blockbook.example/api/v2/tx-specific/${txid}`);
    expect(options).toMatchObject({ cache: "no-store", redirect: "error", signal: expect.any(AbortSignal) });
    expect(options?.headers).toBeUndefined();
    const key = request.searchParams.get("live");
    expect(key).toMatch(/^[a-f0-9-]{36}$/);
    return key;
  });
  expect(new Set(keys).size).toBe(keys.length);
});

it.each([
  { ...data, txid: "cd".repeat(32) }, { ...data, hex: "00" }, { ...data, hex: data.hex + "zz" },
  { ...data, blockhash }, { ...data, confirmations: 0 }, { ...data, blockhash: "invalid", confirmations: 1 },
  { ...data, blockhash, confirmations: -1 }, { ...data, blockhash, confirmations: 2, in_active_chain: false },
  { ...data, blockhash, confirmations: 0, in_active_chain: true },
])("treats inconsistent transaction or chain evidence as unavailable", async body => {
  jest.spyOn(global, "fetch").mockResolvedValueOnce(Response.json(body));
  await expect(read()).rejects.toThrow();
});

it("keeps an unavailable endpoint or unrecognized missing result retryable", async () => {
  const fetch = jest.spyOn(global, "fetch");
  for (const status of [400, 404, 503]) {
    fetch.mockResolvedValueOnce(Response.json({ error: "request unavailable" }, { status }));
    await expect(read()).rejects.toThrow();
  }
  fetch.mockRejectedValueOnce(new Error("offline"));
  await expect(read()).rejects.toThrow("offline");
});
