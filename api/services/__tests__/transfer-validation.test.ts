import { utils } from "syscoinjs-lib";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import {
  COMMON_STATUS,
  ETH_TO_SYS_TRANSFER_STATUS,
  ITransfer,
  SYS_TO_ETH_TRANSFER_STATUS,
} from "@contexts/Transfer/types";
import {
  assertNewTransfer,
  assertTransferIdentityUnchanged,
  assertValidTransferPayload,
  TransferValidationError,
} from "../transfer-validation";

const mainnetAddress = "sys1qqyqszqgpqyqszqgpqyqszqgpqyqszqgpvew0kr";
const testnetAddress = "tsys1qqyqszqgpqyqszqgpqyqszqgpqyqszqgpmtdx9f";
const transfer: ITransfer = {
  id: "e8d6267c-f818-41b3-9ee0-09b71179c438",
  type: "sys-to-nevm",
  status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS,
  amount: "1",
  logs: [],
  createdAt: 1,
  utxoAddress: mainnetAddress,
  nevmAddress: "0x28bD37C0926575f2568ea8f297c0745EF16174Ab",
  version: "v2",
  agreedToTerms: true,
};

describe("client transfer validation", () => {
  const originalTestnet = process.env.IS_TESTNET;
  beforeEach(() => {
    process.env.IS_TESTNET = "false";
  });
  afterEach(() => {
    if (originalTestnet === undefined) delete process.env.IS_TESTNET;
    else process.env.IS_TESTNET = originalTestnet;
  });

  it("accepts a mainnet SYS transfer", () => {
    expect(() => assertValidTransferPayload(transfer)).not.toThrow();
    expect(() => assertNewTransfer(transfer)).not.toThrow();
  });

  it("accepts a valid uppercase NEVM prefix and rejects malformed recipient bytes", () => {
    expect(() => assertValidTransferPayload({ ...transfer, nevmAddress: "0X" + "11".repeat(20) }))
      .not.toThrow();
    for (const nevmAddress of ["0x" + "00".repeat(20), "0X" + "00".repeat(20),
      "0X" + "11".repeat(19), "0X" + "11".repeat(20) + "a",
      "0X" + "11".repeat(19) + "zz", "11".repeat(20)]) {
      expect(() => assertValidTransferPayload({ ...transfer, nevmAddress }))
        .toThrow("Invalid NEVM address");
    }
  });

  it("validates UTXO addresses against the deployed network", () => {
    expect(() =>
      assertValidTransferPayload({ ...transfer, utxoAddress: testnetAddress })
    ).toThrow(TransferValidationError);
    process.env.IS_TESTNET = "true";
    expect(() =>
      assertValidTransferPayload({ ...transfer, utxoAddress: testnetAddress })
    ).not.toThrow();
    expect(() => assertValidTransferPayload(transfer)).toThrow(
      TransferValidationError
    );
  });

  it.each([
    null,
    [],
    "transfer",
    { ...transfer, id: { $ne: null } },
    { ...transfer, id: "" },
    { ...transfer, type: "unsupported" },
    { ...transfer, status: "unsupported" },
    { ...transfer, status: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX },
    { ...transfer, nevmAddress: "0xattackercreate2" },
    { ...transfer, utxoAddress: "sys1attackercreate2" },
    { ...transfer, utxoXpub: { $ne: null } },
    { ...transfer, utxoXpub: "../../../api/status" },
    { ...transfer, utxoXpub: "xpub-invalid" },
    { ...transfer, agreedToTerms: false },
    { ...transfer, useSysx: "false" },
    { ...transfer, utxoAssetType: "other" },
    { ...transfer, logs: {} },
  ])("rejects malformed payload %#", (payload) => {
    expect(() => assertValidTransferPayload(payload as ITransfer)).toThrow(
      TransferValidationError
    );
  });

  it.each(["0", "-1", "1e4", "0.000000001", "NaN", "01", 1, {}])(
    "rejects invalid amount %p",
    (amount) => {
      expect(() =>
        assertValidTransferPayload({ ...transfer, amount } as ITransfer)
      ).toThrow(TransferValidationError);
    }
  );

  it.each(["0.00000001", "168142.89899999", "1.00000000"])(
    "accepts exact valid decimal amount %s",
    (amount) => {
      expect(() => assertValidTransferPayload({ ...transfer, amount })).not.toThrow();
    }
  );

  it.each([
    { useSysx: true },
    { utxoAssetType: "sysx" as const },
    { useSysx: true, utxoAssetType: "sysx" as const },
  ])("allows SYSX transfers to start at burn-sysx (%p)", (selection) => {
    expect(() =>
      assertNewTransfer({
        ...transfer,
        ...selection,
        status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
      })
    ).not.toThrow();
    expect(() => assertNewTransfer({ ...transfer, ...selection })).toThrow(
      TransferValidationError
    );
  });

  it("preserves historical returns but requires a matching P2MR payment account to start a deposit", () => {
    const nevmTransfer: ITransfer = {
      ...transfer,
      type: "nevm-to-sys",
      status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
    };
    expect(() => assertValidTransferPayload(nevmTransfer)).not.toThrow();
    expect(() => assertNewTransfer(nevmTransfer)).toThrow(/native P2MR/);
    const paymentCommitment = "42".repeat(32);
    const payment = utils.paymentAddressFromCommitment(paymentCommitment, utils.syscoinNetworks.mainnet);
    const incoming = { ...nevmTransfer, utxoAddress: payment, utxoXpub: payment, paymentCommitment };
    expect(() => assertNewTransfer(incoming)).not.toThrow();
    expect(() => assertNewTransfer({ ...incoming, utxoXpub: mainnetAddress })).toThrow(/native P2MR/);
    expect(() => assertNewTransfer({ ...incoming, paymentCommitment: undefined })).toThrow(/commitment/);
  });

  const validLog = {
    status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS,
    date: 1,
    payload: { message: "Burn SYS", data: { tx: "a".repeat(64) } },
  };

  it.each([
    { ...validLog, "payload.toString.call": 1 },
    { ...validLog, extra: true },
    { ...validLog, payload: { ...validLog.payload, "data.toString.call": 1 } },
    { ...validLog, payload: { ...validLog.payload, extra: true } },
    ...["toString.call", "valueOf.call", "__proto__", "constructor", "prototype", "$__schema"].map(
      (key) => ({ ...validLog, payload: { ...validLog.payload,
        data: { error: [JSON.parse(`{"${key}":1}`)] } } })
    ),
  ])("rejects unsafe log keys %#", (log) => {
    expect(() => assertValidTransferPayload({ ...transfer, logs: [log] }))
      .toThrow(TransferValidationError);
  });

  it("preserves stored log IDs and nested receipt/error data", () => {
    expect(() => assertValidTransferPayload({ ...transfer, logs: [{
      ...validLog, _id: "1234567890abcdef12345678",
      payload: { ...validLog.payload, data: {
        receipt: { logs: [{ topics: ["topic"], data: "0x", removed: false }], to: null },
        error: { message: "Retry", code: -1, data: { reason: "pending" } },
      } },
    }] } as unknown as ITransfer)).not.toThrow();
  });

  it("rejects fabricated completed records and logs on creation", () => {
    expect(() =>
      assertNewTransfer({ ...transfer, status: COMMON_STATUS.COMPLETED })
    ).toThrow(TransferValidationError);
    expect(() => assertNewTransfer({ ...transfer, logs: [validLog] })).toThrow(
      TransferValidationError
    );
  });

  it("requires UUIDs on creation without invalidating existing legacy IDs", () => {
    const legacyTransfer = { ...transfer, id: "legacy-transfer-id" };
    expect(() => assertNewTransfer(legacyTransfer)).toThrow(TransferValidationError);
    expect(() => assertValidTransferPayload(legacyTransfer)).not.toThrow();
  });

  it("accepts existing transaction/error logs and retry states", () => {
    expect(() =>
      assertValidTransferPayload({
        ...transfer,
        status: COMMON_STATUS.ERROR,
        logs: [
          validLog,
          {
            status: COMMON_STATUS.ERROR,
            date: 2,
            payload: {
              message: "Please retry",
              data: { error: { message: "RPC temporarily unavailable" } },
              previousStatus: SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYS,
            },
          },
        ],
      })
    ).not.toThrow();
  });

  it.each([
    null,
    {},
    { ...validLog, date: "today" },
    { ...validLog, date: -1 },
    { ...validLog, status: "unsupported" },
    { ...validLog, payload: null },
    { ...validLog, payload: { data: {} } },
    { ...validLog, payload: { message: "Burn", data: null } },
    { ...validLog, payload: { message: "Burn", data: { tx: { $ne: null } } } },
    { ...validLog, payload: { message: "Burn", data: { hash: [] } } },
    { ...validLog, payload: { message: "Burn", data: { transactionHash: 1 } } },
    { ...validLog, payload: { message: "Burn", data: { tx: "../../../api/status" } } },
    { ...validLog, payload: { message: "Burn", data: { tx: "0x" + "a".repeat(64) } } },
    { ...validLog, payload: { message: "Burn", data: { txid: "%252fapi%252fstatus" } } },
    { ...validLog, payload: { message: "Burn", data: { hash: "a".repeat(64) } } },
    { ...validLog, payload: { message: "Burn", data: { transactionHash: "0x00" } } },
  ])("rejects malformed log %#", (log) => {
    expect(() =>
      assertValidTransferPayload({ ...transfer, logs: [log] } as ITransfer)
    ).toThrow(TransferValidationError);
  });

  it.each([
    { type: "nevm-to-sys" as const },
    { utxoAddress: testnetAddress },
    { utxoXpub: "a-different-account" },
    { nevmAddress: "0x1111111111111111111111111111111111111111" },
    { amount: "2" },
    { useSysx: true },
    { utxoAssetType: "sysx" as const },
  ])("prevents changing transfer identity (%p)", (change) => {
    expect(() =>
      assertTransferIdentityUnchanged({ ...transfer, ...change }, transfer)
    ).toThrow(TransferValidationError);
  });

  it("allows cosmetic address/amount changes and absent default asset flags", () => {
    expect(() =>
      assertTransferIdentityUnchanged(
        {
          ...transfer,
          nevmAddress: transfer.nevmAddress!.toLowerCase(),
          amount: "1.00000000",
          utxoXpub: "",
          useSysx: false,
          utxoAssetType: "sys",
          status: SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYS,
          logs: [validLog],
        },
        transfer
      )
    ).not.toThrow();
  });
});
