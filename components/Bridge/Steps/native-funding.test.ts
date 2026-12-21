import { beforeEach, expect, it, jest } from "@jest/globals";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { utils } from "syscoinjs-lib";
import { SYS_TO_ETH_TRANSFER_STATUS as Status, type ITransfer } from "@contexts/Transfer/types";
import BurnSys from "./BurnSys";
import BurnSysx from "./BurnSysx";

const mockSubmit = jest.fn();
let mockError: Error;
let mockTransfer: ITransfer;
jest.mock("../context/TransferContext", () => ({
  useTransfer: () => ({ transfer: mockTransfer, saveTransfer: mockSubmit }),
}));
jest.mock("../hooks/useBurnSys", () => ({
  useBurnSys: () => ({ isError: true, error: mockError, mutate: mockSubmit }),
}));
jest.mock("../hooks/useBurnSysx", () => ({
  useBurnSysx: () => ({ isError: true, error: mockError, mutate: mockSubmit }),
}));
jest.mock("@contexts/PaliWallet/usePaliWallet", () => ({ usePaliWalletV2: () => ({}) }));
jest.mock("../UTXOStepWrapper", () => ({ children }: { children: React.ReactNode }) => children);

const address = utils.paymentAddressFromCommitment("42".repeat(32), utils.syscoinNetworks.testnet);
const render = () => renderToStaticMarkup(React.createElement(
  mockTransfer.status === "burn-sys" ? BurnSys : BurnSysx, { successStatus: Status.CONFIRM_BURN_SYSX }
));

beforeEach(() => {
  jest.clearAllMocks();
  mockError = new Error("INSUFFICIENT_FUNDS");
  mockTransfer = { id: "outbound", type: "sys-to-nevm", status: Status.BURN_SYS, logs: [],
    amount: "1", utxoAddress: address, version: "v2", createdAt: 1, agreedToTerms: true };
});

it.each([true, false])("guides a top-up without a public xpub (fixed address=%s)", fixed => {
  if (!fixed) mockTransfer.utxoAddress = utils.bitcoinjs.address.toBech32(Buffer.alloc(20, 7), 0, "tsys");
  const target = fixed ? "payment address " + address : "wallet account";
  const first = render();
  expect(first).toContain("Add SYS to the selected " + target);
  expect(first).toContain("both UTXO fees");
  expect(first).not.toContain("Review smaller amount");
  mockTransfer.status = Status.BURN_SYSX;
  mockTransfer.logs.push({ status: Status.BURN_SYS, date: 1, payload: { data: { tx: "74".repeat(32) }, message: "Progress" } });
  const second = render();
  expect(second).toContain("Do not convert SYS again");
  expect(second).toContain("add native SYS to the selected " + target);
  expect(second).toContain("retry only this SYSX burn");
  expect(second).toContain("Recover existing burn");
  expect(second).toContain("Do not sign again");
  expect(mockSubmit).not.toHaveBeenCalled();
});

it("preserves direct SYSX, reverse conversion and unrelated failure guidance", () => {
  mockTransfer.status = Status.BURN_SYSX;
  mockTransfer.utxoAssetType = "sysx";
  expect(render()).not.toContain("Your SYS conversion is recorded");
  expect(render()).toContain("check your SYSX balance");
  mockTransfer.type = "nevm-to-sys";
  expect(render()).toContain("receiving address has the required SYSX and native SYS");
  mockError = new Error("Source unavailable");
  expect(render()).toContain("Unable to burn SYSX: Source unavailable");
  expect(mockSubmit).not.toHaveBeenCalled();
});
