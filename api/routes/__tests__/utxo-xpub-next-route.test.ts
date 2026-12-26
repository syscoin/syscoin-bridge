import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { NextApiRequest, NextApiResponse } from "next";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { fetchUtxoBalanceBaseUnits } from "utils/balance-hooks";
import handler from "../../../pages/api/utxo/xpub/[xpub]";

type MockResponse = NextApiResponse & {
  body?: unknown;
  statusCode: number;
};

const createResponse = (): MockResponse => {
  const headers = new Map<string, string | string[]>();
  const response: {
    body?: unknown;
    statusCode: number;
    [key: string]: unknown;
  } = {
    statusCode: 200,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    send(body: unknown) {
      this.body = body;
      return this;
    },
    end() {
      return this;
    },
    setHeader(name: string, value: string | string[]) {
      headers.set(name, value);
      return this;
    },
    getHeader(name: string) {
      return headers.get(name);
    },
  };

  return response as unknown as MockResponse;
};

const account = syscoinUtils.bitcoinjs.bip32
  .fromSeed(Buffer.alloc(32, 1), {
    ...syscoinUtils.syscoinNetworks.testnet,
    bip32: { public: 0x045f1cf6, private: 0x045f18bc },
  })
  .derivePath("m/84'/1'/0'");
const xpub = account.neutered().toBase58();

const createRequest = (details = "basic", requestedAccount: unknown = xpub) =>
  ({
    method: "GET",
    headers: {},
    query: { xpub: requestedAccount, details },
    socket: {},
  } as unknown as NextApiRequest);

const originalEnvironment = { ...process.env };

beforeEach(() => {
  process.env.IS_TESTNET = "true";
});

afterEach(() => {
  process.env = { ...originalEnvironment };
  jest.restoreAllMocks();
});

describe("UTXO xpub proxy", () => {
  it.each(["basic", "tokenBalances"])("loads %s from the payment address endpoint", async (details) => {
    const payment = syscoinUtils.bitcoinjs.address.toBech32(Buffer.alloc(32, 17), 2, "tsys");
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    const tokens = details === "tokenBalances";
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async (url) => {
      if (String(url) === `/api/utxo/xpub/${payment}?details=${details}`) {
        const response = createResponse();
        await handler(createRequest(details, payment), response);
        return new Response(response.body as string, { status: response.statusCode });
      }
      return Response.json({ balance: "123", tokensAsset: [{ assetGuid: "123456", balance: "456" }] });
    });
    await expect(fetchUtxoBalanceBaseUnits(payment, tokens ? payment : undefined, tokens ? "123456" : undefined))
      .resolves.toBe(tokens ? "456" : "123");
    expect(fetchMock).toHaveBeenCalledWith(
      `https://testnet-blockbook.example/api/v2/address/${payment}?details=${details}`,
      { headers: { Accept: "application/json" } }
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("falls back to the configured UTXO RPC and proxies the response", async () => {
    delete process.env.UTXO_EXPLORER;
    process.env.UTXO_RPC_URL = "https://testnet-blockbook.example";
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue({
      status: 200,
      text: async () => '{"balance":"1"}',
      headers: { get: () => "application/json" },
    } as unknown as Response);
    const response = createResponse();

    await handler(createRequest(), response);

    expect(fetchMock).toHaveBeenCalledWith(
      `https://testnet-blockbook.example/api/v2/xpub/${xpub}?details=basic`,
      { headers: { Accept: "application/json" } }
    );
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('{"balance":"1"}');
  });

  it("only forwards supported detail modes", async () => {
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue({
      status: 200,
      text: async () => "{}",
      headers: { get: () => "application/json" },
    } as unknown as Response);

    await handler(createRequest("everything"), createResponse());

    expect(fetchMock).toHaveBeenCalledWith(
      `https://testnet-blockbook.example/api/v2/xpub/${xpub}?details=basic`,
      { headers: { Accept: "application/json" } }
    );
  });

  it("fails clearly when no Blockbook endpoint is configured", async () => {
    delete process.env.UTXO_EXPLORER;
    delete process.env.UTXO_RPC_URL;
    delete process.env.NEXT_PUBLIC_BLOCKBOOK_API_URL;
    const fetchMock = jest.spyOn(global, "fetch");
    const response = createResponse();

    await handler(createRequest(), response);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(503);
    expect(response.body).toEqual({
      message: "UTXO Blockbook is not configured",
    });
  });

  it.each([
    "vpub-test",
    "../account",
    "%2e%2e%2faccount",
    "%252e%252e%252faccount",
    `${xpub}/0/0`,
    `${xpub}%2f0`,
    `${xpub}?details=tokens`,
    ` ${xpub}`,
    account.toBase58(),
    xpub.slice(0, -1) + (xpub.endsWith("1") ? "2" : "1"),
  ])("rejects invalid accounts before contacting Blockbook: %s", async (value) => {
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    const fetchMock = jest.spyOn(global, "fetch");
    const response = createResponse();

    await handler(createRequest("basic", value), response);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({ message: "Invalid xpub" });
  });

  it("rejects a public account for the other network", async () => {
    process.env.IS_TESTNET = "false";
    const fetchMock = jest.spyOn(global, "fetch");
    const response = createResponse();

    await handler(createRequest(), response);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({ message: "Invalid xpub" });
  });

  it("retains the missing-account error without contacting Blockbook", async () => {
    const fetchMock = jest.spyOn(global, "fetch");
    const response = createResponse();

    await handler(createRequest("basic", ""), response);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({ message: "Missing xpub" });
  });
});
