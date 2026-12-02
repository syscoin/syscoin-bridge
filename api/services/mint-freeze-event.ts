import { utils as syscoinUtils } from "syscoinjs-lib";
import { keccak256 } from "web3-utils";
import { TransferValidationError } from "./transfer-validation";

export type MintEventProof = { txpos: number; txparentnodes: Buffer; ethtxid: Buffer };
type FreezeEvent = { transactionHash: string; freezeLogIndex?: number; firstFreezeLogIndex?: number };

/** The mint carries the transaction body inside its MPT proof and a uint16 offset to the RLP list. */
export function assertMintFreezeEvent(proof: MintEventProof, receipt: FreezeEvent) {
  if (receipt.freezeLogIndex === undefined) return;
  const invalid = () => new TransferValidationError("SYSX mint does not prove the selected vault freeze event");
  const { txparentnodes: nodes, txpos: offset } = proof;
  if (!Buffer.isBuffer(nodes) || !Number.isInteger(offset) || offset < 0 || offset >= nodes.length || nodes[offset] < 0xc0 ||
      receipt.firstFreezeLogIndex === undefined) throw invalid();
  const prefix = nodes[offset];
  const sizeBytes = prefix <= 0xf7 ? 0 : prefix - 0xf7;
  if (sizeBytes > 6 || offset + 1 + sizeBytes > nodes.length) throw invalid();
  const size = sizeBytes ? nodes.readUIntBE(offset + 1, sizeBytes) : prefix - 0xc0;
  const end = offset + 1 + sizeBytes + size;
  if (end > nodes.length) throw invalid();
  const bodyHash = keccak256("0x" + nodes.subarray(offset, end).toString("hex"));
  const txHash = receipt.transactionHash.toLowerCase();
  if (bodyHash !== txHash &&
      (offset === 0 || nodes[offset - 1] > 0x7f || keccak256("0x" + nodes.subarray(offset - 1, end).toString("hex")) !== txHash)) throw invalid();
  const expected = syscoinUtils.mintReplayId(bodyHash, receipt.firstFreezeLogIndex, receipt.freezeLogIndex);
  if (expected !== "0x" + proof.ethtxid.toString("hex")) throw invalid();
}
