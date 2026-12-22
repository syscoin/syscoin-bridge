import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ETH_TO_SYS_TRANSFER_STATUS, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import * as frameReadiness from "api/services/frame-readiness";
import { verifyTransferSigningIntent } from "components/Bridge/transfer-signing-intent";
import { frameAuthorizationDomain } from "utils/api/transfer-creation-authorization";
import { createHash } from "crypto";
import TransferModel from "models/transfer";
import type { NextApiRequest, NextApiResponse } from "next";
import handler from "pages/api/transfer/[id]/signing-intent";
import bridgeStatus from "api/services/__tests__/fixtures/blockbook-bridge-status.json";
import { utils as syscoinUtils } from "syscoinjs-lib";

const mockVaultCall = jest.fn<any>();
jest.mock("@constants", () => ({ ...jest.requireActual<any>("@constants"), ERC20_MANAGER_CONTRACT_ADDRESS: "0x2222222222222222222222222222222222222222" }));
jest.mock("utils/get-web3", () => ({ __esModule: true, default: { eth: {
  getChainId: jest.fn(async () => 57), getBlockNumber: jest.fn(async () => 100),
  get call() { return mockVaultCall; },
  abi: new (jest.requireActual<typeof import("utils/web3")>("utils/web3").default)().eth.abi,
} } }));
jest.mock("lib/mongodb", () => ({ __esModule: true, default: jest.fn() }));

const token = "private-capability";
const transfer = {
  id: "saved-transfer",
  type: "nevm-to-sys",
  status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
  amount: "1.25",
  nevmAddress: "0x1111111111111111111111111111111111111111",
  utxoAddress: "sys1qtrgef9gy95ree902dkltyt4vcku8sg8ank49zp",
  utxoXpub: syscoinUtils.bitcoinjs.bip32
    .fromSeed(Buffer.alloc(32, 1), syscoinUtils.syscoinNetworks.mainnet)
    .neutered().toBase58(),
  logs: [],
  writeTokenHash: createHash("sha256").update(token).digest("hex"),
  progressStatus: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
  agreedToTerms: true,
  createdAt: 1,
  version: "v2",
};

const makeResponse = () => {
  const res = { status: jest.fn(), json: jest.fn(), setHeader: jest.fn() };
  res.status.mockReturnValue(res);
  return res as unknown as NextApiResponse & typeof res;
};

const makeRequest = (
  headers: NextApiRequest["headers"] = {},
  method = "GET",
  id: string | string[] = transfer.id
) => ({ method, query: { id }, headers, socket: {} }) as unknown as NextApiRequest;

const originalTestnet = process.env.IS_TESTNET;

beforeEach(() => {
  process.env.IS_TESTNET = "false";
  mockVaultCall.mockReset().mockResolvedValue("0x" + "0".repeat(64));
  jest.spyOn(global, "fetch").mockImplementation(async () => Response.json({
    ...bridgeStatus, backend: { ...bridgeStatus.backend, p2mr: { ...bridgeStatus.backend.p2mr, bridgeActivationHeight: 0, nevmStartHeight: 1, shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" } },
  }));
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalTestnet === undefined) delete process.env.IS_TESTNET;
  else process.env.IS_TESTNET = originalTestnet;
});

describe("GET transfer signing intent", () => {
  describe("Frame relay after SYSX burn recovery", () => {
    const pins = { chainId: 57, genesisHash: "0x" + "11".repeat(32),
      vault: "0x" + "22".repeat(20), relay: "0x" + "33".repeat(20) };
    const address = syscoinUtils.paymentAddressFromCommitment("12".repeat(32), syscoinUtils.syscoinNetworks.mainnet);
    const tx = "ab".repeat(32);
    const submitted = { tx: tx.toUpperCase() };
    const confirmed = { txid: tx };
    const diagnostic = { error: "Cancelled" };
    const expected = { ...transfer, type: "sys-to-nevm" as const, status: SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS,
      utxoAddress: address, utxoXpub: address };

    async function readIntent(entries: Record<string, string>[]) {
      jest.replaceProperty(process, "env", { ...process.env, CHAIN_ID: "57", NEVM_FRAME_GENESIS_HASH: pins.genesisHash,
        NEVM_RPC_URL: "https://nevm.invalid", SYS5_ENABLED: "true", PALI_V2_NEVM_ENABLED: "true",
        ERC20_MANAGER_CONTRACT_ADDRESS: pins.vault, RELAY_CONTRACT_ADDRESS: pins.relay });
      jest.spyOn(frameReadiness, "checkFrameReadiness").mockResolvedValue(pins);
      const domain = frameAuthorizationDomain(pins);
      const row = { ...expected, progressStatus: expected.status, frameAuthorization: domain + ":0x" + "44".repeat(32),
        logs: entries.map((data, date) => ({ status: "burn-sysx", date, payload: { data, message: "SYSX" } })) };
      jest.spyOn(TransferModel.collection, "findOne").mockImplementation((async () => row) as any);
      const res = makeResponse();
      await handler(makeRequest({ authorization: `Bearer ${token}` }), res);
      return res;
    }

    it.each([
      [submitted, confirmed], [diagnostic, submitted, confirmed], [confirmed, submitted], [diagnostic, confirmed, submitted],
    ])("returns a usable source hash for saved log order %#", async (...entries) => {
      const res = await readIntent(entries);
      expect(res.status).toHaveBeenCalledWith(200);
      const intent = res.json.mock.calls[0][0];
      expect(intent).toMatchObject({ frame: pins, relaySourceHash: tx });
      jest.mocked(fetch).mockResolvedValueOnce(Response.json(intent));
      await expect(verifyTransferSigningIntent(expected)).resolves.toMatchObject({ relaySourceHash: tx });
    });

    it.each([
      [diagnostic], [confirmed], [confirmed, { tx: "cd".repeat(32) }], [submitted, { tx: "cd".repeat(32) }],
    ])("rejects missing or inconsistent submission evidence %#", async (...entries) => {
      const res = await readIntent(entries);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json.mock.calls[0][0]).not.toHaveProperty("relaySourceHash");
    });
  });

  it("rejects an otherwise valid P2MR freeze without a Frame deployment", async () => {
    mockVaultCall.mockResolvedValue("0x" + (101).toString(16).padStart(64, "0"));
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({
      ...bridgeStatus, backend: { ...bridgeStatus.backend, p2mr: { ...bridgeStatus.backend.p2mr,
        bridgeActivationHeight: 101, nevmStartHeight: 1, bridgeRequiresP2MR: true, shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" } },
    }));
    const commitment = "12".repeat(32);
    const payment = syscoinUtils.paymentAddressFromCommitment(commitment, syscoinUtils.syscoinNetworks.mainnet);
    const row = { ...transfer, type: "nevm-to-sys", status: "freeze-burn-sys", progressStatus: "freeze-burn-sys",
      paymentCommitment: commitment, utxoAddress: payment, utxoXpub: payment };
    jest.spyOn(TransferModel.collection, "findOne").mockImplementation((async () => row) as any);
    const res = makeResponse();
    await handler(makeRequest({ authorization: `Bearer ${token}` }), res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ message: expect.stringContaining("Frame deployment") });
  });
  it.each([
    ["sys-to-nevm", "burn-sysx"], ["nevm-to-sys", "mint-sysx"],
  ])("binds the saved payment address to the private %s intent", async (type, status) => {
    const payment = syscoinUtils.bitcoinjs.address.toBech32(Buffer.alloc(32, 17), 2, "sys");
    const row = { ...transfer, type, status, progressStatus: status, utxoAddress: payment, utxoXpub: payment };
    const find = jest.spyOn(TransferModel.collection, "findOne").mockImplementation((async () => row) as any);
    const request = makeRequest({ authorization: `Bearer ${token}` });
    const res = makeResponse();
    await handler(request, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ type, status, utxoXpub: payment, utxoAddress: payment }));
    find.mockImplementation((async () => ({ ...row, utxoAddress: transfer.utxoAddress })) as any);
    const mismatched = makeResponse();
    await handler(request, mismatched);
    expect(mismatched.status).toHaveBeenCalledWith(409);
  });

  it.each([
    { authorization: `Bearer ${token}` },
    { cookie: `transfer-write-token=${token}` },
    { authorization: "Bearer stale-capability", cookie: `transfer-write-token=${token}` },
  ])("returns a non-cacheable intent to a matching capability", async (headers) => {
    const outbound = { ...transfer, type: "sys-to-nevm", status: "burn-sys", progressStatus: "burn-sys" };
    const findOne = jest.spyOn(TransferModel.collection, "findOne")
      .mockImplementation((async () => outbound) as any);
    const res = makeResponse();
    await handler(makeRequest(headers), res);

    expect(findOne).toHaveBeenCalledWith({ id: { $eq: transfer.id } }, expect.anything());
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "private, no-store");
    expect(res.json).toHaveBeenCalledWith({
      id: transfer.id,
      type: outbound.type,
      status: outbound.status,
      amount: transfer.amount,
      nevmAddress: transfer.nevmAddress,
      utxoAddress: transfer.utxoAddress,
      utxoXpub: transfer.utxoXpub,
      bridgeRequiresP2MR: false,
    });
  });

  it.each([{}, { authorization: "Bearer another-capability" }])("keeps the signing intent private", async (headers) => {
    jest.spyOn(TransferModel.collection, "findOne")
      .mockImplementation((async () => transfer) as any);
    const res = makeResponse();
    await handler(makeRequest(headers), res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ message: "Transfer write is not authorized" });
    expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "private, no-store");
  });

  it.each([
    ["sys-to-nevm", "burn-sys"], ["sys-to-nevm", "burn-sysx"], ["nevm-to-sys", "freeze-burn-sys"],
  ])("rechecks an existing %s deposit immediately before signing %s", async (type, status) => {
    jest.spyOn(TransferModel.collection, "findOne").mockImplementation((async () => ({
      ...transfer, type, status, progressStatus: status,
    })) as any);
    const request = makeRequest({ authorization: `Bearer ${token}` });
    const first = makeResponse();
    await handler(request, first);
    expect(first.status).toHaveBeenCalledWith(type === "nevm-to-sys" ? 422 : 200);
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({
      ...bridgeStatus, backend: { ...bridgeStatus.backend, p2mr: { ...bridgeStatus.backend.p2mr, bridgeRequiresP2MR: true } },
    }));
    const denied = makeResponse();
    await handler(request, denied);
    expect(denied.status).toHaveBeenCalledWith(422);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["nevm-to-sys", "burn-sysx"], ["sys-to-nevm", "submit-proofs"],
  ])("preserves the historical %s claim at %s", async (type, status) => {
    jest.spyOn(TransferModel.collection, "findOne").mockImplementation((async () => ({
      ...transfer, type, status, progressStatus: status,
    })) as any);
    const res = makeResponse();
    await handler(makeRequest({ authorization: `Bearer ${token}` }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ utxoXpub: transfer.utxoXpub, type, status }));
    expect(fetch).toHaveBeenCalledTimes(status === "submit-proofs" ? 1 : 0);
    if (status === "submit-proofs") {
      jest.mocked(fetch).mockResolvedValueOnce(Response.json({
        ...bridgeStatus, backend: { ...bridgeStatus.backend, p2mr: { ...bridgeStatus.backend.p2mr, bridgeRequiresP2MR: true } },
      }));
      const denied = makeResponse();
      await handler(makeRequest({ authorization: `Bearer ${token}` }), denied);
      expect(denied.status).toHaveBeenCalledWith(503);
    }
  });

  it("rejects a pending outbound conversion without a Frame deployment at activation", async () => {
    const address = syscoinUtils.paymentAddressFromCommitment("34".repeat(32), syscoinUtils.syscoinNetworks.mainnet);
    jest.spyOn(TransferModel.collection, "findOne").mockImplementation((async () => ({
      ...transfer, type: "sys-to-nevm", utxoAddress: address, utxoXpub: address, status: "burn-sys", progressStatus: "burn-sys",
    })) as any);
    const p2mr = { ...bridgeStatus.backend.p2mr, bridgeActivationHeight: 101, bridgeRequiresP2MR: true,
      shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1" };
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({ ...bridgeStatus, backend: { ...bridgeStatus.backend, p2mr } }));
    const res = makeResponse();
    await handler(makeRequest({ authorization: `Bearer ${token}` }), res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith({ message: expect.stringContaining("Frame deployment") });
  });

  it("quotes an existing P2MR conversion without making its recovery depend on a profile read", async () => {
    const paymentCommitment = "34".repeat(32);
    const address = syscoinUtils.paymentAddressFromCommitment(paymentCommitment, syscoinUtils.syscoinNetworks.mainnet);
    jest.spyOn(TransferModel.collection, "findOne").mockImplementation((async () => ({
      ...transfer, paymentCommitment, utxoAddress: address, utxoXpub: address, status: "burn-sysx", progressStatus: "burn-sysx",
    })) as any);
    const req = makeRequest({ authorization: `Bearer ${token}` });
    const priced = makeResponse();
    await handler(req, priced);
    expect(priced.json).toHaveBeenCalledWith(expect.objectContaining({
      paymentStatus: expect.objectContaining({ chain: "main", blocks: 100 }),
    }));
    jest.mocked(fetch).mockRejectedValueOnce(new Error("No profile"));
    const fallback = makeResponse();
    await handler(req, fallback);
    expect(fallback.status).toHaveBeenCalledWith(200);
    expect(fallback.json.mock.calls[0][0]).not.toHaveProperty("paymentStatus");
  });

  it("closes new legacy deposits while existing claims can still settle at A-1", async () => {
    const schedule = { ...bridgeStatus.backend.p2mr, bridgeActivationHeight: 102, nevmStartHeight: 1 };
    jest.mocked(fetch).mockImplementation(async () => Response.json({
      ...bridgeStatus, backend: { ...bridgeStatus.backend, p2mr: schedule },
    }));
    mockVaultCall.mockResolvedValue("0x" + (102).toString(16).padStart(64, "0"));
    const row = jest.spyOn(TransferModel.collection, "findOne").mockImplementation((async () => transfer) as any);
    const req = makeRequest({ authorization: `Bearer ${token}` });
    const deposit = makeResponse();
    await handler(req, deposit);
    expect(deposit.status).toHaveBeenCalledWith(422);
    const status = ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX;
    row.mockImplementation((async () => ({ ...transfer, status, progressStatus: status })) as any);
    const claim = makeResponse();
    await handler(req, claim);
    expect(claim.status).toHaveBeenCalledWith(200);
  });

  it("permits a legacy return mint before activation and rejects the same saved receipt at the cutoff", async () => {
    const status = ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX;
    jest.spyOn(TransferModel.collection, "findOne").mockImplementation((async () => ({ ...transfer, status, progressStatus: status })) as any);
    const req = makeRequest({ authorization: `Bearer ${token}` });
    const before = makeResponse();
    await handler(req, before);
    expect(before.status).toHaveBeenCalledWith(200);
    expect(mockVaultCall).not.toHaveBeenCalled();
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({
      ...bridgeStatus, backend: { ...bridgeStatus.backend, p2mr: { ...bridgeStatus.backend.p2mr, bridgeRequiresP2MR: true } },
    }));
    const after = makeResponse();
    await handler(req, after);
    expect(after.status).toHaveBeenCalledWith(422);
    expect(after.json).toHaveBeenCalledWith({ message: expect.stringContaining("Legacy SYSX mints closed") });
  });

  it("fails closed for a malformed saved transfer", async () => {
    jest.spyOn(TransferModel.collection, "findOne")
      .mockImplementation((async () => ({ ...transfer, utxoAddress: "" })) as any);
    const res = makeResponse();
    await handler(makeRequest({ authorization: `Bearer ${token}` }), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ message: expect.any(String) });
  });
});
