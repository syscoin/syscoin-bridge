import { expect, jest, test } from "@jest/globals";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PaliWalletV2Provider, type IPaliWalletV2Context } from "./V2Provider";
import { utils } from "syscoinjs-lib";
import PaliMobile from "components/WalletList/PaliMobile";

let mockWallet: IPaliWalletV2Context;
jest.mock("./usePaliWallet", () => ({ usePaliWallet: () => mockWallet }));

const mockRequest = jest.fn(async () => []);
const mockInjected = { wallet: "pali", request: mockRequest };
const mockDisconnect = jest.fn();
let mockState: object;
let mockAccount: object | undefined;

jest.mock("./Provider", () => () => null);
jest.mock("@contexts/useConstants", () => ({ useConstants: () => ({
  constants: { walletconnectProjectId: "project", rpc: { utxo: "endpoint" } },
}) }));
jest.mock("react-query", () => ({
  useQueryClient: () => ({ getQueryData: () => null }),
  useQuery: ([, key]: string[]) => ({
    data: key === "injected-provider" ? { utxo: mockInjected } :
      key === "account-details" ? mockAccount : undefined,
    refetch: async () => ({ data: null }),
  }),
}));
jest.mock("./mobile-wallet", () => ({
  isMobileProject: () => true,
  mobileNetwork: () => ({ genesis: "syscoin" }),
  createPaliMobileWallet: (update: (state: object) => void) => ({
    connect: () => update(mockState),
    disconnect: () => { mockDisconnect(); update({}); },
  }),
}));

test.each([
  { connecting: true },
  { account: { address: "mobile" } },
  { error: "Pairing expired" },
  {},
])("restores the injected wallet after closing mobile (%j)", async (state) => {
  mockState = state;
  mockRequest.mockClear();
  mockDisconnect.mockClear();
  let wallet: IPaliWalletV2Context;
  let step = 0;
  // Drive the provider through React's render-phase updates without a browser.
  function Session() {
    const { props } = PaliWalletV2Provider({ children: createElement("div") }) as ReactElement;
    wallet = props.override;
    if (step++ === 0) {
      void wallet.connectMobile!();
    } else if (step === 2) {
      expect(wallet.mobileSelected).toBe(true);
      expect(wallet.connectedAccount).toBe("account" in state ? "mobile" : undefined);
      mockWallet = wallet;
      expect(props.mobile.disconnectMobile).toBe(wallet.disconnectMobile);
      wallet.disconnectMobile!();
    }
    return null;
  }
  renderToStaticMarkup(createElement(Session));
  if (!("connecting" in state))
    expect(renderToStaticMarkup(createElement(PaliMobile))).toContain("Disconnect Pali Mobile");
  expect(mockDisconnect).toHaveBeenCalledTimes(1);
  expect(wallet!.mobileSelected).toBe(false);
  await wallet!.connectWallet();
  await wallet!.changeAccount();
  expect(mockRequest.mock.calls).toEqual([[{ method: "sys_requestAccounts" }], [{ method: "wallet_changeAccount" }]]);
});

const paymentCommitment = "42".repeat(32);
const address = utils.paymentAddressFromCommitment(paymentCommitment, utils.syscoinNetworks.mainnet);
const imported = { address, xpub: address, isImported: true, paymentCommitment };
const sha = { ...imported, paymentSignatureSuite: "shrincs-sha256-v1" };
const ordinary = {
  address: "sys1qw508d6qejxtdg4y5r3zarvary0c5xw7kyhct58",
  xpub: "xpub661MyMwAqRbcEZ1m6LFb1w1dq84oStGniLmUoUAYc6nBKiqCaMNxaD6TTNRJq5cRQrZD3AdSDpjZ7G6ZM452rgDWWReR7U6ck1qPCwfRpBk",
};

test.each([
  { name: "redacted", account: { address, type: "HDAccount" }, funding: undefined, partial: false },
  { name: "ordinary", account: ordinary, funding: ordinary.xpub, partial: true },
  { name: "ordinary Ledger", account: { ...ordinary, isLedgerWallet: true }, funding: ordinary.xpub, partial: false },
  { name: "address only", account: { address, xpub: address }, funding: address, partial: false },
  { name: "imported SHA", account: sha, funding: address, partial: false },
  { name: "verified legacy", account: imported, funding: address, partial: true },
  { name: "declined", account: { ...imported, supportsPartialPsbt: false }, funding: address, partial: false },
  { name: "non-boolean grant", account: { ...imported, supportsPartialPsbt: "true" }, funding: address, partial: false },
  { name: "wrong opening", account: { ...imported, supportsPartialPsbt: true, paymentCommitment: "21".repeat(32) }, funding: address, partial: false },
])("keeps injected $name funding independent of partial signing", ({ account, funding, partial }) => {
  mockRequest.mockClear();
  mockAccount = account;
  function Session() {
    const { props } = PaliWalletV2Provider({ children: createElement("div") }) as ReactElement;
    const wallet: IPaliWalletV2Context = props.override;
    expect(wallet.balance).toBeUndefined();
    expect(wallet.connectedAccount).toBe(funding ? account.address : undefined);
    expect(wallet.xpubAddress).toBe(funding);
    expect(wallet.supportsPartialUtxoSigning).toBe(partial);
    return null;
  }
  try {
    renderToStaticMarkup(createElement(Session));
    expect(mockRequest).not.toHaveBeenCalled();
  } finally {
    mockAccount = undefined;
  }
});
