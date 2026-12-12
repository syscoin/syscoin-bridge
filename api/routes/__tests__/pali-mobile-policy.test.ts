import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import type { NextApiRequest, NextApiResponse } from "next";
import handler from "pages/api/pali-mobile-policy";
import bridgeStatus from "api/services/__tests__/fixtures/blockbook-bridge-status.json";

const request = { method: "GET" } as NextApiRequest;
const response = () => {
  const res = { status: jest.fn(), json: jest.fn(), setHeader: jest.fn(), end: jest.fn() };
  res.status.mockReturnValue(res);
  return res as unknown as NextApiResponse & typeof res;
};
const env = process.env;

beforeEach(() => {
  process.env = { ...env, BRIDGE_WALLETCONNECT_PROJECT_ID: "a".repeat(32), IS_TESTNET: "false" };
});
afterEach(() => {
  process.env = env;
  jest.restoreAllMocks();
});

const genesisHash = bridgeStatus.backend.p2mr.genesisHash;
const shrincs = { shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" };

test.each([
  [false, {}, "legacy-shake", true],
  [true, {}, "unavailable", false],
  [true, shrincs, "shrincs-sha256-v1", true],
  [true, { ...shrincs, paymentSignatureSuite: "unknown" }, "unavailable", false],
  [true, { ...shrincs, shrincsPaymentActive: false }, "unavailable", false],
])("mobile policy checks the SYS profile independently of NEVM auth (%s, %j)", async (active, fields, paymentProfile, allowed) => {
  jest.spyOn(global, "fetch").mockResolvedValueOnce(Response.json({
    ...bridgeStatus, backend: {
      ...bridgeStatus.backend, p2mr: { ...bridgeStatus.backend.p2mr, ...fields, bridgeRequiresP2MR: active },
    },
  }));
  const res = response();
  await handler(request, res);
  expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledWith({
    chainId: 57, genesisHash, allowed, paymentProfile, bridgeRequiresP2MR: active,
  });
});

test("invalid chain lineage denies the mobile policy rather than falling back", async () => {
  jest.spyOn(global, "fetch").mockResolvedValueOnce(Response.json({
    ...bridgeStatus, backend: {
      ...bridgeStatus.backend, p2mr: { ...bridgeStatus.backend.p2mr, genesisHash: "b".repeat(64) },
    },
  }));
  const res = response();
  await handler(request, res);
  expect(res.status).toHaveBeenCalledWith(503);
});

test("unconfigured opt-in never opens a policy", async () => {
  delete process.env.BRIDGE_WALLETCONNECT_PROJECT_ID;
  const fetchSpy = jest.spyOn(global, "fetch");
  const res = response();
  await handler(request, res);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(404);
});

test("bounds waiting callers, shares only in-flight reads and observes the next policy", async () => {
  let release!: (value: Response) => void;
  const inflight = new Promise<Response>(resolve => { release = resolve; });
  const fetchSpy = jest.spyOn(global, "fetch").mockReturnValueOnce(inflight);
  const accepted = Array.from({ length: 64 }, () => handler(request, response()));
  const busy = response();
  await handler(request, busy);
  expect(busy.status).toHaveBeenCalledWith(429);
  expect(busy.setHeader).toHaveBeenCalledWith("Retry-After", "1");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  release(Response.json(bridgeStatus));
  await Promise.all(accepted);

  fetchSpy.mockResolvedValueOnce(Response.json({
    ...bridgeStatus, backend: {
      ...bridgeStatus.backend, p2mr: { ...bridgeStatus.backend.p2mr, bridgeRequiresP2MR: true },
    },
  }));
  const next = response();
  await handler(request, next);
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(next.json).toHaveBeenCalledWith({ chainId: 57, genesisHash, allowed: false, paymentProfile: "unavailable", bridgeRequiresP2MR: true });
});
