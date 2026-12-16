import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ETH_TO_SYS_TRANSFER_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { utils as syscoinUtils } from "syscoinjs-lib";

const mockGetToken = jest.fn<(id: string) => string | undefined>();
const mockSendTransaction = jest.fn<() => Promise<{ tx: string }>>();
const mockBuildBurn = jest.fn<() => Promise<{ psbt: string }>>();

jest.mock("utils/transfer-write-token", () => ({
  getTransferWriteToken: mockGetToken,
}));
jest.mock("@contexts/PaliWallet/usePaliWallet", () => ({
  usePaliWalletV2: () => ({ sendTransaction: mockSendTransaction }),
}));
jest.mock("@contexts/Transfer/functions/burnSysToSysx", () => ({
  __esModule: true,
  default: mockBuildBurn,
}));
jest.mock("@contexts/Transfer/functions/burnSysx", () => ({
  __esModule: true,
  default: mockBuildBurn,
}));
jest.mock("./context/Syscoin", () => ({ useSyscoin: () => "syscoin" }));
jest.mock("./hooks/useFeatureFlags", () => ({
  useFeatureFlags: () => ({ isEnabled: () => false }),
}));
jest.mock("utils/wallet-burn-intent", () => ({ assertWalletBurnIntent: jest.fn() }));
jest.mock("react-query", () => ({
  useMutation: (_key: unknown, options: unknown) => options,
}));

import { useBurnSys as burnSysHook } from "./hooks/useBurnSys";
import {
  clearPendingNativeConversion, confirmNoConversionSent, nativeConversionState, NativeConversionBroadcast,
  readPendingNativeConversion, recordNativeConversion, recoverNativeConversion, returnConversionId,
} from "./pending-native-conversion";
import { useBurnSysx as burnSysxHook } from "./hooks/useBurnSysx";
import {
  TransferSigningIntentError,
  verifyTransferSigningIntent,
} from "./transfer-signing-intent";

const publicTransfer: ITransfer = {
  id: "saved-transfer",
  type: "sys-to-nevm",
  version: "v2",
  status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
  amount: "0.50000000",
  nevmAddress: "0x111111111111111111111111111111111111ABCD",
  utxoAddress: "sys1qtrgef9gy95ree902dkltyt4vcku8sg8ank49zp",
  agreedToTerms: true,
  utxoAssetType: "sysx",
  logs: [],
  createdAt: 1,
};
const authorizedTransfer = {
  ...publicTransfer,
  amount: "0.5",
  nevmAddress: publicTransfer.nevmAddress!.toLowerCase(),
  utxoXpub: "saved-account",
};
const response = (value: unknown, status = 200) => ({
  ok: status === 200,
  status,
  json: async () => value,
} as Response);

const runBurn = () =>
  (burnSysxHook(publicTransfer) as unknown as {
    mutationFn: () => Promise<string>;
  }).mutationFn();

describe("transfer signing intent", () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock = jest.spyOn(global, "fetch");
    mockGetToken.mockReturnValue(undefined);
    mockBuildBurn.mockResolvedValue({ psbt: "prepared-burn" });
    mockSendTransaction.mockResolvedValue({ tx: "transaction-id" });
  });

  afterEach(() => { jest.restoreAllMocks(); });

  it.each([undefined, "saved-capability"])("uses the same-origin cookie and optional bearer (%s)", async (token) => {
    mockGetToken.mockReturnValue(token);
    fetchMock.mockResolvedValue(response(authorizedTransfer));

    await expect(verifyTransferSigningIntent(publicTransfer))
      .resolves.toEqual(authorizedTransfer);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/transfer/saved-transfer/signing-intent",
      {
        cache: "no-store",
        credentials: "same-origin",
        redirect: "error",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }
    );
  });

  it.each([
    { id: "another-transfer" },
    { type: "nevm-to-sys" },
    { amount: "0.50000001" },
    { nevmAddress: "0x2222222222222222222222222222222222222222" },
    { utxoAddress: "different-source" },
    { utxoAssetType: "sys" },
    { status: "confirm-burn-sysx" },
  ])("blocks wallet preparation when the saved intent differs (%j)", async (change) => {
    fetchMock.mockResolvedValue(response({ ...authorizedTransfer, ...change }));

    await expect(runBurn()).rejects.toBeInstanceOf(TransferSigningIntentError);
    expect(mockBuildBurn).not.toHaveBeenCalled();
    expect(mockSendTransaction).not.toHaveBeenCalled();
  });

  it("blocks wallet actions when the current browser has no valid capability", async () => {
    fetchMock.mockResolvedValue(response({}, 401));

    await expect(runBurn()).rejects.toMatchObject({ name: "TransferAccessError", transferId: publicTransfer.id });
    expect(mockBuildBurn).not.toHaveBeenCalled();
    expect(mockSendTransaction).not.toHaveBeenCalled();
  });

  it("checks payment account agreement before asking Pali to sign a redacted transfer", async () => {
    const payment = syscoinUtils.bitcoinjs.address.toBech32(Buffer.alloc(32, 1), 2, "sys");
    fetchMock.mockResolvedValue(response({ ...authorizedTransfer, utxoXpub: payment }));
    await expect(runBurn()).rejects.toBeInstanceOf(TransferSigningIntentError);
    expect(mockBuildBurn).not.toHaveBeenCalled();
    expect(mockSendTransaction).not.toHaveBeenCalled();
    const matching = { ...authorizedTransfer, utxoAddress: payment, utxoXpub: payment };
    fetchMock.mockResolvedValue(response(matching));
    await expect(verifyTransferSigningIntent({ ...publicTransfer, utxoAddress: payment })).resolves.toEqual(matching);
  });

  it("rechecks the saved account and stage after receiving the prepared transaction", async () => {
    fetchMock.mockResolvedValueOnce(response(authorizedTransfer));
    fetchMock.mockResolvedValueOnce(response({ sponsored: false, userFundingAuthorized: true, psbt: { psbt: "prepared-burn", assets: "[]" } }));
    fetchMock.mockResolvedValueOnce(response({
      ...authorizedTransfer,
      utxoXpub: "different-account",
    }));

    await expect(runBurn()).rejects.toThrow("Transfer details changed");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mockBuildBurn).not.toHaveBeenCalled();
    expect(mockSendTransaction).not.toHaveBeenCalled();
  });

  it("retains a native conversion after the wallet broadcasts even without browser storage or a mounted callback", async () => {
    const nativeTransfer = {
      ...publicTransfer,
      id: "native-broadcast-recovery",
      status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS,
      utxoAssetType: "sys" as const,
    };
    fetchMock.mockResolvedValue(response({
      ...nativeTransfer,
      utxoXpub: authorizedTransfer.utxoXpub,
    }));
    const hash = "a".repeat(64);
    mockSendTransaction.mockResolvedValue({ tx: hash });
    const runNativeBurn = () => (burnSysHook(nativeTransfer) as unknown as {
      mutationFn: () => Promise<NativeConversionBroadcast>;
    }).mutationFn();

    const first = runNativeBurn();
    await expect(runNativeBurn()).rejects.toThrow("already awaiting confirmation");
    const broadcast = await first;
    expect(broadcast.tx).toBe(hash);
    expect(readPendingNativeConversion(nativeTransfer.id)).toEqual(broadcast);
    expect(readPendingNativeConversion(publicTransfer.id)).toBeNull();
    await expect(runNativeBurn()).resolves.toEqual(broadcast);
    expect(mockSendTransaction).toHaveBeenCalledTimes(1);
  });

  it("checks for a conversion recorded during preparation before opening Pali", async () => {
    const nativeTransfer = {
      ...publicTransfer,
      id: "native-broadcast-during-preparation",
      status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS,
      utxoAssetType: "sys" as const,
    };
    const nativeIntent = { ...nativeTransfer, utxoXpub: authorizedTransfer.utxoXpub };
    const hash = "b".repeat(64);
    fetchMock.mockResolvedValueOnce(response(nativeIntent));
    fetchMock.mockImplementationOnce(async () => {
      recordNativeConversion(nativeTransfer.id, hash);
      return response(nativeIntent);
    });
    const run = (burnSysHook(nativeTransfer) as unknown as {
      mutationFn: () => Promise<NativeConversionBroadcast>;
    }).mutationFn;

    await expect(run()).resolves.toMatchObject({ tx: hash });
    expect(mockBuildBurn).toHaveBeenCalledTimes(1);
    expect(mockSendTransaction).not.toHaveBeenCalled();
  });

  it("recovers an acknowledged return burn only for the original verified intent", async () => {
    const transfer: ITransfer = { ...publicTransfer, id: "return-burn", type: "nevm-to-sys",
      status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX, utxoAssetType: "sys" };
    const run = () => (burnSysxHook(transfer) as unknown as { mutationFn(): Promise<string> }).mutationFn();
    const tx = "c".repeat(64);
    fetchMock.mockResolvedValue(response({ ...transfer, utxoXpub: "account" }));
    mockSendTransaction.mockResolvedValue({ tx });
    const first = run();
    await expect(run()).rejects.toThrow("already in progress");
    await expect(first).resolves.toBe(tx);
    clearPendingNativeConversion(returnConversionId(transfer.id, "mint-sysx"), tx);
    clearPendingNativeConversion(returnConversionId(transfer.id, "burn-sysx"), "d".repeat(64));
    await expect(run()).resolves.toBe(tx);
    fetchMock.mockResolvedValueOnce(response({}, 401));
    await expect(run()).rejects.toMatchObject({ name: "TransferAccessError" });
    transfer.amount = "1";
    await expect(run()).rejects.toThrow("Transfer details changed");
    expect(mockBuildBurn).toHaveBeenCalledTimes(1);
    expect(mockSendTransaction).toHaveBeenCalledTimes(1);
  });

  it.each(["sys-to-nevm", "nevm-to-sys"] as const)(
    "blocks blind %s retries after a lost broadcast response and only saves a checked ID", async type => {
      const outbound = type === "sys-to-nevm";
      const transfer: ITransfer = { ...publicTransfer, id: `lost-${type}`, type, utxoAssetType: "sys",
        status: outbound ? SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS : ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX };
      const id = outbound ? transfer.id : returnConversionId(transfer.id, "burn-sysx");
      const run = () => ((outbound ? burnSysHook : burnSysxHook)(transfer) as unknown as {
        mutationFn(): Promise<unknown>;
      }).mutationFn();
      const save = jest.fn();
      const hash = "cd".repeat(32);
      fetchMock.mockResolvedValue(response({ ...transfer, utxoXpub: "account" }));
      mockSendTransaction.mockImplementationOnce(async () => {
        expect(nativeConversionState(id)).toBe("busy");
        recoverNativeConversion(id, hash, save);
        confirmNoConversionSent(id);
        throw new Error("The Pali mobile connection changed.");
      });
      await expect(run()).rejects.toThrow("connection changed");
      expect(nativeConversionState(id)).toBe("review");
      expect(nativeConversionState(returnConversionId(transfer.id, "mint-sysx"))).toBe("ready");
      expect(nativeConversionState(id + "-other")).toBe("ready");
      await expect(run()).rejects.toThrow("Check Pali");
      for (const invalid of ["", "0x" + hash, hash.slice(1), hash.slice(1) + "x"]) {
        recoverNativeConversion(id, invalid, save);
      }
      expect(save).not.toHaveBeenCalled();
      recoverNativeConversion(id, "  " + hash.toUpperCase() + " ", save);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledWith(hash);
      expect(readPendingNativeConversion(id)).toBeNull();
      expect(nativeConversionState(id)).toBe("review");
      expect(mockSendTransaction).toHaveBeenCalledTimes(1);
      expect(mockBuildBurn).toHaveBeenCalledTimes(1);
      clearPendingNativeConversion(id, hash);
      expect(nativeConversionState(id)).toBe("ready");
    }
  );

  it("leaves preflight failures retryable and requires a separate click after checking Pali", async () => {
    const transfer: ITransfer = { ...publicTransfer, id: "checked-unsent", utxoAssetType: "sys",
      status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS };
    const run = () => (burnSysHook(transfer) as unknown as {
      mutationFn(): Promise<NativeConversionBroadcast>;
    }).mutationFn();
    fetchMock.mockResolvedValue(response({ ...transfer, utxoXpub: "account" }));
    mockBuildBurn.mockRejectedValueOnce(new Error("Insufficient SYS"));
    await expect(run()).rejects.toThrow("Insufficient SYS");
    expect(nativeConversionState(transfer.id)).toBe("ready");
    mockSendTransaction.mockResolvedValueOnce({ tx: "missing" });
    await expect(run()).rejects.toThrow("Invalid SYS");
    expect(nativeConversionState(transfer.id)).toBe("review");
    confirmNoConversionSent(transfer.id);
    expect(nativeConversionState(transfer.id)).toBe("ready");
    expect(mockSendTransaction).toHaveBeenCalledTimes(1);
    const tx = "ee".repeat(32);
    mockSendTransaction.mockResolvedValueOnce({ tx });
    expect((await run()).tx).toBe(tx);
    confirmNoConversionSent(transfer.id);
    const save = jest.fn();
    recoverNativeConversion(transfer.id, "ff".repeat(32), save);
    expect(save).not.toHaveBeenCalled();
    expect((await run()).tx).toBe(tx);
    expect(mockSendTransaction).toHaveBeenCalledTimes(2);
    clearPendingNativeConversion(transfer.id, tx);
  });

  it("opens the prepared outbound burn with the authorized private account", async () => {
    const psbt = { psbt: "prepared-burn", assets: "[]" };
    fetchMock.mockResolvedValueOnce(response(authorizedTransfer))
      .mockResolvedValueOnce(response({ sponsored: false, userFundingAuthorized: true, psbt }))
      .mockResolvedValueOnce(response(authorizedTransfer));

    await expect(runBurn()).resolves.toBe("transaction-id");
    expect(mockBuildBurn).not.toHaveBeenCalled();
    expect(mockSendTransaction).toHaveBeenCalledWith(psbt, authorizedTransfer.utxoXpub);
  });
});
