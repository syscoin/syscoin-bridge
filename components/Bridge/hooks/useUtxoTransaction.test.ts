import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { QueryClient, QueryObserver, useQuery, useQueryClient } from "react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { utils } from "syscoinjs-lib";
import { getLiveUtxoTransaction } from "utils/live-utxo-transaction";
import { useUtxoTransaction } from "./useUtxoTransaction";

// Enable QueryObserver's browser polling timers in the Node test environment.
jest.mock("react-query/lib/core/utils", () => ({
  ...jest.requireActual<object>("react-query/lib/core/utils"), isServer: false,
}));
jest.mock("react-query", () => ({
  ...jest.requireActual<typeof import("react-query")>("react-query"),
  useQuery: jest.fn(), useQueryClient: jest.fn(),
}));
let mockRpc = "https://blockbook.test";
jest.mock("@contexts/useConstants", () => ({ useConstants: () => ({ constants: { rpc: { utxo: mockRpc } } }) }));
jest.mock("utils/live-utxo-transaction", () => ({ getLiveUtxoTransaction: jest.fn() }));

const txid = "ab".repeat(32);
const otherId = "cd".repeat(32);
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const liveLookup = jest.mocked(getLiveUtxoTransaction);
const clock = 1_900_000_000_000;

function query(id: string, confirmations: number, refetchInterval?: number) {
  let data: unknown;
  function Consumer() {
    data = useUtxoTransaction(id, confirmations, refetchInterval).data;
    return null;
  }
  renderToStaticMarkup(createElement(Consumer));
  const [key, options] = (useQuery as jest.Mock<any>).mock.lastCall as [
    string[], {
      queryFn: () => any; select: (snapshot: any) => any; refetchInterval: number; retry: false; cacheTime: number;
    },
  ];
  expect(key).toEqual(["utxo", "transaction", mockRpc, id]);
  return { key, options, data, read: async () => options.select(await client.fetchQuery(key, options)) };
}

describe("bridge UTXO confirmation polling", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: clock });
    jest.clearAllMocks();
    mockRpc = "https://blockbook.test";
    jest.mocked(useQueryClient).mockReturnValue(client);
    (useQuery as jest.Mock<any>).mockReturnValue({});
    jest.spyOn(utils, "fetchBackendRawTx").mockImplementation(async (_url, id) =>
      ({ txid: id, confirmations: 0, vin: [], hex: "00", tokenType: "SPTSyscoinMintToAssetAllocation" } as any));
  });
  afterEach(() => {
    client.clear();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("confirms a stale indexed mint immediately at the current Core depth", async () => {
    liveLookup.mockResolvedValue({ txid, hex: "01", confirmations: 1 });
    const { read, options } = query(txid, 1, 1_000);
    await expect(read()).resolves.toMatchObject({ txid, confirmations: 1, vin: [], hex: "01" });
    expect(options.cacheTime).toBe(60_000);
    expect(options.refetchInterval).toBe(30_000);
    expect(options.retry).toBe(false);
    expect(liveLookup).toHaveBeenCalledTimes(1);
  });

  it("coalesces simultaneous thresholds and limits repeated pending checks and RPC errors", async () => {
    let resolve!: (tx: { txid: string; hex: string; confirmations: number }) => void;
    liveLookup.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const mempool = query(txid, 0).read();
    const confirmed = query(txid, 1).read();
    await Promise.resolve();
    expect(liveLookup).toHaveBeenCalledTimes(1);
    resolve({ txid, hex: "01", confirmations: 0 });
    await expect(mempool).resolves.toMatchObject({ txid, confirmations: 0 });
    await expect(confirmed).resolves.toBeNull();

    for (const elapsed of [1_000, 10_000, 29_999]) {
      jest.setSystemTime(clock + elapsed);
      await expect(query(txid, 1).read()).resolves.toBeNull();
    }
    expect(liveLookup).toHaveBeenCalledTimes(1);

    jest.setSystemTime(clock + 30_000);
    liveLookup.mockRejectedValueOnce(new Error("Core unavailable"));
    await expect(query(txid, 1).read()).rejects.toThrow("Core unavailable");
    jest.setSystemTime(clock + 59_999);
    await expect(query(txid, 1).read()).rejects.toThrow("Core unavailable");
    expect(liveLookup).toHaveBeenCalledTimes(2);

    jest.setSystemTime(clock + 60_000);
    liveLookup.mockResolvedValueOnce({ txid, hex: "01", confirmations: 4 });
    await expect(query(txid, 1).read()).resolves.toMatchObject({ txid, confirmations: 4 });
    expect(liveLookup).toHaveBeenCalledTimes(3);
  });

  it("an active view progresses on its polling timer and preserves admin token details", async () => {
    liveLookup.mockResolvedValueOnce({ txid, hex: "01", confirmations: 0 })
      .mockResolvedValueOnce({ txid, hex: "01", confirmations: 1 })
      .mockResolvedValueOnce(undefined);
    const view = query(txid, 1);
    const observer = new QueryObserver(client, { queryKey: view.key, ...view.options });
    const unsubscribe = observer.subscribe(() => {});
    await jest.advanceTimersByTimeAsync(1);
    expect(observer.getCurrentResult().data).toBeNull();
    expect(liveLookup).toHaveBeenCalledTimes(1);

    client.getQueryCache().onFocus();
    await jest.advanceTimersByTimeAsync(29_998);
    expect(liveLookup).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(2);
    expect(observer.getCurrentResult().data).toMatchObject({
      txid, confirmations: 1, tokenType: "SPTSyscoinMintToAssetAllocation",
    });
    expect(liveLookup).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(30_000);
    expect(observer.getCurrentResult().data).toBeNull();
    expect(liveLookup).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it("checks another transaction and another endpoint immediately", async () => {
    liveLookup.mockImplementation(async (_url, id) => ({ txid: id, hex: "01", confirmations: 1 }));
    await expect(query(txid, 1).read()).resolves.toMatchObject({ txid });
    await expect(query(otherId, 1).read()).resolves.toMatchObject({ txid: otherId });
    mockRpc = "https://other-blockbook.test";
    await expect(query(txid, 1).read()).resolves.toMatchObject({ txid });
    expect(liveLookup).toHaveBeenCalledTimes(3);
  });

  it("never advances a newly opened consumer from success cached before a reorg", async () => {
    liveLookup.mockResolvedValueOnce({ txid, hex: "01", confirmations: 4 });
    const first = query(txid, 1);
    expect((await first.read()).confirmations).toBe(4);

    const reopened = query(txid, 1);
    const observer = new QueryObserver(client, { queryKey: reopened.key, ...reopened.options });
    const initial = observer.getCurrentResult();
    expect(initial.data).toBeNull();
    expect(initial.isFetchedAfterMount).toBe(false);
    (useQuery as jest.Mock<any>).mockReturnValue(initial);
    expect(query(txid, 1).data).toBeUndefined();

    liveLookup.mockResolvedValue(undefined);
    const unsubscribe = observer.subscribe(() => {});
    client.getQueryCache().onFocus();
    await observer.refetch();
    expect(observer.getCurrentResult().data).toBeNull();
    expect(liveLookup).toHaveBeenCalledTimes(1);
    jest.setSystemTime(clock + 30_000);
    await observer.refetch();
    expect(observer.getCurrentResult().data).toBeNull();
    expect(liveLookup).toHaveBeenCalledTimes(2);
    unsubscribe();
    jest.advanceTimersByTime(60_000);
    expect(client.getQueryState(first.key)).toBeUndefined();
  });

  it("requires indexed details for the requested transaction", async () => {
    jest.mocked(utils.fetchBackendRawTx).mockResolvedValue({ txid: otherId, confirmations: 10 } as any);
    await expect(query(txid, 1).read()).resolves.toBeNull();
    expect(liveLookup).not.toHaveBeenCalled();
  });
});
