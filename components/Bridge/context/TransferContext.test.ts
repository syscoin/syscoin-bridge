import * as frameSDK from "utils/frame-sdk";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readFileSync } from "fs";
import { join } from "path";
import React from "react";
import { QueryClient, isCancelledError } from "react-query";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { clearPendingNativeConversion, confirmNoConversionSent, recordNativeConversion, recoverNativeConversion, sysxSubmissionId } from "../pending-native-conversion";
import { id } from "ethers";
import { utils } from "syscoinjs-lib";
import { ETH_TO_SYS_TRANSFER_STATUS, type ITransfer } from "@contexts/Transfer/types";
import { issueTransferCreationAuthorization } from "utils/api/transfer-creation-authorization";
import { requestTransferCreationAuthorization } from "../transfer-creation-authorization";
import type { FrameWallet } from "../frame-wallet";

jest.mock("utils/api/verify-nevm-contract-signature", () => ({
  __esModule: true, default: () => { throw Error("Unexpected legacy signature check"); },
}));

let frameNetwork: { expectedChainId: string; frameWallet?: FrameWallet } = { expectedChainId: "0x39" };
let frameConfig: object = {};
const mockClearPending = jest.fn();
const mockSave = jest.fn<(transfer: { logs: unknown[] }, options: { onSettled: () => void }) => void>();
const mockSetRetrying = jest.fn<any>();
const mockRefetch = jest.fn<any>();
const mockGetWriteToken = jest.fn<(id: string) => string | undefined>();
const mockCreateWriteToken = jest.fn<(id: string) => string>();
const mockAuthorizeCreation = jest.fn<typeof requestTransferCreationAuthorization>();
const mockSetQueryData = jest.fn<any>((_key: unknown, transfer: unknown) => {
  cachedTransfer = transfer;
});
let retrying = false;
let mutation: Record<string, unknown>;
let mutationOptions: any;
let loadTransfer: () => Promise<unknown>;
let transferReadError: unknown;
let refetchInterval: (detail?: unknown) => number | false;
let saveTransfer: (transfer: unknown) => Promise<unknown>;
let cachedTransfer: unknown;
const creationCache = { current: undefined as unknown };
const trackedBurn = { current: null as unknown };
const payoutWatch = { current: { query: undefined as object | undefined, ids: new Set<string>() } };
let detailQuery: { state: { error?: unknown } };
let detailClient: QueryClient | undefined;
const persisted = { id: "transfer-1", status: "finalizing", logs: [] };
const pending = { ...persisted, status: "completed", logs: [{ transactionHash: "confirmed" }] };
const newTransfer = { ...persisted, status: "initialize" };
const createdTransfer = {
  ...persisted,
  status: "burn-sys",
  utxoAddress: "syscoin-address",
  nevmAddress: "nevm-address",
  amount: "0.5",
};
const creationAuthorization = { challenge: "challenge", signedMessage: "signature" };
const intermediateStatuses = [
  "confirm-burn-sys",
  "burn-sysx",
  "confirm-burn-sysx",
  "generate-proofs",
  "submit-proofs",
  "confirm-freeze-burn-sys",
  "mint-sysx",
  "confirm-mint-sysx",
  "finalizing",
];

// Project Jest preserves JSX for Next. Compile only this component for the
// server-rendered harness without changing the application/test configuration.
const source = readFileSync(join(__dirname, "TransferContext.tsx"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const componentExports: Record<string, any> = {};
const testRequire = (name: string): unknown => {
  if (name === "@contexts/useConstants") return { useConstants: () => ({ constants: frameConfig }) };
  if (name === "react") return {
    ...React, useState: () => [retrying, mockSetRetrying],
    useRef: (initial: unknown) => initial === null ? trackedBurn : initial ? payoutWatch : creationCache,
    useEffect: (effect: () => void) => effect(),
    useSyncExternalStore: (_: unknown, snapshot: () => unknown) => snapshot(),
  };
  if (name === "../pending-native-conversion") return {
    ...jest.requireActual<typeof import("../pending-native-conversion")>(name), clearPendingNativeConversion: mockClearPending,
  };
  if (name === "@contexts/ConnectedWallet/NEVMProvider") return {
    useNEVM: () => frameNetwork,
  };
  if (name === "@contexts/PaliWallet/usePaliWallet") return {
    usePaliWalletV2: () => ({ version: "v1" }),
  };
  if (name === "../transfer-creation-authorization") return {
    requestTransferCreationAuthorization: mockAuthorizeCreation,
  };
  if (name === "react-query") return {
    useQuery: (_key: unknown, options: { queryFn: typeof loadTransfer; refetchInterval: (detail: unknown, query: typeof detailQuery) => number | false }) => {
      loadTransfer = options.queryFn;
      refetchInterval = (detail) => options.refetchInterval(detail, detailQuery);
      return { data: cachedTransfer, error: transferReadError, refetch: mockRefetch };
    },
    useQueryClient: () => detailClient ?? {
      setQueryData: mockSetQueryData, getQueryData: () => cachedTransfer, cancelQueries: jest.fn(),
    },
    useMutation: (_key: unknown, mutationFn: typeof saveTransfer, options: unknown) => {
      saveTransfer = mutationFn;
      mutationOptions = options;
      return { mutate: mockSave, ...mutation };
    },
  };
  if (name === "@mui/material") return {
    Alert: ({ children, action }: any) => React.createElement("section", { role: "alert" }, children, action),
    Button: ({ children, disabled }: any) => React.createElement("button", { disabled }, children),
  };
  if (name === "utils/transfer-write-token") return {
    getTransferWriteToken: mockGetWriteToken,
    getOrCreateTransferWriteToken: mockCreateWriteToken,
  };
  return require(name);
};
new Function("require", "exports", compiled)(testRequire, componentExports);

const renderProvider = (initialTransfer = persisted) => componentExports.TransferContextProvider({
  transfer: initialTransfer,
  children: React.createElement("div", null, "Transaction step"),
}) as React.ReactElement<any>;

describe("transfer save recovery", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    retrying = false;
    transferReadError = undefined;
    creationCache.current = undefined;
    trackedBurn.current = null;
    payoutWatch.current = { query: undefined, ids: new Set() };
    detailQuery = { state: {} };
    cachedTransfer = persisted;
    mockGetWriteToken.mockReset();
    mockCreateWriteToken.mockReturnValue("new-capability");
    mockAuthorizeCreation.mockResolvedValue(creationAuthorization);
    mockRefetch.mockResolvedValue({ data: persisted, isError: false });
    mutation = { isLoading: false, isError: false, variables: undefined };
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it("keeps a cold detail visible through loading, outage, retry, and recovery", async () => {
    const stub = { id: persisted.id } as typeof persisted;
    cachedTransfer = stub;
    expect(renderToStaticMarkup(renderProvider(stub))).toContain("Loading transfer");
    const fetchDetail = jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json(createdTransfer))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({}, { status: 404 }));
    transferReadError = await loadTransfer().catch(error => error);
    expect(transferReadError).toMatchObject({ status: 503 });
    mockRefetch.mockImplementationOnce(() => loadTransfer());
    const alert = renderProvider(stub);
    const failed = renderToStaticMarkup(alert);
    expect(failed).toContain("Retry loading");
    expect(failed).not.toContain("Transaction step");
    alert.props.action.props.onClick();
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(mockSave).not.toHaveBeenCalled();
    cachedTransfer = await mockRefetch.mock.results[0].value;
    expect(cachedTransfer).toEqual(createdTransfer);
    transferReadError = undefined;
    expect(renderToStaticMarkup(renderProvider(stub))).toContain("Transaction step");
    transferReadError = await loadTransfer().catch(error => error);
    expect(renderToStaticMarkup(renderProvider(stub))).toContain("Transaction step");
    transferReadError = await loadTransfer().catch(error => error);
    expect(renderToStaticMarkup(renderProvider(stub))).toContain("This transfer is unavailable");
    expect(fetchDetail).toHaveBeenCalledTimes(4);
  });

  it("resumes from a private capability without requiring an xpub in the detail response", async () => {
    mockGetWriteToken.mockReturnValue("original-capability");
    const savedTransfer = {
      ...persisted,
      utxoAddress: "syscoin-address",
      nevmAddress: "nevm-address",
      amount: "0.5",
    };
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify(savedTransfer))
    );
    renderProvider();

    await expect(loadTransfer()).resolves.toEqual(savedTransfer);
    expect(fetchMock).toHaveBeenCalledWith(`/api/transfer/${persisted.id}`, {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      headers: { Authorization: "Bearer original-capability" },
    });
  });

  it.each([undefined, persisted])("hides transfer actions if the detail read returns 404, including a cached private record", async (cache) => {
    const stub = { id: persisted.id } as typeof persisted;
    cachedTransfer = cache ?? stub;
    jest.spyOn(global, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
    renderProvider(stub);

    await loadTransfer().catch((error) => { transferReadError = error; });
    const html = renderToStaticMarkup(renderProvider(stub));
    expect(html).toContain("This transfer is unavailable");
    expect(html).not.toContain("Transaction step");
  });

  it("submits new creation with the same capability that obtained the wallet challenge", async () => {
    cachedTransfer = newTransfer;
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify(createdTransfer))
    );
    renderProvider(newTransfer);

    await expect(saveTransfer(createdTransfer)).resolves.toEqual(createdTransfer);
    expect(mockCreateWriteToken).toHaveBeenCalledWith(createdTransfer.id);
    expect(mockAuthorizeCreation).toHaveBeenCalledWith(expect.objectContaining({
      transfer: createdTransfer,
      writeToken: "new-capability",
      url: `/api/transfer/${createdTransfer.id}`,
    }));
    expect(fetchMock).toHaveBeenCalledWith(`/api/transfer/${createdTransfer.id}`, expect.objectContaining({
      method: "PATCH",
      headers: { Authorization: "Bearer new-capability", "Content-Type": "application/json" },
      body: JSON.stringify({ ...createdTransfer, creationAuthorization }),
    }));
  });

  describe.each([57, 5700])("paid Frame creation on %i", chain => {
    const env = { ...process.env };
    const win = Object.getOwnPropertyDescriptor(global, "window");
    const origin = "https://bridge.example";
    const chainId = "0x" + chain.toString(16);
    const genesisHash = chain === 57
      ? "0x2112327cad6deec6ada8bd7e5d33d263b57742a8495f3b641faa326b55b1c666"
      : "0x5fb22cd4425cea75d2ddaf5fbafb247bb682f407575c599d954b811214c3617c";
    const vault = "0x" + "22".repeat(20), relay = "0x" + "33".repeat(20);
    const token = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
    const paymentCommitment = "42".repeat(32);
    const network = chain === 57 ? utils.syscoinNetworks.mainnet : utils.syscoinNetworks.testnet;
    const utxoAddress = utils.paymentAddressFromCommitment(paymentCommitment, network);
    const transfer: ITransfer = {
      ...createdTransfer, createdAt: 1, id: "e8d6267c-f818-41b3-9ee0-09b71179c438", type: "nevm-to-sys",
      status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS, version: "v2", agreedToTerms: true,
      nevmAddress: "0x" + "11".repeat(20), paymentCommitment, utxoAddress, utxoXpub: utxoAddress,
    };
    const draft = { ...newTransfer, id: transfer.id };
    const request = jest.fn<FrameWallet["request"]>();
    const paid = () => request.mock.calls.filter(([arg]) => arg.method === "pali_sendFrameTransaction");
    const hashes = ["0x" + "ac".repeat(32), "0x" + "be".repeat(32)];
    let patches: RequestInit[];
    let issued: ReturnType<typeof issueTransferCreationAuthorization>[];
    const patch = jest.fn<(payload: ITransfer) => Promise<Response>>();
    beforeEach(() => {
      Object.assign(process.env, {
        IS_TESTNET: String(chain === 5700), CHAIN_ID: chainId,
        NEVM_RPC_URL: "https://rpc.invalid", NEVM_FRAME_GENESIS_HASH: genesisHash,
        SECRET_COOKIE_PASSWORD: "a".repeat(32), ERC20_MANAGER_CONTRACT_ADDRESS: vault, RELAY_CONTRACT_ADDRESS: relay,
      });
      Object.defineProperty(global, "window", { value: { location: { origin } }, configurable: true });
      frameNetwork = { expectedChainId: chainId, frameWallet: { request } };
      frameConfig = { frameDepositsOnly: true, chain_id: chainId, frameGenesisHash: genesisHash,
        contracts: { relayContract: { address: relay }, ecr20ManagerContract: { address: vault } } };
      mockGetWriteToken.mockReturnValue(token);
      jest.spyOn(frameSDK, "hasFrameProofSupport").mockReturnValue(true);
      mockAuthorizeCreation.mockImplementation(requestTransferCreationAuthorization);
      request.mockReset().mockImplementation(async ({ method }) => {
        if (method === "eth_chainId") return chainId;
        if (method !== "pali_sendFrameTransaction") throw Error("Unexpected wallet method");
        return hashes[paid().length - 1];
      });
      cachedTransfer = draft;
      issued = [];
      patches = [];
      patch.mockReset().mockImplementation(async payload => Response.json(payload));
      jest.spyOn(global, "fetch").mockImplementation(async (url, init) => {
        const target = "/api/transfer/" + transfer.id;
        if (url === target + "/creation-intent" && init?.method === "POST") {
          expect(new Headers(init.headers).get("x-syscoin-frame-proof")).toBe("native-p2mr-v1");
          const bearer = new Headers(init.headers).get("Authorization")!.slice(7);
          const intent = issueTransferCreationAuthorization(JSON.parse(String(init.body)), origin, bearer);
          issued.push(intent);
          return Response.json(intent);
        }
        if (url !== target || init?.method !== "PATCH") throw Error("Unexpected transport");
        patches.push(init);
        const { creationAuthorization: _proof, ...payload } = JSON.parse(String(init.body));
        return patch(payload);
      });
      renderProvider(draft);
    });
    afterEach(() => {
      process.env = { ...env };
      if (win) Object.defineProperty(global, "window", win);
      else Reflect.deleteProperty(global, "window");
      frameConfig = {};
      frameNetwork = { expectedChainId: "0x39" };
      expect(request.mock.calls.every(([arg]) => ["eth_chainId", "pali_sendFrameTransaction"].includes(arg.method))).toBe(true);
    });

    it("requires an explicit fresh review after refusal, without submitting the declined challenge", async () => {
      request.mockResolvedValueOnce(chainId).mockRejectedValueOnce(Object.assign(Error("Cancelled"), { code: 4001 }));
      await expect(saveTransfer(transfer)).rejects.toThrow("Cancelled");
      expect(patches).toHaveLength(0);
      expect(paid()).toHaveLength(1);
      await expect(saveTransfer(transfer)).resolves.toEqual(transfer);
      expect(issued).toHaveLength(2);
      expect(issued[1].challenge).not.toBe(issued[0].challenge);
      expect(paid()[1][0].params).toEqual([{ chainId, genesisHash, from: transfer.nevmAddress, action: "authorize",
        to: "0x0000000000000000000000000000000000000004", value: "0x0",
        data: id(issued[1].message), message: issued[1].message }]);
      expect(JSON.parse(String(patches[0].body)).creationAuthorization).toEqual({
        challenge: issued[1].challenge, frameTransactionHash: hashes[1],
      });
    });

    it("keeps the same paid proof after the 425 limit, lost PATCH response and explicit retries", async () => {
      jest.useFakeTimers();
      for (let i = 0; i < 13; ++i) patch.mockResolvedValueOnce(Response.json({ message: "Pending" }, { status: 425 }));
      patch.mockRejectedValueOnce(new TypeError("Response lost"));
      const pending = expect(saveTransfer(transfer)).rejects.toThrow("Pending");
      await jest.advanceTimersByTimeAsync(179999);
      expect(patches).toHaveLength(12);
      await jest.advanceTimersByTimeAsync(1);
      await pending;
      expect(patches).toHaveLength(13);
      await expect(saveTransfer({ ...transfer })).rejects.toThrow("Response lost");
      await expect(saveTransfer(transfer)).resolves.toEqual(transfer);
      expect(patches).toHaveLength(15);
      for (const retry of patches) expect(retry).toEqual(patches[0]);
      expect(issued).toHaveLength(1);
      expect(paid()).toHaveLength(1);
      expect(JSON.parse(String(patches[0].body)).creationAuthorization).toEqual({
        challenge: issued[0].challenge, frameTransactionHash: hashes[0],
      });
    });

    it("stops before authorization if the wallet switched networks", async () => {
      request.mockResolvedValueOnce(chain === 57 ? "0x1644" : "0x39");
      await expect(saveTransfer(transfer)).rejects.toThrow("Switch to the selected NEVM network");
      expect(paid()).toHaveLength(0);
      expect(patches).toHaveLength(0);
    });

    it("keeps a newer paid proof if a stale PATCH returns 401", async () => {
      let release!: (response: Response) => void;
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      patch.mockImplementationOnce(() => new Promise<Response>(resolve => {
        release = resolve;
        entered();
      })).mockRejectedValueOnce(new TypeError("Response lost"));
      const stale = expect(saveTransfer(transfer)).rejects.toThrow("Expired");
      await started;
      const edited = { ...transfer, amount: "0.6" };
      await expect(saveTransfer(edited)).rejects.toThrow("Response lost");
      release(Response.json({ message: "Expired" }, { status: 401 }));
      await stale;
      await expect(saveTransfer(edited)).resolves.toEqual(edited);
      expect(paid()).toHaveLength(2);
      expect(patches).toHaveLength(3);
      expect(patches[1]).toEqual(patches[2]);
    });

    it.each(["amount", "sender", "credential", "401"])("requires a new review on explicit retry (%s)", async change => {
      patch.mockResolvedValueOnce(Response.json({ message: "Stopped" }, { status: change === "401" ? 401 : 503 }));
      await expect(saveTransfer(transfer)).rejects.toThrow("Stopped");
      expect(paid()).toHaveLength(1);
      if (change === "credential") mockGetWriteToken.mockReturnValue("c169810e-04fd-48e1-b81c-c41032eb5d00");
      const next = change === "amount" ? { ...transfer, amount: "0.6" }
        : change === "sender" ? { ...transfer, nevmAddress: "0x" + "44".repeat(20) } : transfer;
      await expect(saveTransfer(next)).resolves.toEqual(next);
      expect(paid()).toHaveLength(2);
      expect(issued).toHaveLength(2);
      expect(issued[1].challenge).not.toBe(issued[0].challenge);
      expect(patches).toHaveLength(2);
      expect(JSON.parse(String(patches[1].body))).toEqual({
        ...next, creationAuthorization: { challenge: issued[1].challenge, frameTransactionHash: hashes[1] },
      });
    });
  });

  it("polls an unconfirmed Frame with the same request without charging a second fee", async () => {
    cachedTransfer = newTransfer;
    const proof = { challenge: "challenge", frameTransactionHash: "0x" + "ab".repeat(32) };
    mockAuthorizeCreation.mockResolvedValueOnce(proof);
    const fetchMock = jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 425 }))
      .mockResolvedValueOnce(Response.json(createdTransfer));
    renderProvider(newTransfer);
    jest.useFakeTimers();
    try {
      const saving = saveTransfer(createdTransfer);
      await jest.advanceTimersByTimeAsync(14999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      await expect(saving).resolves.toEqual(createdTransfer);
      expect(mockAuthorizeCreation).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]).toEqual(fetchMock.mock.calls[1]);
      expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).creationAuthorization).toEqual(proof);
    } finally {
      jest.useRealTimers();
    }
  });

  it("reuses the same wallet authorization after a transport failure", async () => {
    cachedTransfer = newTransfer;
    const fetchMock = jest.spyOn(global, "fetch")
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce(new Response(JSON.stringify(createdTransfer)));
    renderProvider(newTransfer);

    await expect(saveTransfer(createdTransfer)).rejects.toThrow("response lost");
    await expect(saveTransfer(createdTransfer)).resolves.toEqual(createdTransfer);
    expect(mockAuthorizeCreation).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toEqual(fetchMock.mock.calls[1]);
  });

  it("shares one wallet request across simultaneous submits for the same intent", async () => {
    cachedTransfer = newTransfer;
    jest.spyOn(global, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(createdTransfer))
    );
    renderProvider(newTransfer);

    await expect(Promise.all([
      saveTransfer(createdTransfer), saveTransfer(createdTransfer),
    ])).resolves.toEqual([createdTransfer, createdTransfer]);
    expect(mockAuthorizeCreation).toHaveBeenCalledTimes(1);
  });

  it("uses only the saved capability for progress updates", async () => {
    mockGetWriteToken.mockReturnValue("original-capability");
    const saved = { ...createdTransfer, status: "confirm-burn-sys" };
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify(saved))
    );
    renderProvider();

    await expect(saveTransfer(saved)).resolves.toEqual(saved);
    expect(mockAuthorizeCreation).not.toHaveBeenCalled();
    expect(mockCreateWriteToken).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(`/api/transfer/${saved.id}`, expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify(saved),
      headers: { Authorization: "Bearer original-capability", "Content-Type": "application/json" },
    }));
  });

  it("only retries the saved PATCH when Blockbook has not indexed the SYSX burn", async () => {
    jest.useFakeTimers();
    const tx = "b".repeat(64);
    const saved = { ...createdTransfer, status: "confirm-burn-sysx",
      logs: [{ date: Date.now(), status: "burn-sysx", payload: { data: { tx }, message: "Burn SYSX" } }] };
    mockGetWriteToken.mockReturnValue("original-capability");
    const fetchMock = jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(saved));
    renderProvider();

    const saving = saveTransfer(saved);
    await jest.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(saving).resolves.toEqual(saved);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "PATCH", body: JSON.stringify(saved) });
    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
    expect(mockAuthorizeCreation).not.toHaveBeenCalled();
  });

  it.each(["clear", "save correction", "refetch correction", "unchanged", "no local ID"])(
    "rechecks the original burn before automatic and manual save retries after %s", async scenario => {
      jest.useFakeTimers();
      const store = new Map<string, string>();
      const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
      Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      } } });
      let other!: typeof import("../pending-native-conversion");
      jest.isolateModules(() => { other = jest.requireActual("../pending-native-conversion"); });
      const id = sysxSubmissionId(persisted.id, "burn-sysx");
      const tx = "aa".repeat(32), corrected = "bb".repeat(32);
      const detail = { ...createdTransfer, type: "sys-to-nevm", status: "burn-sysx" };
      const update = (tx: string) => ({ ...detail, status: "confirm-burn-sysx",
        logs: [{ status: "burn-sysx", payload: { data: { tx } } }] });
      const fetchMock = jest.spyOn(global, "fetch").mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValue(Response.json(update(tx)));
      cachedTransfer = detail;
      try {
        if (scenario !== "no local ID") recoverNativeConversion(id, tx, jest.fn());
        renderProvider();
        const save = saveTransfer(update(tx));
        await jest.advanceTimersByTimeAsync(500);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        if (scenario === "unchanged" || scenario === "no local ID") {
          await jest.advanceTimersByTimeAsync(600);
          await expect(save).resolves.toEqual(update(tx));
          expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
          return;
        }
        const rejected = expect(save).rejects.toThrow("burn ID changed");
        if (scenario === "clear") other.confirmNoConversionSent(id);
        if (scenario === "save correction") {
          other.recoverNativeConversion(id, corrected, jest.fn());
          other.clearPendingNativeConversion(id, corrected);
        }
        if (scenario === "refetch correction") cachedTransfer = update(corrected);
        await jest.advanceTimersByTimeAsync(600);
        await rejected;
        const reset = jest.fn();
        mutation = { isError: true, variables: update(tx), reset };
        const view = renderProvider();
        const html = renderToStaticMarkup(view);
        expect(html).toContain("Review updated burn ID");
        expect(html).not.toContain("Retry save");
        expect(html).not.toContain(tx);
        expect(html).not.toContain("Recover saved burn");
        view.props.children.props.action.props.onClick();
        expect(reset).toHaveBeenCalledTimes(1);
        expect(mockSave).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        confirmNoConversionSent(id);
        other.confirmNoConversionSent(id);
        if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow);
        else Reflect.deleteProperty(globalThis, "window");
      }
    }
  );

  describe("lost outbound burn save reply", () => {
    const tx = "ab".repeat(32);
    const id = sysxSubmissionId(persisted.id, "burn-sysx");
    const detail = { ...createdTransfer, type: "sys-to-nevm", status: "burn-sysx" };
    const update = { ...detail, status: "confirm-burn-sysx",
      logs: [{ status: "burn-sysx", payload: { data: { tx } } }] };
    const saved = { ...update, updatedAt: 42,
      logs: [{ status: "burn-sysx", payload: { data: { txid: tx.toUpperCase() } } }] };

    beforeEach(() => {
      jest.useFakeTimers();
      cachedTransfer = detail;
      renderProvider();
    });

    afterEach(() => {
      clearPendingNativeConversion(id, tx);
      confirmNoConversionSent(id);
    });

    it.each(["wallet", "pasted"])("accepts a refetched %s burn during backoff without another PATCH", async source => {
      if (source === "wallet") recordNativeConversion(id, tx);
      else recoverNativeConversion(id, tx, jest.fn());
      const patch = jest.spyOn(global, "fetch").mockRejectedValue(new TypeError("lost reply"));
      const saving = saveTransfer(update);
      await jest.advanceTimersByTimeAsync(500);
      expect(patch).toHaveBeenCalledTimes(1);
      cachedTransfer = saved;
      clearPendingNativeConversion(id, tx);
      await Promise.all([expect(saving).resolves.toBe(saved), jest.advanceTimersByTimeAsync(7000)]);
      await mutationOptions.onSuccess(saved);
      expect(mockSetQueryData).not.toHaveBeenCalled();
      expect(mockRefetch).not.toHaveBeenCalled();
      expect(patch).toHaveBeenCalledTimes(1);
      expect(mockAuthorizeCreation).not.toHaveBeenCalled();
    });

    it("resumes confirmation when a refresh acknowledges the burn after retries run out", async () => {
      recoverNativeConversion(id, tx, jest.fn());
      const patch = jest.spyOn(global, "fetch").mockRejectedValue(new TypeError("lost reply"));
      const result = expect(saveTransfer(update)).rejects.toThrow("lost reply");
      await jest.advanceTimersByTimeAsync(7000);
      await result;
      const reset = jest.fn();
      mutation = { isError: true, variables: update, reset };
      expect(renderToStaticMarkup(renderProvider())).toContain("Retry save");
      expect(reset).not.toHaveBeenCalled();
      cachedTransfer = saved;
      clearPendingNativeConversion(id, tx);
      const html = renderToStaticMarkup(renderProvider());
      expect(html).toContain("Transaction step");
      expect(html).not.toContain("another tab");
      expect(reset).toHaveBeenCalledTimes(1);
      expect(mockSave).not.toHaveBeenCalled();
      expect(patch).toHaveBeenCalledTimes(4);
    });

    it("does not replay a burn after the server has already reached the proof step", async () => {
      recordNativeConversion(id, tx);
      const patch = jest.spyOn(global, "fetch").mockRejectedValue(new TypeError("lost reply"));
      const advanced = { ...saved, status: "generate-proofs" };
      const saving = saveTransfer(update);
      await jest.advanceTimersByTimeAsync(500);
      cachedTransfer = advanced;
      clearPendingNativeConversion(id, tx);
      await Promise.all([expect(saving).resolves.toBe(advanced), jest.advanceTimersByTimeAsync(500)]);
      expect(patch).toHaveBeenCalledTimes(1);
    });

    it.each([{ id: "different" }, { type: "nevm-to-sys" }, { status: "burn-sysx" }])(
      "does not count a matching hash as a saved burn with %j", async mismatch => {
        recordNativeConversion(id, tx);
        const patch = jest.spyOn(global, "fetch").mockRejectedValue(new TypeError("lost reply"));
        const saving = saveTransfer(update);
        await jest.advanceTimersByTimeAsync(500);
        cachedTransfer = { ...saved, ...mismatch };
        clearPendingNativeConversion(id, tx);
        await Promise.all([expect(saving).rejects.toThrow("burn ID changed"), jest.advanceTimersByTimeAsync(500)]);
        expect(patch).toHaveBeenCalledTimes(1);
      }
    );

    it("keeps a newer local correction visible even if the original burn was saved", async () => {
      recoverNativeConversion(id, tx, jest.fn());
      const patch = jest.spyOn(global, "fetch").mockRejectedValue(new TypeError("lost reply"));
      const result = expect(saveTransfer(update)).rejects.toThrow("burn ID changed");
      await jest.advanceTimersByTimeAsync(500);
      recoverNativeConversion(id, "cd".repeat(32), jest.fn());
      cachedTransfer = saved;
      await jest.advanceTimersByTimeAsync(500);
      await result;
      const reset = jest.fn();
      mutation = { isError: true, variables: update, reset };
      expect(renderToStaticMarkup(renderProvider())).toContain("Review updated burn ID");
      expect(reset).not.toHaveBeenCalled();
      expect(patch).toHaveBeenCalledTimes(1);
    });
  });

  it("stops a delayed PATCH retry when another tab corrects the burn ID", async () => {
    jest.useFakeTimers();
    const id = sysxSubmissionId(persisted.id, "burn-sysx");
    const tx = "aa".repeat(32);
    const corrected = "bb".repeat(32);
    const detail = { ...persisted, type: "sys-to-nevm", status: "burn-sysx" };
    cachedTransfer = detail;
    const saved = { ...detail, status: "confirm-burn-sysx",
      logs: [{ status: "burn-sysx", payload: { data: { tx } } }] };
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(JSON.stringify(saved)));
    try {
      recoverNativeConversion(id, tx, jest.fn());
      renderProvider();
      const saving = expect(saveTransfer(saved)).rejects.toThrow("burn ID changed");
      await jest.advanceTimersByTimeAsync(500);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      recoverNativeConversion(id, corrected, jest.fn());
      await jest.advanceTimersByTimeAsync(1000);
      await saving;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      confirmNoConversionSent(id);
    }
  });

  it("reopens review instead of retrying a burn ID corrected in another tab", () => {
    const id = sysxSubmissionId(persisted.id, "burn-sysx");
    const tx = "ad".repeat(32);
    const corrected = "be".repeat(32);
    const detail = { ...persisted, type: "sys-to-nevm", status: "burn-sysx" };
    cachedTransfer = detail;
    const reset = jest.fn();
    mutation = { isError: true, reset, variables: { ...detail, status: "confirm-burn-sysx",
      logs: [{ status: "burn-sysx", payload: { data: { tx } } }] } };
    try {
      recoverNativeConversion(id, tx, jest.fn());
      const retry = renderProvider().props.children.props.action;
      recoverNativeConversion(id, corrected, jest.fn());
      retry.props.onClick();
      expect(mockSave).not.toHaveBeenCalled();
      expect(reset).toHaveBeenCalledTimes(1);
      const html = renderToStaticMarkup(renderProvider());
      expect(html).toContain("Review updated burn ID");
      expect(html).not.toContain(tx);
      expect(html).not.toContain("Retry save");
    } finally {
      confirmNoConversionSent(id);
    }
  });

  it("waits for a rate limit then saves the exact burn without requesting another signature", async () => {
    jest.useFakeTimers();
    const tx = "b".repeat(64);
    const saved = { ...createdTransfer, status: "confirm-burn-sysx",
      logs: [{ date: Date.now(), status: "burn-sysx", payload: { data: { tx }, message: "Burn SYSX" } }] };
    mockGetWriteToken.mockReturnValue("original-capability");
    const fetchMock = jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "3" } }))
      .mockRejectedValueOnce(new TypeError("Network connection lost"))
      .mockResolvedValueOnce(new Response(JSON.stringify(saved)));
    renderProvider();

    const saving = saveTransfer(saved);
    await jest.advanceTimersByTimeAsync(2999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(2000);
    await expect(saving).resolves.toEqual(saved);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: "PATCH", body: JSON.stringify(saved), headers: { Authorization: "Bearer original-capability" },
    });
    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
    expect(fetchMock.mock.calls[2]).toEqual(fetchMock.mock.calls[0]);
    expect(mockAuthorizeCreation).not.toHaveBeenCalled();
  });

  it.each([400, 403, 409])("immediately reports a terminal %i without resaving", async (status) => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ message: "Cannot save transfer" }), { status })
    );
    renderProvider();
    await expect(saveTransfer(pending)).rejects.toThrow("Cannot save transfer");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("handles a denied progress save as loss of access and removes Retry from a read-only transfer", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
    renderProvider();
    await expect(saveTransfer(pending)).rejects.toMatchObject({
      name: "TransferAccessError", transferId: persisted.id,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    cachedTransfer = { ...persisted, viewOnly: true };
    mutation = { isError: true, error: new Error("Unauthorized"), variables: pending };
    expect(renderToStaticMarkup(renderProvider())).not.toContain("Retry");
  });

  it("leaves an expired creation challenge retryable with a fresh signature", async () => {
    cachedTransfer = newTransfer;
    jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Challenge expired" }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(createdTransfer)));
    renderProvider(newTransfer);
    await expect(saveTransfer(createdTransfer)).rejects.toThrow("Challenge expired");
    await expect(saveTransfer(createdTransfer)).resolves.toEqual(createdTransfer);
    expect(mockAuthorizeCreation).toHaveBeenCalledTimes(2);
  });

  it("respects an advertised cooldown beyond the automatic retry window", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ message: "Rate limited" }), { status: 429, headers: { "Retry-After": "120" } })
    );
    renderProvider();
    await expect(saveTransfer(pending)).rejects.toThrow("Rate limited");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bounds retries while the evidence provider remains unavailable", async () => {
    jest.useFakeTimers();
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ message: "Provider unavailable" }), { status: 503 })
    );
    renderProvider();
    const failure = expect(saveTransfer(pending)).rejects.toThrow("Provider unavailable");
    await jest.runAllTimersAsync();
    await failure;
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("polls only the observed payout and hides stale save retries while it finalizes", () => {
    const observed = { ...persisted, type: "sys-to-nevm", payoutTransactionHash: `0x${"a".repeat(64)}` };
    cachedTransfer = observed;
    mutation = { isError: true, error: new Error("Previous save failed"), variables: pending };
    const html = renderToStaticMarkup(renderProvider());
    expect(html).not.toContain("Retry");
    expect(refetchInterval(observed)).toBe(30_000);
    cachedTransfer = { ...observed, status: "completed" };
    expect(renderToStaticMarkup(renderProvider())).not.toContain("Retry");
    expect(refetchInterval({ ...observed, status: "completed" })).toBe(false);
    expect(refetchInterval(persisted)).toBe(false);
    expect(refetchInterval()).toBe(false);
  });

  it.each([true, false])("follows an orphaned payout until its replacement finalizes (viewOnly=%s)", (viewOnly) => {
    const included = { ...persisted, type: "sys-to-nevm", viewOnly, payoutTransactionHash: `0x${"a".repeat(64)}` };
    const orphaned = { ...included, status: "submit-proofs", payoutTransactionHash: undefined };
    const replacement = { ...included, payoutTransactionHash: `0x${"b".repeat(64)}` };
    renderProvider();
    expect(refetchInterval(orphaned)).toBe(false);
    expect(refetchInterval({ ...orphaned, payoutLookupAvailable: true })).toBe(30_000);
    for (const detail of [included, orphaned, replacement]) {
      cachedTransfer = detail;
      expect(refetchInterval(detail)).toBe(30_000);
      const { value } = renderProvider().props;
      expect(value.watchingPayout).toBe(true);
      expect(value.transfer.payoutTransactionHash).toBe(detail.payoutTransactionHash);
    }
    cachedTransfer = { ...replacement, status: "completed" };
    expect(refetchInterval(cachedTransfer)).toBe(false);
    expect(renderProvider().props.value.watchingPayout).toBe(false);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("ends payout tracking when the detail is removed or a different transfer opens", () => {
    const included = { ...persisted, type: "sys-to-nevm", payoutTransactionHash: `0x${"a".repeat(64)}` };
    renderProvider();
    expect(refetchInterval(included)).toBe(30_000);
    detailQuery = { state: {} };
    expect(refetchInterval({ ...included, status: "submit-proofs", payoutTransactionHash: undefined })).toBe(false);
    expect(refetchInterval({ ...included, payoutTransactionHash: undefined })).toBe(30_000);
    expect(refetchInterval(included)).toBe(30_000);
    detailQuery.state.error = new (require("utils/transfer-detail").TransferReadError)(404);
    expect(refetchInterval(included)).toBe(false);
  });

  it("renders the existing persisted step normally", () => {
    const element = renderProvider();
    expect(element.props.value.transfer).toBe(persisted);
    expect(renderToStaticMarkup(element)).toContain("Transaction step");
  });
  it("does not infer permission to continue an error from client-visible logs", () => {
    cachedTransfer = { ...persisted, type: "nevm-to-sys", status: "error", logs: [
      { status: "mint-sysx", payload: { data: { tx: "a".repeat(64) } } },
    ] };
    const element = renderProvider();
    expect(element.props.value.transfer).toBe(cachedTransfer);
    expect(element.props.value.transfer.status).toBe("error");
    expect((cachedTransfer as any).status).toBe("error");
  });
  it("retains the server-projected continuation without independently interpreting logs", () => {
    cachedTransfer = { ...persisted, type: "nevm-to-sys", status: "confirm-mint-sysx", logs: [] };
    expect(renderProvider().props.value.transfer).toBe(cachedTransfer);
  });

  it("shows failed completion saves without advancing or rerunning the transaction step", () => {
    mutation = { isError: true, error: new Error("Unable to verify transfer completion"), variables: pending };
    const element = renderProvider();
    const html = renderToStaticMarkup(element);
    expect(html).toContain("Unable to verify transfer completion");
    expect(html).toContain("Retry");
    expect(html).not.toContain("Transaction step");
    expect(element.props.value.transfer).toBe(persisted);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("shows only Retry save for a broadcast SYSX burn even when the page started as a draft", () => {
    const tx = "b1".repeat(32);
    cachedTransfer = { ...persisted, type: "sys-to-nevm", status: "burn-sysx", logs: [] };
    const saved = { ...persisted, type: "sys-to-nevm", status: "confirm-burn-sysx",
      logs: [{ status: "burn-sysx", payload: { data: { tx } } }] };
    const reset = jest.fn();
    mutation = { isError: true, variables: saved, error: new Error("Still waiting"), reset };
    const provider = renderProvider(newTransfer);
    const html = renderToStaticMarkup(provider);
    expect(html).toContain("Retry save");
    expect(html).toContain(tx);
    expect(html).toContain("Do not burn again");
    expect(html).not.toContain("Transaction step");
    provider.props.children.props.action.props.onClick();
    expect(mockSave).toHaveBeenCalledWith(saved, expect.anything());
    expect(mockClearPending).not.toHaveBeenCalled();
    cachedTransfer = saved;
    expect(renderToStaticMarkup(renderProvider())).toContain("Transaction step");
    expect(reset).toHaveBeenCalledTimes(1);
    expect(mockClearPending).toHaveBeenCalledWith(sysxSubmissionId(persisted.id, "burn-sysx"), tx);
  });

  it.each<[string, boolean]>([
    ["wallet", false], ["pasted", false], ["wallet", true], ["pasted", true],
  ])("offers recovery for a %s burn ID with prior diagnostic %s and repeats the exact PATCH", (origin, diagnostic) => {
    const tx = "db".repeat(32);
    const id = sysxSubmissionId(persisted.id, "burn-sysx");
    const prior = diagnostic ? [{ status: "burn-sysx", payload: { data: { error: "Cancelled" } } }] : [];
    cachedTransfer = { ...persisted, type: "sys-to-nevm", status: "burn-sysx", logs: prior };
    const saved = { ...persisted, type: "sys-to-nevm", status: "confirm-burn-sysx",
      logs: [...prior, { status: "burn-sysx", payload: { data: { tx } } }] };
    const reset = jest.fn();
    mutation = { isError: true, variables: saved, error: new Error("Still waiting"), reset };
    if (origin === "wallet") recordNativeConversion(id, tx);
    else recoverNativeConversion(id, tx.toUpperCase(), jest.fn());
    try {
      const provider = renderProvider(newTransfer);
      const html = renderToStaticMarkup(provider);
      expect(html).toContain(tx);
      expect(html).toContain("Recover saved burn");
      expect(html.includes("Edit transaction ID")).toBe(origin === "pasted");
      expect(html).toContain("Retry save");
      expect(html).not.toContain("Sign and resubmit");
      const action = provider.props.children.props.children.find((e: React.ReactElement<any>) => e?.props?.onRecovered);
      expect(action.props.txid).toBe(tx);
      expect(mockSave).not.toHaveBeenCalled();
      action.props.onRecovered();
      expect(mockSave).toHaveBeenCalledWith(saved);
      recordNativeConversion(id, "fe".repeat(32));
      expect(renderToStaticMarkup(renderProvider())).not.toContain("Recover saved burn");
      action.props.onRecovered();
      expect(mockSave).toHaveBeenCalledTimes(1);
      expect(mockClearPending).not.toHaveBeenCalled();
    } finally {
      clearPendingNativeConversion(id, tx);
      clearPendingNativeConversion(id, "fe".repeat(32));
    }
  });

  it.each(intermediateStatuses)("shows failed %s saves without rerunning the transaction step", (status) => {
    mutation = { isError: true, error: new Error("Transaction evidence is not available yet"), variables: { ...pending, status } };
    const element = renderProvider();
    const html = renderToStaticMarkup(element);
    expect(html).toContain("Transaction evidence is not available yet");
    expect(html).toContain("Retry");
    expect(html).not.toContain("Transaction step");
    expect(element.props.value.transfer).toBe(persisted);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("offers persistence-only recovery for same-stage error log saves", () => {
    mutation = { isError: true, error: new Error("Save failed"), variables: { ...persisted, logs: [{ error: "Signing failed" }] } };
    const html = renderToStaticMarkup(renderProvider());
    expect(html).toContain("Save failed");
    expect(html).toContain("Retry");
    expect(html).not.toContain("Transaction step");
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("leaves initial creation in the form with its existing navigation callback", () => {
    mutation = { isError: true, error: new Error("Save failed"), variables: { ...pending, status: "burn-sys" } };
    const html = renderToStaticMarkup(renderProvider({ ...persisted, status: "initialize" }));
    expect(html).toContain("Transaction step");
    expect(html).toContain("Save failed");
    expect(html).not.toContain("Retry");
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("leaves the transaction step visible when no failed save payload is available", () => {
    mutation = { isError: true, error: new Error("Save failed"), variables: undefined };
    const html = renderToStaticMarkup(renderProvider());
    expect(html).toContain("Transaction step");
    expect(html).not.toContain("Retry");
  });

  it.each(["sys-to-nevm", "nevm-to-sys"])("permits correcting an unverified %s conversion ID", type => {
    const outbound = type === "sys-to-nevm";
    const status = outbound ? "burn-sys" : "burn-sysx";
    const id = outbound ? persisted.id : sysxSubmissionId(persisted.id, "burn-sysx");
    const detail = { ...persisted, type, status };
    cachedTransfer = detail;
    const reset = jest.fn();
    mutation = { isError: true, reset, variables: { ...detail, status: "confirm-" + status } };
    expect(renderToStaticMarkup(renderProvider(detail))).not.toContain("Edit transaction ID");
    recoverNativeConversion(id, "01".repeat(32), jest.fn());
    try {
      const alert = renderProvider(detail).props.children;
      expect(renderToStaticMarkup(alert)).toContain("Edit transaction ID");
      const edit = alert.props.children.find((child: React.ReactElement<any>) => child?.props?.children === "Edit transaction ID");
      edit.props.onClick();
      expect(reset).toHaveBeenCalledTimes(1);
      expect(mockSave).not.toHaveBeenCalled();
    } finally {
      confirmNoConversionSent(id);
    }
  });

  it.each(["completed", ...intermediateStatuses])("retries only the exact failed %s save, without adding logs or signing a new transaction", (status) => {
    const failedTransfer = { ...pending, status };
    mutation = { isError: true, error: new Error("Temporary verification failure"), variables: failedTransfer };
    const retryButton = renderProvider().props.children.props.action;
    retryButton.props.onClick();
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][0]).toBe(failedTransfer);
    expect(mockSave.mock.calls[0][0].logs).toBe(failedTransfer.logs);
    expect(mockSetRetrying).toHaveBeenCalledWith(true);
    mockSave.mock.calls[0][1].onSettled();
    expect(mockSetRetrying).toHaveBeenLastCalledWith(false);
  });

  it("clears the pending conversion once the server has saved its hash", () => {
    const tx = "a".repeat(64);
    cachedTransfer = {
      ...persisted,
      status: "confirm-burn-sys",
      logs: [{ status: "burn-sys", payload: { data: { tx } } }],
    };
    renderProvider();
    expect(mockClearPending).toHaveBeenCalledWith(persisted.id, tx);
  });

  it("acknowledges each return stage with the saved transaction only", () => {
    const tx = "a".repeat(64), txid = "b".repeat(64);
    cachedTransfer = { ...persisted, type: "nevm-to-sys", logs: [
      { status: "mint-sysx", payload: { data: { tx } } },
      { status: "burn-sysx", payload: { data: { txid } } },
    ] };
    renderProvider();
    expect(mockClearPending.mock.calls).toEqual([[persisted.id + ":mint-sysx", tx], [persisted.id + ":burn-sysx", txid]]);
  });

  it("hides the conversion signing step while saving the broadcast transaction", () => {
    mutation = { isLoading: true, variables: { ...pending, status: "confirm-burn-sys" } };
    const html = renderToStaticMarkup(renderProvider());
    expect(html).toContain("Saving transfer...");
    expect(html).not.toContain("Transaction step");
  });

  it.each(["completed", ...intermediateStatuses])("keeps transaction controls hidden and retry disabled while resaving %s", (status) => {
    retrying = true;
    mutation = { isError: false, isLoading: true, variables: { ...pending, status } };
    const element = renderProvider();
    const html = renderToStaticMarkup(element);
    expect(html).toContain("Saving transfer...");
    expect(html).not.toContain("Transaction step");
    expect(element.props.children.props.action.props.disabled).toBe(true);
    expect(element.props.value.transfer).toBe(persisted);
  });

  it("ignores a late pre-save read without cancelling other transfers", async () => {
    const form = { ...persisted, type: "sys-to-nevm", status: "burn-sysx", amount: "1",
      utxoAddress: "source", nevmAddress: "destination" };
    const accepted = { ...form, status: "confirm-burn-sysx",
      logs: [{ status: "burn-sysx", payload: { data: { tx: "ac".repeat(32) } } }] };
    const key = ["transfer", form.id];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, cacheTime: Infinity } } });
    detailClient = client;
    let release!: (response: Response) => void;
    const delayed = new Promise<Response>(resolve => { release = resolve; });
    const read = jest.spyOn(global, "fetch").mockReturnValueOnce(delayed).mockResolvedValueOnce(Response.json(accepted));
    try {
      client.setQueryData(key, form);
      cachedTransfer = form;
      renderProvider();
      const older = client.fetchQuery(key, loadTransfer).catch(error => {
        if (!isCancelledError(error)) throw error;
      });
      const other = client.fetchQuery(["transfer", "other"], () => delayed.then(() => "unrelated"));
      mockRefetch.mockImplementationOnce(() => client.fetchQuery(key, loadTransfer));
      const saved = mutationOptions.onSuccess(accepted);
      release(Response.json(form));
      await Promise.all([saved, older]);
      await expect(other).resolves.toBe("unrelated");
      expect(client.getQueryData(key)).toEqual(accepted);
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      detailClient = undefined;
      client.clear();
    }
  });

  it("keeps accepted intermediate progress if the follow-up reload fails", async () => {
    const failedTransfer = { ...pending, status: "confirm-burn-sys" };
    const acceptedTransfer = { ...failedTransfer, logs: [{ transactionHash: "canonical" }] };
    cachedTransfer = { ...persisted, status: "burn-sys" };
    mutation = { isError: true, error: new Error("Temporary verification failure"), variables: failedTransfer };
    const retryButton = renderProvider().props.children.props.action;
    retryButton.props.onClick();

    mockRefetch.mockImplementation(async () => {
      expect(cachedTransfer).toBe(acceptedTransfer);
      return { data: cachedTransfer, isError: true, error: new Error("Reload failed") };
    });
    await mutationOptions.onSuccess(acceptedTransfer);
    expect(mockSetQueryData).toHaveBeenCalledWith(["transfer", persisted.id], acceptedTransfer);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    mockSave.mock.calls[0][1].onSettled();

    mutation = { isError: false, isLoading: false, variables: failedTransfer };
    const element = renderProvider();
    expect(element.props.value.transfer).toBe(acceptedTransfer);
    expect(element.props.value.transfer.status).toBe("confirm-burn-sys");
    expect(renderToStaticMarkup(element)).toContain("Transaction step");
  });
});
