import { afterEach, describe, expect, it, jest } from "@jest/globals";
import type { NextApiRequest, NextApiResponse } from "next";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { MAX_PREVOUT_RESPONSE_BYTES } from "utils/prevout-response";
import handler from "../../../pages/api/utxo/tx/[txid]";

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

const createRequest = (txid = "ab".repeat(32)) =>
  ({
    method: "GET",
    headers: {},
    query: { txid },
    socket: {},
  } as unknown as NextApiRequest);

const originalEnvironment = { ...process.env };

const createTransaction = () => {
  const transaction = new syscoinUtils.bitcoinjs.Transaction();
  transaction.addInput(Buffer.alloc(32), 0xffffffff);
  transaction.addOutput(
    Buffer.from("00140000000000000000000000000000000000000001", "hex"),
    BigInt(5_000)
  );
  transaction.ins[0].witness = [Buffer.alloc(64, 1)];
  return transaction;
};

afterEach(() => {
  process.env = { ...originalEnvironment };
  jest.restoreAllMocks();
});

describe("UTXO transaction proxy", () => {
  it("returns only immutable raw transaction data", async () => {
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    const transaction = createTransaction();
    const txid = transaction.getId();
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      Response.json({ confirmations: 5, hex: transaction.toHex() })
    );
    const response = createResponse();

    await handler(createRequest(txid), response);

    expect(fetchMock).toHaveBeenCalledWith(
      `https://testnet-blockbook.example/api/v2/tx/${txid}`,
      { headers: { Accept: "application/json" }, signal: expect.any(AbortSignal) }
    );
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ hex: transaction.toHex() });
    expect(response.getHeader("Cache-Control")).toContain("immutable");
  });

  it("rejects transaction data that does not match the requested ID", async () => {
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    const transaction = createTransaction();
    jest.spyOn(global, "fetch").mockResolvedValue(Response.json({ hex: transaction.toHex() }));
    const response = createResponse();

    await handler(createRequest("ab".repeat(32)), response);

    expect(response.statusCode).toBe(502);
    expect(response.body).toEqual({
      message: "Blockbook transaction does not match its ID",
    });
  });

  it("rejects malformed transaction IDs without contacting Blockbook", async () => {
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    const fetchMock = jest.spyOn(global, "fetch");
    const response = createResponse();

    await handler(createRequest("not-a-txid"), response);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({ message: "Invalid transaction ID" });
  });

  it("rejects a Blockbook response without valid transaction hex", async () => {
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    jest.spyOn(global, "fetch").mockResolvedValue(Response.json({ hex: "not-hex" }));
    const response = createResponse();

    await handler(createRequest(), response);

    expect(response.statusCode).toBe(502);
    expect(response.body).toEqual({
      message: "Blockbook returned an invalid transaction",
    });
  });

  it("cancels a stalled Blockbook body when the original request deadline expires", async () => {
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    const deadline = new AbortController();
    const timeout = jest.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const cancel = jest.fn<() => void>();
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"hex":"')); },
      pull() { deadline.abort(); },
      cancel,
    });
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(new Response(body));
    const response = createResponse();

    await handler(createRequest(), response);

    expect(timeout).toHaveBeenCalledWith(5_000);
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(deadline.signal);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.statusCode).toBe(502);
    expect(response.getHeader("Cache-Control")).toBeUndefined();
  });

  it("forwards the upstream failure status without waiting for its body", async () => {
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    const cancel = jest.fn<() => void>();
    jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(new ReadableStream({ cancel }), { status: 429 })
    );
    const response = createResponse();
    await handler(createRequest(), response);
    expect(response.statusCode).toBe(429);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("does not cache an oversized chunked response even for a matching transaction", async () => {
    process.env.UTXO_EXPLORER = "https://testnet-blockbook.example";
    const tx = createTransaction();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_PREVOUT_RESPONSE_BYTES).fill(32));
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ hex: tx.toHex() })));
        controller.close();
      },
    });
    jest.spyOn(global, "fetch").mockResolvedValue(new Response(body));
    const response = createResponse();

    await handler(createRequest(tx.getId()), response);

    expect(response.statusCode).toBe(502);
    expect(response.getHeader("Cache-Control")).toBeUndefined();
  });
});
