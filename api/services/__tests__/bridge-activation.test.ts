import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { checkBridgeDepositAccount, checkBridgeMintPayout, getBridgeActivation } from "../bridge-activation";
import status from "./fixtures/blockbook-bridge-status.json";

const { backend } = status;
const mainnet = backend.p2mr.genesisHash;
const testnet = "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222";
const withRules = (fields: Record<string, unknown>) => ({
  ...status, backend: { ...backend, p2mr: { ...backend.p2mr, ...fields } },
});
const payment = syscoinUtils.bitcoinjs.address.toBech32(Buffer.alloc(32, 17), 2, "sys") as string;
const sha = { shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" };
const legacy = { utxoAddress: "sys1qtrgef9gy95ree902dkltyt4vcku8sg8ank49zp" };
const single = { utxoAddress: payment, utxoXpub: payment };
const originalTestnet = process.env.IS_TESTNET;
const originalUrl = process.env.UTXO_RPC_URL;

describe("next-block bridge activation", () => {
  beforeEach(() => {
    process.env.IS_TESTNET = "false";
    process.env.UTXO_RPC_URL = "https://blockbook.example/";
    jest.spyOn(global, "fetch");
  });
  afterEach(() => {
    if (originalTestnet === undefined) delete process.env.IS_TESTNET;
    else process.env.IS_TESTNET = originalTestnet;
    if (originalUrl === undefined) delete process.env.UTXO_RPC_URL;
    else process.env.UTXO_RPC_URL = originalUrl;
    jest.restoreAllMocks();
  });

  it.each<[boolean, string, string]>([[false, mainnet, testnet], [true, testnet, mainnet]])(
    "pins the configured genesis on testnet=%s and fetches the backend tip on each call",
    async (isTestnet, correct, other) => {
      process.env.IS_TESTNET = String(isTestnet);
      jest.mocked(fetch).mockResolvedValueOnce(Response.json(withRules({ genesisHash: correct })))
        .mockResolvedValueOnce(Response.json(withRules({ genesisHash: other })));
      await expect(getBridgeActivation()).resolves.toMatchObject({
        isTestnet, nextBlockHeight: 101, preparationActive: true, bridgeRequiresP2MR: false,
      });
      await expect(getBridgeActivation()).rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining("genesis") });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenCalledWith("https://blockbook.example/api/v2/", expect.objectContaining({
        cache: "no-store", redirect: "error", headers: expect.objectContaining({ "Cache-Control": "no-cache" }),
      }));
    }
  );

  it.each([
    ["missing backend", {}],
    ["missing rules", { backend: { blocks: 100 } }],
    ["missing full-fork field", withRules({ bridgeRequiresP2MR: undefined })],
    ["non-boolean full fork", withRules({ bridgeRequiresP2MR: "false" })],
    ["non-boolean preparation", withRules({ preparationActive: 1 })],
    ["fork before preparation", withRules({ preparationActive: false, bridgeRequiresP2MR: true })],
    ["missing network identity", withRules({ genesisHash: undefined })],
    ["height follows the index instead of Core", withRules({ nextBlockHeight: status.blockbook.bestHeight + 1 })],
    ["non-numeric height", withRules({ nextBlockHeight: "101" })],
    ["invalid backend height", { backend: { ...backend, blocks: -1 } }],
    ["unsafe next height", { backend: { blocks: Number.MAX_SAFE_INTEGER,
      p2mr: { ...backend.p2mr, nextBlockHeight: Number.MAX_SAFE_INTEGER + 1 } } }],
    ["backend behind its headers", { backend: { ...backend, headers: 101 } }],
    ["backend error", { backend: { ...backend, error: "backend unavailable" } }],
    ["index out of sync", { ...status, blockbook: { inSync: false } }],
    ["initial sync", { ...status, blockbook: { initialSync: true } }],
  ])("fails closed for %s even for a legacy account", async (_reason, info) => {
    jest.mocked(fetch).mockResolvedValue(Response.json(info));
    await expect(checkBridgeDepositAccount(legacy)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("keeps unavailable chain status distinct from a user-funded fallback", async () => {
    jest.mocked(fetch).mockRejectedValueOnce(new Error("connection failed"))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("invalid JSON"));
    for (let attempt = 0; attempt < 3; ++attempt) {
      await expect(checkBridgeDepositAccount(single)).rejects.toMatchObject({ statusCode: 503 });
    }
  });

  it("allows legacy funding before the full fork and payment accounts starting at preparation", async () => {
    jest.mocked(fetch).mockImplementation(async () => Response.json(withRules({ preparationActive: false })));
    await expect(checkBridgeDepositAccount(legacy)).resolves.toMatchObject({ bridgeRequiresP2MR: false });
    await expect(checkBridgeDepositAccount(single)).rejects.toMatchObject({ statusCode: 422 });
    jest.mocked(fetch).mockImplementation(async () => Response.json(status));
    await expect(checkBridgeDepositAccount(single)).rejects.toMatchObject({ statusCode: 503 });
    jest.mocked(fetch).mockImplementation(async () => Response.json(withRules(sha)));
    await expect(checkBridgeDepositAccount(single)).resolves.toMatchObject({ bridgeRequiresP2MR: false });
    await expect(checkBridgeDepositAccount(legacy)).resolves.toMatchObject({ bridgeRequiresP2MR: false });
  });

  it.each([
    [{}, "unavailable"],
    [{ shrincsPaymentActive: false }, "unavailable"],
    [{ shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" }, "shrincs-sha256-v1"],
    [{ bridgeRequiresP2MR: true }, "unavailable"],
    [{ shrincsPaymentActive: true }, "unavailable"],
    [{ shrincsPaymentActive: true, paymentSignatureSuite: "unknown" }, "unavailable"],
    [{ shrincsPaymentActive: false, paymentSignatureSuite: "shrincs-sha256-v1" }, "unavailable"],
  ])("uses an explicit, non-downgrading outbound sponsor profile for %j", async (fields, expected) => {
    jest.mocked(fetch).mockResolvedValue(Response.json(withRules(fields)));
    await expect(getBridgeActivation()).resolves.toMatchObject({ paymentProfile: expected });
  });

  it.each(["test", undefined])("refuses the SHRINCS payment profile when Blockbook chain is %s", async chain => {
    const info = withRules(sha);
    jest.mocked(fetch).mockImplementation(async () => Response.json({ ...info, backend: { ...info.backend, chain } }));
    await expect(getBridgeActivation()).resolves.toMatchObject({ paymentProfile: "unavailable" });
    await expect(checkBridgeDepositAccount(single)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("checks the mint recipient commitment at the payout height and allows an independent SYS fee payer", async () => {
    const commitment = "12".repeat(32);
    const address = syscoinUtils.paymentAddressFromCommitment(commitment, syscoinUtils.syscoinNetworks.mainnet);
    const payout = { utxoAddress: address, paymentCommitment: commitment, utxoXpub: "legacy-fee-account" };
    jest.mocked(fetch).mockImplementation(async () => Response.json(withRules({ bridgeRequiresP2MR: false })));
    await expect(checkBridgeMintPayout({ utxoAddress: address })).resolves.toMatchObject({ bridgeRequiresP2MR: false });
    await expect(checkBridgeMintPayout(payout)).rejects.toMatchObject({ statusCode: 422 });
    jest.mocked(fetch).mockImplementation(async () => Response.json(withRules({ bridgeRequiresP2MR: true })));
    await expect(checkBridgeMintPayout(payout)).resolves.toMatchObject({ bridgeRequiresP2MR: true });
    for (const retired of [legacy, { utxoAddress: address }, { ...payout, paymentCommitment: "21".repeat(32) }]) {
      await expect(checkBridgeMintPayout(retired)).rejects.toMatchObject({ statusCode: 422 });
    }
  });

  it("requires the matching native payment address as the account when the full fork is active", async () => {
    jest.mocked(fetch).mockImplementation(async () => Response.json(withRules({ ...sha, bridgeRequiresP2MR: true })));
    await expect(checkBridgeDepositAccount(single)).resolves.toMatchObject({ bridgeRequiresP2MR: true });
    for (const account of [legacy, { utxoAddress: payment }, { utxoAddress: payment, utxoXpub: "xpub" },
      { utxoAddress: payment, utxoXpub: syscoinUtils.bitcoinjs.address.toBech32(Buffer.alloc(32, 18), 2, "sys") }]) {
      await expect(checkBridgeDepositAccount(account)).rejects.toMatchObject({ statusCode: 422 });
    }
  });
});
