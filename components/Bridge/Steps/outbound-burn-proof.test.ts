import { afterEach, expect, it, jest } from "@jest/globals";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { COMMON_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS as Step } from "@contexts/Transfer/types";
import { readTransferDetail } from "utils/transfer-detail";
import Confirm from "./ConfirmUTXOTransaction";
import Generate from "./GenerateProofs";
import Complete from "./CompleteSysToNevm";

const tx = "ab".repeat(32);
const rpc = "https://utxo.example";
const mockSave = jest.fn<(transfer: ITransfer) => void>();
const mockLookup = jest.fn((id?: string) => ({ isFetched: true, data: { txid: id, confirmations: 2 } }));
const mockProof = jest.fn(async (_url: string, _hash: string): Promise<unknown> => ({ result: { transaction: "00" } }));
const mockRefetch = jest.fn();
let mockProofState: "loading" | "error" | "success" = "loading";
let mockTransfer: ITransfer;
let mockQuery: { enabled: boolean; run: () => Promise<unknown>; onSuccess: (value: unknown) => void };

jest.mock("react", () => ({
  ...jest.requireActual<typeof import("react")>("react"),
  useEffect: (effect: () => void) => {
    if (mockTransfer?.status === Step.CONFIRM_BURN_SYSX) effect();
  },
}));
jest.mock("../context/TransferContext", () => ({ useTransfer: () => ({ transfer: mockTransfer, saveTransfer: mockSave }) }));
jest.mock("../hooks/useUtxoTransaction", () => ({ useUtxoTransaction: (id?: string) => mockLookup(id) }));
jest.mock("../hooks/sponsored-utxo", () => ({}));
jest.mock("./WalletBurnRecovery", () => ({}));
jest.mock("@contexts/useConstants", () => ({ useConstants: () => ({ constants: {
  rpc: { utxo: rpc }, explorer: { utxo: rpc, nevm: "https://nevm.example" },
} }) }));
jest.mock("react-query", () => ({
  useQuery: (_key: unknown, run: typeof mockQuery.run, options: Omit<typeof mockQuery, "run">) => {
    mockQuery = { ...options, run };
    return {
      isFetched: mockProofState !== "loading",
      isError: mockProofState === "error",
      isSuccess: mockProofState === "success",
      refetch: mockRefetch,
    };
  },
}));
jest.mock("syscoinjs-lib", () => ({ utils: {
  fetchBackendSPVProof: (url: string, hash: string) => mockProof(url, hash),
} }));

afterEach(() => {
  mockProofState = "loading";
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

const refetch = async (status: Step, data: Record<string, string>) => {
  const id = "outbound-refetch";
  jest.spyOn(global, "fetch").mockResolvedValueOnce(Response.json({
    id, type: "sys-to-nevm", status, utxoAddress: "source", nevmAddress: "recipient", amount: "2",
    logs: [
      { status: Step.BURN_SYSX, date: 1, payload: { data: { error: "Cancelled" }, message: "Earlier attempt" } },
      { status: Step.BURN_SYSX, date: 2, payload: { data, message: "Saved burn" } },
    ],
  }));
  return readTransferDetail(id);
};
const generate = () => renderToStaticMarkup(createElement(Generate, { successStatus: Step.SUBMIT_PROOFS }));

it.each(["tx", "txid"])("resumes a refetched %s through confirmation and the proof request", async field => {
  mockTransfer = await refetch(Step.CONFIRM_BURN_SYSX, { [field]: tx.toUpperCase() });
  renderToStaticMarkup(createElement(Confirm, {
    sourceStatus: Step.BURN_SYSX, successStatus: Step.GENERATE_PROOFS,
    invalidStateMessage: "Missing burn", loadingMessage: "Waiting",
  }));
  expect(mockLookup).toHaveBeenCalledWith(tx);
  expect(mockSave).toHaveBeenCalledTimes(1);
  mockTransfer = mockSave.mock.calls[0][0];
  expect(mockTransfer.status).toBe(Step.GENERATE_PROOFS);
  expect(generate()).toContain("Generating proof");
  expect(mockQuery.enabled).toBe(true);
  mockQuery.onSuccess(await mockQuery.run());
  expect(mockProof).toHaveBeenCalledWith(rpc, tx);
  expect(mockProof).toHaveBeenCalledTimes(1);
  const saved = mockSave.mock.calls[1][0];
  expect(saved.status).toBe(Step.SUBMIT_PROOFS);
  const logs = saved.logs.filter(log => log.status === Step.BURN_SYSX);
  expect(logs.filter(log => log.payload.data.tx)).toHaveLength(1);
  expect(logs.filter(log => log.payload.data.txid)).toHaveLength(1);
});

it("looks up the proof directly after a refresh at generate-proofs with only a confirmed ID", async () => {
  mockTransfer = await refetch(Step.GENERATE_PROOFS, { txid: tx.toUpperCase() });
  expect(generate()).toContain("Generating proof");
  expect(mockQuery.enabled).toBe(true);
  mockQuery.onSuccess(await mockQuery.run());
  expect(mockProof).toHaveBeenCalledWith(rpc, tx);
  const { logs } = mockSave.mock.calls[0][0];
  expect(logs.slice(0, 2)).toEqual(mockTransfer.logs);
  expect(logs[2]).toMatchObject({ status: Step.BURN_SYSX, payload: { data: { tx } } });
  expect(logs[3]).toMatchObject({ status: Step.GENERATE_PROOFS });
});

it("links the recorded burn on the completed transfer", async () => {
  const transfer = await refetch(Step.GENERATE_PROOFS, { txid: tx.toUpperCase() });
  transfer.status = COMMON_STATUS.COMPLETED;
  transfer.payoutTransactionHash = "0x" + "cd".repeat(32);
  expect(renderToStaticMarkup(createElement(Complete, { transfer }))).toContain('href="' + rpc + '/tx/' + tx + '"');
});

it("keeps proof lookup disabled without a usable outbound burn ID", async () => {
  mockTransfer = await refetch(Step.GENERATE_PROOFS, { txid: "incomplete" });
  expect(generate()).toContain("SYSX burn transaction data is missing.");
  expect(mockQuery.enabled).toBe(false);
  expect(mockProof).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
});

it("offers a proof-only retry on error, then saves the same burn exactly once", async () => {
  mockTransfer = await refetch(Step.GENERATE_PROOFS, { txid: tx });
  mockProofState = "error";
  const error = generate();
  expect(error).toContain("Retry proof");
  expect(error).not.toContain("Proof generated.");
  expect(mockSave).not.toHaveBeenCalled();

  const alert = Generate({ successStatus: Step.SUBMIT_PROOFS }) as ReactElement;
  alert.props.action.props.onClick();
  expect(mockRefetch).toHaveBeenCalledTimes(1);
  expect(mockSave).not.toHaveBeenCalled();

  const proof = { transaction: "00", blockhash: "11".repeat(32), nevm_blockhash: "22".repeat(32) };
  mockProof.mockResolvedValueOnce({ result: JSON.stringify(proof) });
  mockQuery.onSuccess(await mockQuery.run());
  expect(mockProof).toHaveBeenCalledWith(rpc, tx);
  expect(mockSave).toHaveBeenCalledTimes(1);
  const saved = mockSave.mock.calls[0][0];
  expect(saved.status).toBe(Step.SUBMIT_PROOFS);
  expect(saved.logs.at(-1)?.payload.data).toEqual(proof);
  mockProofState = "success";
  expect(generate()).toContain("Proof generated.");
});

it.each([null, {}, { result: null }, { result: "{" }, { result: "{}" }, { result: { transaction: "" } },
  { result: { transaction: "00" }, error: "Unavailable" }])(
  "keeps an unusable proof response in the query error path %#", async response => {
    mockTransfer = await refetch(Step.GENERATE_PROOFS, { tx });
    mockProof.mockResolvedValueOnce(response);
    generate();
    await expect(mockQuery.run()).rejects.toThrow();
    expect(mockSave).not.toHaveBeenCalled();
  }
);
