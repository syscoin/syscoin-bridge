import type { ITransfer } from "@contexts/Transfer/types";
import { keccak256, sha256, toUtf8Bytes } from "ethers";
import { FramePins } from "./frame-mode";
import { getTransferSourceAsset } from "./transfer-progress";
import { toSyscoinBaseUnits } from "./syscoin-amount";
import { isP2mrPaymentAddress, matchesPaymentCommitment } from "./utxo-account";
import { isValidNevmRecipient } from "./nevm-recipient";

export const frameAuthorizationTarget = "0x0000000000000000000000000000000000000004";
export const frameMessageHash = (message: string) => keccak256(toUtf8Bytes(message));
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
  toSyscoinBaseUnits(transfer.amount);
}

// The wallet, bridge client and API compare these same bytes. Only the digest is public on NEVM.
export function frameCreationMessage(transfer: ITransfer, pins: FramePins, origin: string, writeToken: string,
  nonce: string, expiresAt: number) {
  assertFrameTransfer(transfer, pins);
  if (!origin.startsWith("https://") || new URL(origin).origin !== origin ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(transfer.id)) {
    throw new Error("Use the registered HTTPS bridge origin and a new transfer ID.");
  }
  return [
    "Syscoin Bridge Frame transfer creation v1",
    `Origin: ${origin}`,
    `NEVM chain ID: ${pins.chainId}`,
    `Genesis: ${pins.genesisHash}`,
    `Vault: ${pins.vault}`,
    `Relay: ${pins.relay}`,
    `Transfer ID: ${transfer.id}`,
    `Direction: ${transfer.type}`,
    `Frame sender: ${transfer.nevmAddress!.toLowerCase()}`,
    `P2MR address: ${transfer.utxoAddress}`,
    `Payment commitment: ${transfer.paymentCommitment ?? "-"}`,
    `Amount in base units: ${toSyscoinBaseUnits(transfer.amount)}`,
    `Source asset: ${getTransferSourceAsset(transfer)}`,
    `Initial step: ${transfer.status}`,
    `Transfer credential commitment: ${sha256(toUtf8Bytes(writeToken)).slice(2)}`,
    `Nonce: ${nonce}`,
    `Expires: ${expiresAt}`,
  ].join("\n");
}
