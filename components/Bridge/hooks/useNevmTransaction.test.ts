import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import Web3 from "utils/web3";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import relayAbi from "@contexts/Transfer/relay-abi";
import { syscoinTxIdFromWitnessStrippedHex } from "utils/syscoin-txid";
import { unfreezeEvent } from "utils/sysx-payout-log";

const hash = `0x${"a".repeat(64)}`;
const block = { number: 48, hash: `0x${"b".repeat(64)}` };
const manager = `0x${"1".repeat(40)}`;
const recipient = `0x${"2".repeat(40)}`;
const relay = `0x${"3".repeat(40)}`;
const sourceBurn = syscoinTxIdFromWitnessStrippedHex("01000000");
const options = { finalizedPayout: { manager, recipient, amount: "0.02", relay, sourceBurn } };
const mockAbi = new Web3().eth.abi;
const relayInput = (burnBytes: string) => mockAbi.encodeFunctionCall(relayAbi.find((item) => item.name === "relayTx")!,
  ["100", burnBytes, "0", [], "0x", "0x", []] as any);
const transaction = { hash, blockNumber: block.number, blockHash: block.hash, to: relay, input: relayInput("0x01000000") };
const payout = {
  address: manager, transactionHash: hash, blockNumber: block.number, blockHash: block.hash, logIndex: 0, removed: false,
  topics: [mockAbi.encodeEventSignature(unfreezeEvent), mockAbi.encodeParameter("uint64", SYSX_ASSET_GUID),
    mockAbi.encodeParameter("address", recipient)],
  data: mockAbi.encodeParameter("uint256", "2000000"),
};
const receipt = { transactionHash: hash, blockHash: block.hash, blockNumber: block.number, to: relay, status: true, logs: [payout] };
const mockGetReceipt = jest.fn<(hash: string) => Promise<typeof receipt | null>>();
const mockGetTransaction = jest.fn<(hash: string) => Promise<typeof transaction | null>>();
const mockGetBlock = jest.fn<(tag: string | number) => Promise<typeof block | null>>();
const mockGetPastLogs = jest.fn<() => Promise<typeof payout[]>>();

type QueryOptions = {
  queryFn: (context: { signal?: AbortSignal; queryKey?: unknown }) => Promise<unknown>;
  select: (check: unknown) => unknown;
  refetchInterval?: (data: unknown, query: { state: { data?: { receivedPayoutHash?: string } } }) => number;
  refetchIntervalInBackground?: boolean;
  refetchOnMount?: boolean | "always";
};
let mockQueryOptions: QueryOptions;
const mockQueryCache = new Map<string, unknown>();
jest.mock("../context/Web", () => ({
  useWeb3: () => ({ eth: { abi: mockAbi, getTransactionReceipt: mockGetReceipt, getTransaction: mockGetTransaction,
    getBlock: mockGetBlock, getPastLogs: mockGetPastLogs } }),
}));
jest.mock("react-query", () => ({
  useQueryClient: () => ({ getQueryData: (key: unknown) => mockQueryCache.get(JSON.stringify(key)) }),
  useQuery: (key: unknown, options: QueryOptions) => {
    mockQueryOptions = options;
    return async () => {
      const data = await options.queryFn({ queryKey: key });
      mockQueryCache.set(JSON.stringify(key), data);
      return options.select(data);
    };
  },
}));

import { useNevmTransaction as receiptHook, useNevmTransferConfirmation as confirmationHook } from "./useNevmTransaction";

const read = (options?: Parameters<typeof receiptHook>[1]) =>
  (receiptHook(hash, options) as unknown as () => Promise<unknown>)();
const check = () => (confirmationHook(hash, options) as unknown as () => Promise<unknown>)();

describe("NEVM receipt checks", () => {
  beforeEach(() => {
    mockQueryCache.clear();
    mockGetReceipt.mockReset().mockResolvedValue(receipt);
    mockGetTransaction.mockReset().mockResolvedValue(transaction);
    mockGetBlock.mockReset();
    mockGetPastLogs.mockReset();
  });

  it("polls for the owned receipt every ten seconds and checks inclusion every thirty seconds", () => {
    confirmationHook(hash, { ...options, refetch: true });
    expect(mockQueryOptions.refetchOnMount).toBe("always");
    expect(mockQueryOptions.refetchInterval?.(undefined, { state: {} })).toBe(10_000);
    expect(mockQueryOptions.refetchInterval?.(undefined, { state: { data: { receivedPayoutHash: hash } } })).toBe(30_000);
    expect(mockQueryOptions.refetchInterval?.(undefined, { state: { data: {} } })).toBe(10_000);
    expect(mockQueryOptions.refetchIntervalInBackground).toBe(false);
    receiptHook(hash, { refetch: true });
    expect(mockQueryOptions.refetchOnMount).toBe(true);
    expect(mockQueryOptions.refetchInterval?.(undefined, { state: {} })).toBe(1000);
    receiptHook(hash, { refetch: false });
    expect(mockQueryOptions.refetchInterval).toBeUndefined();
  });

  it("discards a receipt read that belonged to the previous payout observer", async () => {
    const controller = new AbortController();
    let finishRead!: (value: typeof receipt) => void;
    mockGetReceipt.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    confirmationHook(hash, { ...options, refetch: true });
    const pending = mockQueryOptions.queryFn({ signal: controller.signal });
    controller.abort();
    finishRead(receipt);
    await expect(pending).resolves.toEqual({ confirmedReceipt: null });
    expect(mockGetBlock).not.toHaveBeenCalled();
  });

  it.each([null, { ...receipt, status: false }])("keeps an absent or reverted transaction ineligible for admin Add", async (invalid) => {
    mockGetReceipt.mockResolvedValue(invalid);
    await expect(read({ refetch: false })).rejects.toThrow();
    expect(mockGetBlock).not.toHaveBeenCalled();
  });

  it("returns a successful receipt to ordinary callers without requiring finality", async () => {
    await expect(read()).resolves.toEqual(receipt);
    expect(mockGetReceipt).toHaveBeenCalledWith(hash);
    expect(mockGetBlock).not.toHaveBeenCalled();
    expect(mockGetTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ["another source burn paying the same recipient and amount", { ...transaction, input: relayInput("0x02000000") }],
    ["another transaction", { ...transaction, hash: block.hash }],
    ["a different block", { ...transaction, blockHash: hash }],
    ["a different contract", { ...transaction, to: manager }],
    ["another method", { ...transaction, input: "0x00000000" }],
    ["a missing relay", null],
  ] satisfies [string, typeof transaction | null][])("withholds Received and completion for %s", async (_reason, tx) => {
    mockGetTransaction.mockResolvedValue(tx);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });
    expect(mockGetTransaction).toHaveBeenCalledWith(hash);
    expect(mockGetBlock).not.toHaveBeenCalled();
  });

  it.each([null, { ...receipt, status: false }])("withholds an absent or reverted receipt from terminal payout completion", async (invalid) => {
    mockGetReceipt.mockResolvedValue(invalid);
    await expect(read(options)).resolves.toBeNull();
    expect(mockGetBlock).not.toHaveBeenCalled();
  });

  it("shows canonical inclusion before finality, withdraws it on a reorg and advances only after finality", async () => {
    const otherBlock = { ...block, hash: `0x${"c".repeat(64)}` };

    mockGetBlock.mockResolvedValueOnce({ ...otherBlock, number: block.number - 1 }).mockResolvedValueOnce(block);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null, receivedPayoutHash: hash });

    mockGetBlock.mockResolvedValueOnce(block).mockResolvedValueOnce(otherBlock);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });

    mockGetReceipt.mockResolvedValueOnce(null);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });

    mockGetBlock.mockResolvedValueOnce(block).mockResolvedValueOnce(block);
    await expect(check()).resolves.toEqual({ confirmedReceipt: receipt, receivedPayoutHash: hash });
  });

  it("requires a canonical header even if a receipt and finalized watermark are available", async () => {
    mockGetBlock.mockResolvedValueOnce(block).mockResolvedValueOnce(null);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });
  });

  it("withdraws a displayed payout when the finalized header contradicts the receipt at the same height", async () => {
    mockGetBlock.mockResolvedValueOnce({ ...block, number: block.number - 1 }).mockResolvedValueOnce(block);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null, receivedPayoutHash: hash });
    mockGetBlock.mockResolvedValueOnce({ ...block, hash }).mockResolvedValueOnce(block);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });
    mockGetBlock.mockResolvedValueOnce(null).mockResolvedValueOnce(block);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });
    mockGetBlock.mockResolvedValueOnce(block).mockResolvedValueOnce(block);
    await expect(check()).resolves.toEqual({ confirmedReceipt: receipt, receivedPayoutHash: hash });
  });

  it("keeps a disproved finalized log hidden through outages and accepts canonical re-inclusion in another block", async () => {
    const later = { number: block.number + 2, hash: `0x${"d".repeat(64)}` };
    mockGetBlock.mockImplementation(async (tag) => tag === "finalized" ? later : block);
    mockGetPastLogs.mockResolvedValueOnce([]);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null, receivedPayoutHash: hash });
    mockGetPastLogs.mockResolvedValueOnce([{ ...payout, blockHash: hash }]);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });
    mockGetReceipt.mockResolvedValueOnce(null);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });
    mockGetPastLogs.mockRejectedValueOnce(new Error("Finalized range unavailable"));
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });

    const replacement = { blockHash: later.hash, blockNumber: later.number };
    mockGetReceipt.mockResolvedValueOnce({ ...receipt, ...replacement, logs: [{ ...payout, ...replacement }] });
    mockGetTransaction.mockResolvedValueOnce({ ...transaction, ...replacement });
    mockGetBlock.mockResolvedValueOnce(block).mockResolvedValueOnce(later);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null, receivedPayoutHash: hash });
    // A stale node can return the earlier, disproved receipt again.
    mockGetPastLogs.mockRejectedValueOnce(new Error("Finalized range unavailable"));
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });
  });

  it("shows a canonical payout when the node cannot provide finality yet", async () => {
    mockGetBlock.mockRejectedValueOnce(new Error("Finality unavailable")).mockResolvedValueOnce(block);
    await expect(check()).resolves.toEqual({ confirmedReceipt: null, receivedPayoutHash: hash });
  });

  it.each([
    ["no event", []],
    ["wrong manager", [{ ...payout, address: recipient }]],
    ["wrong event", [{ ...payout, topics: [hash, ...payout.topics.slice(1)] }]],
    ["missing recipient", [{ ...payout, topics: payout.topics.slice(0, 2) }]],
    ["wrong asset", [{ ...payout, topics: [payout.topics[0], mockAbi.encodeParameter("uint64", "1"), payout.topics[2]] }]],
    ["wrong recipient", [{ ...payout, topics: [...payout.topics.slice(0, 2), mockAbi.encodeParameter("address", manager)] }]],
    ["wrong amount", [{ ...payout, data: mockAbi.encodeParameter("uint256", "1999999") }]],
    ["removed event", [{ ...payout, removed: true }]],
    ["other block", [{ ...payout, blockHash: hash }]],
    ["other transaction", [{ ...payout, transactionHash: block.hash }]],
  ] satisfies [string, typeof payout[]][])("withholds Received and completion for %s", async (_reason, logs) => {
    mockGetReceipt.mockResolvedValue({ ...receipt, logs });
    await expect(check()).resolves.toEqual({ confirmedReceipt: null });
    expect(mockGetBlock).not.toHaveBeenCalled();
    expect(mockGetPastLogs).not.toHaveBeenCalled();
  });

  it("checks the matching transfer event in the finalized range for an older receipt", async () => {
    const head = { number: block.number + 2, hash: `0x${"d".repeat(64)}` };
    mockGetBlock.mockImplementation(async (tag) => tag === "finalized" ? head : block);
    mockGetPastLogs.mockResolvedValueOnce([]).mockResolvedValueOnce([payout]);
    await expect(read(options)).resolves.toBeNull();
    await expect(read(options)).resolves.toEqual(receipt);
    expect(mockGetPastLogs).toHaveBeenCalledWith({
      fromBlock: block.number, toBlock: "finalized", address: manager, topics: payout.topics,
    });
  });
});
