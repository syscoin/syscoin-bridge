export const PROOF_BLOCK_PENDING_CODE = "NEVM_PROOF_BLOCK_PENDING";
export const PROOF_SPONSORSHIP_UNAVAILABLE_CODE = "PROOF_SPONSORSHIP_UNAVAILABLE";
export const PROOF_BLOCK_RETRY_DELAY_MS = 10_000;
export const MAX_PROOF_BLOCK_RETRIES = 90;

export class ProofBlockPendingError extends Error {
  public readonly code = PROOF_BLOCK_PENDING_CODE;
  public readonly retryAfterMs: number;

  constructor(
    message = "Waiting for the next NEVM block before submitting the proof.",
    retryAfterMs = PROOF_BLOCK_RETRY_DELAY_MS
  ) {
    super(message);
    this.name = "ProofBlockPendingError";
    this.retryAfterMs = retryAfterMs;
    Object.setPrototypeOf(this, ProofBlockPendingError.prototype);
  }
}

export class ProofSponsorshipUnavailableError extends Error {
  public readonly code = PROOF_SPONSORSHIP_UNAVAILABLE_CODE;

  constructor(message: string) {
    super(message);
    this.name = "ProofSponsorshipUnavailableError";
    Object.setPrototypeOf(this, ProofSponsorshipUnavailableError.prototype);
  }
}

export const PROOF_BLOCK_EXPIRED_CODE = "NEVM_PROOF_BLOCK_EXPIRED";

export class ProofBlockExpiredError extends Error {
  public readonly code = PROOF_BLOCK_EXPIRED_CODE;

  constructor(message = "The payout window for this burn has closed. Keep the transaction ID and contact support before taking further action.") {
    super(message);
    this.name = "ProofBlockExpiredError";
    Object.setPrototypeOf(this, ProofBlockExpiredError.prototype);
  }
}

// Sysgeth 0x61 admits the 50,000 blocks preceding execution, not the
// 50,000 preceding the last RPC read. Earliest inclusion is the next block.
const RELAY_HISTORY = 50_000;

export const assertProofBlockIsHistorical = (
  proofBlockNumber: number,
  latestBlockNumber: number
) => {
  if (![proofBlockNumber, latestBlockNumber].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error("Cannot determine the NEVM relay window.");
  }
  if (latestBlockNumber - proofBlockNumber >= RELAY_HISTORY) throw new ProofBlockExpiredError();
  if (proofBlockNumber >= latestBlockNumber) {
    throw new ProofBlockPendingError();
  }
};

export async function checkRelayWindow(
  proofBlock: number,
  readTip: () => Promise<number>,
  readFloor: (tip: number) => Promise<string>,
  confirmWindow?: (remainingBlocks: number) => boolean
): Promise<void> {
  const remaining = async () => {
    const tip = await readTip();
    assertProofBlockIsHistorical(proofBlock, tip);
    const floor = await readFloor(tip);
    if (typeof floor !== "string" || !/^\d{1,20}$/.test(floor)) {
      throw new Error("Cannot determine the relay's minimum NEVM block.");
    }
    if (BigInt(proofBlock) < BigInt(floor)) throw new ProofBlockExpiredError();
    return RELAY_HISTORY - (tip - proofBlock);
  };
  const blocks = await remaining();
  if (confirmWindow && blocks <= 100) {
    if (!confirmWindow(blocks)) throw new Error("Proof submission cancelled.");
    // An additional block can expire the proof while the warning is open.
    await remaining();
  }
}

export const isProofBlockPendingError = (
  error: unknown
): error is ProofBlockPendingError =>
  error instanceof ProofBlockPendingError ||
  (typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === PROOF_BLOCK_PENDING_CODE);

const wait = (delayMs: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, delayMs));

export const retryPendingProof = async <T>(
  operation: () => Promise<T>,
  waitForRetry = wait
): Promise<T> => {
  for (let failureCount = 0; ; failureCount += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        !isProofBlockPendingError(error) ||
        failureCount >= MAX_PROOF_BLOCK_RETRIES
      ) {
        throw error;
      }
      await waitForRetry(error.retryAfterMs);
    }
  }
};
