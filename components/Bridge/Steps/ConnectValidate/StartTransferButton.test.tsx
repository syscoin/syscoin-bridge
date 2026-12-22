import { expect, it, jest } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { COMMON_STATUS, type ITransfer } from "@contexts/Transfer/types";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { ConnectValidateStartTransferButton } from "./StartTransferButton";

let recipient = "0x" + "11".repeat(20);
let isTestnet = false;
let mockFrame = false;
let mockNevmError = false;
let mockUtxoBalance = "100000000";
let legacyAddress: string | undefined;
const commitment = "42".repeat(32);
const mainnetAddress = syscoinUtils.paymentAddressFromCommitment(commitment, syscoinUtils.syscoinNetworks.mainnet);
const testnetAddress = syscoinUtils.paymentAddressFromCommitment(commitment, syscoinUtils.syscoinNetworks.testnet);

jest.mock("react-hook-form", () => ({
  useFormContext: () => ({
    watch: (field: string) => ({
      amount: "1", nevmAddress: recipient, paymentCommitment: commitment,
      utxoAddress: legacyAddress ?? (isTestnet ? testnetAddress : mainnetAddress),
      utxoXpub: legacyAddress ?? (isTestnet ? testnetAddress : mainnetAddress),
      utxoAssetType: "sys",
    } as Record<string, string>)[field],
    formState: { errors: {}, isValid: true },
  }),
}));
jest.mock("@contexts/useConstants", () => ({
  useConstants: () => ({ constants: { frameDepositsOnly: mockFrame, chain_id: isTestnet ? "5700" : "57" } }),
}));
jest.mock("@contexts/ConnectedWallet/NEVMProvider", () => ({
  useNEVM: () => ({ isExpectedChain: true, account: recipient }),
}));
jest.mock("@contexts/PaliWallet/usePaliWallet", () => ({
  usePaliWalletV2: () => ({ version: "v2", isEVMInjected: false, isBitcoinBased: true }),
}));
jest.mock("utils/balance-hooks", () => ({
  useUtxoBalanceBaseUnits: () => ({ isFetched: true, isError: false, data: mockUtxoBalance }),
  useNevmBalanceBaseUnits: () => ({ isFetched: true, isError: mockNevmError, data: "1000000000000000000" }),
}));
jest.mock("../../hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ isEnabled: () => false, canSponsorProof: () => true }),
}));

const transfer: ITransfer = {
  id: "recipient-check", type: "sys-to-nevm", status: COMMON_STATUS.INITIALIZE,
  amount: "1", logs: [], createdAt: 1, version: "v2", agreedToTerms: true,
  utxoAddress: mainnetAddress, utxoXpub: mainnetAddress,
};

it.each([false, true])("blocks a zero NEVM recipient in Start on testnet=%s", testnet => {
  isTestnet = testnet;
  for (const prefix of ["0x", "0X"]) {
    recipient = prefix + "00".repeat(20);
    const blocked = renderToStaticMarkup(createElement(ConnectValidateStartTransferButton, { transfer, isSaving: false }));
    expect(blocked).toMatch(/<button[^>]*disabled=""/);
    expect(blocked).not.toContain("Approve the transfer details");

    recipient = prefix + "11".repeat(20);
    const allowed = renderToStaticMarkup(createElement(ConnectValidateStartTransferButton, { transfer, isSaving: false }));
    expect(allowed).not.toMatch(/<button[^>]*disabled=""/);
    expect(allowed).toContain("Approve the transfer details");
  }
});

it.each([false, true])("only offers a P2MR return with a Frame account on testnet=%s", testnet => {
  isTestnet = testnet;
  recipient = "0x" + "11".repeat(20);
  const render = (editingRecipient = false) => renderToStaticMarkup(createElement(ConnectValidateStartTransferButton, {
    transfer: { ...transfer, type: "nevm-to-sys" }, isSaving: false, editingRecipient,
  }));
  try {
    legacyAddress = syscoinUtils.bitcoinjs.address.toBech32(Buffer.alloc(20, 1), 0, testnet ? "tsys" : "sys");
    for (const active of [false, true]) {
      mockFrame = active;
      expect(render()).toMatch(/<button[^>]*disabled/);
      expect(render()).not.toContain("Approve the transfer details");
    }
  } finally {
    legacyAddress = undefined;
    mockFrame = false;
  }
  expect(render()).toMatch(/<button[^>]*disabled/);
  mockFrame = true;
  try {
    expect(render(true)).toMatch(/<button[^>]*disabled/);
    expect(render()).not.toMatch(/<button[^>]*disabled/);
  } finally { mockFrame = false; }
});

it("distinguishes a free Frame signature from the proof submission fee", () => {
  mockFrame = true;
  try {
    const html = renderToStaticMarkup(createElement(ConnectValidateStartTransferButton, { transfer, isSaving: false }));
    expect(html).not.toContain("mint SYSX and convert it to SYS");
    expect(html).toContain("Signing the transfer details is free");
    expect(html).toContain("approve transactions that move funds separately");
    expect(html).toContain("pay the proof submission fee");
    const saving = renderToStaticMarkup(createElement(ConnectValidateStartTransferButton, { transfer, isSaving: true }));
    expect(saving).toContain("the bridge verifies your signature");
  } finally { mockFrame = false; }
});

it.each([false, true])("explains both return fees at the start minimum on testnet=%s", testnet => {
  isTestnet = testnet;
  const render = () => renderToStaticMarkup(createElement(ConnectValidateStartTransferButton, {
    transfer: { ...transfer, type: "nevm-to-sys" }, isSaving: false,
  }));
  try {
    mockFrame = true;
    mockUtxoBalance = "100000";
    const html = render();
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).toContain("receiving P2MR address");
    expect(html).toContain("mint SYSX and convert it to SYS");
    expect(html).toContain("0.001 SYS minimum");
    expect(html).toContain("top up");
    mockUtxoBalance = "99999";
    expect(render()).toMatch(/<button[^>]*disabled/);
    mockFrame = false;
    expect(render()).not.toContain("mint SYSX and convert it to SYS");
  } finally {
    mockFrame = false;
    mockUtxoBalance = "100000000";
  }
});

it("blocks a paid return on a failed balance refresh even if the query has stale funds", () => {
  mockNevmError = true;
  mockFrame = true;
  recipient = "0x" + "11".repeat(20);
  legacyAddress = undefined;
  try {
    const html = renderToStaticMarkup(createElement(ConnectValidateStartTransferButton, {
      transfer: { ...transfer, type: "nevm-to-sys" }, isSaving: false,
    }));
    expect(html).toContain("Unable to check the NEVM gas balance.");
    expect(html).toContain("disabled");
    expect(html).not.toContain("Insufficient SYS for gas");
  } finally {
    mockNevmError = false;
    mockFrame = false;
  }
});
