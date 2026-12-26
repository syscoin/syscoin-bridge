import { describe, expect, it, jest } from "@jest/globals";
import {
  assertProofBlockIsHistorical,
  checkRelayWindow,
  ProofBlockExpiredError,
  ProofBlockPendingError,
  PROOF_BLOCK_RETRY_DELAY_MS,
  retryPendingProof,
} from "./proof-submission";

describe("proof submission block readiness", () => {
  it("accepts a proof only after its NEVM block becomes historical", () => {
    expect(() => assertProofBlockIsHistorical(100, 101)).not.toThrow();
    expect(() => assertProofBlockIsHistorical(100, 100)).toThrow(
      ProofBlockPendingError
    );
    expect(() => assertProofBlockIsHistorical(101, 100)).toThrow(
      ProofBlockPendingError
    );
  });

  it("polls pending blocks within one operation", async () => {
    const operation = jest
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new ProofBlockPendingError())
      .mockRejectedValueOnce(new ProofBlockPendingError())
      .mockResolvedValueOnce("submitted");
    const waitForRetry = jest
      .fn<(delayMs: number) => Promise<void>>()
      .mockResolvedValue();

    await expect(
      retryPendingProof(operation, waitForRetry)
    ).resolves.toBe("submitted");
    expect(operation).toHaveBeenCalledTimes(3);
    expect(waitForRetry).toHaveBeenNthCalledWith(
      1,
      PROOF_BLOCK_RETRY_DELAY_MS
    );
    expect(waitForRetry).toHaveBeenCalledTimes(2);
  });

  it("returns a later non-pending failure to the caller", async () => {
    const error = new Error("network unavailable");
    const operation = jest
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new ProofBlockPendingError())
      .mockRejectedValueOnce(error);
    const waitForRetry = jest
      .fn<(delayMs: number) => Promise<void>>()
      .mockResolvedValue();

    await expect(retryPendingProof(operation, waitForRetry)).rejects.toBe(
      error
    );
    expect(operation).toHaveBeenCalledTimes(2);
    expect(waitForRetry).toHaveBeenCalledTimes(1);
  });
});

describe("NEVM proof payout window", () => {
  it.each<[number, string, boolean]>([[101, "100", true], [101, "101", false], [101, "99", true],
    [50_099, "0", true], [50_100, "0", false]])(
    "checks earliest inclusion at tip %i with relay floor %s", async (tip, floor, allowed) => {
      const check = checkRelayWindow(100, async () => tip, async () => floor);
      if (allowed) await expect(check).resolves.toBeUndefined();
      else await expect(check).rejects.toBeInstanceOf(ProofBlockExpiredError);
    }
  );

  it("uses the same height for the relay floor and rechecks after a warning", async () => {
    let height = 50_099;
    const confirm = jest.fn(() => { height++; return true; });
    const read = jest.fn(async (tip: number) => { expect(tip).toBe(height); return "100"; });
    await expect(checkRelayWindow(100, async () => height, read, confirm)).rejects.toBeInstanceOf(ProofBlockExpiredError);
    expect(confirm).toHaveBeenCalledWith(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("leaves a declined last-block relay unsent and does not retry expiration", async () => {
    const operation = jest.fn(async () => checkRelayWindow(100, async () => 50_100, async () => "0"));
    await expect(retryPendingProof(operation)).rejects.toBeInstanceOf(ProofBlockExpiredError);
    expect(operation).toHaveBeenCalledTimes(1);
    await expect(checkRelayWindow(100, async () => 50_099, async () => "0", () => false))
      .rejects.toThrow("cancelled");
  });

  it("does not treat an unavailable relay floor as zero", async () => {
    await expect(checkRelayWindow(100, async () => 101, async () => "")).rejects.toThrow("minimum");
  });
});
