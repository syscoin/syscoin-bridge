import { afterEach, expect, it, jest } from "@jest/globals";
import type { NextApiRequest, NextApiResponse } from "next";
import handler from "pages/api/transfer/[id]/freeze-attempt";
import { TransferService, TransferWriteConflictError } from "api/services/transfer";
import dbConnect from "lib/mongodb";

jest.mock("lib/mongodb", () => jest.fn());
afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });
const attemptId = "12".repeat(16);
async function request(body: unknown, token = "write-token") {
  const req = { method: "POST", query: { id: "transfer-id" }, body,
    headers: { authorization: token ? "Bearer " + token : "" } } as unknown as NextApiRequest;
  const res = { setHeader: jest.fn(), getHeader: jest.fn(), status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  await handler(req, res as unknown as NextApiResponse);
  return res;
}

it("requires the existing transfer capability and a bounded attempt identifier", async () => {
  expect((await request({ action: "claim", attemptId }, "")).status).toHaveBeenCalledWith(401);
  for (const body of [{ action: "claim", attemptId: { $exists: false } }, { action: "send", attemptId },
    { action: "cancel", attemptId, tx: "extra" }]) {
    expect((await request(body)).status).toHaveBeenCalledWith(400);
  }
  expect(dbConnect).not.toHaveBeenCalled();
});

it("returns dispatch permission only after the conditional claim succeeds", async () => {
  const write = jest.spyOn(TransferService.prototype, "updateFreezeAttempt").mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new TransferWriteConflictError()).mockResolvedValueOnce(undefined);
  expect((await request({ action: "claim", attemptId })).json).toHaveBeenCalledWith({ claimed: true });
  expect((await request({ action: "claim", attemptId })).status).toHaveBeenCalledWith(409);
  expect((await request({ action: "cancel", attemptId })).json).toHaveBeenCalledWith({ cancelled: true });
  expect(write).toHaveBeenCalledWith("transfer-id", "cancel", attemptId, ["write-token"]);
});
