import { FRAME_PROOF_HEADER, FRAME_PROOF_PROFILE, hasFrameProofSupport } from "utils/frame-sdk";
import { type FramePins, sameFramePins } from "utils/frame-mode";
import { assertFrameTransfer } from "utils/frame-transfer";
import { TransferAccessError } from "utils/transfer-access";
import type { ITransfer } from "@contexts/Transfer/types";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { getTransferWriteToken } from "utils/transfer-write-token";
import { isP2mrPaymentAddress, matchesPaymentCommitment } from "utils/utxo-account";
import { utils, type Network } from "syscoinjs-lib";
import type { IPaliWalletV2Context } from "@contexts/PaliWallet/V2Provider";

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
> & { mintSourceHash?: string; frame?: FramePins; relaySourceHash?: string };

export type TransferSigningIntent = TransferIdentity & {
  utxoAddress: string;
  nevmAddress: string;
  bridgeRequiresP2MR?: boolean;
  paymentStatus?: object;
  returnVault?: { address: string; chainId: number };
};

// Only the selected wallet can identify the hidden leaf. The estimate grants no signing rights.
export function returnPaymentStatus(
  intent: TransferSigningIntent, wallet: IPaliWalletV2Context, network: Network
) {
  const status = matchedPaymentStatus(intent, wallet, network);
  if (intent.frame && !status) throw new TransferSigningIntentError("Select the matching P2MR payment account in Pali.");
  return status;
}

function matchedPaymentStatus(
  intent: TransferSigningIntent, wallet: IPaliWalletV2Context, network: Network
) {
  const { paymentStatus, paymentCommitment, utxoAddress, utxoXpub } = intent;
  // Outbound SYS conversions keep the commitment in the wallet, never in the transfer.
  if (intent.type === "sys-to-nevm") {
    if ((intent.status !== "burn-sys" && !(intent.frame && intent.status === "burn-sysx")) || paymentCommitment !== undefined) return undefined;
  } else if (intent.type !== "nevm-to-sys" || wallet.paymentCommitment !== paymentCommitment) return undefined;
  if (!paymentStatus || wallet.isBitcoinBased !== true ||
      wallet.isTestnet !== (network.bech32 === "tsys") ||
      wallet.paymentSignatureSuite !== "shrincs-sha256-v1" ||
      utxoXpub !== utxoAddress || wallet.connectedAccount !== utxoAddress || wallet.xpubAddress !== utxoAddress ||
      !matchesPaymentCommitment(utxoAddress, wallet.paymentCommitment) || !utxoAddress.startsWith(network.bech32 + "1") ||
      !utils.shrincsPaymentSuiteActive(network, paymentStatus)) return undefined;
  return paymentStatus;
}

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
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(expected.type === "nevm-to-sys" && expected.status === "freeze-burn-sys" &&
          hasFrameProofSupport() && { [FRAME_PROOF_HEADER]: FRAME_PROOF_PROFILE }),
      },
    }
  ).catch(() => {
    throw unavailableIntent();
  });

  if (response.status === 401) {
    throw new TransferAccessError(expected.id);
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
    const source = authorized?.mintSourceHash;
    if (typeof source !== "string" || !/^0x[0-9a-f]{64}$/i.test(source) ||
        (expected.mintSourceHash && expected.mintSourceHash !== source)) {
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
  if (authorized.bridgeRequiresP2MR && !authorized.frame &&
      (authorized.status === "freeze-burn-sys" || authorized.status === "submit-proofs")) {
    throw new TransferSigningIntentError("The bridge signing mode changed. Reload and reconnect.");
  }
  if (expected.frame && !sameFramePins(expected.frame, authorized.frame)) throw staleIntent();
  if (authorized.frame !== undefined) {
    assertFrameTransfer(authorized, authorized.frame);
    if (authorized.status === "submit-proofs" &&
        (!authorized.relaySourceHash || !/^[a-f0-9]{64}$/.test(authorized.relaySourceHash) ||
         (expected.relaySourceHash && expected.relaySourceHash !== authorized.relaySourceHash))) throw staleIntent();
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
