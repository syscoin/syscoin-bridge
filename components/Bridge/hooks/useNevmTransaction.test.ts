import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const hash = `0x${"a".repeat(64)}`;
const block = { number: 48, hash: `0x${"b".repeat(64)}` };
const receipt = { transactionHash: hash, blockHash: block.hash, blockNumber: block.number, status: true };
const mockGetReceipt = jest.fn<(hash: string) => Promise<typeof receipt | null>>();
const mockGetBlock = jest.fn<(tag: string | number) => Promise<typeof block | null>>();

jest.mock("../context/Web", () => ({
  useWeb3: () => ({ eth: { getTransactionReceipt: mockGetReceipt, getBlock: mockGetBlock } }),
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
    await expect(read({ requireFinalizedPayout: true })).resolves.toBeNull();
    expect(mockGetBlock).not.toHaveBeenCalled();
  });

  it("returns the terminal payout receipt only after its own block is canonical and finalized", async () => {
    const options = { requireFinalizedPayout: true };
    const otherBlock = { ...block, hash: `0x${"c".repeat(64)}` };

    mockGetBlock.mockResolvedValueOnce({ ...otherBlock, number: block.number - 1 }).mockResolvedValueOnce(block);
    await expect(read(options)).resolves.toBeNull();

    mockGetBlock.mockResolvedValueOnce(block).mockResolvedValueOnce(otherBlock);
    await expect(read(options)).resolves.toBeNull();

    mockGetBlock.mockResolvedValueOnce(block).mockResolvedValueOnce(block);
    await expect(read(options)).resolves.toEqual(receipt);
  });
});
