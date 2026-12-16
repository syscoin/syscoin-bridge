import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { ETH_TO_SYS_TRANSFER_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { syscoin, utils as syscoinUtils, UTXOTransaction } from "syscoinjs-lib";
import paymentFixture from "api/services/__tests__/fixtures/pali-p2mr-sponsored-burn.json";
import walletBurn from "api/services/__tests__/fixtures/pali-p2mr-wallet-burn.json";
import burnSysToSysx, { SmallerNativeConversion } from "@contexts/Transfer/functions/burnSysToSysx";
import { assertWalletBurnIntent } from "utils/wallet-burn-intent";
import burnSysx from "@contexts/Transfer/functions/burnSysx";
import { useBurnSys as burnSysHook } from "./useBurnSys";
import { useBurnSysx as burnSysxHook } from "./useBurnSysx";

const network = syscoinUtils.syscoinNetworks.testnet;
const testBuilder = new syscoin(null, "https://blockbook.example", network);
let mockBuilder = testBuilder;
const mockSend = jest.fn<(psbt: UTXOTransaction, account?: string) => Promise<{ tx: string }>>();
const mockPartialSignature = jest.fn();
let mockFundingEnabled = true;
let mockSupportsPartialSigning = true;
let mockWallet: object = {};
jest.mock("../context/Syscoin", () => ({ useSyscoin: () => mockBuilder }));
jest.mock("@contexts/PaliWallet/usePaliWallet", () => ({
  usePaliWalletV2: () => ({
    ...mockWallet, sendTransaction: mockSend, signTransaction: mockPartialSignature, supportsPartialUtxoSigning: mockSupportsPartialSigning,
  }),
}));
jest.mock("./useFeatureFlags", () => ({ useFeatureFlags: () => ({ isEnabled: () => mockFundingEnabled }) }));
jest.mock("react-query", () => ({ useMutation: (_key: unknown, options: unknown) => options }));

const account = paymentFixture.address;
const transfer: ITransfer = {
  id: "fixture-burn", type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
  utxoAddress: account, utxoXpub: account, nevmAddress: "0x" + "11".repeat(20),
  amount: "0.1", logs: [], createdAt: 1, version: "v2", agreedToTerms: true, utxoAssetType: "sysx",
};
const run = () => (burnSysxHook(transfer) as unknown as { mutationFn(): Promise<string> }).mutationFn();
const script = syscoinUtils.bitcoinjs.address.toOutputScript(account, network);
const parent = (tag: number, value: number, output = script) => {
  const tx = new syscoinUtils.bitcoinjs.Transaction();
  tx.addInput(Buffer.alloc(32, tag), 0);
  tx.addOutput(output, BigInt(value));
  return tx;
};

describe("user-paid outbound P2MR burn", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockWallet = {};
    mockBuilder = testBuilder;
    mockFundingEnabled = true;
    mockSupportsPartialSigning = true;
  });

  it.each(["mainnet", "testnet"] as const)("prices only the selected SYS conversion payment on %s", async name => {
    const net = syscoinUtils.syscoinNetworks[name];
    const test = name === "testnet";
    mockBuilder = new syscoin(null, "https://blockbook.example", net);
    const commitment = "42".repeat(32);
    const address = syscoinUtils.paymentAddressFromCommitment(commitment, net);
    const payout = syscoinUtils.bitcoinjs.address.toOutputScript(address, net);
    const coin = parent(3, 20000000, payout);
    const status = { chain: test ? "test" : "main", blocks: 100, p2mr: { nextBlockHeight: 101, preparationActive: true,
      genesisHash: test ? "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222"
        : "0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab",
      shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" } };
    const wallet = { connectedAccount: address, xpubAddress: address, isBitcoinBased: true, isTestnet: test,
      paymentSignatureSuite: "shrincs-sha256-v1", paymentCommitment: commitment };
    mockSupportsPartialSigning = false;
    mockSend.mockResolvedValue({ tx: "ef".repeat(32) });
    const request = jest.spyOn(global, "fetch");
    for (const [id, signer, paymentStatus, fee] of [
      ["verified", wallet, status, 16040],
      ["mismatched-commitment", { ...wallet, paymentCommitment: "24".repeat(32) }, status, 21190],
      ["missing-suite", { ...wallet, paymentSignatureSuite: undefined }, status, 21190],
      ["other-account", { ...wallet, connectedAccount: account }, status, 21190],
      ["other-network", { ...wallet, isTestnet: !test }, status, 21190],
      ["unknown", wallet, undefined, 21190],
      ["stale", wallet, { ...status, blocks: 101 }, 21190],
    ] as const) {
      mockWallet = signer;
      const conversion: ITransfer = { ...transfer, id: name + "-" + id, amount: "0.10042001", utxoAssetType: "sys",
        status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS, utxoAddress: address, utxoXpub: address };
      request.mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith("/signing-intent")) return Response.json({ ...conversion, paymentStatus });
        if (url.endsWith("/utxo/" + address)) return Response.json([
          { txid: coin.getId(), vout: 0, value: "20000000", confirmations: 6 },
        ]);
        if (url === "/api/utxo/tx/" + coin.getId()) return Response.json({ hex: coin.toHex() });
        throw new Error("Unexpected request");
      });
      const hook = burnSysHook(conversion) as unknown as { mutationFn(): Promise<{ tx: string }> };
      await expect(hook.mutationFn()).resolves.toMatchObject({ tx: "ef".repeat(32) });
      const [raw, selected] = mockSend.mock.calls.at(-1)!;
      expect(selected).toBe(address);
      const { psbt } = syscoinUtils.importPsbtFromJson(raw, net);
      expect(psbt.version).toBe(139);
      expect(psbt.txOutputs).toHaveLength(2);
      expect(psbt.txOutputs[0].value).toBe(BigInt(10042001));
      expect(psbt.txOutputs[0].script[0]).toBe(0x6a);
      expect(psbt.txOutputs[1].script).toEqual(payout);
      expect(psbt.txOutputs[1].value).toBe(BigInt(20000000 - 10042001 - fee));
    }
    expect(mockSend).toHaveBeenCalledTimes(7);
  });

  describe.each(["mainnet", "testnet"] as const)("fragmented SYS conversion on %s", name => {
    const prepare = (amount: string, extra: number | number[] = 0, partial = false) => {
      const net = syscoinUtils.syscoinNetworks[name];
      const test = name === "testnet";
      mockBuilder = new syscoin(null, "https://blockbook.example", net);
      const commitment = "42".repeat(32);
      const address = syscoinUtils.paymentAddressFromCommitment(commitment, net);
      const payout = syscoinUtils.bitcoinjs.address.toOutputScript(address, net);
      const coins = Array.from({ length: 7 }, (_, i) => parent(10 + i, 10000000, payout));
      const values = Array.isArray(extra) ? extra : extra ? [extra] : [];
      const spares = values.map((value, i) => parent(21 + i, value, payout));
      coins.push(...spares);
      const status = { chain: test ? "test" : "main", blocks: 100, p2mr: { nextBlockHeight: 101, preparationActive: true,
        genesisHash: test ? "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222"
          : "0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab",
        shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" } };
      mockWallet = { connectedAccount: address, xpubAddress: address, isBitcoinBased: true, isTestnet: test,
        paymentSignatureSuite: "shrincs-sha256-v1", paymentCommitment: commitment };
      mockSupportsPartialSigning = partial;
      const id = [name, amount.replace(".", "-"), values.join("-"), partial, mockFundingEnabled].join("-");
      const conversion: ITransfer = { ...transfer, id, amount, utxoAssetType: "sys",
        status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS, utxoAddress: address, utxoXpub: address };
      const request = jest.spyOn(global, "fetch").mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith("/signing-intent")) return Response.json({ ...conversion, paymentStatus: status });
        if (url.endsWith("/utxo/" + address)) return Response.json(coins.map(coin => ({
          txid: coin.getId(), vout: 0, value: coin.outs[0].value.toString(), confirmations: 6,
        })));
        const previous = coins.find(coin => url === "/api/utxo/tx/" + coin.getId());
        if (previous) return Response.json({ hex: previous.toHex() });
        throw new Error("Unexpected request");
      });
      const hook = burnSysHook(conversion) as unknown as { mutationFn(): Promise<unknown> };
      return { address, conversion, hook, net, request, status, spares };
    };

    it.each([
      { entered: "0.699", suggested: "0.6987588", left: 16580, units: "69875880", fee: 16250 },
      { entered: "0.69892130", suggested: "0.6987588", left: 16580, units: "69875880", fee: 16250 },
      { entered: "0.69875879", suggested: "0.6987586", left: 16600, units: "69875860", fee: 16270 },
      { entered: "0.69892130", suggested: "0.6988063", left: 11830, units: "69880630", fee: 31500, extra: [20000] },
      { entered: "0.69892130", suggested: "0.6988538", left: 7080, units: "69885380", fee: 46750, extra: [20000, 20000] },
      { entered: "0.69892130", suggested: "0.6987588", left: 16580, units: "69875880", fee: 16250, extra: [10000, 10000] },
      { entered: "0.69892130", suggested: "0.6989061", left: 1850, units: "69890610", fee: 31930, extra: [31499] },
    ])("offers $suggested for $entered without another funding read or prompt (case $#)", async test => {
      const { entered, suggested, left, units, fee, extra } = test;
      const { address, conversion, hook, net, request, status, spares } = prepare(entered, extra);
      const result = await hook.mutationFn().catch(error => error);
      expect(result).toBeInstanceOf(SmallerNativeConversion);
      expect(result).toMatchObject({ address, suggested });
      expect(conversion.amount).toBe(entered);
      expect(request).toHaveBeenCalledTimes(2); // signing intent plus one UTXO list
      expect(mockSend).not.toHaveBeenCalled();
      expect(mockPartialSignature).not.toHaveBeenCalled();

      // Independently rebuild both steps from the ordinary APIs. The initial
      // shortfall alone does not cover the variable allocation length or v141.
      const amount = (result as SmallerNativeConversion).suggested;
      const first = await burnSysToSysx(mockBuilder, amount, address, address, status);
      const { psbt } = syscoinUtils.importPsbtFromJson(first, net);
      const raw = syscoinUtils.bitcoinjs.Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
      const allocation = require("syscointx-js").getAllocationsFromTx(raw)[0].values[0];
      const change = raw.outs[allocation.n];
      expect(raw.version).toBe(139);
      expect(raw.ins).toHaveLength(7);
      expect(change.value).toBe(BigInt(left));
      expect(allocation.value.toString()).toBe(units);
      request.mockImplementation(async input => {
        if (!String(input).endsWith("/utxo/" + address)) throw new Error("Unexpected request");
        return Response.json([
          { txid: raw.getId(), vout: allocation.n, value: change.value.toString(), confirmations: 6,
            assetInfo: { assetGuid: "123456", value: allocation.value.toString() } },
          ...spares.map(coin => ({ txid: coin.getId(), vout: 0, value: coin.outs[0].value.toString(), confirmations: 6 })),
        ]);
      });
      const parents = [raw, ...spares];
      const second = await burnSysx(mockBuilder, amount, "123456", address, address,
        conversion.nevmAddress!.slice(2), async id => ({ hex: parents.find(tx => tx.getId() === id).toHex() }), status);
      assertWalletBurnIntent(second, { ...conversion, amount }, net);
      const burn = syscoinUtils.importPsbtFromJson(second, net).psbt;
      expect(burn.version).toBe(141);
      const paid = burn.data.inputs.reduce((sum: bigint, input: { witnessUtxo: { value: bigint } }) =>
        sum + input.witnessUtxo.value, BigInt(0));
      expect(paid - burn.txOutputs.reduce((sum: bigint, out: { value: bigint }) => sum + out.value, BigInt(0)))
        .toBe(BigInt(fee));
      expect(mockSend).not.toHaveBeenCalled();
    });

    it("still checks the wallet burn when a capable wallet has no sponsor", async () => {
      mockFundingEnabled = false;
      const { hook } = prepare("0.69892130", 0, true);
      await expect(hook.mutationFn()).rejects.toMatchObject({ suggested: "0.6987588" });
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      { amount: "0.698", extra: 0, sponsored: false, left: 92480 },
      { amount: "0.6987588", extra: 0, sponsored: false, left: 16580 },
      { amount: "0.6987586", extra: 0, sponsored: false, left: 16600 },
      { amount: "0.69892130", extra: 50000, sponsored: false, left: 330 },
      { amount: "0.69892130", extra: 31500, sponsored: false, left: 330 },
      { amount: "0.69892130", extra: [23375, 23375], sponsored: false, left: 330 },
      { amount: "0.69892130", extra: 20000, sponsored: true, left: 330 },
      { amount: "0.6988063", extra: 20000, sponsored: false, left: 11830 },
      { amount: "0.69892130", extra: 0, sponsored: true, left: 330 },
    ])("keeps $amount with $extra extra sats and sponsorship $sponsored", async test => {
      const { amount, extra, sponsored, left } = test;
      const { address, hook, net, request } = prepare(amount, extra, sponsored);
      mockSend.mockResolvedValue({ tx: "28".repeat(32) });
      await hook.mutationFn();
      expect(mockSend).toHaveBeenCalledTimes(1);
      const [envelope, selected] = mockSend.mock.calls[0];
      expect(selected).toBe(address);
      const { psbt } = syscoinUtils.importPsbtFromJson(envelope, net);
      expect(psbt.version).toBe(139);
      expect(psbt.txInputs).toHaveLength(7);
      const raw = syscoinUtils.bitcoinjs.Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
      const allocation = require("syscointx-js").getAllocationsFromTx(raw)[0].values[0];
      expect(raw.outs[allocation.n].value).toBe(BigInt(left));
      expect(request.mock.calls.filter(([url]) => String(url).endsWith("/utxo/" + address))).toHaveLength(1);
      expect(request).toHaveBeenCalledTimes(10); // two intent checks, one UTXO list and seven parents
    });
  });

  it.each(["verified", "missing suite", "conflicting commitment"])(
    "prices the recipient conversion independently of partial signing (%s)", async scenario => {
      const commitment = "42".repeat(32);
      const recipient = syscoinUtils.paymentAddressFromCommitment(commitment, network);
      const payout = syscoinUtils.bitcoinjs.address.toOutputScript(recipient, network);
      const asset = parent(1, 330, payout), fee = parent(2, 100000, payout);
      const status = { chain: "test", blocks: 100, p2mr: { nextBlockHeight: 101, preparationActive: true,
        genesisHash: "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222",
        shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" } };
      const payment = { ...transfer, id: "return-" + scenario.replace(/ /g, "-"),
        type: "nevm-to-sys" as const, status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX,
        utxoAddress: recipient, utxoXpub: recipient, paymentCommitment: commitment };
      mockSupportsPartialSigning = false;
      mockWallet = { connectedAccount: recipient, xpubAddress: recipient, isBitcoinBased: true, isTestnet: true,
        paymentSignatureSuite: scenario === "missing suite" ? undefined : "shrincs-sha256-v1",
        paymentCommitment: scenario === "conflicting commitment" ? "24".repeat(32) : commitment };
      jest.spyOn(global, "fetch").mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith("/signing-intent")) return Response.json({ ...payment, paymentStatus: status });
        if (url.endsWith("/utxo/" + recipient)) return Response.json([
          { txid: asset.getId(), vout: 0, value: "330", confirmations: 6, assetInfo: { assetGuid: "123456", value: "10000000" } },
          { txid: fee.getId(), vout: 0, value: "100000", confirmations: 6 },
        ]);
        const previous = [asset, fee].find(tx => url === "/api/utxo/tx/" + tx.getId());
        if (previous) return Response.json({ hex: previous.toHex() });
        throw new Error("Unexpected request");
      });
      const converted = "cd".repeat(32);
      mockSend.mockResolvedValue({ tx: converted });
      const conversion = burnSysxHook(payment) as unknown as { mutationFn(): Promise<string> };
      await expect(conversion.mutationFn()).resolves.toBe(converted);
      const { psbt } = syscoinUtils.importPsbtFromJson(mockSend.mock.calls[0][0], network);
      expect(psbt.version).toBe(138);
      expect(psbt.txOutputs[0].script).toEqual(payout);
      expect(psbt.txOutputs[0].value).toBe(BigInt(10000000));
      expect(psbt.txOutputs[2].value).toBe(BigInt(100330 - (scenario === "verified" ? 31700 : 42000)));
    }
  );

  it.each([false, true])("builds all inputs from the payment account (fork during preparation=%s)", async (crossesFork) => {
    const asset = parent(1, 546);
    const fee = parent(2, 1_000_000);
    const parents = new Map([[asset.getId(), asset], [fee.getId(), fee]]);
    const intents: boolean[] = [];
    const actions: string[] = [];
    jest.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/signing-intent")) {
        const active = !crossesFork || intents.length > 0;
        intents.push(active);
        return Response.json({ ...transfer, bridgeRequiresP2MR: active });
      }
      if (url.endsWith("/sponsored-utxo")) {
        const { action } = JSON.parse(String(init?.body));
        actions.push(action);
        if (action === "prepare-wallet-burn") {
          const psbt = await burnSysx(mockBuilder, transfer.amount, "123456", account, account, transfer.nevmAddress!.slice(2));
          return Response.json({ sponsored: false, userFundingAuthorized: true, psbt });
        }
        if (crossesFork && actions.length === 1) {
          return Response.json({ sponsored: true, status: "signature-required", psbt: { psbt: "pre-fork", assets: "[]" } });
        }
        return Response.json({ sponsored: false, reason: "Foundation fee funds unavailable" });
      }
      if (url === `https://blockbook.example/api/v2/utxo/${account}`) {
        return Response.json([
          { txid: asset.getId(), vout: 0, value: "546", confirmations: 6, assetInfo: { assetGuid: "123456", value: "10000000" } },
          { txid: fee.getId(), vout: 0, value: "1000000", confirmations: 6 },
        ]);
      }
      const previous = parents.get(url.split("/").pop());
      if (previous && url.startsWith("/api/utxo/tx/")) return Response.json({ hex: previous.toHex() });
      throw new Error(`Unexpected fixture request ${url}`);
    });
    mockPartialSignature.mockResolvedValue({ psbt: "signed", assets: "[]" } as never);
    mockSend.mockResolvedValue({ tx: "user-burn" });
    await expect(run()).resolves.toBe("user-burn");
    expect(mockPartialSignature).toHaveBeenCalledTimes(crossesFork ? 1 : 0);
    expect(actions).toEqual(crossesFork ? ["prepare-burn", "submit-burn", "prepare-burn", "prepare-wallet-burn"] : ["prepare-burn", "prepare-wallet-burn"]);
    expect(intents[intents.length - 1]).toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const [envelope, selectedAccount] = mockSend.mock.calls[0];
    expect(selectedAccount).toBe(account);
    const { psbt } = syscoinUtils.importPsbtFromJson(envelope, network);
    expect(psbt.version).toBe(141);
    expect(psbt.txInputs).toHaveLength(2);
    for (const [index, input] of psbt.txInputs.entries()) {
      const previous = syscoinUtils.bitcoinjs.Transaction.fromBuffer(psbt.data.inputs[index].nonWitnessUtxo);
      expect(previous.getHash()).toEqual(input.hash);
      expect(previous.outs[input.index].script).toEqual(script);
    }
  });

  it("partially signs the payment inputs and submits once when the fork activates after preparation", async () => {
    const txid = "56".repeat(32);
    const actions: string[] = [];
    let reads = 0;
    jest.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/signing-intent")) return Response.json({ ...transfer, bridgeRequiresP2MR: reads++ > 0 });
      const body = JSON.parse(String(init?.body));
      actions.push(body.action);
      if (body.action === "prepare-burn") return Response.json({
        sponsored: true, status: "signature-required", psbt: { psbt: "prepared", assets: "[]" },
      });
      expect(body.transaction).toEqual({ psbt: "signed-payment-input", assets: "[]" });
      return Response.json({ sponsored: true, status: "pending", txid });
    });
    mockPartialSignature.mockResolvedValue({ psbt: "signed-payment-input", assets: "[]" } as never);
    await expect(run()).resolves.toBe(txid);
    expect(actions).toEqual(["prepare-burn", "submit-burn"]);
    expect(mockPartialSignature).toHaveBeenCalledWith({ psbt: "prepared", assets: "[]" }, account);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("surfaces a chain-status outage before any wallet prompt", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(Response.json({ message: "Unable to verify current Syscoin bridge rules." }, { status: 503 }));
    await expect(run()).rejects.toThrow("Unable to verify current Syscoin bridge rules");
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockPartialSignature).not.toHaveBeenCalled();
  });

  it.each(["disabled funding", "wallet without partial signing"])(
    "recovers the same P2MR burn after a lost submit response and reload with %s", async change => {
      const originalTxid = "42".repeat(32);
      const actions: string[] = [];
      let broadcast = false;
      const prepared = { psbt: "sponsored", assets: "[]" };
      mockPartialSignature.mockResolvedValue({ psbt: "signed", assets: "[]" } as never);
      jest.spyOn(global, "fetch").mockImplementation(async (url, init) => {
        if (String(url).endsWith("/signing-intent")) return Response.json({ ...transfer, bridgeRequiresP2MR: true });
        const { action } = JSON.parse(String(init?.body));
        actions.push(action);
        if (action === "prepare-burn") return Response.json({ sponsored: true, status: "signature-required", psbt: prepared });
        if (action === "submit-burn") {
          broadcast = true;
          throw new Error("submit response lost");
        }
        expect(action).toBe("prepare-wallet-burn");
        expect(broadcast).toBe(true);
        return Response.json({ sponsored: true, status: "pending", txid: originalTxid });
      });
      await expect(run()).rejects.toThrow("submit response lost");
      mockFundingEnabled = change !== "disabled funding";
      mockSupportsPartialSigning = change !== "wallet without partial signing";
      await expect(run()).resolves.toBe(originalTxid);
      expect(actions).toEqual(["prepare-burn", "submit-burn", "prepare-wallet-burn"]);
      expect(mockPartialSignature).toHaveBeenCalledTimes(1);
      expect(mockSend).not.toHaveBeenCalled();
    }
  );

  it.each([
    { status: 200, body: { sponsored: false, reason: "Foundation funding unavailable" }, message: "Unable to verify wallet funding" },
    { status: 409, body: { message: "Sponsorship is already in progress" }, message: "already in progress" },
    { status: 503, body: { message: "Unable to reconcile saved burn" }, message: "Unable to reconcile" },
  ])("blocks wallet funding without explicit authorization ($status)", async ({ status, body, message }) => {
    mockFundingEnabled = false;
    jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(Response.json({ ...transfer, bridgeRequiresP2MR: true }))
      .mockResolvedValueOnce(Response.json(body, { status }));
    await expect(run()).rejects.toThrow(message);
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockPartialSignature).not.toHaveBeenCalled();
  });

  it("resumes a wallet broadcast whose acknowledgement was lost without sending it twice", async () => {
    mockFundingEnabled = false;
    const txid = "77".repeat(32);
    const psbt = walletBurn;
    let sent = false;
    jest.spyOn(global, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/signing-intent")) return Response.json({ ...transfer, bridgeRequiresP2MR: true });
      expect(JSON.parse(String(init?.body)).action).toBe("prepare-wallet-burn");
      return Response.json({ sponsored: false, userFundingAuthorized: true, ...(sent ? { txid } : { psbt }) });
    });
    mockSend.mockImplementationOnce(async () => { sent = true; throw new Error("wallet response lost"); });
    await expect(run()).rejects.toThrow("wallet response lost");
    await expect(run()).resolves.toBe(txid);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("uses the same durable PSBT after a cancelled wallet prompt", async () => {
    mockFundingEnabled = false;
    const psbt = walletBurn;
    jest.spyOn(global, "fetch").mockImplementation(async url => String(url).endsWith("/signing-intent")
      ? Response.json({ ...transfer, bridgeRequiresP2MR: true })
      : Response.json({ sponsored: false, userFundingAuthorized: true, psbt }));
    mockSend.mockRejectedValueOnce(new Error("user declined")).mockResolvedValueOnce({ tx: "aa".repeat(32) });
    await expect(run()).rejects.toThrow("user declined");
    await expect(run()).resolves.toBe("aa".repeat(32));
    expect(mockSend.mock.calls.map(call => call[0])).toEqual([psbt, psbt]);
  });

  it("resumes a confirmed pre-fork sponsored burn whose hash the browser never saved", async () => {
    const txid = "aa".repeat(32);
    const requests = jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(Response.json({ message: "New bridge deposits require a native P2MR account." }, { status: 422 }))
      .mockImplementationOnce(async (_input, init) => {
        expect(JSON.parse(String(init?.body))).toEqual({ action: "recover-burn" });
        return Response.json({ sponsored: true, status: "success", txid });
      });
    await expect(run()).resolves.toBe(txid);
    expect(requests).toHaveBeenCalledTimes(2);
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockPartialSignature).not.toHaveBeenCalled();
  });
});
