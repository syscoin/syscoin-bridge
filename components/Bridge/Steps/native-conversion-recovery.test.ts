import { afterEach, expect, it, jest } from "@jest/globals";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ETH_TO_SYS_TRANSFER_STATUS, SYS_TO_ETH_TRANSFER_STATUS, type ITransfer } from "@contexts/Transfer/types";
import {
  clearPendingNativeConversion, confirmNoConversionSent, nativeConversionState, readPendingNativeConversion,
  recordNativeConversion, recoverNativeConversion, recoverSavedBurn, sysxSubmissionId, submitNativeConversion,
} from "../pending-native-conversion";
import NativeConversionRecovery from "./NativeConversionRecovery";
import BurnSys from "./BurnSys";
import BurnSysx from "./BurnSysx";
import Confirm from "./ConfirmUTXOTransaction";

const mockSave = jest.fn();
const mockSign = jest.fn();
const mockLookup = jest.fn<(tx?: string, confirmations?: number) => void>();
let mockTransfer: ITransfer;
jest.mock("../context/TransferContext", () => ({ useTransfer: () => ({ transfer: mockTransfer, saveTransfer: mockSave }) }));
jest.mock("../hooks/useBurnSys", () => ({ useBurnSys: () => ({ mutate: mockSign }) }));
jest.mock("../hooks/useBurnSysx", () => ({ useBurnSysx: () => ({ mutate: mockSign }) }));
jest.mock("../UTXOStepWrapper", () => () => "Disconnected");
jest.mock("../hooks/useUtxoTransaction", () => ({ useUtxoTransaction: (id?: string, confirmations?: number) => {
  mockLookup(id, confirmations);
  return { isFetched: false };
} }));
jest.mock("@contexts/useConstants", () => ({ useConstants: () => ({ constants: { explorer: { utxo: "https://test.invalid" } } }) }));

const tx = "af".repeat(32);
const browser = Object.getOwnPropertyDescriptor(globalThis, "window");
afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  if (browser) Object.defineProperty(globalThis, "window", browser);
  else Reflect.deleteProperty(globalThis, "window");
});

it.each(["tx", "txid"])("confirms a refetched outbound burn recorded as %s without another signature", field => {
  const status = SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX;
  mockTransfer = { id: "refetched", type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX,
    logs: [
      { status, date: 1, payload: { data: { error: "Cancelled" }, message: "Earlier attempt" } },
      { status, date: 2, payload: { data: { [field]: tx.toUpperCase() }, message: "Burn SYSX" } },
    ],
    amount: "2", version: "v2", createdAt: 1, agreedToTerms: true };
  const html = renderToStaticMarkup(React.createElement(Confirm, {
    sourceStatus: status, successStatus: SYS_TO_ETH_TRANSFER_STATUS.GENERATE_PROOFS,
    loadingMessage: "Waiting for burn", invalidStateMessage: "Missing burn",
  }));
  expect(html).toContain("Waiting for burn");
  expect(mockLookup).toHaveBeenCalledWith(tx, undefined);
  expect(mockSign).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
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

it("keeps a pasted burn editable across reload without treating it as a wallet broadcast", async () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  }}});
  const id = "manual-reload";
  const key = sysxSubmissionId(id, "burn-sysx");
  mockTransfer = { id, type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
    utxoAddress: "source", nevmAddress: "0x" + "11".repeat(20), amount: "0.1", logs: [],
    version: "v2", createdAt: 1, agreedToTerms: true };
  const reconcile = jest.fn(async () => {});
  recoverNativeConversion(key, "  " + tx.toUpperCase() + "  ", mockSave);
  expect(mockSave).toHaveBeenCalledWith(tx);
  const html = renderToStaticMarkup(React.createElement(BurnSysx, {
    successStatus: SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX,
  }));
  expect(html).toContain(tx);
  expect(html).toContain("Verify and save");
  expect(mockSign).not.toHaveBeenCalled();
  jest.resetModules();
  const reopened = await import("../pending-native-conversion");
  expect(reopened.nativeConversionState(key)).toBe("review");
  expect(reopened.readPendingNativeConversion(key)).toBeNull();
  await expect(reopened.submitNativeConversion(key, async () => tx, "burn-sysx")).rejects.toThrow("Check Pali");
  await expect(reopened.recoverSavedBurn("unrelated", tx, reconcile)).rejects.toThrow("changed");
  await reopened.recoverSavedBurn(id, tx, reconcile);
  const corrected = "cd".repeat(32);
  reopened.recoverNativeConversion(key, corrected, mockSave);
  clearPendingNativeConversion(key, tx);
  await expect(recoverSavedBurn(id, tx, reconcile)).rejects.toThrow("changed");
  await recoverSavedBurn(id, corrected, reconcile);
  reopened.clearPendingNativeConversion(key, corrected);
  await expect(recoverSavedBurn(id, corrected, reconcile)).rejects.toThrow("changed");
  expect(reopened.nativeConversionState(key)).toBe("ready");
  expect(reconcile).toHaveBeenCalledTimes(2);
  confirmNoConversionSent(key);
  expect(store.size).toBe(0);
});

it("supports explicit recovery with storage disabled and forgets a withdrawn candidate", async () => {
  const id = "manual-no-storage";
  const key = sysxSubmissionId(id, "burn-sysx");
  const reconcile = jest.fn(async () => {});
  recoverNativeConversion(key, "invalid", mockSave);
  expect(mockSave).not.toHaveBeenCalled();
  recoverNativeConversion(key, tx, mockSave);
  await recoverSavedBurn(id, tx, reconcile);
  confirmNoConversionSent(key);
  await expect(recoverSavedBurn(id, tx, reconcile)).rejects.toThrow("changed");
  expect(reconcile).toHaveBeenCalledTimes(1);
});

it("observes a corrected burn ID while still in review and refuses a stale click", () => {
  const key = sysxSubmissionId("another-tab", "burn-sysx");
  const corrected = "fe".repeat(32);
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: (name: string) => store.get(name) ?? null,
    setItem: (name: string, value: string) => store.set(name, value),
    removeItem: (name: string) => store.delete(name),
  }}});
  mockTransfer = { id: "another-tab", type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
    utxoAddress: "source", nevmAddress: "0x" + "11".repeat(20), amount: "0.1", logs: [],
    version: "v2", createdAt: 1, agreedToTerms: true };
  const snapshots: (() => unknown)[] = [];
  jest.spyOn(React, "useSyncExternalStore").mockImplementation((_, snapshot) => {
    snapshots.push(snapshot);
    return snapshot();
  });
  let draft: unknown;
  const state = jest.spyOn(React, "useState");
  const render = () => {
    state.mockReturnValueOnce([false, jest.fn()]).mockReturnValueOnce([draft, value => { draft = value; }]);
    const form = NativeConversionRecovery({ id: key, preparing: false, save: mockSave, children: null });
    const controls = React.Children.toArray(form!.props.children) as React.ReactElement<any>[];
    return {
      input: controls.find(el => el.props.label)!.props,
      submit: controls.find(el => el.props.children === "Verify and save")!.props,
      conflict: controls.find(el => el.props.action)?.props.action,
    };
  };
  try {
    recoverNativeConversion(key, tx, jest.fn());
    const first = render();
    const original = snapshots.map(get => get());
    expect(first.input.value).toBe(tx);
    store.set("bridge-pasted-burn-" + key, corrected);
    expect(nativeConversionState(key)).toBe("review");
    // A storage event must change a subscribed snapshot even if the status is unchanged.
    expect(snapshots.map(get => get())).not.toEqual(original);
    first.submit.onClick();
    expect(mockSave).not.toHaveBeenCalled();
    const current = render();
    expect(current.input.value).toBe(corrected);
    current.submit.onClick();
    expect(mockSave).toHaveBeenCalledWith(corrected);
    mockSave.mockClear();

    current.input.onChange({ target: { value: "dc".repeat(32) } });
    store.set("bridge-pasted-burn-" + key, tx);
    const conflict = render();
    expect(conflict.input.value).toBe("dc".repeat(32));
    expect(conflict.submit.disabled).toBe(true);
    conflict.submit.onClick();
    expect(mockSave).not.toHaveBeenCalled();
    conflict.conflict.props.onClick();
    expect(render().input.value).toBe(tx);
    // A second tab clearing the ID changes review to ready. The local
    // edit must stay visible until the user decides to discard it.
    render().input.onChange({ target: { value: "ab".repeat(32) } });
    confirmNoConversionSent(key);
    expect(nativeConversionState(key)).toBe("ready");
    const cleared = render();
    expect(cleared.input.value).toBe("ab".repeat(32));
    expect(cleared.submit.disabled).toBe(true);
    cleared.submit.onClick();
    expect(mockSave).not.toHaveBeenCalled();
    expect(cleared.conflict.props.children).toBe("Discard edit");
    cleared.conflict.props.onClick();
    expect(draft).toBeUndefined();
    state.mockReturnValueOnce([false, jest.fn()]).mockReturnValueOnce([draft, jest.fn()]);
    const ready = NativeConversionRecovery({ id: key, preparing: false, save: mockSave, children: "Normal flow" });
    expect(renderToStaticMarkup(ready!)).toContain("Normal flow");
    expect(mockSign).not.toHaveBeenCalled();
  } finally {
    confirmNoConversionSent(key);
  }
});
