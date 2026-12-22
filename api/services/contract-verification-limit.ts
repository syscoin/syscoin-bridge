import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { TransferCreateLimitError } from "./transfer-create-quota";

const MAX_ACTIVE = 4;
const MAX_STARTS = 30;
const WINDOW_MS = 60_000;
const RPC_TIMEOUT_MS = 5_000;
const LEASE_MS = 15_000;
const BUDGET_ID = "transfer-creation-erc1271";

type VerificationBudget = {
  _id: string;
  starts: Date[];
  leases: { token: string; expiresAt: Date }[];
  admitted: boolean;
};

export async function withContractVerificationSlot(
  verify: (beforeRpc: () => AbortSignal) => Promise<boolean>
): Promise<boolean> {
  const db = mongoose.connection.db;
  if (!db) throw new Error("MongoDB is not connected");
  const budget = db.collection<VerificationBudget>("contractVerificationBudgets");
  const token = randomUUID();
  const deadline = performance.now() + RPC_TIMEOUT_MS;
  // Mongo's clock and one atomic document give every API replica the same sliding window and leases.
  const state = await budget.findOneAndUpdate({ _id: BUDGET_ID }, [
    { $set: {
      starts: { $filter: { input: { $ifNull: ["$starts", []] }, as: "start",
        cond: { $gt: ["$$start", { $subtract: ["$$NOW", WINDOW_MS] }] } } },
      leases: { $filter: { input: { $ifNull: ["$leases", []] }, as: "lease",
        cond: { $gt: ["$$lease.expiresAt", "$$NOW"] } } },
    } },
    { $set: { admitted: { $and: [
      { $lt: [{ $size: "$starts" }, MAX_STARTS] },
      { $lt: [{ $size: "$leases" }, MAX_ACTIVE] },
    ] } } },
    { $set: {
      starts: { $cond: ["$admitted", { $concatArrays: ["$starts", ["$$NOW"]] }, "$starts"] },
      leases: { $cond: ["$admitted", { $concatArrays: [
        "$leases", [{ token, expiresAt: { $add: ["$$NOW", LEASE_MS] } }],
      ] }, "$leases"] },
    } },
  ], { upsert: true, returnDocument: "after", includeResultMetadata: false,
    projection: { admitted: 1, starts: 1 }, writeConcern: { w: "majority" } });

  if (!state?.admitted) {
    throw new TransferCreateLimitError(state && state.starts.length >= MAX_STARTS ? WINDOW_MS / 1000 : 1);
  }

  const release = () => budget.updateOne(
    { _id: BUDGET_ID }, { $pull: { leases: { token } } }, { writeConcern: { w: "majority" } }
  );
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) {
    await release();
    throw new TransferCreateLimitError(1);
  }
  const signal = AbortSignal.timeout(remaining);
  let valid: boolean;
  try {
    valid = await verify(() => {
      // A suspended worker may resume before its abort timer fires. Check time before each RPC dispatch.
      if (performance.now() >= deadline) throw new Error("NEVM verification deadline expired");
      signal.throwIfAborted();
      return signal;
    });
  } catch {
    // A lost response can leave the node executing. Let the lease expire before reusing its slot.
    return false;
  }
  await release();
  return valid;
}
