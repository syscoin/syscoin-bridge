import { beforeEach, expect, jest, test } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { COMMON_STATUS, type ITransfer } from "@contexts/Transfer/types";
import UTXOConnect from "./UTXOConnect";

const address = "selected-address";
const mockWallet = {
  version: "v2",
  mobileSelected: true,
  connectedAccount: address,
  mobileState: { account: { paymentFundingAddress: address as string | undefined } },
};
jest.mock("@contexts/PaliWallet/usePaliWallet", () => ({
  usePaliWallet: () => mockWallet,
  usePaliWalletV2: () => mockWallet,
}));
jest.mock("../hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ isEnabled: () => false }),
}));

let sys: number, sysx: number;
const mockBalance = jest.fn((_account: string, options?: { assetGuid?: string }) => ({
  isFetched: true, data: options?.assetGuid ? sysx : sys,
}));
jest.mock("utils/balance-hooks", () => ({
  useUtxoBalance: (...args: Parameters<typeof mockBalance>) => mockBalance(...args),
}));

function render(overrides: Partial<ITransfer> = {}) {
  const transfer: ITransfer = {
    id: "transfer", type: "sys-to-nevm", status: COMMON_STATUS.INITIALIZE,
    amount: "", logs: [], createdAt: 0, agreedToTerms: false, version: "v2",
    utxoAddress: address, utxoXpub: address, ...overrides,
  };
  return renderToStaticMarkup(createElement(UTXOConnect, {
    transfer, setUtxo: jest.fn(), selectedAsset: "sysx",
  }));
}

beforeEach(() => {
  mockWallet.mobileSelected = true;
  mockWallet.mobileState.account.paymentFundingAddress = address;
  mockBalance.mockClear();
  sys = 4;
  sysx = 0;
});

test("only the granted address funds the bridge after change confirms elsewhere", () => {
  expect(render()).toContain("4.0000 SYS");
  sys = 0;
  const html = render();
  expect(html).toContain("Selected address balance");
  expect(html).toContain("0.0000 SYS");
  expect(html).toContain("change at other addresses");
  expect(html).toContain("0.001 SYS to this address");
  const selectedReads = [
    [address],
    [address, { address, assetGuid: SYSX_ASSET_GUID, retry: false }],
  ];
  expect(mockBalance.mock.calls).toEqual([...selectedReads, ...selectedReads]);
});

test("the same funding limit is visible with the SYSX selector", () => {
  sysx = 2;
  const html = render();
  expect(html).toContain("Selected address balance");
  expect(html).toContain("2.0000 SYSX");
});

test("other wallets, recipients and stale selections retain the ordinary balance", () => {
  expect(render({ type: "nevm-to-sys" })).toContain("Balance: 4.0000 SYS");
  expect(render({ utxoXpub: "xpub" })).toContain("Balance: 4.0000 SYS");
  expect(render({ utxoAddress: "other" })).toContain("Balance: 4.0000 SYS");
  mockWallet.mobileSelected = false;
  expect(render()).toContain("Balance: 4.0000 SYS");
  mockWallet.mobileSelected = true;
  mockWallet.mobileState.account.paymentFundingAddress = undefined;
  expect(render()).toContain("Balance: 4.0000 SYS");
});
