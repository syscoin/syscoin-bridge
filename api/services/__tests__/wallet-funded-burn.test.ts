import { afterEach, expect, it, jest } from "@jest/globals";
import { utils } from "syscoinjs-lib";
import SponsorWalletTransactions from "models/sponsor-wallet-transactions";
import SponsorWalletService from "../sponsor-wallet";
import { findWalletBurnSpend } from "../wallet-burn-spend";
import { ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import fixture from "./fixtures/pali-p2mr-sponsored-burn.json";


const base = "https://blockbook.example";
const network = utils.syscoinNetworks.testnet;
const { bitcoinjs } = utils;
const transfer: ITransfer = { id: "wallet-burn", status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX, type: "sys-to-nevm",
  version: "v2", amount: "0.1", utxoAddress: fixture.address, utxoXpub: fixture.address, utxoAssetType: "sysx",
  nevmAddress: "0x" + "11".repeat(20), createdAt: 1, logs: [], agreedToTerms: true };
const oldTestnet = process.env.IS_TESTNET;
const oldBlockbook = process.env.UTXO_RPC_URL;
afterEach(() => {
  jest.restoreAllMocks();
  if (oldTestnet === undefined) delete process.env.IS_TESTNET; else process.env.IS_TESTNET = oldTestnet;
  if (oldBlockbook === undefined) delete process.env.UTXO_RPC_URL; else process.env.UTXO_RPC_URL = oldBlockbook;
});

it("durably selects one wallet-funded PSBT across tabs, rejection, propagation delay, and a lost response", async () => {
  process.env.UTXO_RPC_URL = base;
  process.env.IS_TESTNET = "true";
  const script = bitcoinjs.address.toOutputScript(fixture.address, network);
  const parent = (tag: number, value: bigint) => {
    const tx = new bitcoinjs.Transaction();
    tx.addInput(Buffer.alloc(32, tag), 0); tx.addOutput(script, value);
    return tx;
  };
  const asset = parent(1, BigInt(546));
  asset.version = 142;
  asset.addOutput(Buffer.from("6a070186c340010008", "hex"), BigInt(0));
  const fee = parent(2, BigInt(1000000));
  let availableFee = fee;
  let confirmedConflict: string | undefined;
  const transactions = new Map([asset, fee].map(tx => [tx.getId(), tx]));
  let unavailable = false;
  const coreStates = new Map<string, Record<string, unknown>>();
  const blockhash = "ab".repeat(32);
  let selections = 0;
  jest.spyOn(global, "fetch").mockImplementation(async url => {
    if (String(url) === base + "/api/v2/") return Response.json({
      blockbook: { inSync: true }, backend: { chain: "test", blocks: 100, headers: 100, p2mr: {
        genesisHash: "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222", nextBlockHeight: 101,
        preparationActive: true, bridgeRequiresP2MR: true, shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1",
      } },
    });
    if (unavailable) throw new Error("offline");
    if (String(url).endsWith("/utxo/" + fixture.address)) {
      selections++;
      return Response.json([{ txid: asset.getId(), vout: 0, value: "546", confirmations: 6,
        assetInfo: { assetGuid: "123456", value: "10000000" } }, { txid: availableFee.getId(), vout: 0, value: "1000000", confirmations: 6 }]);
    }
    const id = String(url).split("/").pop()!.split("?")[0];
    const tx = transactions.get(id);
    if (tx && String(url).includes("/tx-specific/")) {
      return Response.json({ txid: id, hex: tx.toHex(), ...(coreStates.get(id) ?? { blockhash, confirmations: 6 }) });
    }
    return tx ? Response.json({ txid: id, hex: tx.toHex(), confirmations: 6,
      vout: [{ n: 0, spentTxId: id === fee.getId() ? confirmedConflict : undefined }] }) :
      Response.json({ error: "Transaction '" + id + "' not found" }, { status: 400 });
  });
  const row: any = { status: "user-funded", walletBurnVersion: 1, transaction: {} };
  const read = jest.spyOn(SponsorWalletTransactions, "findOne").mockImplementation((async () => ({ ...row })) as any);
  let lostAck = false;
  const persist = jest.spyOn(SponsorWalletTransactions, "updateOne").mockImplementation((async (filter: any, update: any, options: any) => {
    if (update.$unset) {
      expect(filter.walletBurnPsbt).toBe(row.walletBurnPsbt);
      delete row.walletBurnPsbt;
      return { matchedCount: 1 };
    }
    expect(filter.walletBurnPsbt).toEqual({ $exists: false });
    expect(options.writeConcern).toEqual({ w: "majority", j: true });
    if (row.walletBurnPsbt) return { matchedCount: 0 };
    row.walletBurnPsbt = update.$set.walletBurnPsbt;
    if (lostAck) { lostAck = false; throw new Error("write acknowledgement lost"); }
    return { matchedCount: 1 };
  }) as any);
  const prepare = () => new SponsorWalletService().selectUserFundedOutboundBurn(transfer, true);
  const tabs = await Promise.allSettled([prepare(), prepare()]);
  expect(tabs.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(tabs.filter(r => r.status === "rejected")).toHaveLength(1);
  expect(persist).toHaveBeenCalledTimes(2);
  const selectionsAtDispatch = selections;
  const saved = JSON.parse(row.walletBurnPsbt);
  const { psbt } = utils.importPsbtFromJson(saved, network);
  expect(psbt.txInputs).toHaveLength(2);
  for (const [index, input] of psbt.txInputs.entries()) {
    const previous = bitcoinjs.Transaction.fromBuffer(psbt.data.inputs[index].nonWitnessUtxo);
    expect(previous.getHash()).toEqual(input.hash);
    expect(previous.outs[input.index].script).toEqual(script);
  }
  await expect(prepare()).resolves.toMatchObject({ psbt: saved, userFundingAuthorized: true });
  unavailable = true;
  await expect(prepare()).rejects.toThrow("Unable to verify the existing wallet burn");
  unavailable = false;
  const included = psbt.extractTransaction(true, true);
  const outputs = included.outs.reduce((total: bigint, out: { value: bigint }) => total + out.value, BigInt(0));
  expect(BigInt(1000546) - outputs).toBe(BigInt(31900));
  const payload = bitcoinjs.script.decompile(included.outs.find((o: { script: Uint8Array }) => o.script[0] === 0x6a).script)[1];
  const decoded = require("syscointx-js").bufferUtils.deserializeAllocationBurn(Buffer.from(payload), true);
  expect(decoded.ethaddress.toString("hex")).toBe(transfer.nevmAddress!.slice(2));
  expect(decoded.allocation[0].values[0].value.toString()).toBe("10000000");
  transactions.set(included.getId(), included);
  const confirmed = () => new SponsorWalletService().getConfirmedOutboundBurn(transfer.id);
  coreStates.set(included.getId(), { blockhash, confirmations: 0 });
  await expect(prepare()).resolves.toMatchObject({ psbt: saved, userFundingAuthorized: true });
  expect(JSON.parse(row.walletBurnPsbt)).toEqual(saved);
  await expect(confirmed()).resolves.toBeUndefined();
  coreStates.set(included.getId(), {});
  await expect(prepare()).resolves.toMatchObject({ txid: included.getId() });
  await expect(confirmed()).resolves.toBeUndefined();
  coreStates.delete(included.getId());
  await expect(prepare()).resolves.toMatchObject({ txid: included.getId() });
  await expect(confirmed()).resolves.toBe(included.getId());
  expect(selections).toBe(selectionsAtDispatch);

  transactions.delete(included.getId());
  const otherSpend = new bitcoinjs.Transaction();
  otherSpend.addInput(fee.getHash(), 0);
  otherSpend.addOutput(script, BigInt(950000));
  confirmedConflict = otherSpend.getId();
  transactions.set(confirmedConflict!, otherSpend);
  availableFee = parent(3, BigInt(1000000));
  transactions.set(availableFee.getId(), availableFee);
  coreStates.set(confirmedConflict!, { blockhash, confirmations: 0 });
  await expect(prepare()).resolves.toMatchObject({ psbt: saved });
  expect(selections).toBe(selectionsAtDispatch);
  coreStates.delete(confirmedConflict!);
  lostAck = true;
  await expect(prepare()).rejects.toThrow("write acknowledgement lost");
  const replacement = JSON.parse(row.walletBurnPsbt);
  expect(replacement.psbt).not.toEqual(saved.psbt);
  await expect(prepare()).resolves.toMatchObject({ psbt: replacement, userFundingAuthorized: true });
  expect(selections).toBe(selectionsAtDispatch + 1);
  expect(read).toHaveBeenLastCalledWith(expect.anything(), null, { readConcern: { level: "majority" }, readPreference: "primary" });
});

it("resolves legacy scriptSig txids and distinguishes a six-confirmation competing spend", async () => {
  const template = new bitcoinjs.Transaction();
  const parent = new bitcoinjs.Transaction();
  parent.addInput(Buffer.alloc(32, 1), 0); parent.addOutput(Buffer.from([81]), BigInt(20000));
  template.addInput(parent.getHash(), 0); template.addOutput(Buffer.from([81]), BigInt(10000));
  const psbt = { extractTransaction: () => template };
  let spender = template.clone(); spender.ins[0].script = Buffer.from([81]);
  const blockhash = "ab".repeat(32);
  let coreState: Record<string, unknown> = {};
  jest.spyOn(global, "fetch").mockImplementation(async url => {
    if (String(url).endsWith(parent.getId() + "?spending=true")) return Response.json({
      txid: parent.getId(), hex: parent.toHex(), confirmations: 10, vout: [{ n: 0, spentTxId: spender.getId() }],
    });
    if (new URL(String(url)).pathname.endsWith("/tx-specific/" + spender.getId())) return Response.json({
      txid: spender.getId(), hex: spender.toHex(), ...coreState,
    });
    return Response.json({ error: `Transaction '${template.getId()}' not found` }, { status: 400 });
  });
  await expect(findWalletBurnSpend(base, psbt)).resolves.toEqual({ txid: spender.getId(), confirmations: 0 });
  coreState = { blockhash, confirmations: 0 };
  await expect(findWalletBurnSpend(base, psbt)).resolves.toBeUndefined();
  coreState = { blockhash, confirmations: 1 };
  await expect(findWalletBurnSpend(base, psbt)).resolves.toEqual({ txid: spender.getId(), confirmations: 1 });
  spender = spender.clone(); spender.outs[0].value = BigInt(9000);
  coreState = { blockhash, confirmations: 5 };
  await expect(findWalletBurnSpend(base, psbt)).resolves.toBeUndefined();
  coreState = { blockhash, confirmations: 6 };
  await expect(findWalletBurnSpend(base, psbt)).resolves.toEqual({ conflict: true });
});
