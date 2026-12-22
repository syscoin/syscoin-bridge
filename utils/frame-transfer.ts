import type { ITransfer } from "@contexts/Transfer/types";
import { TypedDataEncoder, ZeroHash, sha256, toUtf8Bytes } from "ethers";
import type { FramePins } from "./frame-mode";
import { getTransferSourceAsset } from "./transfer-progress";
import { toSyscoinBaseUnits } from "./syscoin-amount";
import { isP2mrPaymentAddress, matchesPaymentCommitment } from "./utxo-account";
import { isValidNevmRecipient } from "./nevm-recipient";

export const TRANSFER_CREATION_TTL_MS = 5 * 60 * 1000;
export const FRAME_SIGNATURE_BYTES = 32 + 48 + 5777;
const FRAME_ENVELOPE_BYTES = 6336;

const transferFields = [
  { name: "origin", type: "string" },
  { name: "genesisHash", type: "bytes32" },
  { name: "vault", type: "address" },
  { name: "relay", type: "address" },
  { name: "transferId", type: "string" },
  { name: "direction", type: "string" },
  { name: "sender", type: "address" },
  { name: "utxoAddress", type: "string" },
  { name: "paymentCommitment", type: "bytes32" },
  { name: "amountBaseUnits", type: "uint64" },
  { name: "sourceAsset", type: "string" },
  { name: "initialStep", type: "string" },
  { name: "credentialCommitment", type: "bytes32" },
  { name: "nonce", type: "bytes32" },
  { name: "expiresAtMs", type: "uint64" },
];

export function frameMessageHash(message: string) {
  const parsed = JSON.parse(message);
  return TypedDataEncoder.hash(parsed.domain, { BridgeTransfer: transferFields }, parsed.message);
}

export function isFrameSignature(value: unknown): value is string {
  // Pali's fixed stateless signature, or its canonical ERC-6492 first-use envelope.
  return typeof value === "string" &&
    (value.length === 2 + FRAME_SIGNATURE_BYTES * 2 || value.length === 2 + FRAME_ENVELOPE_BYTES * 2) &&
    /^0x[0-9a-fA-F]+$/.test(value);
}

export const frameTxHash = (hash: unknown): hash is string =>
  typeof hash === "string" && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(hash);

export function assertFrameTransfer(transfer: Pick<ITransfer, "type" | "utxoAddress" | "utxoXpub" |
    "paymentCommitment" | "nevmAddress" | "amount" | "utxoAssetType" | "useSysx">, pins: FramePins) {
  const incoming = transfer.type === "nevm-to-sys";
  if ((!incoming && transfer.type !== "sys-to-nevm") || !isValidNevmRecipient(transfer.nevmAddress) ||
      !isP2mrPaymentAddress(transfer.utxoAddress, pins.chainId === 5700) ||
      transfer.utxoAddress !== transfer.utxoXpub ||
      (incoming ? !matchesPaymentCommitment(transfer.utxoAddress, transfer.paymentCommitment)
        : transfer.paymentCommitment !== undefined) ||
      (incoming && (transfer.utxoAssetType === "sysx" || transfer.useSysx)) ||
      (transfer.utxoAssetType !== undefined && transfer.useSysx !== undefined &&
       (transfer.utxoAssetType === "sysx") !== transfer.useSysx)) {
    throw new Error("Use a verified NEVM Frame account and a matching P2MR payment account.");
  }
  // Pali accepts at most eighteen decimal digits in this uint64 field.
  if (toSyscoinBaseUnits(transfer.amount).length > 18) throw new Error("Amount exceeds the Frame transfer limit.");
}

// Rebuild the same EIP-712 data on the browser and server. Only the
// credential commitment leaves the browser in a signature request.
export function frameCreationMessage(transfer: ITransfer, pins: FramePins, origin: string, writeToken: string,
  nonce: string, expiresAt: number) {
  assertFrameTransfer(transfer, pins);
  if (!origin.startsWith("https://") || new URL(origin).origin !== origin ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(transfer.id)) {
    throw new Error("Use the registered HTTPS bridge origin and a new transfer ID.");
  }
  if (!/^[0-9a-f]{64}$/.test(nonce) || !Number.isSafeInteger(expiresAt)) throw new Error("Invalid challenge.");
  return JSON.stringify({
    domain: { name: "Syscoin Bridge", version: "1", chainId: pins.chainId },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
      ],
      BridgeTransfer: transferFields,
    },
    primaryType: "BridgeTransfer",
    message: {
      origin, genesisHash: pins.genesisHash, vault: pins.vault, relay: pins.relay,
      transferId: transfer.id, direction: transfer.type, sender: transfer.nevmAddress!.toLowerCase(),
      utxoAddress: transfer.utxoAddress,
      paymentCommitment: transfer.paymentCommitment ? "0x" + transfer.paymentCommitment : ZeroHash,
      amountBaseUnits: toSyscoinBaseUnits(transfer.amount), sourceAsset: getTransferSourceAsset(transfer),
      initialStep: transfer.status, credentialCommitment: sha256(toUtf8Bytes(writeToken)),
      nonce: "0x" + nonce, expiresAtMs: String(expiresAt),
    },
  });
}
