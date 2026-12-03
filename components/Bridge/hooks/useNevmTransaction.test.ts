import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import Web3 from "web3";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { unfreezeEvent } from "utils/sysx-payout-log";

const hash = `0x${"a".repeat(64)}`;
const block = { number: 48, hash: `0x${"b".repeat(64)}` };
const manager = `0x${"1".repeat(40)}`;
const recipient = `0x${"2".repeat(40)}`;
const options = { finalizedPayout: { manager, recipient, amount: "0.02" } };
const mockAbi = new Web3().eth.abi;
const payout = {
  address: manager, transactionHash: hash, blockNumber: block.number, blockHash: block.hash, logIndex: 0, removed: false,
  topics: [mockAbi.encodeEventSignature(unfreezeEvent), mockAbi.encodeParameter("uint64", SYSX_ASSET_GUID),
    mockAbi.encodeParameter("address", recipient)],
  data: mockAbi.encodeParameter("uint256", "2000000"),
};
const receipt = { transactionHash: hash, blockHash: block.hash, blockNumber: block.number, status: true, logs: [payout] };
const mockGetReceipt = jest.fn<(hash: string) => Promise<typeof receipt | null>>();
const mockGetBlock = jest.fn<(tag: string | number) => Promise<typeof block | null>>();
const mockGetPastLogs = jest.fn<() => Promise<typeof payout[]>>();

jest.mock("../context/Web", () => ({
  useWeb3: () => ({ eth: { abi: mockAbi, getTransactionReceipt: mockGetReceipt, getBlock: mockGetBlock, getPastLogs: mockGetPastLogs } }),
}));
jest.mock("react-query", () => ({
  useQuery: (_key: unknown, options: { queryFn: () => Promise<unknown> }) => options.queryFn,
}));

import { useNevmTransaction as receiptHook } from "./useNevmTransaction";

const read = (options?: Parameters<typeof receiptHook>[1]) =>
  (receiptHook(hash, options) as unknown as () => Promise<unknown>)();

describe("NEVM receipt checks", () => {
  beforeEach(() => {
    mockGetReceipt.mockReset().mockResolvedValue(receipt);
    mockGetBlock.mockReset();
    mockGetPastLogs.mockReset();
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
  });

  it.each([null, { ...receipt, status: false }])("withholds an absent or reverted receipt from terminal payout completion", async (invalid) => {
    mockGetReceipt.mockResolvedValue(invalid);
    await expect(read(options)).resolves.toBeNull();
    expect(mockGetBlock).not.toHaveBeenCalled();
  });

  it("returns the terminal payout receipt only after its own block is canonical and finalized", async () => {
    const otherBlock = { ...block, hash: `0x${"c".repeat(64)}` };

    mockGetBlock.mockResolvedValueOnce({ ...otherBlock, number: block.number - 1 }).mockResolvedValueOnce(block);
    await expect(read(options)).resolves.toBeNull();

    mockGetBlock.mockResolvedValueOnce(block).mockResolvedValueOnce(otherBlock);
    await expect(read(options)).resolves.toBeNull();

    mockGetBlock.mockResolvedValueOnce(block).mockResolvedValueOnce(block);
    await expect(read(options)).resolves.toEqual(receipt);
  });

  it.each([
    ["no event", []],
    ["wrong manager", [{ ...payout, address: recipient }]],
    ["wrong event", [{ ...payout, topics: [hash, ...payout.topics.slice(1)] }]],
    ["missing recipient", [{ ...payout, topics: payout.topics.slice(0, 2) }]],
    ["wrong asset", [{ ...payout, topics: [payout.topics[0], mockAbi.encodeParameter("uint64", "1"), payout.topics[2]] }]],
    ["wrong recipient", [{ ...payout, topics: [...payout.topics.slice(0, 2), mockAbi.encodeParameter("address", manager)] }]],
    ["wrong amount", [{ ...payout, data: mockAbi.encodeParameter("uint256", "1999999") }]],
  ] satisfies [string, typeof payout[]][])("waits without marking a successful receipt complete for %s", async (_reason, logs) => {
    mockGetReceipt.mockResolvedValue({ ...receipt, logs });
    await expect(read(options)).resolves.toBeNull();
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
