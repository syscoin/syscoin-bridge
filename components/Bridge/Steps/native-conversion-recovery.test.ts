import { afterEach, expect, it, jest } from "@jest/globals";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ETH_TO_SYS_TRANSFER_STATUS, SYS_TO_ETH_TRANSFER_STATUS, type ITransfer } from "@contexts/Transfer/types";
import {
  clearPendingNativeConversion, confirmNoConversionSent, nativeConversionState, readPendingNativeConversion,
  recordNativeConversion, recoverSavedBurn, sysxSubmissionId, submitNativeConversion,
} from "../pending-native-conversion";
import BurnSys from "./BurnSys";
import BurnSysx from "./BurnSysx";

const mockSave = jest.fn();
const mockSign = jest.fn();
let mockTransfer: ITransfer;
jest.mock("../context/TransferContext", () => ({ useTransfer: () => ({ transfer: mockTransfer, saveTransfer: mockSave }) }));
jest.mock("../hooks/useBurnSys", () => ({ useBurnSys: () => ({ mutate: mockSign }) }));
jest.mock("../hooks/useBurnSysx", () => ({ useBurnSysx: () => ({ mutate: mockSign }) }));
jest.mock("../UTXOStepWrapper", () => () => "Disconnected");

const tx = "af".repeat(32);
const browser = Object.getOwnPropertyDescriptor(globalThis, "window");
afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  if (browser) Object.defineProperty(globalThis, "window", browser);
  else Reflect.deleteProperty(globalThis, "window");
});

it.each(["sys-to-nevm", "nevm-to-sys"] as const)(
  "recovers %s outside the wallet gate without selecting or signing", async type => {
    const outbound = type === "sys-to-nevm";
    const status = outbound ? SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS : ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX;
    const successStatus = outbound ? SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYS : ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX;
    mockTransfer = { id: type, type, status, utxoAddress: "recipient-address", amount: "2", logs: [],
      version: "v2", createdAt: 1, agreedToTerms: true };
    const id = outbound ? type : sysxSubmissionId(type, "burn-sysx");
    const render = () => renderToStaticMarkup(React.createElement(outbound ? BurnSys : BurnSysx, { successStatus }));
    expect(render()).toContain("Disconnected");
    expect(render()).toContain("Recover an existing");
    if (!outbound) expect(render()).toContain("recipient must sign");
    await expect(submitNativeConversion(id, async (_, dispatch) => {
      dispatch();
      throw new Error("Session retired");
    }, status)).rejects.toThrow("Session retired");
    expect(render()).toContain("Verify and save");
    expect(render()).toContain(outbound ? "2 SYS at recipient-address" : "2 SYSX at recipient-address");
    expect(render()).toContain("I checked Pali and no transaction was sent");
    expect(render()).not.toContain("Disconnected");
    mockTransfer.viewOnly = true;
    expect(render()).not.toContain("Verify and save");
    mockTransfer.viewOnly = false;
    recordNativeConversion(id, tx);
    expect(render()).toContain("Save it to continue");
    expect(render()).not.toContain("Disconnected");
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockSign).not.toHaveBeenCalled();
    clearPendingNativeConversion(id, tx);
  }
);

it("offers the outbound SYSX burn ID before signing and saves a returned ID after reload without Pali", async () => {
  const writes = new Map<string, string>();
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: (key: string) => writes.get(key) ?? null,
    setItem: (key: string, value: string) => writes.set(key, value),
    removeItem: (key: string) => writes.delete(key),
  }}});
  const id = "outbound-before-save";
  const key = sysxSubmissionId(id, "burn-sysx");
  mockTransfer = { id, type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
    utxoAddress: "source", nevmAddress: "0x" + "11".repeat(20), amount: "0.1", logs: [],
    version: "v2", createdAt: 1, agreedToTerms: true };
  const render = () => renderToStaticMarkup(React.createElement(BurnSysx, {
    successStatus: SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX,
  }));
  expect(render()).toContain("Recover existing burn");
  const prior = recordNativeConversion(id, "cc".repeat(32));
  expect(render()).toContain("Disconnected");
  recordNativeConversion(key, tx);
  expect(render()).toContain("Save it to continue");
  expect(render()).toContain("Recover saved burn");
  expect(render()).not.toContain("Sign and resubmit");
  expect(render()).not.toContain("Disconnected");
  jest.resetModules();
  const reopened = await import("../pending-native-conversion");
  expect(reopened.readPendingNativeConversion(key)?.tx).toBe(tx);
  expect(reopened.readPendingNativeConversion(id)).toEqual(prior);
  mockTransfer.viewOnly = true;
  expect(render()).not.toContain("Save it to continue");
  expect(mockSign).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
  clearPendingNativeConversion(key, tx);
  clearPendingNativeConversion(id, prior.tx);
});

it("reopens a lost response across reloads and never queues a prompt behind an active tab", async () => {
  const writes = new Map<string, string>();
  const request = jest.fn(async (_key: string, _options: unknown, callback: (lock: null) => void) => callback(null));
  const page = { localStorage: {
    getItem: (key: string) => writes.get(key) ?? null,
    setItem: (key: string, value: string) => writes.set(key, value),
    removeItem: (key: string) => writes.delete(key),
  }};
  Object.defineProperty(globalThis, "window", { configurable: true, value: { ...page, navigator: { locks: { request } } } });
  const id = "lost-before-save";
  const send = jest.fn(async () => tx);
  await expect(submitNativeConversion(id, send, "burn-sys")).rejects.toThrow("another tab");
  expect(request).toHaveBeenCalledWith(expect.any(String), { ifAvailable: true }, expect.any(Function));
  Object.defineProperty(globalThis, "window", { configurable: true, value: page });
  await expect(submitNativeConversion(id, async (_, dispatch) => {
    dispatch();
    throw new Error("No response");
  }, "burn-sys")).rejects.toThrow("No response");
  expect(Array.from(writes.values())).toEqual(["1"]);
  jest.resetModules();
  const reopened = await import("../pending-native-conversion");
  expect(reopened.nativeConversionState(id)).toBe("review");
  await expect(reopened.submitNativeConversion(id, send, "burn-sys")).rejects.toThrow("Check Pali");
  expect(send).not.toHaveBeenCalled();
  expect(readPendingNativeConversion(id)).toBeNull();
  expect(nativeConversionState(id)).toBe("review");
  confirmNoConversionSent(id);
  expect(reopened.nativeConversionState(id)).toBe("ready");
});

it("retains the interruption guard when storage fills after wallet dispatch", async () => {
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (stored.size > 0) throw new Error("Quota exceeded");
      stored.set(key, value);
    },
    removeItem: (key: string) => stored.delete(key),
  }}});
  const id = "quota-after-request";
  await submitNativeConversion(id, async (_, dispatch) => { dispatch(); return tx; }, "burn-sys");
  expect(nativeConversionState(id)).toBe("submitted");
  expect(readPendingNativeConversion(id)?.tx).toBe(tx);
  jest.resetModules();
  const reopened = await import("../pending-native-conversion");
  expect(reopened.nativeConversionState(id)).toBe("review");
  clearPendingNativeConversion(id, tx);
  expect(reopened.nativeConversionState(id)).toBe("ready");
});

it("serializes explicit recovery across tabs and never clears a receipt while saving", async () => {
  const id = "one-wallet-prompt";
  const key = sysxSubmissionId(id, "burn-sysx");
  const recover = jest.fn(async () => {});
  const request = jest.fn(async (_name: string, _options: unknown, lock: (value: unknown) => Promise<void>) => lock(null));
  Object.defineProperty(globalThis, "window", { configurable: true, value: { navigator: { locks: { request } } } });
  recordNativeConversion(key, tx);
  try {
    await expect(recoverSavedBurn(id, tx, recover)).rejects.toThrow("another tab");
    expect(request).toHaveBeenCalledWith("bridge-native-conversion-" + key, { ifAvailable: true }, expect.any(Function));
    request.mockImplementation(async (_name, _options, lock) => lock({}));
    await expect(recoverSavedBurn(id, "ca".repeat(32), recover)).rejects.toThrow("changed");
    expect(recover).not.toHaveBeenCalled();
    const active = recoverSavedBurn(id, tx, recover);
    await expect(recoverSavedBurn(id, tx, recover)).rejects.toThrow("already being recovered");
    await active;
    expect(recover).toHaveBeenCalledTimes(1);
    expect(readPendingNativeConversion(key)?.tx).toBe(tx);
  } finally {
    clearPendingNativeConversion(key, tx);
  }
});
