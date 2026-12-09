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

test.each([false, true])("only the pre-PQ bridge eligibility is enabled (PQ active: %s)", async (active) => {
  jest.spyOn(global, "fetch").mockResolvedValueOnce(Response.json({
    ...bridgeStatus, backend: {
      ...bridgeStatus.backend, p2mr: { ...bridgeStatus.backend.p2mr, bridgeRequiresP2MR: active },
    },
  }));
  const res = response();
  await handler(request, res);
  expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledWith({ chainId: 57, allowed: !active });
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
