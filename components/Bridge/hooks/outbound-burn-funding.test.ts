import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { ETH_TO_SYS_TRANSFER_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { syscoin, utils as syscoinUtils, UTXOTransaction } from "syscoinjs-lib";
import paymentFixture from "api/services/__tests__/fixtures/pali-p2mr-sponsored-burn.json";
import walletBurn from "api/services/__tests__/fixtures/pali-p2mr-wallet-burn.json";
import burnSysToSysx, { SmallerNativeConversion } from "@contexts/Transfer/functions/burnSysToSysx";
import { assertWalletBurnIntent } from "utils/wallet-burn-intent";
import burnSysx from "@contexts/Transfer/functions/burnSysx";
import { clearPendingNativeConversion, readPendingNativeConversion, sysxSubmissionId } from "../pending-native-conversion";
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
    const id = sysxSubmissionId(transfer.id, "burn-sysx");
    const pending = readPendingNativeConversion(id);
    if (pending) clearPendingNativeConversion(id, pending.tx);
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
    const prepare = (
      amount: string, extra: number | number[] = 0, partial = false,
      asset?: { guid: string; sats: number }
    ) => {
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
      const allocated = asset && parent(40, asset.sats, payout);
      if (asset) {
        allocated.version = 142;
        const payload = require("syscointx-js").bufferUtils.serializeAssetAllocations([
          { assetGuid: asset.guid, values: [{ n: 0, value: new syscoinUtils.BN(10000) }] },
        ]);
        allocated.addOutput(syscoinUtils.bitcoinjs.script.compile([0x6a, payload]), BigInt(0));
        coins.push(allocated);
      }
      const status = { chain: test ? "test" : "main", blocks: 100, p2mr: { nextBlockHeight: 101, preparationActive: true,
        genesisHash: test ? "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222"
          : "0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab",
        shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" } };
      mockWallet = { connectedAccount: address, xpubAddress: address, isBitcoinBased: true, isTestnet: test,
        paymentSignatureSuite: "shrincs-sha256-v1", paymentCommitment: commitment };
      mockSupportsPartialSigning = partial;
      const id = [name, amount.replace(".", "-"), values.join("-"), partial, mockFundingEnabled,
        ...(asset ? [asset.guid, asset.sats] : [])].join("-");
      const conversion: ITransfer = { ...transfer, id, amount, nevmAddress: "0X" + "11".repeat(20), utxoAssetType: "sys",
        status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS, utxoAddress: address, utxoXpub: address };
      const request = jest.spyOn(global, "fetch").mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith("/signing-intent")) return Response.json({ ...conversion, paymentStatus: status });
        if (url.endsWith("/utxo/" + address)) return Response.json(coins.map(coin => ({
          txid: coin.getId(), vout: 0, value: coin.outs[0].value.toString(), confirmations: 6,
          ...(asset && coin === allocated && { assetInfo: { assetGuid: asset.guid, value: "10000" } }),
        })));
        const previous = coins.find(coin => url === "/api/utxo/tx/" + coin.getId());
        if (previous) return Response.json({ hex: previous.toHex() });
        throw new Error("Unexpected request");
      });
      const hook = burnSysHook(conversion) as unknown as { mutationFn(): Promise<unknown> };
      return { address, conversion, hook, net, request, status, spares };
    };

    it.each([
      { field: "paymentSignatureSuite", amount: "0.69856080", short: true },
      { field: "paymentCommitment", amount: "0.69856080", short: true },
      { field: "paymentSignatureSuite", amount: "0.69839830", short: false },
      { field: "paymentCommitment", amount: "0.69839830", short: false },
    ])("uses the server burn policy when $field is missing at $amount", async ({ field, amount, short }) => {
      const { address, request, conversion, net, status } = prepare(amount, 0, field === "paymentCommitment");
      mockWallet = { ...mockWallet, [field]: undefined };
      const hook = burnSysHook(conversion) as unknown as { mutationFn(): Promise<unknown> };
      const first = jest.spyOn(mockBuilder, "syscoinBurnToAssetAllocation");
      const second = jest.spyOn(mockBuilder, "assetAllocationBurn");
      mockSend.mockResolvedValue({ tx: "32".repeat(32) });
      if (short) {
        await expect(hook.mutationFn()).rejects.toMatchObject({ address, suggested: "0.6983983" });
        expect(mockSend).not.toHaveBeenCalled();
        expect(request).toHaveBeenCalledTimes(2);
      } else {
        await hook.mutationFn();
        expect(mockSend).toHaveBeenCalledTimes(1);
        const { psbt } = syscoinUtils.importPsbtFromJson(mockSend.mock.calls[0][0], net);
        expect(psbt.txOutputs[1].value).toBe(BigInt(16580));
        expect(request).toHaveBeenCalledTimes(10);
      }
      expect(first.mock.calls[0][0]).toEqual({ rbf: true });
      expect(second.mock.calls[0][1]).toEqual({ rbf: true, shrincsPayment: { status, addresses: [address] } });
      expect(mockPartialSignature).not.toHaveBeenCalled();
    });

    it.each([
      { legacy: false, amount: "0.69994266", short: true },
      { legacy: false, amount: "0.69992096", short: false },
      { legacy: true, amount: "0.69988484", short: true },
      { legacy: true, amount: "0.69985524", short: false },
    ])("checks both fees across HD addresses (legacy=$legacy, amount=$amount)", async ({ legacy, amount, short }) => {
      const { net, conversion, request } = prepare(amount, 0, true);
      const { bitcoinjs } = syscoinUtils;
      const bip32 = name === "testnet" ? { public: 0x043587cf, private: 0x04358394 }
        : { public: 0x0488b21e, private: 0x0488ade4 };
      const xpub = bitcoinjs.bip32.fromSeed(Buffer.alloc(32, 3), { ...net, bip32 }).neutered().toBase58();
      const address = (i: number) => legacy ? bitcoinjs.address.toBase58Check(Buffer.alloc(20, i), net.pubKeyHash)
        : bitcoinjs.address.toBech32(Buffer.alloc(20, i), 0, net.bech32);
      const change = address(1);
      const coins = Array.from({ length: 7 }, (_, i) => {
        const source = address(2 + i);
        const tx = parent(10 + i, 10000000, bitcoinjs.address.toOutputScript(source, net));
        return { tx, row: { address: source, txid: tx.getId(), vout: 0, value: "10000000", confirmations: 6 } };
      });
      const intent = { ...conversion, utxoAddress: change, utxoXpub: xpub };
      mockWallet = { ...mockWallet, connectedAccount: change, xpubAddress: xpub };
      request.mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith("/signing-intent")) return Response.json(intent);
        if (url.endsWith("/utxo/" + xpub)) return Response.json(coins.map(coin => coin.row));
        const previous = coins.find(coin => url.endsWith("/tx/" + coin.row.txid));
        if (previous) return Response.json({ hex: previous.tx.toHex() });
        throw new Error("Unexpected request");
      });
      const hook = burnSysHook(intent) as unknown as { mutationFn(): Promise<unknown> };
      mockSend.mockResolvedValue({ tx: "33".repeat(32) });
      if (short) {
        const error = await hook.mutationFn().catch(e => e);
        expect(error).toHaveProperty("message", "INSUFFICIENT_FUNDS");
        expect(error).not.toBeInstanceOf(SmallerNativeConversion);
        expect(mockSend).not.toHaveBeenCalled();
        expect(request).toHaveBeenCalledTimes(legacy ? 9 : 2);
      } else {
        await hook.mutationFn();
        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][1]).toBe(xpub);
        const { psbt } = syscoinUtils.importPsbtFromJson(mockSend.mock.calls[0][0], net);
        expect(psbt.txInputs).toHaveLength(7);
        expect(psbt.txOutputs[1].script).toEqual(bitcoinjs.address.toOutputScript(change, net));
        expect(request).toHaveBeenCalledTimes(10);
      }
      expect(request.mock.calls.filter(([url]) => String(url).endsWith("/utxo/" + xpub))).toHaveLength(1);
      expect(mockPartialSignature).not.toHaveBeenCalled();
    });

    it("stops when the selected address cannot be verified in the funding response", async () => {
      const { hook, request, conversion, net, status } = prepare("0.698", 0, true);
      const wrong = syscoinUtils.paymentAddressFromCommitment("49".repeat(32), net);
      request.mockImplementation(async input => String(input).endsWith("/signing-intent")
        ? Response.json({ ...conversion, paymentStatus: status })
        : Response.json([{ address: wrong, txid: "98".repeat(32), vout: 0, value: "70000000" }]));
      await expect(hook.mutationFn()).rejects.toThrow("Unable to verify the funding outputs");
      expect(mockSend).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(2);
    });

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

    it.each([
      { enabled: false, extra: 0, suggested: "0.6987588" },
      { enabled: true, extra: 0, suggested: "0.6987588" },
      { enabled: true, extra: 20000, suggested: "0.6988063" },
    ])("prices the wallet fallback before any sponsor reservation (funding $enabled, spare $extra)", async test => {
      mockFundingEnabled = test.enabled;
      const { hook, request, address } = prepare("0.69892130", test.extra, true);
      await expect(hook.mutationFn()).rejects.toMatchObject({ address, suggested: test.suggested });
      expect(request).toHaveBeenCalledTimes(2); // intent and one funding read
      expect(mockSend).not.toHaveBeenCalled();
      expect(mockPartialSignature).not.toHaveBeenCalled();
    });

    it.each([
      { guid: "654321", sats: 330, suggested: "0.6987588" },
      { guid: "654321", sats: 10000001, suggested: "0.6987588" },
      { guid: "123456", sats: 20000, suggested: "0.6987901" },
    ])("prices the fallback with asset $guid carrying $sats sats", async test => {
      const { hook, request, address } = prepare("0.69892130", 0, true, test);
      await expect(hook.mutationFn()).rejects.toMatchObject({ address, suggested: test.suggested });
      expect(request).toHaveBeenCalledTimes(2);
      expect(mockSend).not.toHaveBeenCalled();
      expect(mockPartialSignature).not.toHaveBeenCalled();
    });

    it("credits existing SYSX spent by the conversion exactly once", async () => {
      const { hook, request, net } = prepare("0.69892130", 0, true, { guid: "123456", sats: 10000001 });
      const check = jest.spyOn(mockBuilder, "assetAllocationBurn");
      mockSend.mockResolvedValue({ tx: "28".repeat(32) });
      await hook.mutationFn();
      expect(mockSend).toHaveBeenCalledTimes(1);
      const { psbt } = syscoinUtils.importPsbtFromJson(mockSend.mock.calls[0][0], net);
      const raw = syscoinUtils.bitcoinjs.Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
      const allocation = require("syscointx-js").getAllocationsFromTx(raw)[0].values[0];
      expect(allocation.value.toString()).toBe("69902130");
      expect(check).toHaveBeenCalledTimes(1);
      expect(check.mock.calls[0][6]).toContainEqual(expect.objectContaining({
        txid: raw.getId(), vout: allocation.n, assetInfo: { assetGuid: "123456", value: "69902130" },
      }));
      expect(request.mock.calls.filter(([url]) => String(url).includes("/utxo/tx/"))).toHaveLength(8);
      expect(request).toHaveBeenCalledTimes(11);
    });

    it.each([
      { amount: "0.698", extra: 0, partial: false, left: 92480 },
      { amount: "0.6987588", extra: 0, partial: false, left: 16580 },
      { amount: "0.6987586", extra: 0, partial: false, left: 16600 },
      { amount: "0.69892130", extra: 50000, partial: false, left: 330 },
      { amount: "0.69892130", extra: 31500, partial: false, left: 330 },
      { amount: "0.69892130", extra: [23375, 23375], partial: false, left: 330 },
      { amount: "0.69892130", extra: 31500, partial: true, left: 330 },
      { amount: "0.6988063", extra: 20000, partial: false, left: 11830 },
      { amount: "0.6988063", extra: 20000, partial: true, left: 11830 },
      { amount: "0.6987588", extra: 0, partial: true, left: 16580 },
    ])("keeps $amount with $extra extra sats and partial signing $partial", async test => {
      const { amount, extra, partial, left } = test;
      const { address, hook, net, request } = prepare(amount, extra, partial);
      mockSend.mockResolvedValue({ tx: "28".repeat(32) });
      await hook.mutationFn();
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockPartialSignature).not.toHaveBeenCalled();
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
          return Response.json({ sponsored: true, status: "signature-required", psbt: walletBurn });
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
    const tx = "bd".repeat(32);
    mockSend.mockResolvedValue({ tx });
    await expect(run()).resolves.toBe(tx);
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
        sponsored: true, status: "signature-required", psbt: walletBurn,
      });
      expect(body.transaction).toEqual({ psbt: "signed-payment-input", assets: "[]" });
      return Response.json({ sponsored: true, status: "pending", txid });
    });
    mockPartialSignature.mockResolvedValue({ psbt: "signed-payment-input", assets: "[]" } as never);
    await expect(run()).resolves.toBe(txid);
    expect(actions).toEqual(["prepare-burn", "submit-burn"]);
    expect(mockPartialSignature).toHaveBeenCalledWith(walletBurn, account);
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
      const prepared = walletBurn;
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

  it("keeps one outbound burn through a failed save, concurrent click and subsequent retry", async () => {
    mockFundingEnabled = false;
    const tx = "cb".repeat(32);
    const id = sysxSubmissionId(transfer.id, "burn-sysx");
    const prepared = jest.fn();
    jest.spyOn(global, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/signing-intent")) return Response.json({ ...transfer, bridgeRequiresP2MR: true });
      prepared(JSON.parse(String(init?.body)).action);
      return Response.json({ sponsored: false, userFundingAuthorized: true, psbt: walletBurn });
    });
    mockSend.mockResolvedValue({ tx });
    const first = run();
    await expect(run()).rejects.toThrow("already in progress");
    await expect(first).resolves.toBe(tx);
    expect(readPendingNativeConversion(id)?.tx).toBe(tx);
    clearPendingNativeConversion(id, "de".repeat(32));
    await expect(run()).resolves.toBe(tx);
    expect(prepared.mock.calls).toEqual([["prepare-wallet-burn"]]);
    expect(mockSend).toHaveBeenCalledTimes(1);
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
