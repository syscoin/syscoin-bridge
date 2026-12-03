import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import Web3 from "web3";
import { utils } from "syscoinjs-lib";
import { ITransfer, ETH_TO_SYS_TRANSFER_STATUS } from "@contexts/Transfer/types";
import bundle from "./fixtures/pali-slh-bundled-freezes.json";

const mockRpc = { eth: { abi: new Web3().eth.abi, getTransaction: jest.fn<any>(),
  getTransactionReceipt: jest.fn<any>(), getBlock: jest.fn<any>(), getChainId: jest.fn<any>(),
  getPastLogs: jest.fn<any>(), getBlockNumber: jest.fn<any>() } };
jest.mock("utils/get-web3", () => ({ __esModule: true, default: mockRpc }));
jest.mock("@constants", () => ({ ERC20_MANAGER_CONTRACT_ADDRESS: "0x28bD37C0926575f2568ea8f297c0745EF16174Ab", MIN_AMOUNT: 0.01 }));
jest.mock("../bridge-activation", () => ({ getBridgeActivation: jest.fn<any>() }));
import { assertMintFreezeEvent } from "../mint-freeze-event";
import { canonicalizeTransferProgress } from "../transfer-progress";
import { getVerifiedFreezeBurnReceipt, assertSponsoredMintEligible } from "../sponsor-utxo-eligibility";
import { getBridgeActivation } from "../bridge-activation";

const receipt = { ...bundle.receipt, transactionIndex: Number(bundle.receipt.transactionIndex),
  blockNumber: Number(bundle.receipt.blockNumber), status: true,
  logs: bundle.receipt.logs.map(log => ({ ...log, logIndex: Number(log.logIndex) })) };
const txHash = receipt.transactionHash;
const commitment = bundle.commitment.slice(2);
const payment = utils.paymentAddressFromCommitment(commitment, utils.syscoinNetworks.mainnet);
const transfer: ITransfer = { id: "smart-return", type: "nevm-to-sys", status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
  utxoAddress: payment, paymentCommitment: commitment, nevmAddress: bundle.account, amount: "0.1",
  logs: [], createdAt: 1, agreedToTerms: true, version: "v2" };
const tx = { hash: txHash, from: receipt.from, to: receipt.to, value: "0",
  blockHash: receipt.blockHash, blockNumber: receipt.blockNumber, transactionIndex: receipt.transactionIndex };

beforeEach(() => {
  jest.clearAllMocks();
  mockRpc.eth.getTransaction.mockImplementation(async (hash: string) => hash === txHash ? tx : null);
  mockRpc.eth.getTransactionReceipt.mockImplementation(async (hash: string) => hash === txHash ? receipt : null);
  mockRpc.eth.getChainId.mockResolvedValue(57);
  mockRpc.eth.getBlockNumber.mockResolvedValue(receipt.blockNumber);
  mockRpc.eth.getBlock.mockResolvedValue({ number: receipt.blockNumber, hash: receipt.blockHash, transactions: [txHash] });
  mockRpc.eth.getPastLogs.mockResolvedValue([{ transactionHash: txHash }]);
  jest.mocked(getBridgeActivation).mockResolvedValue({ bridgeActivationHeight: bundle.activation, nevmStartHeight: 1,
    bridgeRequiresP2MR: true, preparationActive: true, nextBlockHeight: receipt.blockNumber + 1, isTestnet: false });
});

describe("Pali SLH withdrawals in a shared EntryPoint transaction", () => {
  it.each([0, 1])("recovers operation %i and saves its containing hash and receipt-local index", async operation => {
    const reference = bundle.userOpHashes[operation];
    const expectedIndex = operation === 0 ? 3 : 5;
    const result = await getVerifiedFreezeBurnReceipt(transfer, reference);
    expect(result).toMatchObject({ transactionHash: txHash, userOpHash: reference, firstFreezeLogIndex: 3, freezeLogIndex: expectedIndex });
    const submitted = await canonicalizeTransferProgress({ ...transfer, status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS,
      logs: [{ status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS, date: 1, payload: { message: "Freeze", data: { hash: reference } } }] });
    expect(submitted.logs[0].payload.data).toEqual({ hash: txHash, freezeLogIndex: expectedIndex, userOpHash: reference });
    const confirmed = { ...submitted, utxoXpub: payment, status: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, logs: [...submitted.logs,
      { status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS, date: 2, payload: { message: "Confirmed", data: { transactionHash: txHash } } }] };
    await expect(canonicalizeTransferProgress({ ...confirmed, logs: [submitted.logs[0], {
      ...confirmed.logs[1], payload: { ...confirmed.logs[1].payload, data: { transactionHash: txHash, freezeLogIndex: expectedIndex === 3 ? 5 : 3 } }
    }] }, submitted)).rejects.toThrow();
    const checked = await canonicalizeTransferProgress(confirmed, submitted);
    expect(checked.logs[1].payload.data.freezeLogIndex).toBe(expectedIndex);
    process.env.NEVM_V2_ACTIVATION_BLOCK = "1";
    try { await expect(assertSponsoredMintEligible(checked)).resolves.toMatchObject({ transactionHash: txHash, freezeLogIndex: expectedIndex }); }
    finally { delete process.env.NEVM_V2_ACTIVATION_BLOCK; }
    const proof = { txpos: 1, txparentnodes: Buffer.from(bundle.rawTx.slice(2), "hex"), ethtxid: Buffer.from(bundle.replayIds[operation], "hex") };
    expect(() => assertMintFreezeEvent(proof, result)).not.toThrow();
    const other = Buffer.from(bundle.replayIds[1 - operation], "hex");
    expect(() => assertMintFreezeEvent({ ...proof, ethtxid: other }, result)).toThrow("selected vault freeze event");
  });

  it("requires an index for identical transfers identified only by their containing hash", async () => {
    await expect(getVerifiedFreezeBurnReceipt(transfer, txHash)).rejects.toThrow("Multiple matching vault deposits");
    await expect(getVerifiedFreezeBurnReceipt(transfer, txHash, { freezeLogIndex: 5 })).resolves.toMatchObject({ freezeLogIndex: 5 });
    await expect(getVerifiedFreezeBurnReceipt(transfer, bundle.userOpHashes[0], { freezeLogIndex: 5 })).rejects.toThrow("does not match");
  });

  it("rejects a foreign emitter, failed operation and preactivation inclusion", async () => {
    const op = bundle.userOpHashes[0];
    mockRpc.eth.getTransactionReceipt.mockResolvedValueOnce({ ...receipt, logs: receipt.logs.map((log, i) =>
      i === 3 ? { ...log, address: receipt.to } : log) });
    await expect(getVerifiedFreezeBurnReceipt(transfer, op)).rejects.toThrow("does not match");
    mockRpc.eth.getTransactionReceipt.mockResolvedValueOnce({ ...receipt, logs: receipt.logs.map((log, i) =>
      i === 4 ? { ...log, data: "0x" + "00".repeat(128) } : log) });
    await expect(getVerifiedFreezeBurnReceipt(transfer, op)).rejects.toThrow("did not successfully execute");
    jest.mocked(getBridgeActivation).mockResolvedValueOnce({ bridgeActivationHeight: receipt.blockNumber + 1, nevmStartHeight: 1,
      bridgeRequiresP2MR: false, preparationActive: true, nextBlockHeight: receipt.blockNumber + 1, isTestnet: false });
    await expect(getVerifiedFreezeBurnReceipt(transfer, op)).rejects.toThrow("post-activation");
  });
});

describe("P2MR deposits during contract creation", () => {
  it("recovers the vault event and records it as the transfer source", async () => {
    mockRpc.eth.getTransaction.mockResolvedValue({ ...tx, to: null });
    mockRpc.eth.getTransactionReceipt.mockResolvedValue({
      ...receipt, to: null, contractAddress: bundle.account, logs: [receipt.logs[3]],
    });
    const submitted = await canonicalizeTransferProgress({
      ...transfer, status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS,
      logs: [{ status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS, date: 1,
        payload: { message: "Freeze", data: { hash: txHash } } }],
    });
    expect(submitted.logs[0].payload.data).toEqual({ hash: txHash, freezeLogIndex: 0 });
  });

  it("requires matching creation metadata from the transaction and receipt", async () => {
    mockRpc.eth.getTransaction.mockResolvedValue({ ...tx, to: null });
    await expect(getVerifiedFreezeBurnReceipt(transfer, txHash)).rejects.toThrow("does not match");
    mockRpc.eth.getTransactionReceipt.mockResolvedValue({ ...receipt, to: null, contractAddress: null });
    await expect(getVerifiedFreezeBurnReceipt(transfer, txHash)).rejects.toThrow("does not match");
  });
});
