import { afterEach, expect, it, jest } from "@jest/globals";
import Web3 from "web3";
import { utils as syscoinUtils } from "syscoinjs-lib";
import abi from "@contexts/Transfer/abi/SyscoinERC20Manager";
import { ETH_TO_SYS_TRANSFER_STATUS, ITransfer } from "@contexts/Transfer/types";
import { acknowledgeFreezeBurn } from "../pending-freeze-burn";
import { useFreezeAndBurn as freezeHook } from "./useFreezeAndBurn";

const vault = "0x" + "11".repeat(20);
const sender = "0x" + "22".repeat(20);
const txHash = "0x" + "33".repeat(32);
const opHash = "0x" + "44".repeat(32);
const paymentCommitment = "55".repeat(32);
const paymentTransfer: ITransfer = {
  id: "freeze-hook", type: "nevm-to-sys", status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
  amount: "0.1", nevmAddress: sender, paymentCommitment,
  utxoAddress: syscoinUtils.paymentAddressFromCommitment(paymentCommitment, syscoinUtils.syscoinNetworks.mainnet),
  logs: [], createdAt: 1, version: "v2", agreedToTerms: true,
};
let mockWeb3: Web3;
let mockFrameWallet: { request(args: { method: string; params?: any[] }): Promise<string> } | undefined;
let mockConstants: object = {};
jest.mock("@contexts/ConnectedWallet/NEVMProvider", () => ({ useNEVM: () => ({ frameWallet: mockFrameWallet }) }));
jest.mock("@contexts/useConstants", () => ({ useConstants: () => ({ constants: mockConstants }) }));
jest.mock("../context/Web", () => ({ useWeb3: () => mockWeb3 }));
jest.mock("./useErc20ManagerContract", () => ({ useErc20ManagerContract: () => new mockWeb3.eth.Contract(abi, vault) }));
jest.mock("react-query", () => ({ useMutation: (_key: unknown, options: unknown) => options }));

afterEach(() => {
  mockConstants = {};
  mockFrameWallet = undefined;
  acknowledgeFreezeBurn(paymentTransfer.id, txHash);
  jest.restoreAllMocks();
});

it.each([true, false])("refuses an ordinary wallet P2MR deposit even with a stale intent (active=%s)", async active => {
  const request = jest.fn<any>();
  mockWeb3 = new Web3({ request } as any);
  const calls = jest.spyOn(global, "fetch").mockImplementation(async url => {
    if (String(url).endsWith("/signing-intent")) return Response.json({
      ...paymentTransfer, bridgeRequiresP2MR: active, returnVault: { address: vault, chainId: 57 },
    });
    return Response.json({ reserved: true });
  });
  const run = () => (freezeHook(paymentTransfer) as unknown as { mutationFn(): Promise<string> }).mutationFn();
  await expect(run()).rejects.toThrow(active ? /mode changed/ : /require a NEVM Frame/);
  expect(request).not.toHaveBeenCalled();
  expect(calls.mock.calls.some(([, init]) => String(init?.body).includes('"dispatch"'))).toBe(false);
});

it.each<[string, string]>([
  ["direct", "EOA"], ["direct", "bundled hashes"], ["direct", "operation only"], ["direct", "malformed"],
  ["direct", "lost acknowledgement"], ["direct", "might still be mined"],
  ["direct", "last claim block after estimation"],
  ["direct", "missing dispatch acknowledgement"], ["direct", "lost committed dispatch response"],
])("resumes one %s freeze with a real Web3 method and simulated %s response", async (route, scenario) => {
    const transfer = { ...paymentTransfer, paymentCommitment: undefined,
      utxoAddress: syscoinUtils.bitcoinjs.address.toBech32(Buffer.alloc(20, 1), 0, "sys") };
    let reservedAttempt: string | undefined;
    let dispatched = false;
    const actions: string[] = [];
    let sends = 0;
    let estimated = false;
    const request = async ({ method, params }: { method: string; params: any[] }) => {
      switch (method) {
        case "eth_gasPrice": return "0x1";
        case "eth_estimateGas": estimated = true; return "0x186a0";
        case "eth_chainId": return "0x39";
        case "eth_sendTransaction":
          sends++;
          expect(dispatched).toBe(true);
          expect(params[0]).toMatchObject({ to: vault, from: sender, value: "0x16345785d8a0000" });
          expect(params[0].data.slice(0, 10)).toBe(Web3.utils.sha3("freezeBurn(uint256,address,uint256,string)")!.slice(0, 10));
          if (scenario === "lost acknowledgement") throw new Error("provider disconnected");
          if (scenario === "might still be mined") throw new Error("Transaction might still be mined.");
          if (scenario === "malformed") return ".";
          if (scenario === "operation only") return { userOperationHash: opHash };
          return scenario === "EOA" ? txHash : { transactionHash: txHash, userOperationHash: opHash };
        case "eth_getTransactionReceipt":
          return { status: "0x1", blockHash: txHash, blockNumber: "0x1", transactionHash: txHash,
            transactionIndex: "0x0", gasUsed: "0x5208", cumulativeGasUsed: "0x5208", logs: [] };
        default: throw new Error("Unexpected provider request: " + method);
      }
    };
    mockWeb3 = new Web3({ request } as any);
    jest.spyOn(global, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/signing-intent") && estimated && scenario === "last claim block after estimation") {
        return Response.json({ message: "Too late to claim a new legacy deposit." }, { status: 422 });
      }
      if (String(url).endsWith("/signing-intent")) return Response.json({
        ...transfer, bridgeRequiresP2MR: false, returnVault: { address: vault, chainId: 57 },
      });
      expect(String(url)).toBe("/api/transfer/freeze-hook/freeze-attempt");
      const { action, attemptId, submittedHash } = JSON.parse(String(init?.body));
      actions.push(action);
      if (action === "reserve") {
        if (reservedAttempt) return Response.json({}, { status: 409 });
        expect(attemptId).toEqual(expect.any(String));
        reservedAttempt = attemptId;
        return Response.json({ reserved: true });
      }
      expect(attemptId).toBe(reservedAttempt);
      if (action === "dispatch") {
        const firstDispatch = actions.length === 2;
        if (firstDispatch && scenario === "missing dispatch acknowledgement") return Response.json({ reserved: true });
        dispatched = true;
        if (firstDispatch && scenario === "lost committed dispatch response") throw new Error("Dispatch response lost");
        return Response.json({ dispatched: true });
      }
      if (action === "record") {
        expect(dispatched).toBe(true);
        expect(submittedHash).toBe(txHash);
        return Response.json({ recorded: true });
      }
      expect(action).toBe("cancel");
      reservedAttempt = undefined;
      dispatched = false;
      return Response.json({ cancelled: true });
    });

    const run = () => (freezeHook(transfer) as unknown as { mutationFn(): Promise<string> }).mutationFn();
    if (scenario === "last claim block after estimation") {
      await expect(run()).rejects.toMatchObject({ statusCode: 422 });
      expect(actions).toEqual(["reserve"]);
      expect(sends).toBe(0);
      return;
    }
    if (scenario === "missing dispatch acknowledgement" || scenario === "lost committed dispatch response") {
      await expect(run()).rejects.toThrow();
      expect(actions).toEqual(["reserve", "dispatch", "cancel"]);
      expect(sends).toBe(0);
      await expect(run()).resolves.toBe(txHash);
      expect(actions).toEqual(["reserve", "dispatch", "cancel", "reserve", "dispatch", "record"]);
      expect(sends).toBe(1);
      return;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (["lost acknowledgement", "might still be mined", "operation only", "malformed"].includes(scenario)) {
        await expect(run()).rejects.toThrow("may already have reached");
      } else {
        await expect(run()).resolves.toBe(txHash);
      }
    }
    expect(sends).toBe(1);
  }
);

it.each(["active", "stale mode", "changed vault"])("dispatches only a reviewed Frame deposit after rechecking the intent (%s)", async scenario => {
  const pins = { chainId: 57, vault, relay: "0x" + "77".repeat(20), genesisHash: opHash };
  mockConstants = {
    frameDepositsOnly: true, chain_id: "57", frameGenesisHash: opHash,
    contracts: { relayContract: { address: pins.relay }, ecr20ManagerContract: { address: vault } },
  };
  const transfer = { ...paymentTransfer, utxoXpub: paymentTransfer.utxoAddress };
  const methods: string[] = [];
  mockWeb3 = new Web3({ request: async ({ method }: { method: string }) => {
    methods.push(method);
    if (method !== "eth_chainId") throw new Error("No Web3 signing or estimation");
    return "0x39";
  } } as any);
  let reads = 0;
  const actions: string[] = [];
  jest.spyOn(global, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/signing-intent")) {
      ++reads;
      const frame = scenario === "stale mode" ? undefined : pins;
      const address = scenario === "changed vault" && reads === 2 ? pins.relay : vault;
      return Response.json({ ...transfer, bridgeRequiresP2MR: true, frame, returnVault: { address, chainId: 57 } });
    }
    const { action, submittedHash } = JSON.parse(String(init?.body));
    actions.push(action);
    if (action === "record") expect(submittedHash).toBe(txHash);
    return Response.json({ reserved: true, dispatched: true, recorded: true });
  });
  mockFrameWallet = { request: async ({ method, params }) => {
    methods.push(method);
    if (method === "eth_chainId") return "0x39";
    expect(actions).toEqual(["reserve", "dispatch"]);
    expect(reads).toBe(2);
    expect(params).toHaveLength(1);
    expect(params![0]).toMatchObject({ to: vault, from: sender, action: "deposit", chainId: "0x39",
      genesisHash: opHash, value: "0x16345785d8a0000" });
    expect(params![0].data.endsWith(paymentCommitment)).toBe(true);
    return txHash;
  } };
  const run = () => (freezeHook(transfer) as unknown as { mutationFn(): Promise<string> }).mutationFn();
  if (scenario !== "active") {
    await expect(run()).rejects.toThrow(scenario === "changed vault" ? /vault differs/ : /mode changed/);
    expect(actions).not.toContain("dispatch");
    expect(methods.every(method => method === "eth_chainId")).toBe(true);
    return;
  }
  await expect(run()).resolves.toBe(txHash);
  await expect(run()).resolves.toBe(txHash);
  expect(actions).toEqual(["reserve", "dispatch", "record"]);
  expect(methods).toEqual(["eth_chainId", "eth_chainId", "pali_sendFrameTransaction"]);
});
