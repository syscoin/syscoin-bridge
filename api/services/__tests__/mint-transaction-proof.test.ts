import { expect, it } from "@jest/globals";
import { keccak256 } from "web3-utils";
import { assertMintTransactionHash } from "../mint-transaction-proof";

// Signed chain-57 transactions with the same transfer under each supported envelope.
it.each<[number, string]>([
  [0, "f8600105829c409411111111111111111111111111111111111111110a808196a0c0a5487f02ebb250c1f1cf7d52a2d972b3e55053db22ba82d954f49c62216722a050170552c8a1bfdc2df52d4ace7fb6c6e458d16c50a236104f130dc138dc62cf"],
  [1, "01f861390105829c409411111111111111111111111111111111111111110a80c001a0f8e22141beb2507ec9d3db07bc8918c6985a6aad810e7a2a395020fab0862d03a076185793c9b4214a3f2f068587bdf7a2aa8a045061ec7caa5b434dd1eafbfd96"],
  [2, "02f86239010105829c409411111111111111111111111111111111111111110a80c080a09f4cb7fa32f6071c098c40742ec6e1f4630c8350e3a98ba18486670ca3d46000a053e3e4b8834d10d70e3cb9f113df2bc82d227f2e2ad19bc54f9576b1e42dd6b1"],
])("checks the canonical transaction and Core body hash for type %i", (type, hex) => {
  const hash = keccak256("0x" + hex);
  const bodyHash = keccak256("0x" + (type ? hex.slice(2) : hex));
  const proof = {
    txparentnodes: Buffer.from("ff" + hex + "80", "hex"),
    txpos: type ? 2 : 1,
    ethtxid: Buffer.from(bodyHash.slice(2), "hex"),
  };
  expect(() => assertMintTransactionHash(proof, hash)).not.toThrow();
  expect(() => assertMintTransactionHash(proof, "0x" + "ff".repeat(32))).toThrow();
  expect(() => assertMintTransactionHash({ ...proof, ethtxid: Buffer.alloc(32) }, hash)).toThrow();
  expect(() => assertMintTransactionHash({ ...proof, txparentnodes: proof.txparentnodes.subarray(0, -3) }, hash)).toThrow();
});
