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
  expect((await request({ action: "reserve", attemptId }, "")).status).toHaveBeenCalledWith(401);
  for (const body of [{ action: "reserve", attemptId: { $exists: false } }, { action: "claim", attemptId }, { action: "send", attemptId },
    { action: "cancel", attemptId, tx: "extra" }]) {
    expect((await request(body)).status).toHaveBeenCalledWith(400);
  }
  expect(dbConnect).not.toHaveBeenCalled();
});

it.each([
  { action: "reserve", acknowledgement: { reserved: true } },
  { action: "dispatch", acknowledgement: { dispatched: true } },
  { action: "cancel", acknowledgement: { cancelled: true } },
])("acknowledges $action only after its conditional update succeeds", async ({ action, acknowledgement }) => {
  const write = jest.spyOn(TransferService.prototype, "updateFreezeAttempt").mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new TransferWriteConflictError());
  expect((await request({ action, attemptId })).json).toHaveBeenCalledWith(acknowledgement);
  expect((await request({ action, attemptId })).status).toHaveBeenCalledWith(409);
  expect(write).toHaveBeenCalledWith("transfer-id", action, attemptId, ["write-token"]);
});
