import { frameDeploymentConfigured } from "utils/frame-mode";
import { utils } from "syscoinjs-lib";
import { keccak256 } from "web3-utils";
import { TransferValidationError } from "./transfer-validation";

export type MintTransactionProof = { txpos: number; txparentnodes: Buffer; ethtxid: Buffer };

/** The mint carries the transaction body inside its MPT proof and a uint16 offset to the RLP list. */
export function assertMintTransactionHash(proof: MintTransactionProof, transactionHash: string) {
  const invalid = () => new TransferValidationError("SYSX mint does not prove this deposit transaction");
  const { txparentnodes: nodes, txpos: offset } = proof;
  if (!Buffer.isBuffer(nodes) || !Number.isInteger(offset) || offset < 0 || offset >= nodes.length || nodes[offset] < 0xc0) throw invalid();
  const prefix = nodes[offset];
  const sizeBytes = prefix <= 0xf7 ? 0 : prefix - 0xf7;
  if (sizeBytes > 6 || offset + 1 + sizeBytes > nodes.length) throw invalid();
  const size = sizeBytes ? nodes.readUIntBE(offset + 1, sizeBytes) : prefix - 0xc0;
  const end = offset + 1 + sizeBytes + size;
  if (end > nodes.length) throw invalid();
  if (frameDeploymentConfigured()) {
    // The Frame ID commits to the proof witnesses separately. Neither the RLP body
    // nor the typed wire bytes have a conventional Ethereum transaction hash.
    if (!offset || nodes[offset - 1] !== 6 || !Buffer.isBuffer(proof.ethtxid)) throw invalid();
    try {
      const decoded = utils.decodeFrameTransaction("0x" + nodes.subarray(offset - 1, end).toString("hex"));
      if (decoded.hash === transactionHash.toLowerCase() &&
          decoded.hash === "0x" + proof.ethtxid.toString("hex")) return;
    } catch { /* Reject malformed or unsupported Frame bytes. */ }
    throw invalid();
  }
  const bodyHash = keccak256("0x" + nodes.subarray(offset, end).toString("hex"));
  const txHash = transactionHash.toLowerCase();
  if (bodyHash !== txHash &&
      (offset === 0 || nodes[offset - 1] > 0x7f || keccak256("0x" + nodes.subarray(offset - 1, end).toString("hex")) !== txHash)) throw invalid();
  if (!Buffer.isBuffer(proof.ethtxid) || bodyHash !== "0x" + proof.ethtxid.toString("hex")) throw invalid();
}
