import { expect, jest, test } from "@jest/globals";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PaliWalletV2Provider, type IPaliWalletV2Context } from "./V2Provider";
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

test.each([false, true])("an injected account can omit balances (funding key granted: %s)", (granted) => {
  mockRequest.mockClear();
  const address = "sys1zzyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygsgqsfv3";
  const fundingAddress = granted ? address : undefined;
  mockAccount = granted ? { address, xpub: address, isImported: true } : { address, type: "HDAccount" };
  function Session() {
    const { props } = PaliWalletV2Provider({ children: createElement("div") }) as ReactElement;
    const wallet: IPaliWalletV2Context = props.override;
    expect(wallet.balance).toBeUndefined();
    expect(wallet.connectedAccount).toBe(fundingAddress);
    expect(wallet.xpubAddress).toBe(fundingAddress);
    expect(wallet.supportsPartialUtxoSigning).toBe(granted);
    return null;
  }
  try {
    renderToStaticMarkup(createElement(Session));
    expect(mockRequest).not.toHaveBeenCalled();
  } finally {
    mockAccount = undefined;
  }
});
