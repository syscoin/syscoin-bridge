import type { ITransfer } from "@contexts/Transfer/types";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { getTransferWriteToken } from "utils/transfer-write-token";
import { isP2mrPaymentAddress } from "utils/utxo-account";

type MintSource = { transactionHash: string; receiptLogIndex: number };
type TransferIdentity = Pick<
  ITransfer,
  | "id"
  | "type"
  | "status"
  | "amount"
  | "utxoAddress"
  | "paymentCommitment"
  | "utxoXpub"
  | "nevmAddress"
  | "useSysx"
  | "utxoAssetType"
> & { mintSource?: MintSource };

export type TransferSigningIntent = TransferIdentity & {
  utxoAddress: string;
  nevmAddress: string;
  bridgeRequiresP2MR?: boolean;
  returnVault?: { address: string; chainId: number };
};

export class TransferSigningIntentError extends Error {
  constructor(message: string, public readonly statusCode?: number) {
    super(message);
    this.name = "TransferSigningIntentError";
    Object.setPrototypeOf(this, TransferSigningIntentError.prototype);
  }
}

const staleIntent = () =>
  new TransferSigningIntentError(
    "Transfer details changed. Refresh and review the transfer before confirming."
  );

const unavailableIntent = () =>
  new TransferSigningIntentError(
    "Unable to verify the saved transfer. Please retry."
  );

const usesSysx = (transfer: TransferIdentity) =>
  Boolean(transfer.useSysx || transfer.utxoAssetType === "sysx");

const sameAmount = (left: string, right: string) => {
  try {
    return (
      typeof left === "string" &&
      typeof right === "string" &&
      toSyscoinBaseUnits(left) === toSyscoinBaseUnits(right)
    );
  } catch {
    return false;
  }
};

export const verifyTransferSigningIntent = async (
  expected: TransferIdentity
): Promise<TransferSigningIntent> => {
  if (typeof expected.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(expected.id)) {
    throw staleIntent();
  }

  const token = getTransferWriteToken(expected.id);
  const response = await fetch(
    `/api/transfer/${encodeURIComponent(expected.id)}/signing-intent`,
    {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }
  ).catch(() => {
    throw unavailableIntent();
  });

  if (response.status === 401) {
    throw new TransferSigningIntentError(
      "Open this transfer in the browser where it was started to continue."
    );
  }
  if (response.status === 404 || response.status === 409) {
    throw staleIntent();
  }
  if (response.status === 422 || response.status === 503) {
    const error = await response.json().catch(() => null);
    throw typeof error?.message === "string"
      ? new TransferSigningIntentError(error.message, response.status) : unavailableIntent();
  }
  if (!response.ok) {
    throw unavailableIntent();
  }

  const authorized: TransferSigningIntent = await response.json().catch(() => {
    throw unavailableIntent();
  });
  if (expected.status === "mint-sysx" && expected.paymentCommitment) {
    const source = authorized?.mintSource;
    if (!source || !/^0x[0-9a-f]{64}$/i.test(source.transactionHash) ||
        !Number.isSafeInteger(source.receiptLogIndex) || source.receiptLogIndex < 0 || source.receiptLogIndex > 0xffffffff ||
        (expected.mintSource && (expected.mintSource.transactionHash !== source.transactionHash ||
          expected.mintSource.receiptLogIndex !== source.receiptLogIndex))) {
      throw staleIntent();
    }
  }
  if (
    authorized?.id !== expected.id ||
    authorized.type !== expected.type ||
    authorized.status !== expected.status ||
    !sameAmount(authorized.amount, expected.amount) ||
    typeof authorized.utxoAddress !== "string" ||
    !authorized.utxoAddress ||
    authorized.utxoAddress !== expected.utxoAddress ||
    authorized.paymentCommitment !== expected.paymentCommitment ||
    typeof authorized.nevmAddress !== "string" ||
    typeof expected.nevmAddress !== "string" ||
    !authorized.nevmAddress ||
    authorized.nevmAddress.toLowerCase() !== expected.nevmAddress.toLowerCase() ||
    (authorized.utxoXpub !== undefined &&
      typeof authorized.utxoXpub !== "string") ||
    (isP2mrPaymentAddress(authorized.utxoXpub) && authorized.utxoXpub !== authorized.utxoAddress) ||
    (expected.utxoXpub !== undefined &&
      authorized.utxoXpub !== expected.utxoXpub) ||
    usesSysx(authorized) !== usesSysx(expected)
  ) {
    throw staleIntent();
  }
  return authorized;
};

/** Bind the contract instance and wallet network to the vault checked by the server. */
export function assertReturnSigningVault(intent: TransferSigningIntent, address: string, chainId: number) {
  if (!intent.returnVault || typeof address !== "string" ||
      intent.returnVault.address.toLowerCase() !== address.toLowerCase() || intent.returnVault.chainId !== chainId) {
    throw new TransferSigningIntentError("The selected wallet network or vault differs from the verified return-deposit vault.");
  }
}
