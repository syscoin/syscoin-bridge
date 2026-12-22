import { beforeEach, expect, jest, test } from "@jest/globals";
import { utils } from "syscoinjs-lib";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { COMMON_STATUS, type ITransfer } from "@contexts/Transfer/types";
import UTXOConnect from "./UTXOConnect";

let isTestnet = false;
let mockFunded = false;
let mockSysxError = false;
let mockSysError = false;
const address = "selected-address";
const mockWallet = {
  version: "v2",
  isTestnet: false,
  supportsPartialUtxoSigning: false,
  xpubAddress: address,
  mobileSelected: true,
  connectedAccount: address,
  mobileState: { account: { paymentFundingAddress: address as string | undefined } },
};
jest.mock("@contexts/PaliWallet/usePaliWallet", () => ({
  usePaliWallet: () => mockWallet,
  usePaliWalletV2: () => mockWallet,
}));
jest.mock("../hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ isEnabled: () => mockFunded }),
}));

let sys: number, sysx: number;
const mockBalance = jest.fn((_account: string, options?: { assetGuid?: string }) => ({
  isFetched: true, isError: options?.assetGuid ? mockSysxError : mockSysError, data: options?.assetGuid ? sysx : sys,
}));
jest.mock("utils/balance-hooks", () => ({
  useUtxoBalance: (...args: Parameters<typeof mockBalance>) => mockBalance(...args),
}));

function render(overrides: Partial<ITransfer> = {}, selectedAsset?: "sys" | "sysx") {
  const transfer: ITransfer = {
    id: "transfer", type: "sys-to-nevm", status: COMMON_STATUS.INITIALIZE,
    amount: "", logs: [], createdAt: 0, agreedToTerms: false, version: "v2",
    utxoAddress: address, utxoXpub: address, ...overrides,
  };
  return renderToStaticMarkup(createElement(UTXOConnect, {
    isTestnet, transfer, setUtxo: jest.fn(), selectedAsset,
  }));
}

beforeEach(() => {
  isTestnet = false;
  mockFunded = false;
  mockSysxError = false;
  mockSysError = false;
  Object.assign(mockWallet, {
    connectedAccount: address, xpubAddress: address, isTestnet: false, supportsPartialUtxoSigning: false,
  });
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
  const html = render({}, "sysx");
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

test.each(["mainnet", "testnet"] as const)("P2MR extension and imported %s balances are address-only", network => {
  mockWallet.mobileSelected = false;
  mockWallet.mobileState.account.paymentFundingAddress = undefined;
  const payment = utils.paymentAddressFromCommitment("24".repeat(32), utils.syscoinNetworks[network]);
  const html = render({ utxoAddress: payment, utxoXpub: payment });
  expect(html).toContain("Selected address balance");
  expect(html).toContain("Only this address funds the transfer and wallet-paid fees");
  expect(render({ utxoAddress: payment, utxoXpub: "xpub" })).not.toContain("Selected address balance");
});

test.each(["mainnet", "testnet"] as const)("%s fee sponsorship follows the live SYSX selection", network => {
  const payment = utils.paymentAddressFromCommitment("24".repeat(32), utils.syscoinNetworks[network]);
  isTestnet = network === "testnet";
  const account = { utxoAddress: payment, utxoXpub: payment };
  Object.assign(mockWallet, {
    connectedAccount: payment, xpubAddress: payment, isTestnet, supportsPartialUtxoSigning: true,
  });
  sys = 0;
  sysx = 2;
  mockFunded = true;

  const fresh = render(account);
  expect(fresh).toContain("Select an asset");
  expect(fresh).not.toContain('aria-disabled="true"');
  expect(fresh).toContain("Or select SYSX");
  expect(render({ ...account, utxoAssetType: "sys" }, "sysx")).not.toContain("Add at least");
  const switched = render({ ...account, utxoAssetType: "sysx" }, "sys");
  expect(switched).toContain("Add at least");
  expect(switched).not.toContain('aria-disabled="true"');

  mockSysxError = true;
  expect(render(account, "sysx")).toContain("SYSX unavailable");
  expect(render(account, "sysx")).toContain("Add at least");
  mockSysxError = false;
  mockWallet.isTestnet = !isTestnet;
  expect(render(account, "sysx")).toContain('aria-disabled="true"');
  mockWallet.isTestnet = isTestnet;
  mockWallet.xpubAddress = address;
  expect(render(account, "sysx")).toContain('aria-disabled="true"');
  mockWallet.xpubAddress = payment;
  mockWallet.supportsPartialUtxoSigning = false;
  expect(render(account, "sysx")).toContain('aria-disabled="true"');
  mockWallet.supportsPartialUtxoSigning = true;
  mockFunded = false;
  expect(render(account, "sysx")).toContain('aria-disabled="true"');
});

test.each(["mainnet", "testnet"] as const)("%s return fees follow the recipient or its independent fee account", network => {
  isTestnet = network === "testnet";
  const paymentCommitment = "24".repeat(32);
  const recipient = utils.paymentAddressFromCommitment(paymentCommitment, utils.syscoinNetworks[network]);
  const incoming = { type: "nevm-to-sys" as const, utxoAddress: recipient, utxoXpub: recipient, paymentCommitment };
  sys = 0;
  const incomplete = render({ ...incoming, paymentCommitment: undefined });
  expect(incomplete).toContain("Enter the receiving address and its matching public payment commitment");
  expect(incomplete).not.toContain("SELECTED");
  expect(mockBalance).not.toHaveBeenCalled();
  const html = render(incoming);
  expect(html).toContain(recipient);
  expect(html).toContain("Receiving address balance");
  expect(html).toContain("0.001 SYS to this receiving address");
  expect(html).toContain("larger deposit proof");
  expect(html).not.toContain("to Pali Wallet");
  expect(mockBalance.mock.calls[0]).toEqual([recipient]);

  const otherPayer = render({ ...incoming, utxoXpub: "xpub" });
  expect(otherPayer).toContain("0.001 SYS to Pali Wallet");
  expect(otherPayer).not.toContain("Receiving address balance");

  mockWallet.connectedAccount = "";
  expect(render(incoming)).toContain("0.001 SYS to this receiving address");
  mockFunded = true;
  expect(render(incoming)).not.toContain("Add at least");
});

test("a failed SYSX lookup preserves an explicit choice, including with cached funds", () => {
  mockSysxError = true;
  for (sysx of [0, 5]) {
    expect(render()).toContain("Select an asset");
    expect(render({}, "sysx")).toContain("SYSX unavailable");
    expect(render()).toContain("Retry balance");
  }
  mockSysxError = false;
  expect(render()).not.toContain("Retry balance");
});

test("an unavailable SYS balance offers retry instead of suggesting a deposit", () => {
  mockSysError = true;
  const html = render();
  expect(html).toContain("Retry balance");
  expect(html).not.toContain("Add at least");
  expect(html).not.toContain("4.0000 SYS");
});
