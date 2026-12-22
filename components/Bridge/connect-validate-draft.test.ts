import { describe, expect, it, jest } from "@jest/globals";
import { utils } from "syscoinjs-lib";

import {
  clearConnectValidateDraft,
  getDraftUtxoSelection,
  getSelectedSourceAsset,
  hasVerifiedZeroSysx,
  readConnectValidateDraft,
  writeConnectValidateDraft,
} from "./connect-validate-draft";

const createStorage = () => {
  const values = new Map<string, string>();
  return {
    getItem: jest.fn((key: string) => values.get(key) ?? null),
    setItem: jest.fn((key: string, value: string) => values.set(key, value)),
    removeItem: jest.fn((key: string) => values.delete(key)),
  };
};

describe("transfer source asset", () => {
  it.each([undefined, "none", "sys", "sysx"])(
    "uses native SYS for NEVM spending with UTXO draft selection %s",
    (selection) => expect(getSelectedSourceAsset("nevm-to-sys", selection)).toBe("sys")
  );

  it.each([undefined, "none", "sys", "sysx"])(
    "requires a spendable asset for UTXO spending with selection %s",
    (selection) => expect(getSelectedSourceAsset("sys-to-nevm", selection)).toBe(
      selection === "none" ? undefined : selection
    )
  );
});

describe("connect and validate draft storage", () => {
  it("restores both wallet selections together", () => {
    const storage = createStorage();
    const draft = {
      amount: "0.1",
      nevmAddress: "0x6781dd2b72002f1fb37e7415479cbf5ffe828bfb",
      utxoAddress: "tsys1q56292azekef7fcnydp5v6mwrm5w7cacw9ahy70",
      utxoXpub: "upub-selected-account",
      utxoAssetType: "sys" as const,
    };

    writeConnectValidateDraft(storage, draft);

    expect(readConnectValidateDraft(storage)).toEqual(draft);
  });

  it("ignores malformed stored data", () => {
    const storage = createStorage();
    storage.setItem("syscoin-bridge-connect-draft-v1", "not-json");

    expect(readConnectValidateDraft(storage)).toEqual({});
  });

  it("clears the draft after leaving the new-transfer routes", () => {
    const storage = createStorage();
    writeConnectValidateDraft(storage, { nevmAddress: "0x123" });

    clearConnectValidateDraft(storage);

    expect(readConnectValidateDraft(storage)).toEqual({});
  });
});

describe("draft direction changes", () => {
  it.each(["mainnet", "testnet"] as const)("requires a matching %s commitment only for a P2MR recipient", network => {
    const paymentCommitment = "24".repeat(32);
    const address = utils.paymentAddressFromCommitment(paymentCommitment, utils.syscoinNetworks[network]);
    const outbound = { utxoAddress: address, utxoXpub: address };
    const incoming = { ...outbound, paymentCommitment };
    const fromSys = getDraftUtxoSelection("sys-to-nevm", incoming);
    expect(fromSys).toEqual(outbound);
    expect(getDraftUtxoSelection("nevm-to-sys", fromSys)).toEqual({});
    expect(getDraftUtxoSelection("nevm-to-sys", { ...incoming, paymentCommitment: "25".repeat(32) })).toEqual({});
    expect(getDraftUtxoSelection("nevm-to-sys", incoming)).toEqual(incoming);
    const otherPayer = { ...incoming, utxoXpub: "legacy-fee-account" };
    expect(getDraftUtxoSelection("nevm-to-sys", otherPayer)).toEqual(otherPayer);
  });

  it("keeps an ordinary UTXO address and fee account in either direction", () => {
    const legacy = { utxoAddress: "tsys1q56292azekef7fcnydp5v6mwrm5w7cacw9ahy70", utxoXpub: "upub-selected-account" };
    expect(getDraftUtxoSelection("nevm-to-sys", legacy)).toEqual(legacy);
    expect(getDraftUtxoSelection("sys-to-nevm", legacy)).toEqual(legacy);
  });
});

it("defaults to SYS only after a successful, empty SYSX inventory", () => {
  const ready = { isFetched: true, isError: false, data: "0" };
  expect(hasVerifiedZeroSysx(ready)).toBe(true);
  expect(hasVerifiedZeroSysx({ ...ready, isFetched: false })).toBe(false);
  for (const data of [undefined, "0", "1"]) {
    expect(hasVerifiedZeroSysx({ ...ready, isError: true, data })).toBe(false);
  }
  expect(hasVerifiedZeroSysx({ ...ready, data: undefined })).toBe(false);
  expect(hasVerifiedZeroSysx({ ...ready, data: "1" })).toBe(false);
});
