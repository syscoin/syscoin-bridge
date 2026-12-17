import { expect, it, jest } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { COMMON_STATUS, type ITransfer } from "@contexts/Transfer/types";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { ConnectValidateStartTransferButton } from "./StartTransferButton";

let recipient = "0x" + "11".repeat(20);
let isTestnet = false;
const commitment = "42".repeat(32);
const mainnetAddress = syscoinUtils.paymentAddressFromCommitment(commitment, syscoinUtils.syscoinNetworks.mainnet);
const testnetAddress = syscoinUtils.paymentAddressFromCommitment(commitment, syscoinUtils.syscoinNetworks.testnet);

jest.mock("react-hook-form", () => ({
  useFormContext: () => ({
    watch: (field: string) => ({
      amount: "1", nevmAddress: recipient,
      utxoAddress: isTestnet ? testnetAddress : mainnetAddress,
      utxoXpub: isTestnet ? testnetAddress : mainnetAddress,
      utxoAssetType: "sys",
    } as Record<string, string>)[field],
    formState: { errors: {}, isValid: true },
  }),
}));
jest.mock("@contexts/useConstants", () => ({
  useConstants: () => ({ constants: { chain_id: isTestnet ? "5700" : "57" } }),
}));
jest.mock("@contexts/ConnectedWallet/NEVMProvider", () => ({
  useNEVM: () => ({ isExpectedChain: true }),
}));
jest.mock("@contexts/PaliWallet/usePaliWallet", () => ({
  usePaliWalletV2: () => ({ version: "v2", isEVMInjected: false, isBitcoinBased: true }),
}));
jest.mock("utils/balance-hooks", () => ({
  useUtxoBalanceBaseUnits: () => ({ isFetched: true, isError: false, data: "100000000" }),
  useNevmBalanceBaseUnits: () => ({ isFetched: true, isError: false, data: "1000000000000000000" }),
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
