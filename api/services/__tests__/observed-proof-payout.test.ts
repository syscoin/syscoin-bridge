import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import Web3 from "utils/web3";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import CompleteSysToNevm from "components/Bridge/Steps/CompleteSysToNevm";
jest.mock("@contexts/useConstants", () => ({ useConstants: () => ({
  constants: { explorer: { utxo: "https://utxo.example", nevm: "https://nevm.example" } },
}) }));
import TransferModel, { type Transfer } from "models/transfer";
import relayAbi from "@contexts/Transfer/relay-abi";
import { syscoinTxIdFromWitnessStrippedHex } from "utils/syscoin-txid";

const mockEth = {
  abi: new Web3().eth.abi,
  getBlock: jest.fn<any>(), getBlockNumber: jest.fn<any>(), getPastLogs: jest.fn<any>(),
  getTransaction: jest.fn<any>(), getTransactionReceipt: jest.fn<any>(),
};
jest.mock("utils/get-web3", () => ({ __esModule: true, default: { eth: mockEth } }));
jest.mock("@constants", () => ({
  ERC20_MANAGER_CONTRACT_ADDRESS: "0x2222222222222222222222222222222222222222",
  RELAY_CONTRACT_ADDRESS: "0x3333333333333333333333333333333333333333",
}));
import { findObservedProofPayouts, applyObservedPayout, reconcileObservedPayouts } from "../observed-proof-payout";
import { unfreezeEvent } from "../transfer-completion";
import { getNevmPayoutFinality } from "utils/nevm-payout-finality";

const manager = `0x${"2".repeat(40)}`;
const relay = `0x${"3".repeat(40)}`;
const recipient = `0x${"4".repeat(40)}`;
const rawBurn = "01000000";
const burnHash = syscoinTxIdFromWitnessStrippedHex(rawBurn);
const hash = `0x${"a".repeat(64)}`;
const blockHash = `0x${"b".repeat(64)}`;
const anchor = "c".repeat(64);
const row = (id = "row", sourceTransactionHash = burnHash): Transfer => ({
  id, createdAt: 10, type: "sys-to-nevm", status: "submit-proofs", amount: "0.02",
  historyEvidence: { sourceTransactionHash, nevmAddress: recipient }, nevmAddress: recipient,
  logs: [{ status: "generate-proofs", payload: { data: { nevm_blockhash: anchor } } }],
} as Transfer);
const event = {
  address: manager,
  topics: [mockEth.abi.encodeEventSignature(unfreezeEvent), mockEth.abi.encodeParameter("uint64", "123456"),
    mockEth.abi.encodeParameter("address", recipient)],
  data: mockEth.abi.encodeParameter("uint256", "2000000"), transactionHash: hash, blockNumber: 102, blockHash,
  removed: false, logIndex: 1,
};
const tx = {
  to: relay, hash, blockHash, input: mockEth.abi.encodeFunctionCall(
    relayAbi.find((item) => item.name === "relayTx")!, ["100", `0x${rawBurn}`, "0", [], "0x", "0x", []] as any
  ),
};
const receipt = { to: relay, transactionHash: hash, blockNumber: 102, blockHash, status: true, logs: [event] };
const headers = (finalized: number | null, canonicalHash = blockHash) =>
  mockEth.getBlock.mockImplementation(async (ref: string | number) => {
    if (ref === "finalized") return finalized == null ? null : { number: finalized, hash: blockHash };
    if (typeof ref === "number") return { number: ref, hash: canonicalHash };
    return { number: 100, hash: `0x${anchor}` };
  });
describe("observing a proof already paid on NEVM", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    headers(110);
    mockEth.getBlockNumber.mockResolvedValue(120);
    mockEth.getPastLogs.mockResolvedValue([event]);
    mockEth.getTransaction.mockResolvedValue(tx);
    mockEth.getTransactionReceipt.mockResolvedValue(receipt);
  });

  it("matches the exact source burn even when two withdrawals have the same amount and recipient", async () => {
    const first = row(), other = row("other", "0".repeat(64));
    const observed = await findObservedProofPayouts([first, other], mockEth as any);
    expect(observed.get(first.id)?.transactionHash).toBe(hash);
    expect(observed.has(other.id)).toBe(false);
    expect(mockEth.getPastLogs).toHaveBeenCalledTimes(1);
    expect(mockEth.getPastLogs).toHaveBeenCalledWith({
      address: manager, fromBlock: 101, toBlock: 120, topics: [event.topics[0], event.topics[1], [event.topics[2]]],
    });
    expect(mockEth.getTransaction).toHaveBeenCalledTimes(1);
    headers(101);
    const included = (await reconcileObservedPayouts([first, other], mockEth as any)).get(first.id);
    const detail = applyObservedPayout(first, included);
    expect(detail).toMatchObject({ status: "finalizing", payoutTransactionHash: hash });
    expect(detail.logs).toEqual(first.logs);
    expect(applyObservedPayout({ ...first, logs: [] }, included, true))
      .toMatchObject({ status: "finalizing", payoutTransactionHash: hash, logs: [] });
  });

  it.each([
    ["failed", { ...receipt, status: false }],
    ["foreign relay", { ...receipt, to: recipient }],
    ["wrong hash", { ...receipt, transactionHash: blockHash }],
    ["changed block", { ...receipt, blockHash: hash }],
    ["wrong amount", { ...receipt, logs: [{ ...event, data: mockEth.abi.encodeParameter("uint256", "100") }] }],
    ["forged emitter", { ...receipt, logs: [{ ...event, address: recipient }] }],
  ])("rejects a %s receipt", async (_, invalid) => {
    mockEth.getTransactionReceipt.mockResolvedValue(invalid);
    expect((await findObservedProofPayouts([row()], mockEth as any)).size).toBe(0);
  });

  it("leaves private, completed and reverse transfers alone", async () => {
    const records = [ { ...row(), historyEvidence: undefined }, { ...row(), status: "completed" },
      { ...row(), type: "nevm-to-sys" } ] as Transfer[];
    expect((await findObservedProofPayouts(records, mockEth as any)).size).toBe(0);
    expect(mockEth.getBlock).not.toHaveBeenCalled();
    expect(mockEth.getPastLogs).not.toHaveBeenCalled();
  });

  it("persists only the verified relay hash with a compare-and-set then skips completed transfers", async () => {
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    try {
      const pending = { ...row("durable"), __v: 5 } as Transfer;
      const observed = await reconcileObservedPayouts([pending], mockEth as any);
      expect(save).toHaveBeenCalledWith(expect.objectContaining({
        id: pending.id, __v: 5, status: "submit-proofs", "historyEvidence.sourceTransactionHash": burnHash,
      }), {
        $set: { status: "completed", progressStatus: "completed", updatedAt: expect.any(Number), "historyEvidence.payoutTransactionHash": hash },
        $push: { logs: expect.objectContaining({ status: "submit-proofs", payload: {
          message: "Proof confirmed on NEVM", data: { hash },
        } }) }, $inc: { __v: 1 },
      });
      expect(observed.has(pending.id)).toBe(true);
      mockEth.getPastLogs.mockClear().mockRejectedValue(new Error("RPC unavailable"));
      await reconcileObservedPayouts([{ ...pending, status: "completed" } as Transfer], mockEth as any);
      expect(mockEth.getPastLogs).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it("holds a tip payout until fresh receipt and canonical finality agree", async () => {
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    try {
      const txRow = row("tip-payout");
      headers(101);
      const tip = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(applyObservedPayout(txRow, tip.get(txRow.id))).toMatchObject({ status: "finalizing", payoutTransactionHash: hash });
      expect(save).not.toHaveBeenCalled();
      headers(102);
      mockEth.getTransactionReceipt.mockResolvedValueOnce(null);
      const unavailable = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(applyObservedPayout(txRow, unavailable.get(txRow.id))).toMatchObject({ status: "finalizing" });
      expect(mockEth.getPastLogs).not.toHaveBeenCalledWith(expect.objectContaining({ toBlock: "finalized" }));
      expect(save).not.toHaveBeenCalled();
      const completed = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(applyObservedPayout(txRow, completed.get(txRow.id))).toMatchObject({ status: "completed", payoutTransactionHash: hash });
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it("verifies a saved relay hash for both history and detail without a proof anchor or historical index", async () => {
    const submission = { status: "submit-proofs", payload: { data: { hash } } };
    const pending = { ...row("saved-relay"), status: "finalizing", logs: [submission] } as Transfer;
    const other = { ...row("unrelated-saved-relay", "0".repeat(64)), logs: [submission] } as Transfer;
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    try {
      headers(101);
      mockEth.getPastLogs.mockRejectedValue(new Error("historical index unavailable"));
      mockEth.getBlockNumber.mockRejectedValue(new Error("head unavailable"));
      const page = await reconcileObservedPayouts([pending, other], mockEth as any);
      expect(applyObservedPayout({ ...pending, logs: [] }, page.get(pending.id), true))
        .toMatchObject({ status: "finalizing", payoutTransactionHash: hash, logs: [] });
      expect(page.has(other.id)).toBe(false);
      expect(mockEth.getTransaction).toHaveBeenCalledTimes(1);
      expect(mockEth.getBlockNumber).not.toHaveBeenCalled();
      expect(mockEth.getPastLogs).not.toHaveBeenCalled();
      const detail = await reconcileObservedPayouts([pending], mockEth as any);
      expect(applyObservedPayout(pending, detail.get(pending.id))).toMatchObject({ status: "finalizing", payoutTransactionHash: hash });
      expect(save).not.toHaveBeenCalled();
      headers(102);
      const settled = await reconcileObservedPayouts([pending], mockEth as any);
      expect(settled.get(pending.id)?.finalized).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it("discovers a different canonical relay after the saved relay is orphaned", async () => {
    const pending = { ...row("saved-relay-replacement"), status: "finalizing", logs: [
      ...row().logs, { status: "submit-proofs", payload: { data: { hash } } },
    ] } as Transfer;
    const replacement = `0x${"f".repeat(64)}`, canonical = `0x${"e".repeat(64)}`;
    const replacementEvent = { ...event, transactionHash: replacement, blockHash: canonical, blockNumber: 109 };
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    try {
      headers(101);
      expect((await reconcileObservedPayouts([pending], mockEth as any)).get(pending.id)?.transactionHash).toBe(hash);
      expect(mockEth.getPastLogs).not.toHaveBeenCalled();
      headers(110, canonical);
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(false);
      mockEth.getPastLogs.mockResolvedValue([event, replacementEvent]);
      mockEth.getTransaction.mockResolvedValue({ ...tx, hash: replacement, blockHash: canonical });
      mockEth.getTransactionReceipt.mockImplementation(async (id: string) => id === hash ? null : {
        ...receipt, transactionHash: replacement, blockHash: canonical, blockNumber: 109, logs: [replacementEvent] });
      const settled = await reconcileObservedPayouts([pending], mockEth as any);
      expect(settled.get(pending.id)).toMatchObject({ transactionHash: replacement, finalized: true });
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it("keeps a discovered receipt and a saved submission hash hidden until canonical inclusion is verified", async () => {
    const pending = { ...row("first-canonical-check"), status: "finalizing", logs: [
      ...row().logs, { status: "submit-proofs", payload: { data: { hash } } },
    ] } as Transfer;
    const save = jest.spyOn(TransferModel, "updateOne");
    try {
      mockEth.getBlock.mockImplementation(async (ref: string | number) =>
        ref === `0x${anchor}` ? { number: 100, hash: ref } : null);
      const unchecked = await reconcileObservedPayouts([pending], mockEth as any);
      expect(unchecked.has(pending.id)).toBe(false);
      expect(applyObservedPayout(pending, unchecked.get(pending.id))).not.toHaveProperty("payoutTransactionHash");
      mockEth.getTransactionReceipt.mockResolvedValueOnce(null);
      headers(101);
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(false);
      const included = await reconcileObservedPayouts([pending], mockEth as any);
      expect(included.get(pending.id)).toMatchObject({ transactionHash: hash, finalized: false });
      expect(save).not.toHaveBeenCalled();
    } finally {
      save.mockRestore();
    }
  });

  it.each([
    ["missing", { ...receipt, logs: [] }],
    ["removed", { ...receipt, logs: [{ ...event, removed: true }] }],
    ["mismatched placement", { ...receipt, logs: [{ ...event, blockHash: hash }] }],
    ["wrong amount", { ...receipt, logs: [{ ...event, data: mockEth.abi.encodeParameter("uint256", "1") }] }],
    ["reverted", { ...receipt, status: false }],
  ])("withdraws a verified inclusion on a fresh %s payout and keeps it hidden during a subsequent outage", async (label, invalid) => {
    const pending = row(`invalid-current-${label}`);
    const save = jest.spyOn(TransferModel, "updateOne");
    try {
      headers(101);
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(true);
      mockEth.getTransactionReceipt.mockResolvedValue(invalid);
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(false);
      mockEth.getTransactionReceipt.mockResolvedValue(null);
      mockEth.getBlock.mockRejectedValue(new Error("header unavailable"));
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(false);
      expect(save).not.toHaveBeenCalled();
    } finally {
      save.mockRestore();
    }
  });

  it("retains a provisional payout across a temporary discovery and finality outage", async () => {
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const save = jest.spyOn(TransferModel, "updateOne");
    try {
      const txRow = row("provisional-outage");
      headers(101);
      await reconcileObservedPayouts([txRow], mockEth as any);
      clock.mockReturnValue(17_000);
      mockEth.getPastLogs.mockRejectedValue(new Error("index unavailable"));
      mockEth.getTransactionReceipt.mockRejectedValue(new Error("receipt unavailable"));
      headers(null);
      const outage = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(applyObservedPayout(txRow, outage.get(txRow.id))).toMatchObject({ status: "finalizing", payoutTransactionHash: hash });
      expect(save).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      save.mockRestore();
    }
  });

  it("never checkpoints orphaned payouts even after the original height passes finality", async () => {
    const save = jest.spyOn(TransferModel, "updateOne");
    try {
      const txRow = row("orphan-at-finality");
      headers(101);
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).has(txRow.id)).toBe(true);
      headers(110, hash);
      const checked = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(checked.has(txRow.id)).toBe(false);
      expect(save).not.toHaveBeenCalled();
    } finally {
      save.mockRestore();
    }
  });

  it("shares an orphan observation between transfer detail and a history page during an RPC outage", async () => {
    const pending = row("orphaned-across-views");
    const page = [pending, row("page-neighbor", "0".repeat(64))];
    const save = jest.spyOn(TransferModel, "updateOne");
    try {
      headers(101);
      expect((await reconcileObservedPayouts(page, mockEth as any)).has(pending.id)).toBe(true);
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(true);
      headers(105, hash);
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(false);
      mockEth.getTransactionReceipt.mockResolvedValue(null);
      mockEth.getBlock.mockRejectedValue(new Error("header unavailable"));
      expect((await reconcileObservedPayouts(page, mockEth as any)).has(pending.id)).toBe(false);
      expect(save).not.toHaveBeenCalled();
    } finally {
      save.mockRestore();
    }
  });

  it("keeps an orphan hidden during RPC loss and directly recovers its later re-inclusion without the index", async () => {
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    try {
      const txRow = row("orphan-retry-hint");
      headers(101);
      await reconcileObservedPayouts([txRow], mockEth as any);
      headers(110, hash);
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).has(txRow.id)).toBe(false);
      mockEth.getPastLogs.mockRejectedValue(new Error("index unavailable"));
      mockEth.getTransactionReceipt.mockResolvedValue(null);
      mockEth.getBlock.mockRejectedValue(new Error("node unavailable"));
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).has(txRow.id)).toBe(false);
      expect(save).not.toHaveBeenCalled();
      const included = { ...event, blockHash: hash, blockNumber: 108 };
      mockEth.getTransactionReceipt.mockResolvedValue({ ...receipt, blockHash: hash, blockNumber: 108, logs: [included] });
      // A new receipt following a proven orphan needs its own canonical header.
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).has(txRow.id)).toBe(false);
      mockEth.getPastLogs.mockImplementation(async (filter: { toBlock: string | number }) => {
        if (filter.toBlock === "finalized") return [included];
        throw new Error("index unavailable");
      });
      headers(110, hash);
      const recovered = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(recovered.get(txRow.id)).toMatchObject({ finalized: true, transactionHash: hash, blockNumber: 108 });
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it("hides an old payout when the same transaction reverts in a canonical block and discovers its replacement", async () => {
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    try {
      const txRow = row("orphan-reverted-replacement");
      headers(101);
      await reconcileObservedPayouts([txRow], mockEth as any);
      const newBlock = `0x${"e".repeat(64)}`;
      mockEth.getTransactionReceipt.mockResolvedValue({ ...receipt, blockHash: newBlock, blockNumber: 108, status: false, logs: [] });
      // The old height is temporarily unavailable. The reverted receipt's own
      // canonical inclusion is sufficient to remove the old visible payout.
      mockEth.getBlock.mockImplementation(async (ref: number | string) => ref === 108
        ? { number: 108, hash: newBlock } : null);
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).has(txRow.id)).toBe(false);
      expect(save).not.toHaveBeenCalled();
      const replacement = `0x${"f".repeat(64)}`;
      const replacementEvent = { ...event, transactionHash: replacement, blockHash: newBlock, blockNumber: 109 };
      mockEth.getPastLogs.mockResolvedValue([event, replacementEvent]);
      mockEth.getTransaction.mockImplementation(async (id: string) =>
        id === hash ? tx : { ...tx, hash: replacement, blockHash: newBlock });
      mockEth.getTransactionReceipt.mockImplementation(async (id: string) =>
        id === hash ? receipt : { ...receipt, transactionHash: replacement, blockHash: newBlock, blockNumber: 109, logs: [replacementEvent] });
      headers(110, newBlock);
      const next = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(next.get(txRow.id)).toMatchObject({ finalized: true, transactionHash: replacement });
    } finally {
      save.mockRestore();
    }
  });

  it("retains the original relay hash when a competing payout disappears and discovery is offline", async () => {
    const txRow = row("competing-relays");
    const otherHash = `0x${"f".repeat(64)}`;
    const otherBlock = `0x${"e".repeat(64)}`;
    const competingEvent = { ...event, transactionHash: otherHash, blockHash: otherBlock, blockNumber: 108 };
    const competingReceipt = { ...receipt, ...competingEvent, logs: [competingEvent] };
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    try {
      headers(101);
      await reconcileObservedPayouts([txRow], mockEth as any);
      headers(107, otherBlock);
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).size).toBe(0);

      mockEth.getPastLogs.mockResolvedValue([competingEvent]);
      mockEth.getTransaction.mockResolvedValue({ ...tx, hash: otherHash, blockHash: otherBlock });
      mockEth.getTransactionReceipt.mockImplementation(async (id: string) => id === otherHash ? competingReceipt : null);
      const competing = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(competing.get(txRow.id)).toMatchObject({ transactionHash: otherHash, finalized: false });
      expect(save).not.toHaveBeenCalled();

      const winnerEvent = { ...event, blockNumber: 109 };
      headers(109);
      mockEth.getPastLogs.mockRejectedValue(new Error("discovery offline"));
      mockEth.getTransactionReceipt.mockImplementation(async (id: string) => id === hash
        ? { ...receipt, blockNumber: 109, logs: [winnerEvent] } : null);
      const recovered = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(recovered.get(txRow.id)).toMatchObject({ transactionHash: hash, blockNumber: 109, finalized: true });
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][1]).toMatchObject({ $set: { "historyEvidence.payoutTransactionHash": hash } });
    } finally {
      save.mockRestore();
    }
  });

  it("accepts a re-included payout only at its new canonical finalized placement", async () => {
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    try {
      const txRow = row("re-included");
      headers(101);
      await reconcileObservedPayouts([txRow], mockEth as any);
      const included = { ...event, blockHash: hash, blockNumber: 108 };
      mockEth.getPastLogs.mockResolvedValue([included]);
      mockEth.getTransactionReceipt.mockResolvedValue({ ...receipt, blockHash: hash, blockNumber: 108, logs: [included] });
      headers(105, hash);
      const adjusting = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(adjusting.get(txRow.id)).toMatchObject({ blockHash: hash, blockNumber: 108 });
      expect(save).not.toHaveBeenCalled();
      headers(110, hash);
      const settled = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(settled.get(txRow.id)?.finalized).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it("keeps a payout provisional if finality is unsupported or contradictory, and discards a proven orphan", async () => {
    headers(null);
    expect(await getNevmPayoutFinality(mockEth as any, receipt, event)).toBe("confirming");
    mockEth.getBlock.mockImplementation(async (ref: string | number) => ref === "finalized"
      ? { number: 102, hash } : { number: 102, hash: blockHash });
    expect(await getNevmPayoutFinality(mockEth as any, receipt, event)).toBe("confirming");
    headers(null, hash);
    expect(await getNevmPayoutFinality(mockEth as any, receipt)).toBe("orphaned");
  });

  it("withdraws a prior inclusion when the finalized block at that height contradicts the receipt", async () => {
    const pending = row("conflicting-finalized-header");
    const save = jest.spyOn(TransferModel, "updateOne");
    try {
      headers(101);
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(true);
      mockEth.getBlock.mockImplementation(async (ref: string | number) =>
        ({ number: receipt.blockNumber, hash: ref === "finalized" ? hash : blockHash }));
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(false);
      expect(save).not.toHaveBeenCalled();
    } finally {
      save.mockRestore();
    }
  });

  it("requires exact finality at or below a contradicted height after the relay temporarily moves higher", async () => {
    const pending = row("oscillating-receipt"), higherHash = `0x${"f".repeat(64)}`;
    const check = async () => (await reconcileObservedPayouts([pending], mockEth as any)).get(pending.id);
    const moveReceipt = (blockNumber: number, blockHash: string) => mockEth.getTransactionReceipt.mockResolvedValue({
      ...receipt, blockNumber, blockHash, logs: [{ ...event, blockNumber, blockHash }],
    });
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    try {
      headers(101);
      expect(await check()).toMatchObject({ blockNumber: 102, finalized: false });
      mockEth.getBlock.mockImplementation(async (ref: string | number) =>
        ({ number: 102, hash: ref === "finalized" ? hash : blockHash }));
      expect(await check()).toBeUndefined();
      moveReceipt(108, higherHash);
      headers(null, higherHash);
      expect(await check()).toMatchObject({ blockNumber: 108, finalized: false });
      moveReceipt(101, higherHash);
      expect(await check()).toBeUndefined();
      headers(101, higherHash);
      expect(await check()).toBeUndefined();
      moveReceipt(102, blockHash);
      headers(null);
      expect(await check()).toBeUndefined();
      expect(save).not.toHaveBeenCalled();
      headers(102);
      expect(await check()).toMatchObject({ blockNumber: 102, finalized: true });
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it("checks placement after the finalized read resolves so it sees an intervening reorg", async () => {
    let finishWatermark!: () => void;
    mockEth.getBlock.mockImplementation((ref: string | number) => {
      if (ref === "finalized") return new Promise((resolve) => {
        finishWatermark = () => resolve({ number: 110, hash: blockHash });
      });
      return Promise.resolve({ number: receipt.blockNumber, hash });
    });
    const result = getNevmPayoutFinality(mockEth as any, receipt, event);
    expect(mockEth.getBlock.mock.calls).toEqual([["finalized"]]);
    finishWatermark();
    expect(await result).toBe("orphaned");
    expect(mockEth.getBlock.mock.calls).toEqual([["finalized"], [receipt.blockNumber]]);
  });

  it("withdraws a payout when a finalized log positively identifies another block at the receipt height", async () => {
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    const txRow = row("mixed-finalized-rpc");
    try {
      const otherEvent = { ...event, blockHash: `0x${"d".repeat(64)}`, transactionHash: `0x${"e".repeat(64)}` };
      mockEth.getPastLogs.mockImplementation(async (filter: { toBlock: string | number }) => {
        if (filter.toBlock === "finalized") throw new Error("Range too large");
        return [event];
      });
      const provisional = await reconcileObservedPayouts([txRow], mockEth as any);
      expect(provisional.get(txRow.id)).toMatchObject({ transactionHash: hash, finalized: false });
      expect(mockEth.getPastLogs).toHaveBeenCalledWith({
        fromBlock: receipt.blockNumber, toBlock: "finalized", address: manager, topics: event.topics,
      });
      mockEth.getPastLogs.mockResolvedValue([{ ...otherEvent, transactionHash: "invalid" }]);
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).get(txRow.id)?.finalized).toBe(false);
      mockEth.getPastLogs.mockResolvedValue([otherEvent]);
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).has(txRow.id)).toBe(false);
      mockEth.getPastLogs.mockRejectedValue(new Error("Range unavailable"));
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).has(txRow.id)).toBe(false);
      expect(save).not.toHaveBeenCalled();
      mockEth.getPastLogs.mockResolvedValue([event]);
      expect((await reconcileObservedPayouts([txRow], mockEth as any)).get(txRow.id)?.finalized).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it.each([
    { removed: true }, { removed: undefined }, { address: relay }, { data: "0x00" }, { transactionHash: blockHash },
    { blockNumber: receipt.blockNumber + 1 }, { topics: [event.topics[0]] }, { topics: [...event.topics, hash] },
    { topics: [event.topics[0], event.topics[1], hash] }, { logIndex: event.logIndex + 1 },
  ])("requires the exact unremoved finalized payout event despite a matching receipt and later watermark (%j)", async (difference) => {
    mockEth.getPastLogs.mockResolvedValue([{ ...event, ...difference }]);
    expect(await getNevmPayoutFinality(mockEth as any, receipt, event)).toBe("confirming");
  });

  it("only checks the canonical block for an unavailable receipt", async () => {
    expect(await getNevmPayoutFinality(mockEth as any, receipt)).toBe("confirming");
    expect(mockEth.getBlock.mock.calls).toEqual([[receipt.blockNumber]]);
    expect(mockEth.getPastLogs).not.toHaveBeenCalled();
  });

  it("preserves a concurrent save and an existing conflicting submission hash", async () => {
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 0 } as any);
    try {
      const pending = { ...row("raced"), __v: 17 } as Transfer;
      await reconcileObservedPayouts([pending], mockEth as any);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][0]).toMatchObject({ __v: 17 });
      save.mockClear();
      const recorded = { ...row("existing"), logs: [...row().logs, { status: "submit-proofs", payload: { data: { hash: blockHash } } }] } as Transfer;
      const observed = await reconcileObservedPayouts([recorded], mockEth as any);
      expect(save.mock.calls[0][1]).toMatchObject({ $set: { status: "completed", "historyEvidence.payoutTransactionHash": hash } });
      expect(save.mock.calls[0][1]).not.toHaveProperty("$push");
      const detail = applyObservedPayout(recorded, observed.get(recorded.id));
      expect(detail.logs).toEqual(recorded.logs);
      const html = renderToStaticMarkup(createElement(CompleteSysToNevm, { transfer: detail }));
      expect(html).toContain(`https://nevm.example/tx/${hash}`);
      expect(html).not.toContain(`https://nevm.example/tx/${blockHash}`);
    } finally {
      save.mockRestore();
    }
  });

  it("coalesces repeated unresolved lookups", async () => {
    mockEth.getPastLogs.mockResolvedValue([]);
    const pending = row("not-yet-paid");
    await Promise.all([reconcileObservedPayouts([pending], mockEth as any), reconcileObservedPayouts([pending], mockEth as any)]);
    expect(mockEth.getPastLogs).toHaveBeenCalledTimes(1);
  });

  it("resumes the interrupted transaction when the next poll returns reordered logs", async () => {
    const pending = row("payout-discovery-deadline");
    const ordered = ["1", "a", "3", "4"].map((digit, logIndex) => ({
      ...event, logIndex, transactionHash: `0x${digit.repeat(64)}`,
    }));
    mockEth.getPastLogs.mockResolvedValueOnce(ordered).mockResolvedValue([...ordered].reverse());
    headers(101);
    const deadline = new AbortController();
    const timeout = jest.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      mockEth.getTransaction.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
        deadline.abort();
        throw new Error("discovery deadline exceeded");
      });
      expect((await reconcileObservedPayouts([pending], mockEth as any)).has(pending.id)).toBe(false);
      expect(mockEth.getTransaction.mock.calls).toEqual([[ordered[0].transactionHash], [hash]]);
      expect(mockEth.getTransactionReceipt).not.toHaveBeenCalled();

      clock.mockReturnValue(17_000);
      mockEth.getTransaction.mockClear();
      const recovered = (await reconcileObservedPayouts([pending], mockEth as any)).get(pending.id);
      expect(mockEth.getTransaction.mock.calls).toEqual([[hash]]);
      expect(recovered).toMatchObject({ transactionHash: hash, finalized: false });
    } finally {
      clock.mockRestore();
      timeout.mockRestore();
    }
  });

  it.each([
    { name: "finds the ninth payout on the next discovery pass", outage: false, total: 9 },
    { name: "revisits the ninth payout after a temporary transaction lookup failure", outage: true, total: 17 },
  ])("$name", async ({ name, outage, total }) => {
    const pending = row(name);
    const indexed = Array.from({ length: total }, (_, index) => ({
      ...event, logIndex: index, transactionHash: index === 8 ? hash : `0x${(index + 1).toString(16).padStart(64, "0")}`,
    }));
    const transactions = new Map(indexed.map((log, index) => {
      const sourceBytes = index === 8 ? rawBurn : (index + 1).toString(16).padStart(8, "0");
      const input = mockEth.abi.encodeFunctionCall(
        relayAbi.find((item) => item.name === "relayTx")!, ["100", `0x${sourceBytes}`, "0", [], "0x", "0x", []] as any
      );
      return [log.transactionHash, { ...tx, hash: log.transactionHash, input }];
    }));
    let unavailable = outage;
    mockEth.getTransaction.mockImplementation(async (id: string) => {
      if (id === hash && unavailable) {
        unavailable = false;
        throw new Error("transaction temporarily unavailable");
      }
      return transactions.get(id);
    });
    mockEth.getPastLogs.mockResolvedValue(indexed);
    mockEth.getTransactionReceipt.mockResolvedValue({ ...receipt, logs: [indexed[8]] });
    headers(102);

    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    const refresh = async (pass: number) => {
      clock.mockReturnValue(1_000 + pass * 16_000);
      mockEth.getTransaction.mockClear();
      const result = (await reconcileObservedPayouts([pending], mockEth as any)).get(pending.id);
      expect(mockEth.getTransaction.mock.calls.length).toBeLessThanOrEqual(8);
      return result;
    };
    try {
      expect(await refresh(0)).toBeUndefined();
      expect(mockEth.getTransaction.mock.calls).toEqual(indexed.slice(0, 8).map((log) => [log.transactionHash]));
      expect(mockEth.getTransactionReceipt).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();

      let result = await refresh(1);
      expect(mockEth.getTransaction).toHaveBeenCalledWith(hash);
      if (outage) {
        expect(result).toBeUndefined();
        expect(save).not.toHaveBeenCalled();
        for (let pass = 2; pass <= 4 && !result; pass++) result = await refresh(pass);
      }
      expect(result).toMatchObject({ transactionHash: hash, finalized: true });
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][1]).toMatchObject({ $set: { "historyEvidence.payoutTransactionHash": hash } });
    } finally {
      save.mockRestore();
      clock.mockRestore();
    }
  });

  it("chooses the earliest confirmed proof header independent of draft creation order", async () => {
    const secondAnchor = "e".repeat(64);
    const headerBatch = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify([
      { id: 1, result: { hash: `0x${secondAnchor}`, number: "0x5a" } },
      { id: 0, result: { hash: `0x${anchor}`, number: "0x69" } },
    ])));
    try {
      const firstDraft = row("firstDraft", "0".repeat(64));
      const earlierBurn = row();
      earlierBurn.createdAt = firstDraft.createdAt + 1;
      earlierBurn.logs[0].payload.data.nevm_blockhash = secondAnchor;
      expect((await findObservedProofPayouts([firstDraft, earlierBurn], mockEth as any)).get("row")?.transactionHash).toBe(hash);
      expect(headerBatch).toHaveBeenCalledTimes(1);
      expect(mockEth.getPastLogs).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 91 }));
    } finally {
      headerBatch.mockRestore();
    }
  });

  it("serves a verified payout when checkpoint storage is temporarily unavailable", async () => {
    const save = jest.spyOn(TransferModel, "updateOne").mockRejectedValue(new Error("DB write unavailable"));
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await reconcileObservedPayouts([row("write-outage")], mockEth as any)).has("write-outage")).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      save.mockRestore();
    }
  });

  it("uses one historical index page for distant transfers and still verifies the returned transaction", async () => {
    const explorer = process.env.NEVM_EXPLORER;
    process.env.NEVM_EXPLORER = "https://explorer.example";
    const late = { ...event, blockNumber: 9000 };
    const index = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ result: [late] })));
    try {
      mockEth.getBlockNumber.mockResolvedValue(9010);
      mockEth.getTransactionReceipt.mockResolvedValue({ ...receipt, blockNumber: late.blockNumber, logs: [late] });
      const otherRecipient = `0x${"5".repeat(40)}`;
      const other = row("second");
      other.nevmAddress = otherRecipient;
      other.historyEvidence!.nevmAddress = otherRecipient;
      const observed = await findObservedProofPayouts([row(), other], mockEth as any);
      expect(observed.size).toBe(1);
      expect(observed.has("row")).toBe(true);
      expect(index).toHaveBeenCalledTimes(1);
      expect(new URL(index.mock.calls[0][0].toString()).searchParams.get("address")).toBe(manager);
      expect(mockEth.getPastLogs).not.toHaveBeenCalled();
      expect(mockEth.getTransactionReceipt).toHaveBeenCalledWith(hash);
    } finally {
      index.mockRestore();
      if (explorer === undefined) delete process.env.NEVM_EXPLORER;
      else process.env.NEVM_EXPLORER = explorer;
    }
  });

  it("falls back to a bounded RPC range when the explorer is offline", async () => {
    const explorer = process.env.NEVM_EXPLORER;
    process.env.NEVM_EXPLORER = "https://explorer.example";
    const index = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    try {
      mockEth.getBlockNumber.mockResolvedValue(9010);
      expect((await findObservedProofPayouts([row()], mockEth as any)).get("row")?.transactionHash).toBe(hash);
      expect(mockEth.getPastLogs).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 101, toBlock: 2148 }));
    } finally {
      index.mockRestore();
      if (explorer === undefined) delete process.env.NEVM_EXPLORER;
      else process.env.NEVM_EXPLORER = explorer;
    }
  });

  it.each(["offline", "saturated"])("scans later RPC windows when the historical explorer is %s", async (mode) => {
    const explorer = process.env.NEVM_EXPLORER;
    process.env.NEVM_EXPLORER = "https://explorer.example";
    const fullPage = Array.from({ length: 1000 }, (_, index) => ({
      ...event, logIndex: index, transactionHash: `0x${(index + 1).toString(16).padStart(64, "0")}`,
      data: mockEth.abi.encodeParameter("uint256", "1"),
    }));
    const index = jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (mode === "offline") throw new Error("offline");
      return new Response(JSON.stringify({ result: fullPage }));
    });
    const pending = row(`later-rpc-window-${mode}`);
    const late = { ...event, blockNumber: 3100 };
    headers(late.blockNumber);
    mockEth.getBlockNumber.mockResolvedValue(4196);
    mockEth.getPastLogs.mockImplementation(async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) =>
      fromBlock <= late.blockNumber && late.blockNumber <= toBlock ? [late] : []);
    mockEth.getTransactionReceipt.mockResolvedValue({ ...receipt, blockNumber: late.blockNumber, logs: [late] });
    if (mode === "saturated") mockEth.getTransactionReceipt.mockResolvedValueOnce(null);

    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000);
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    const readWindow = async (fromBlock: number, toBlock: number) => {
      clock.mockReturnValue(Date.now() + 16_000);
      mockEth.getPastLogs.mockClear();
      const result = (await reconcileObservedPayouts([pending], mockEth as any)).get(pending.id);
      expect(mockEth.getPastLogs.mock.calls).toEqual([[expect.objectContaining({ fromBlock, toBlock })]]);
      return result;
    };
    try {
      expect(await readWindow(101, 2148)).toBeUndefined();
      expect(mockEth.getTransaction).not.toHaveBeenCalled();
      let result = await readWindow(2149, 4196);
      if (mode === "saturated") {
        expect(result).toBeUndefined();
        expect(mockEth.getTransactionReceipt).toHaveBeenCalledWith(hash);
        expect(save).not.toHaveBeenCalled();
        expect(await readWindow(101, 2148)).toBeUndefined();
        result = await readWindow(2149, 4196);
      }
      expect(result).toMatchObject({ transactionHash: hash, blockNumber: late.blockNumber, finalized: true });
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
      clock.mockRestore();
      index.mockRestore();
      if (explorer === undefined) delete process.env.NEVM_EXPLORER;
      else process.env.NEVM_EXPLORER = explorer;
    }
  });

  it("never takes a provider error as evidence of completion", async () => {
    mockEth.getPastLogs.mockRejectedValue(new Error("TX already processed"));
    expect((await findObservedProofPayouts([row()], mockEth as any)).size).toBe(0);
  });
});
