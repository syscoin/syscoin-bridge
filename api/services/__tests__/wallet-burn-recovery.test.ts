import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import type { ITransfer } from "@contexts/Transfer/types";
import { SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { utils, UTXOTransaction } from "syscoinjs-lib";
import TransferModel from "models/transfer";
import SponsorWalletTransactions from "models/sponsor-wallet-transactions";
import { retryWalletFundedBurn } from "components/Bridge/wallet-funded-burn-recovery";
import { verifyTransferSigningIntent } from "components/Bridge/transfer-signing-intent";
import handler from "pages/api/transfer/[id]/sponsored-utxo";
import { checkBridgeDepositAccount } from "../bridge-activation";
import { TransferService } from "../transfer";
import original from "./fixtures/pali-p2mr-wallet-burn.json";
import payment from "./fixtures/pali-p2mr-sponsored-burn.json";

jest.mock("lib/mongodb", () => ({ __esModule: true, default: jest.fn(async () => {}) }));
jest.mock("../bridge-activation", () => ({ ...jest.requireActual<typeof import("../bridge-activation")>("../bridge-activation"), checkBridgeDepositAccount: jest.fn() }));
jest.mock("utils/transfer-write-token", () => ({ getTransferWriteToken: () => "test-write-token" }));
jest.mock("components/Bridge/transfer-signing-intent", () => ({
  ...jest.requireActual<typeof import("components/Bridge/transfer-signing-intent")>("components/Bridge/transfer-signing-intent"),
  verifyTransferSigningIntent: jest.fn(),
}));

const network = utils.syscoinNetworks.testnet;
const psbt = utils.importPsbtFromJson(original, network).psbt;
for (let n = 0; n < psbt.txInputs.length; n++) psbt.updateInput(n, { finalScriptWitness: Buffer.from([1, 1, 81]) });
const signed: UTXOTransaction = { ...original, psbt: psbt.toBase64() };
const tx = psbt.extractTransaction();
const txid = tx.getId();
const status = SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX;
const transfer: ITransfer = { id: "recorded-wallet-burn", status, type: "sys-to-nevm", amount: "0.1", version: "v2",
  nevmAddress: "0x"+"11".repeat(20), utxoAddress: payment.address, utxoXpub: payment.address, utxoAssetType: "sysx",
  createdAt: 1, agreedToTerms: true, logs: [{date: 2, status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
    payload: {message: "Burn SYSX", data: {tx: txid}}}] };
const oldTestnet = process.env.IS_TESTNET, oldBlockbook = process.env.UTXO_RPC_URL;
let coreState: "missing" | "orphan" | "live" | "offline";
let archive: string | undefined;
const walletRow = { status: "user-funded", walletBurnVersion: 1, walletBurnPsbt: JSON.stringify(original) };

function sendRoute(body: unknown) {
  let code = 0, payload: unknown;
  const res = {setHeader: jest.fn(), status: (c: number) => {code = c;return res;}, json: (p: unknown) => {payload = p;} };
  const req = {method: "POST", query: {id: transfer.id}, headers: {authorization:"Bearer test-write-token"}, body};
  return Promise.resolve(handler(req as any, res as any)).then(() => Response.json(payload,{status:code}));
}

beforeEach(() => {
  process.env.IS_TESTNET = "true"; process.env.UTXO_RPC_URL = "https://blockbook.example";
  coreState = "missing"; archive = undefined;
  jest.spyOn(TransferService.prototype, "getAuthorizedTransfer").mockImplementation(async (id, token) => {
    expect(id).toBe(transfer.id); expect(token).toEqual(["test-write-token"]); return transfer;
  });
  jest.spyOn(SponsorWalletTransactions, "findOne").mockImplementation((async (filter: any) =>
    filter.status === "user-funded" || (filter.action === "burn-sysx" && filter.$or?.some((candidate: any) => candidate.transferId === transfer.id)) ? walletRow : null) as any);
  jest.spyOn(TransferModel,"findOne").mockImplementation((() => ({
    select: () => ({lean: async () => archive ? {pendingOutboundBurnRaw: archive} : {}}),
  })) as any);
  jest.mocked(verifyTransferSigningIntent).mockResolvedValue(transfer as any);
  jest.spyOn(utils, "sendRawTransaction").mockImplementation(async (_base: string, hex: string) => {
    expect(hex).toBe(tx.toHex()); coreState = "live"; return {result: txid};
  });
  jest.spyOn(global, "fetch").mockImplementation(async (url, options) => {
    const path = new URL(String(url), "https://bridge.example").pathname;
    if (path.endsWith("/sponsored-utxo")) return sendRoute(JSON.parse(String(options?.body)));
    if (path.endsWith("/tx-specific/"+txid)) {
      if (coreState === "offline") return Response.json({error:"node unavailable"}, {status: 503});
      if (coreState === "live") return Response.json({txid, hex:tx.toHex()});
      if (coreState === "orphan") return Response.json({txid, hex:tx.toHex(), blockhash:"ab".repeat(32), confirmations:0});
    }
    const hash = path.split("/").pop()!.split("?")[0];
    return Response.json({error:`Transaction '${hash}' not found`}, {status:400});
  });
});
afterEach(() => {
  jest.restoreAllMocks(); jest.clearAllMocks();
  if (oldTestnet === undefined) delete process.env.IS_TESTNET; else process.env.IS_TESTNET=oldTestnet;
  if (oldBlockbook === undefined) delete process.env.UTXO_RPC_URL; else process.env.UTXO_RPC_URL=oldBlockbook;
});

it.each(["orphan","archived"] as const)("replays the exact %s bytes, and subsequent confirmation checks see the live submission", async source => {
  if (source==="orphan") coreState="orphan"; else archive=tx.toHex();
  const sign = jest.fn(async () => signed);
  await retryWalletFundedBurn(transfer,txid,network,sign);
  await retryWalletFundedBurn(transfer,txid,network,sign);
  expect(sign).not.toHaveBeenCalled();
  expect(utils.sendRawTransaction).toHaveBeenCalledTimes(1);
  expect(checkBridgeDepositAccount).toHaveBeenCalledTimes(1);
});

it("re-signs only the saved inputs after total eviction of a historical record without archived bytes", async () => {
  const sign=jest.fn(async () => signed);
  await retryWalletFundedBurn(transfer,txid,network,sign);
  expect(sign).toHaveBeenCalledWith(original,transfer.utxoXpub);
  expect(utils.sendRawTransaction).toHaveBeenCalledWith("https://blockbook.example",tx.toHex());
  expect(checkBridgeDepositAccount).toHaveBeenCalledTimes(2);
});

it("rejects a changed signed transaction id before broadcasting and before the backend dispatch", async () => {
  const changed=utils.importPsbtFromJson(original,network).psbt;
  changed.updateInput(0,{finalScriptSig:Buffer.from([81])});
  changed.updateInput(1,{finalScriptWitness:Buffer.from([1,1,81])});
  const different={...original,psbt:changed.toBase64()};
  const sign=jest.fn(async()=>different);
  await expect(retryWalletFundedBurn(transfer,txid,network,sign)).rejects.toThrow("different transaction id");
  const response=await sendRoute({action:"reconcile-submission",txid,transaction:different});
  expect(response.ok).toBe(false);
  expect(utils.sendRawTransaction).not.toHaveBeenCalled();
});

it("requires a recorded hash and refuses dispatch or signing on an uncertain node or closed deposit rule", async () => {
  const sign=jest.fn(async()=>signed);
  const wrong=await sendRoute({action:"reconcile-submission",txid:"cd".repeat(32),transaction:signed});
  expect(wrong.status).toBe(400);
  coreState="offline";
  await expect(retryWalletFundedBurn(transfer,txid,network,sign)).rejects.toThrow();
  coreState="orphan";jest.mocked(checkBridgeDepositAccount).mockRejectedValueOnce(new Error("cutoff reached"));
  await expect(retryWalletFundedBurn(transfer,txid,network,sign)).rejects.toThrow("cutoff reached");
  expect(sign).not.toHaveBeenCalled(); expect(utils.sendRawTransaction).not.toHaveBeenCalled();
});

const unsaved: ITransfer = { ...transfer, status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX, logs: [] };

it.each(["missing", "live", "orphan"] as const)("recovers a wallet burn (%s) before the first progress save", async state => {
  jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(unsaved);
  jest.mocked(verifyTransferSigningIntent).mockResolvedValue(unsaved as any);
  coreState = state;
  const sign = jest.fn(async () => signed);
  const check = await sendRoute({action: "reconcile-submission", txid});
  expect(check.status).toBe(200);
  const recovered = await check.json();
  expect(recovered).toMatchObject({ walletFunded: true, txid });
  if (state === "missing") expect(recovered.psbt).toEqual(original);
  else expect(recovered.psbt).toBeUndefined();
  expect(utils.sendRawTransaction).toHaveBeenCalledTimes(state === "orphan" ? 1 : 0);
  await retryWalletFundedBurn(unsaved, txid, network, sign);
  await retryWalletFundedBurn(unsaved, txid, network, sign);
  expect(sign).toHaveBeenCalledTimes(state === "missing" ? 1 : 0);
  expect(utils.sendRawTransaction).toHaveBeenCalledTimes(state === "live" ? 0 : 1);
  expect(unsaved.logs).toEqual([]);
});

it("requires the exact durable wallet template for an unrecorded burn", async () => {
  jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(unsaved);
  const reconcile = (hash = txid) => sendRoute({action: "reconcile-submission", txid: hash});
  expect((await reconcile("aa".repeat(32))).status).toBe(400);
  expect(global.fetch).not.toHaveBeenCalled();
  for (const row of [null, { ...walletRow, status: "pending" }, { ...walletRow, walletBurnVersion: 0 },
      { ...walletRow, walletBurnPsbt: undefined }]) {
    jest.mocked(SponsorWalletTransactions.findOne).mockResolvedValueOnce(row as any);
    expect((await reconcile()).status).toBe(400);
  }
  jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue({ ...unsaved, amount: "0.2" });
  expect((await reconcile()).status).toBe(400);
  expect(global.fetch).not.toHaveBeenCalled();
  expect(utils.sendRawTransaction).not.toHaveBeenCalled();
});

it("does not extend unrecorded recovery to other steps or replace an existing burn ID", async () => {
  for (const candidate of [{ ...unsaved, type: "nevm-to-sys" }, { ...unsaved, status: "burn-sys" },
      { ...unsaved, logs: [{ status: "burn-sysx", payload: { data: { tx: "ef".repeat(32) } } }] }]) {
    jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(candidate as ITransfer);
    expect((await sendRoute({action: "reconcile-submission", txid})).status).toBe(400);
  }
  expect(SponsorWalletTransactions.findOne).not.toHaveBeenCalled();
  expect(utils.sendRawTransaction).not.toHaveBeenCalled();
});

it("retains the original burn when a pre-save recovery loses its node or hits the bridge cutoff", async () => {
  jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(unsaved);
  const sign = jest.fn(async () => signed);
  coreState = "offline";
  await expect(retryWalletFundedBurn(unsaved, txid, network, sign)).rejects.toThrow();
  coreState = "missing";
  jest.mocked(checkBridgeDepositAccount).mockRejectedValueOnce(new Error("cutoff reached"));
  await expect(retryWalletFundedBurn(unsaved, txid, network, sign)).rejects.toThrow("cutoff reached");
  expect(sign).not.toHaveBeenCalled();
  expect(utils.sendRawTransaction).not.toHaveBeenCalled();
});

it("checks the selected Frame payment account again before asking Pali to sign", async () => {
  jest.mocked(TransferService.prototype.getAuthorizedTransfer).mockResolvedValue(unsaved);
  jest.mocked(verifyTransferSigningIntent).mockResolvedValue({ ...unsaved, frame: {} } as any);
  const sign = jest.fn(async () => signed);
  const otherWallet = { connectedAccount: "another-account" } as any;
  await expect(retryWalletFundedBurn(unsaved, txid, network, sign, otherWallet)).rejects.toThrow("matching P2MR");
  expect(sign).not.toHaveBeenCalled();
  expect(utils.sendRawTransaction).not.toHaveBeenCalled();
});

it("rejects a different transaction before prompting the wallet even if the amount and recipient match", async () => {
  const wrong = "dd".repeat(32);
  jest.mocked(verifyTransferSigningIntent).mockResolvedValue(unsaved as any);
  jest.mocked(global.fetch).mockResolvedValueOnce(Response.json({
    sponsored: false, walletFunded: true, txid: wrong, psbt: original,
  }));
  const sign = jest.fn(async () => signed);
  await expect(retryWalletFundedBurn(unsaved, wrong, network, sign)).rejects.toThrow("transaction ID changed");
  expect(sign).not.toHaveBeenCalled();
  expect(utils.sendRawTransaction).not.toHaveBeenCalled();
});
