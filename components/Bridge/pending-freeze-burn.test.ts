import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import { FreezeRecoveryRequired, acknowledgeFreezeBurn, freezeSubmissionHash, submitFreezeBurn } from "./pending-freeze-burn";

const operation = "0x" + "1a".repeat(32);
const transaction = "0x" + "2b".repeat(32);
const transfer = { id: "pending-burn-regression", version: "v2" as const };
const records = new Map<string, string>();
const claims = new Map<string, string>();
const walletStep = (send: () => Promise<string>) => async () => send;
const server = async (url: string | URL | Request, init?: RequestInit) => {
  const id = String(url).split("/")[3];
  const { action, attemptId } = JSON.parse(String(init?.body));
  expect(attemptId).toMatch(/^[a-f0-9]{32}$/);
  if (action === "claim" && !claims.has(id)) {
    claims.set(id, attemptId);
    return Response.json({ claimed: true });
  }
  if (action === "cancel" && claims.get(id) === attemptId) {
    claims.delete(id);
    return Response.json({ cancelled: true });
  }
  return Response.json({ message: "Existing freeze request" }, { status: 409 });
};
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
beforeEach(() => {
  records.clear();
  claims.clear();
  jest.spyOn(global, "fetch").mockImplementation(server);
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key)
  } } });
});
afterEach(() => {
  jest.restoreAllMocks();
  acknowledgeFreezeBurn(transfer.id, [operation, transaction]);
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete (globalThis as any).window;
});

it("retains one operation across concurrent confirmations, save failure and page reload", async () => {
  const wallet = jest.fn(async () => operation);
  expect(await Promise.all([submitFreezeBurn(transfer, walletStep(wallet)), submitFreezeBurn(transfer, walletStep(wallet))]))
    .toEqual([operation, operation]);
  expect(wallet).toHaveBeenCalledTimes(1);
  jest.resetModules();
  const reopened = await import("./pending-freeze-burn");
  expect(await reopened.submitFreezeBurn(transfer, walletStep(wallet))).toBe(operation);
  expect(wallet).toHaveBeenCalledTimes(1);
  reopened.acknowledgeFreezeBurn(transfer.id, [transaction]);
  expect(reopened.readPendingFreezeBurn(transfer.id)).toBe(operation);
  reopened.acknowledgeFreezeBurn(transfer.id, [transaction, operation]);
  expect(reopened.readPendingFreezeBurn(transfer.id)).toBeUndefined();
});

it("resumes a hash saved by the earlier bridge without claiming another freeze", async () => {
  records.set("bridge-p2mr-freeze-burn-" + transfer.id, operation);
  const wallet = jest.fn(async () => transaction);
  await expect(submitFreezeBurn(transfer, walletStep(wallet))).resolves.toBe(operation);
  expect(global.fetch).not.toHaveBeenCalled();
  expect(wallet).not.toHaveBeenCalled();
});

it("retains operation identity when a provider also returns its bundle hash", () => {
  expect(freezeSubmissionHash({ transactionHash: transaction, userOperationHash: operation })).toBe(operation);
  expect(freezeSubmissionHash({ hash: transaction })).toBe(transaction);
  expect(freezeSubmissionHash({ hash: "malformed" })).toBeUndefined();
  expect(freezeSubmissionHash({ transactionHash: transaction, userOperationHash: operation }, false)).toBe(transaction);
  expect(freezeSubmissionHash({ hash: operation, userOperationHash: operation }, false)).toBeUndefined();
});

it("leaves V1 independent and releases an explicitly declined attempt", async () => {
  const denied = Object.assign(new Error("User rejected the request."), { code: 4001 });
  await expect(submitFreezeBurn(transfer, walletStep(async () => { throw denied; }))).rejects.toThrow(denied.message);
  expect(claims.size).toBe(0);
  await expect(submitFreezeBurn(transfer, walletStep(async () => transaction))).resolves.toBe(transaction);
  const classic = jest.fn(async () => "legacy");
  expect(await submitFreezeBurn({ id: transfer.id, version: "v1" }, walletStep(classic))).toBe("legacy");
  expect(classic).toHaveBeenCalledTimes(1);
});

it.each([
  new Error("connection lost"),
  Object.assign(new Error("User closed popup window"), { code: 4001 }),
  Object.assign(new Error("Request cancelled because the requesting page changed or closed"), { code: 4001 }),
  new Error("User rejected the request."),
  "malformed",
])("keeps one submitted request across reload with an uncertain wallet response (%s)", async result => {
  const send = jest.fn(async () => {
    expect(claims.has(transfer.id)).toBe(true);
    if (typeof result === "string") return result;
    throw result;
  });
  await expect(submitFreezeBurn(transfer, walletStep(send))).rejects.toBeInstanceOf(FreezeRecoveryRequired);
  records.clear();
  jest.resetModules();
  const separateProfile = await import("./pending-freeze-burn");
  await expect(separateProfile.submitFreezeBurn(transfer, walletStep(send))).rejects.toBeInstanceOf(separateProfile.FreezeRecoveryRequired);
  expect(send).toHaveBeenCalledTimes(1);
});

it("keeps preflight failures retryable before claiming a wallet attempt", async () => {
  await expect(submitFreezeBurn(transfer, async () => { throw new Error("Wrong wallet network"); }))
    .rejects.toThrow("Wrong wallet network");
  expect(global.fetch).not.toHaveBeenCalled();
  await expect(submitFreezeBurn(transfer, walletStep(async () => transaction))).resolves.toBe(transaction);
});

it("cancels its own lost claim response before allowing another attempt", async () => {
  jest.mocked(global.fetch).mockImplementationOnce(async (url, init) => {
    await server(url, init);
    throw new Error("lost claim response");
  });
  const wallet = jest.fn(async () => transaction);
  await expect(submitFreezeBurn(transfer, walletStep(wallet))).rejects.toThrow("lost claim response");
  expect(wallet).not.toHaveBeenCalled();
  expect(claims.size).toBe(0);
  await expect(submitFreezeBurn(transfer, walletStep(wallet))).resolves.toBe(transaction);
  expect(wallet).toHaveBeenCalledTimes(1);
});
