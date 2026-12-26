import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import { FreezeRecoveryRequired, acknowledgeFreezeBurn, freezeSubmissionHash, submitFreezeBurn } from "./pending-freeze-burn";

const firstTxHash = "0x" + "1a".repeat(32);
const transaction = "0x" + "2b".repeat(32);
const transfer = { id: "pending-burn-regression", version: "v2" as const };
const records = new Map<string, string>();
const reservations = new Map<string, string>();
const dispatched = new Map<string, string>();
const recorded = new Map<string, string>();
const walletStep = (send: () => Promise<string>) => async () => send;
const server = async (url: string | URL | Request, init?: RequestInit) => {
  const id = String(url).split("/")[3];
  const { action, attemptId, submittedHash } = JSON.parse(String(init?.body));
  expect(attemptId).toMatch(/^[a-f0-9]{32}$/);
  if (action === "reserve" && !dispatched.has(id)) {
    reservations.set(id, attemptId);
    return Response.json({ reserved: true });
  }
  if (action === "dispatch" && !dispatched.has(id) && reservations.get(id) === attemptId) {
    reservations.delete(id);
    dispatched.set(id, attemptId);
    return Response.json({ dispatched: true });
  }
  if (action === "record" && dispatched.get(id) === attemptId) {
    recorded.set(id, submittedHash);
    return Response.json({ recorded: true });
  }
  if (action === "cancel" && (dispatched.get(id) === attemptId || reservations.get(id) === attemptId)) {
    reservations.delete(id);
    dispatched.delete(id);
    return Response.json({ cancelled: true });
  }
  return Response.json({ message: "Existing freeze request" }, { status: 409 });
};
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
beforeEach(() => {
  records.clear();
  reservations.clear();
  dispatched.clear();
  recorded.clear();
  jest.spyOn(global, "fetch").mockImplementation(server);
  Object.defineProperty(globalThis, "window", { configurable: true, value: Object.assign(new EventTarget(), { localStorage: {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key)
  } }) });
});
afterEach(() => {
  jest.restoreAllMocks();
  acknowledgeFreezeBurn(transfer.id, firstTxHash);
  acknowledgeFreezeBurn(transfer.id, transaction);
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete (globalThis as any).window;
});

it("retains one transaction across concurrent confirmations, save failure and page reload", async () => {
  const wallet = jest.fn(async () => firstTxHash);
  expect(await Promise.all([submitFreezeBurn(transfer, walletStep(wallet)), submitFreezeBurn(transfer, walletStep(wallet))]))
    .toEqual([firstTxHash, firstTxHash]);
  expect(wallet).toHaveBeenCalledTimes(1);
  expect(recorded.get(transfer.id)).toBe(firstTxHash);
  jest.resetModules();
  const reopened = await import("./pending-freeze-burn");
  expect(await reopened.submitFreezeBurn(transfer, walletStep(wallet))).toBe(firstTxHash);
  expect(wallet).toHaveBeenCalledTimes(1);
  reopened.acknowledgeFreezeBurn(transfer.id, transaction);
  expect(reopened.readPendingFreezeBurn(transfer.id)).toBe(firstTxHash);
  reopened.acknowledgeFreezeBurn(transfer.id, firstTxHash);
  expect(reopened.readPendingFreezeBurn(transfer.id)).toBeUndefined();
});

it("resumes a hash saved by the earlier bridge without claiming another freeze", async () => {
  records.set("bridge-p2mr-freeze-burn-" + transfer.id, firstTxHash);
  const wallet = jest.fn(async () => transaction);
  await expect(submitFreezeBurn(transfer, walletStep(wallet))).resolves.toBe(firstTxHash);
  expect(global.fetch).not.toHaveBeenCalled();
  expect(wallet).not.toHaveBeenCalled();
});

it("uses only a transaction hash from the provider", () => {
  expect(freezeSubmissionHash({ transactionHash: transaction, userOperationHash: firstTxHash })).toBe(transaction);
  expect(freezeSubmissionHash({ hash: transaction })).toBe(transaction);
  expect(freezeSubmissionHash({ hash: "malformed" })).toBeUndefined();
  expect(freezeSubmissionHash({ hash: firstTxHash, userOperationHash: firstTxHash })).toBeUndefined();
});

it("refuses V1 dispatch and releases an explicitly declined Frame attempt", async () => {
  const denied = Object.assign(new Error("User rejected the request."), { code: 4001 });
  await expect(submitFreezeBurn(transfer, walletStep(async () => { throw denied; }))).rejects.toThrow(denied.message);
  expect(dispatched.size).toBe(0);
  await expect(submitFreezeBurn(transfer, walletStep(async () => transaction))).resolves.toBe(transaction);
  const classic = jest.fn(async () => "legacy");
  await expect(submitFreezeBurn({ id: transfer.id, version: "v1" }, walletStep(classic))).rejects.toThrow(/closed/);
  expect(classic).not.toHaveBeenCalled();
});

it.each([
  new Error("connection lost"),
  Object.assign(new Error("User closed popup window"), { code: 4001 }),
  Object.assign(new Error("Request cancelled because the requesting page changed or closed"), { code: 4001 }),
  new Error("User rejected the request."),
  "malformed",
])("keeps one submitted request across reload with an uncertain wallet response (%s)", async result => {
  const send = jest.fn(async () => {
    expect(dispatched.has(transfer.id)).toBe(true);
    if (typeof result === "string") return result;
    throw result;
  });
  await expect(submitFreezeBurn(transfer, walletStep(send))).rejects.toBeInstanceOf(FreezeRecoveryRequired);
  expect(recorded.has(transfer.id)).toBe(false);
  records.clear();
  jest.resetModules();
  const separateProfile = await import("./pending-freeze-burn");
  await expect(separateProfile.submitFreezeBurn(transfer, walletStep(send))).rejects.toBeInstanceOf(separateProfile.FreezeRecoveryRequired);
  expect(send).toHaveBeenCalledTimes(1);
});

it("keeps a failed preflight retryable without a dispatch", async () => {
  await expect(submitFreezeBurn(transfer, async () => { throw new Error("Wrong wallet network"); }))
    .rejects.toThrow("Wrong wallet network");
  expect(dispatched.size).toBe(0);
  await expect(submitFreezeBurn(transfer, walletStep(async () => transaction))).resolves.toBe(transaction);
});

it("reopens after the server reserves, and fences out the old page even if its response arrives later", async () => {
  // Model independent browser contexts, without a shared browser lock or local history.
  const browser = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  let reserved!: () => void;
  const onReservation = new Promise<void>(resolve => { reserved = resolve; });
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const firstWallet = jest.fn(async () => firstTxHash);
  const reopenedWallet = jest.fn(async () => transaction);
  jest.mocked(global.fetch).mockImplementationOnce(async (url, init) => {
    const response = await server(url, init);
    reserved();
    await paused;
    return response;
  });
  const firstPage = submitFreezeBurn(transfer, walletStep(firstWallet));
  try {
    await onReservation;
    expect(reservations.has(transfer.id)).toBe(true);
    expect(dispatched.has(transfer.id)).toBe(false);
    expect(firstWallet).not.toHaveBeenCalled();
    jest.resetModules();
    const reopened = await import("./pending-freeze-burn");
    await expect(reopened.submitFreezeBurn(transfer, walletStep(reopenedWallet))).resolves.toBe(transaction);
    resume();
    await expect(firstPage).rejects.toThrow("Another page took over");
    expect(firstWallet).not.toHaveBeenCalled();
    expect(reopenedWallet).toHaveBeenCalledTimes(1);
    expect(dispatched.has(transfer.id)).toBe(true);
  } finally {
    resume();
    if (browser) Object.defineProperty(globalThis, "navigator", browser);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});

it.each(["reserve", "dispatch"])("retries a lost %s response while this page knows it never called the wallet", async action => {
  let interrupt = true;
  jest.mocked(global.fetch).mockImplementation(async (url, init) => {
    const response = await server(url, init);
    if (interrupt && JSON.parse(String(init?.body)).action === action) {
      interrupt = false;
      throw new Error("lost response");
    }
    return response;
  });
  const wallet = jest.fn(async () => transaction);
  await expect(submitFreezeBurn(transfer, walletStep(wallet))).rejects.toThrow("lost response");
  expect(wallet).not.toHaveBeenCalled();
  expect(dispatched.size).toBe(0);
  await expect(submitFreezeBurn(transfer, walletStep(wallet))).resolves.toBe(transaction);
  expect(wallet).toHaveBeenCalledTimes(1);
});

it("cancels a tab close during the dispatch reply and prevents the old page from calling the wallet", async () => {
  let grant!: () => void;
  const granted = new Promise<void>(resolve => { grant = resolve; });
  let release!: () => void;
  const delayedReply = new Promise<void>(resolve => { release = resolve; });
  jest.mocked(global.fetch).mockImplementation(async (url, init) => {
    const response = await server(url, init);
    if (JSON.parse(String(init?.body)).action === "dispatch") {
      grant();
      await delayedReply;
    }
    return response;
  });
  const wallet = jest.fn(async () => transaction);
  const original = submitFreezeBurn(transfer, walletStep(wallet));
  await granted;
  expect(dispatched.has(transfer.id)).toBe(true);
  window.dispatchEvent(new Event("pagehide"));
  expect(global.fetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
    keepalive: true, body: expect.stringContaining('"action":"cancel"'),
  }));
  expect(dispatched.has(transfer.id)).toBe(false);
  release();
  await expect(original).rejects.toThrow("page closed before wallet dispatch");
  expect(wallet).not.toHaveBeenCalled();
  await expect(submitFreezeBurn(transfer, walletStep(wallet))).resolves.toBe(transaction);
  expect(wallet).toHaveBeenCalledTimes(1);
});

it("keeps the attempt locked when opening the wallet itself navigates away", async () => {
  const send = jest.fn(async () => {
    window.dispatchEvent(new Event("pagehide"));
    throw new Error("no wallet acknowledgement");
  });
  await expect(submitFreezeBurn(transfer, walletStep(send))).rejects.toBeInstanceOf(FreezeRecoveryRequired);
  expect(dispatched.has(transfer.id)).toBe(true);
  await expect(submitFreezeBurn(transfer, walletStep(send))).rejects.toBeInstanceOf(FreezeRecoveryRequired);
  expect(send).toHaveBeenCalledTimes(1);
});
