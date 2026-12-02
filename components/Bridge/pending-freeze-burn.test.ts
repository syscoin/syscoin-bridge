import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import { acknowledgeFreezeBurn, freezeSubmissionHash, readPendingFreezeBurn, submitFreezeBurn } from "./pending-freeze-burn";

const operation = "0x" + "1a".repeat(32);
const transaction = "0x" + "2b".repeat(32);
const transfer = { id: "pending-burn-regression", paymentCommitment: "33".repeat(32) };
const records = new Map<string, string>();
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
beforeEach(() => {
  records.clear();
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key)
  } } });
});
afterEach(() => {
  acknowledgeFreezeBurn(transfer.id, [operation, transaction]);
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete (globalThis as any).window;
});

it("retains one operation across concurrent confirmations, save failure and page reload", async () => {
  const wallet = jest.fn(async () => operation);
  expect(await Promise.all([submitFreezeBurn(transfer, wallet), submitFreezeBurn(transfer, wallet)]))
    .toEqual([operation, operation]);
  expect(wallet).toHaveBeenCalledTimes(1);
  jest.resetModules();
  const reopened = await import("./pending-freeze-burn");
  expect(await reopened.submitFreezeBurn(transfer, wallet)).toBe(operation);
  expect(wallet).toHaveBeenCalledTimes(1);
  reopened.acknowledgeFreezeBurn(transfer.id, [transaction]);
  expect(reopened.readPendingFreezeBurn(transfer.id)).toBe(operation);
  reopened.acknowledgeFreezeBurn(transfer.id, [transaction, operation]);
  expect(reopened.readPendingFreezeBurn(transfer.id)).toBeUndefined();
});

it("retains operation identity when a provider also returns its bundle hash", () => {
  expect(freezeSubmissionHash({ transactionHash: transaction, userOperationHash: operation })).toBe(operation);
  expect(freezeSubmissionHash({ hash: transaction })).toBe(transaction);
  expect(freezeSubmissionHash({ hash: "malformed" })).toBeUndefined();
});

it("leaves classical burns independent and allows retry after wallet rejection", async () => {
  await expect(submitFreezeBurn(transfer, async () => { throw new Error("denied"); })).rejects.toThrow("denied");
  expect(readPendingFreezeBurn(transfer.id)).toBeUndefined();
  await expect(submitFreezeBurn(transfer, async () => transaction)).resolves.toBe(transaction);
  const classic = jest.fn(async () => "legacy");
  expect(await submitFreezeBurn({ id: transfer.id }, classic)).toBe("legacy");
  expect(classic).toHaveBeenCalledTimes(1);
});
