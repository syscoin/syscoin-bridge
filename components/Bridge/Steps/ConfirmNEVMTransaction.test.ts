import { beforeEach, expect, it, jest } from "@jest/globals";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { COMMON_STATUS, ETH_TO_SYS_TRANSFER_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import ConfirmNEVMTransaction from "./ConfirmNEVMTransaction";

const hash = `0x${"a".repeat(64)}`;
const mockBurnHash = "c".repeat(64);
const mockSave = jest.fn();
const mockCheck = jest.fn();
const mockTransfer: ITransfer = {
  id: "payout", type: "sys-to-nevm", createdAt: 1, version: "v2", agreedToTerms: true,
  status: COMMON_STATUS.FINALIZING, amount: "1", nevmAddress: `0x${"b".repeat(40)}`,
  logs: [
    { status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX, date: 2, payload: { message: "Burn SYSX", data: { tx: mockBurnHash } } },
    { status: SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS, date: 3, payload: { message: "Submit proof", data: { hash } } },
  ],
};
const receipt = { transactionHash: hash };
let mockPayoutTransfer = mockTransfer;
let mockConfirmation: { confirmedReceipt: typeof receipt | null; receivedPayoutHash?: string; failedDepositHash?: string };
let mockFetchedAfterMount: boolean, mockIsSuccess: boolean;

jest.mock("react", () => ({
  ...jest.requireActual<typeof import("react")>("react"),
  useEffect: (effect: () => void) => effect(),
}));
jest.mock("../context/TransferContext", () => ({ useTransfer: () => ({ transfer: mockPayoutTransfer, saveTransfer: mockSave }) }));
jest.mock("../hooks/useNevmTransaction", () => ({
  useNevmTransferConfirmation: (...args: unknown[]) => {
    mockCheck(...args);
    return { data: mockConfirmation, isFetched: true, isFetchedAfterMount: mockFetchedAfterMount, isSuccess: mockIsSuccess };
  },
}));
jest.mock("../NEVMStepWrapepr", () => ({ __esModule: true, default: ({ children }: { children: ReactNode }) => children }));
jest.mock("@contexts/useConstants", () => ({ useConstants: () => ({ constants: {
  contracts: { ecr20ManagerContract: { address: `0x${"1".repeat(40)}` }, relayContract: { address: `0x${"3".repeat(40)}` } },
  explorer: { nevm: "https://nevm.example" },
} }) }));
jest.mock("@mui/material", () => ({
  Alert: ({ children }: { children: ReactNode }) => children,
  Typography: ({ children }: { children: ReactNode }) => children,
  Link: ({ href, children }: { href: string; children: ReactNode }) => createElement("a", { href }, children),
  CircularProgress: () => null,
  Button: ({ children }: { children: ReactNode }) => createElement("button", null, children),
}));

const render = () => renderToStaticMarkup(createElement(ConfirmNEVMTransaction, {
  sourceStatus: SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS, successStatus: COMMON_STATUS.COMPLETED,
  loadingMessage: "Waiting for the proof", invalidStateMessage: "Missing proof",
}));

beforeEach(() => {
  mockPayoutTransfer = mockTransfer;
  mockSave.mockClear();
  mockCheck.mockClear();
  mockFetchedAfterMount = true;
  mockIsSuccess = true;
});

it.each([
  ["in flight", false, true],
  ["failed", true, false],
] satisfies [string, boolean, boolean][])("withholds a cached payout while the first receipt check after remount is %s", (_state, fetched, success) => {
  mockConfirmation = { confirmedReceipt: receipt, receivedPayoutHash: hash };
  mockFetchedAfterMount = fetched;
  mockIsSuccess = success;
  expect(render()).not.toContain("Received");
  expect(mockSave).not.toHaveBeenCalled();
  mockFetchedAfterMount = true;
  mockIsSuccess = true;
  mockConfirmation = { confirmedReceipt: null, receivedPayoutHash: hash };
  expect(render()).toContain("Received");
  expect(mockSave).not.toHaveBeenCalled();
});

it("shows Received on inclusion, clears it on orphaning and saves the raw receipt only after finality", () => {
  mockConfirmation = { confirmedReceipt: null, receivedPayoutHash: hash };
  const included = render();
  expect(mockCheck).toHaveBeenCalledWith(hash, expect.objectContaining({
    finalizedPayout: expect.objectContaining({ sourceBurn: mockBurnHash, relay: `0x${"3".repeat(40)}` }),
  }));
  expect(included).toContain("Received");
  expect(included).toContain(`href="https://nevm.example/tx/${hash}"`);
  expect(included).not.toContain("Waiting for the proof");
  expect(mockSave).not.toHaveBeenCalled();

  mockConfirmation = { confirmedReceipt: null };
  const orphaned = render();
  expect(orphaned).toContain("Waiting for the proof");
  expect(orphaned).not.toContain("Received");
  expect(mockSave).not.toHaveBeenCalled();

  mockConfirmation = { confirmedReceipt: receipt, receivedPayoutHash: hash };
  render();
  expect(mockSave).toHaveBeenCalledTimes(1);
  expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({
    status: COMMON_STATUS.COMPLETED,
    logs: [...mockTransfer.logs, expect.objectContaining({ payload: { data: receipt, message: "Confirm NEVM Transaction" } })],
  }));
});

it("passes a refetched receipt-only burn to the payout check and waits for finality", () => {
  mockPayoutTransfer = { ...mockTransfer, logs: [
    { status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX, date: 2, payload: { message: "Burn SYSX", data: { txid: mockBurnHash.toUpperCase() } } },
    mockTransfer.logs[1],
  ] };
  mockConfirmation = { confirmedReceipt: null };
  expect(render()).toContain("Waiting for the proof");
  expect(mockCheck).toHaveBeenCalledWith(hash, expect.objectContaining({
    finalizedPayout: expect.objectContaining({ sourceBurn: mockBurnHash }),
  }));
  expect(mockSave).not.toHaveBeenCalled();
});

it("shows a failed deposit hash and only offers a receipt recheck", () => {
  mockPayoutTransfer = {
    ...mockTransfer, type: "nevm-to-sys", status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS,
    logs: [{ status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS, date: 1, payload: { message: "", data: { hash } } }],
  };
  mockConfirmation = { confirmedReceipt: null, failedDepositHash: hash };
  const display = () => renderToStaticMarkup(createElement(ConfirmNEVMTransaction, {
    sourceStatus: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS, successStatus: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX,
    loadingMessage: "Waiting for deposit", invalidStateMessage: "Missing deposit",
  }));
  const html = display();
  expect(html).toContain("deposit failed");
  expect(html).toContain("Check receipt again");
  expect(html).toContain(`href="https://nevm.example/tx/${hash}"`);
  expect(html).not.toContain("Waiting for deposit");
  expect(mockSave).not.toHaveBeenCalled();
});
