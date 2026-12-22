import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { COMMON_STATUS, type ITransfer } from "@contexts/Transfer/types";
import { useNevmBalanceBaseUnits } from "utils/balance-hooks";
import NEVMConnect from "./NEVMConnect";

const mockAddress = "0x" + "13".repeat(20);
const mockGetBalance = jest.fn<() => Promise<unknown>>();
const mockRetry = jest.fn();
let query: () => Promise<string>;
let state: { isError?: boolean; data?: string; isFetched: boolean };
jest.mock("utils/web3", () => ({
  __esModule: true, default: class { eth = { getBalance: mockGetBalance }; },
}));
jest.mock("react-query", () => ({
  useQuery: (_key: unknown, read: typeof query, options: { select?: (s: string) => number }) => {
    query = read;
    return { ...state, refetch: mockRetry, data: state.data && options.select ? options.select(state.data) : state.data };
  },
}));
jest.mock("@contexts/useConstants", () => ({
  useConstants: () => ({ constants: { frameDepositsOnly: true, rpc: { nevm: "rpc" }, explorer: { nevm: "explorer" } } }),
}));
jest.mock("@contexts/ConnectedWallet/NEVMProvider", () => ({
  useNEVM: () => ({ account: mockAddress, expectedChainId: 57 }),
}));
jest.mock("@contexts/ConnectedWallet/useConnectedWallet", () => ({ useConnectedWallet: () => ({}) }));
jest.mock("@contexts/PaliWallet/usePaliWallet", () => ({ usePaliWalletV2: () => ({}) }));
jest.mock("components/WalletList/PaliFrameMobile", () => () => null);
jest.mock("../hooks/useFeatureFlags", () => ({ useFeatureFlags: () => ({ canSponsorProof: () => false }) }));

const transfer: ITransfer = { id: "balance", type: "nevm-to-sys", status: COMMON_STATUS.INITIALIZE,
  amount: "", logs: [], createdAt: 0, agreedToTerms: false, version: "v2", nevmAddress: mockAddress };
const render = () => renderToStaticMarkup(createElement(NEVMConnect, { transfer, setNevm: jest.fn() }));
beforeEach(() => {
  state = { isFetched: true };
  mockGetBalance.mockReset().mockRejectedValue(Error("RPC unavailable"));
  useNevmBalanceBaseUnits(mockAddress);
});
afterEach(() => { jest.restoreAllMocks(); });

it.each([
  [503, { result: "0" }], [200, { status: "0", message: "NOTOK", result: "Rate limit" }],
  [200, { status: "0", result: "0" }], [200, { error: { code: 1 }, result: "0" }],
  [200, {}], [200, { result: "" }], [200, { result: "  " }], [200, { result: "-1" }], [200, { result: 0 }],
] satisfies [number, object][])("keeps an unavailable explorer balance distinct from zero (%i, %j)", async (status, body) => {
  jest.spyOn(global, "fetch").mockResolvedValue(Response.json(body, { status }));
  await expect(query()).rejects.toThrow();
  state = { isFetched: true, isError: true, data: "0" };
  const html = render();
  expect(html).toContain("Balance unavailable");
  expect(html).toContain("Retry balance");
  expect(html).not.toContain("needs SYS");
  expect(html).not.toContain("0.0000 SYS");
});

it("shows funding advice only on a successful low balance, and clears it after a refresh", async () => {
  jest.spyOn(global, "fetch").mockResolvedValueOnce(Response.json({ result: "0x0" }))
    .mockResolvedValueOnce(Response.json({ status: "1", result: "1000000000000000000" }));
  state.data = await query();
  expect(render()).toContain("needs SYS");
  state.data = await query();
  expect(render()).toContain("1.0000 SYS");
  expect(render()).not.toContain("needs SYS");
});

it("accepts a real zero from the RPC without consulting the fallback", async () => {
  const fallback = jest.spyOn(global, "fetch");
  mockGetBalance.mockResolvedValueOnce("0");
  await expect(query()).resolves.toBe("0");
  expect(fallback).not.toHaveBeenCalled();
});
