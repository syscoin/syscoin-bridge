import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import mongoose from "mongoose";
import verifyNevmContractSignature from "utils/api/verify-nevm-contract-signature";
import { withContractVerificationSlot } from "../contract-verification-limit";

const mongoUrl = process.env.BRIDGE_TEST_MONGO_URL;
const budgets = () => mongoose.connection.db!.collection("contractVerificationBudgets");
const suite = mongoUrl ? describe : describe.skip;

suite("shared contract verification budget on MongoDB", () => {
  beforeAll(async () => {
    await mongoose.connect(mongoUrl!, { dbName: `bridge_test_${randomUUID()}` });
  });
  beforeEach(async () => { await budgets().deleteMany({}); });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("admits only four simultaneous checks, including at first use", async () => {
    const hold = Promise.withResolvers<boolean>();
    const decisions = Array.from({ length: 10 }, () => Promise.withResolvers<string>());
    const checks = decisions.map(decision => withContractVerificationSlot(async () => {
      decision.resolve("admitted");
      return hold.promise;
    }).catch(error => { decision.resolve(error.name); return false; }));

    try {
      const results = await Promise.all(decisions.map(decision => decision.promise));
      expect(results.filter(value => value === "admitted")).toHaveLength(4);
      expect(results.filter(value => value === "TransferCreateLimitError")).toHaveLength(6);
    } finally {
      hold.resolve(true);
      await Promise.all(checks);
    }
    await expect(withContractVerificationSlot(async () => true)).resolves.toBe(true);
  });

  it("counts completed invalid checks in the same rolling window", async () => {
    const verify = jest.fn(async () => false);
    for (let i = 0; i < 30; i++) await withContractVerificationSlot(verify);
    await expect(withContractVerificationSlot(verify)).rejects.toMatchObject({ name: "TransferCreateLimitError" });
    expect(verify).toHaveBeenCalledTimes(30);

    const state = await budgets().findOne();
    // Age the earliest start so the next call can reuse exactly one place in the rolling window.
    await budgets().updateOne({ _id: state!._id }, { $set: { "starts.0": new Date(0) } });
    await expect(withContractVerificationSlot(verify)).resolves.toBe(false);
    await expect(withContractVerificationSlot(verify)).rejects.toMatchObject({ name: "TransferCreateLimitError" });
  });

  it("reclaims expired leases and fences a late release from its replacement", async () => {
    const old = Promise.withResolvers<boolean>();
    const current = Promise.withResolvers<boolean>();
    const oldStarted = Promise.withResolvers<void>();
    const currentStarted = Promise.withResolvers<void>();
    const first = withContractVerificationSlot(async () => { oldStarted.resolve(); return old.promise; });
    await oldStarted.promise;
    await budgets().updateOne({}, { $set: { "leases.0.expiresAt": new Date(0) } });
    const next = withContractVerificationSlot(async () => { currentStarted.resolve(); return current.promise; });
    await currentStarted.promise;
    const replacement = (await budgets().findOne())!.leases;
    old.resolve(true);
    await first;
    expect((await budgets().findOne())!.leases).toEqual(replacement);
    current.resolve(true);
    await next;
    expect((await budgets().findOne())!.leases).toEqual([]);
  });

  it("aborts a stalled RPC response body and keeps the uncertain lease until expiry", async () => {
    const methods: string[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id, method } = JSON.parse(body);
      methods.push(method);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (method === "eth_chainId") res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x39" }));
      else res.write('{"jsonrpc":"2.0",');
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const previous = process.env.NEVM_RPC_URL;
    try {
      const socket = server.address();
      if (!socket || typeof socket === "string") throw new Error("Missing RPC test port");
      process.env.NEVM_RPC_URL = `http://127.0.0.1:${socket.port}`;
      await expect(verifyNevmContractSignature("0x" + "11".repeat(20), "approval", "0x", "0x39")).resolves.toBe(false);
      expect(methods).toEqual(["eth_chainId", "eth_call"]);
      expect((await budgets().findOne())!.leases).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.NEVM_RPC_URL;
      else process.env.NEVM_RPC_URL = previous;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 15_000);
});
