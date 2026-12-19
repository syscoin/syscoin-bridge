import { afterEach, expect, it, jest } from "@jest/globals";
import { getCoreChainLocks, pendingReturnFinality } from "./core-chainlock";
import type { ITransfer } from "@contexts/Transfer/types";
import { COMMON_STATUS, ETH_TO_SYS_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { observedPayoutPollInterval } from "./transfer-progress";

const mint = "a".repeat(64), payout = "b".repeat(64);
const oldUrl = process.env.UTXO_CORE_RPC_URL;
const row = (type: ITransfer["type"], status: "completed" | "finalizing", withHashes = true) => ({
  type, status, logs: withHashes ? [
    { status: "mint-sysx", payload: { data: { tx: mint } } },
    { status: "burn-sysx", payload: { data: { tx: payout } } },
  ] : [],
}) as Pick<ITransfer, "type" | "status" | "logs">;
const state = (chainlock: boolean, height = 100) => ({ height, chainlock, mempool: false });

afterEach(() => {
  jest.restoreAllMocks();
  if (oldUrl === undefined) delete process.env.UTXO_CORE_RPC_URL;
  else process.env.UTXO_CORE_RPC_URL = oldUrl;
});

it("asks authenticated Core for the exact active-chain transaction locks", async () => {
  process.env.UTXO_CORE_RPC_URL = "http://rpc-user:p%40ss@127.0.0.1:8370/";
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    result: [state(true), state(false)], error: null,
  }));
  expect(await getCoreChainLocks([mint, payout])).toEqual(new Map([[mint, true], [payout, false]]));
  const [url, request] = fetch.mock.calls[0];
  expect(url).toBe("http://127.0.0.1:8370/");
  expect(request).toMatchObject({ method: "POST", cache: "no-store", redirect: "error",
    headers: { authorization: `Basic ${Buffer.from("rpc-user:p@ss").toString("base64")}` } });
  expect(JSON.parse(String(request?.body))).toMatchObject({ method: "gettxchainlocks", params: [[mint, payout]] });
});

it("fails closed on missing configuration, malformed Core replies, mempool rows and missing heights", async () => {
  delete process.env.UTXO_CORE_RPC_URL;
  await expect(getCoreChainLocks([mint])).rejects.toThrow("not configured");
  process.env.UTXO_CORE_RPC_URL = "http://127.0.0.1:8370/";
  const fetch = jest.spyOn(globalThis, "fetch");
  fetch.mockResolvedValueOnce(Response.json({ result: [state(true, 0),
    { height: 100, chainlock: true, mempool: true }], error: null }));
  expect(await getCoreChainLocks([mint, payout])).toEqual(new Map([[mint, false], [payout, false]]));
  fetch.mockResolvedValueOnce(Response.json({ result: [state(true)], error: null }));
  await expect(getCoreChainLocks([mint, payout])).rejects.toThrow("invalid finality data");
});

it("rechecks older completed returns and never exposes an unchecked terminal row", async () => {
  process.env.UTXO_CORE_RPC_URL = "http://127.0.0.1:8370/";
  const fetch = jest.spyOn(globalThis, "fetch");
  const rows = [row("nevm-to-sys", "completed"), row("sys-to-nevm", "completed"),
    row("nevm-to-sys", "completed", false), row("nevm-to-sys", "finalizing")];
  fetch.mockResolvedValueOnce(Response.json({ result: [state(true), state(false)], error: null }));
  expect(await pendingReturnFinality(rows)).toEqual([true, false, true, false]);
  fetch.mockRejectedValueOnce(new Error("Core unavailable"));
  expect(await pendingReturnFinality(rows)).toEqual([true, false, true, false]);
  fetch.mockResolvedValueOnce(Response.json({ result: [state(true), state(true)], error: null }));
  expect(await pendingReturnFinality(rows)).toEqual([false, false, true, false]);
});

it("polls a newly paid return until both locks, preserving recovery during a pre-lock reorg", async () => {
  process.env.UTXO_CORE_RPC_URL = "http://127.0.0.1:8370/";
  const fetch = jest.spyOn(globalThis, "fetch");
  const submitted = { ...row("nevm-to-sys", "finalizing"), status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX };
  const prior = row("nevm-to-sys", "completed");
  const check = async (mintState: ReturnType<typeof state>, payoutState: ReturnType<typeof state>) => {
    fetch.mockResolvedValueOnce(Response.json({ result: [mintState, payoutState], error: null }));
    return pendingReturnFinality([submitted, prior, { ...submitted, type: "sys-to-nevm" }]);
  };
  expect(await check(state(true), state(false))).toEqual([true, true, false]);
  expect(await check(state(true), state(false, 0))).toEqual([false, true, false]);
  expect(await check(state(true), { ...state(false, 0), mempool: true })).toEqual([false, true, false]);
  expect(await check(state(false, 0), state(true))).toEqual([true, true, false]);
  expect(await check(state(true), state(true))).toEqual([false, false, false]);
  for (const [, request] of fetch.mock.calls) {
    expect(JSON.parse(String(request?.body)).params).toEqual([[mint, payout]]);
  }
});

it("keeps checking a read-only projected return until its finality resolves", () => {
  const watch = { ids: new Set<string>() }, query = {};
  expect(observedPayoutPollInterval(watch, query, [{
    id: "return", type: "nevm-to-sys", status: COMMON_STATUS.FINALIZING, utxoFinalityPending: true,
  }])).toBe(30_000);
  expect(observedPayoutPollInterval(watch, query, [])).toBe(false);
});
