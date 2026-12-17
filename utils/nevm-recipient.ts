import { Buffer } from "buffer";
import { isAddress } from "web3-utils";

export function nevmRecipientBytes(address: unknown): Buffer {
  if (typeof address !== "string" ||
      !/^0[xX][0-9a-fA-F]{40}$/.test(address) ||
      !isAddress(address)) {
    throw new Error("Invalid NEVM address");
  }
  const bytes = Buffer.from(address.slice(2), "hex");
  if (bytes.length !== 20 || bytes.every(byte => byte === 0)) {
    throw new Error("Invalid NEVM address");
  }
  return bytes;
}

export function isValidNevmRecipient(address: unknown): boolean {
  try {
    nevmRecipientBytes(address);
    return true;
  } catch {
    return false;
  }
}
