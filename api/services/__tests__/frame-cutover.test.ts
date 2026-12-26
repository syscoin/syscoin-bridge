import type { NextApiRequest, NextApiResponse } from "next";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { id, toBeHex } from "ethers";
import { utils } from "syscoinjs-lib";
import { version as sdkVersion } from "syscoinjs-lib/package.json";
import { ETH_TO_SYS_TRANSFER_STATUS, type ITransfer } from "@contexts/Transfer/types";
import status from "./fixtures/blockbook-bridge-status.json";
import { issueTransferCreationAuthorization } from "utils/api/transfer-creation-authorization";
import { configuredFramePins } from "utils/frame-mode";
import { createHash } from "node:crypto";

const vault = "0x28bD37C0926575f2568ea8f297c0745EF16174Ab".toLowerCase();
const relay = "0x" + "33".repeat(20);
const genesis = "0x2112327cad6deec6ada8bd7e5d33d263b57742a8495f3b641faa326b55b1c666";
const mockModel = { create: jest.fn<any>(), findOne: jest.fn<any>() };
const mockEth = { getChainId: jest.fn<any>(), getBlock: jest.fn<any>(), getBlockNumber: jest.fn<any>(),
  call: jest.fn<any>(), abi: { encodeFunctionSignature: (name: string) => id(name).slice(0, 10) } };
const mockAuthorize = jest.fn<any>();
jest.mock("models/transfer", () => ({ __esModule: true, default: mockModel }));
jest.mock("utils/get-web3", () => ({ __esModule: true, default: { eth: mockEth } }));
jest.mock("../frame-authorization", () => ({ verifyFrameAuthorization: mockAuthorize }));
jest.mock("../sponsor-wallet", () => ({ SponsorWalletService: jest.fn() }));
jest.mock("@constants", () => ({
  ERC20_MANAGER_CONTRACT_ADDRESS: "0x28bD37C0926575f2568ea8f297c0745EF16174Ab".toLowerCase(),
  RELAY_CONTRACT_ADDRESS: "0x" + "33".repeat(20),
}));
import { TransferService, TransferWriteUnauthorizedError } from "../transfer";
import { checkFrameDeployment, checkFrameReadiness } from "../frame-readiness";
import { getBridgeActivation } from "../bridge-activation";
import creationIntent from "pages/api/transfer/[id]/creation-intent";
import signingIntent from "pages/api/transfer/[id]/signing-intent";
jest.mock("lib/mongodb", () => ({ __esModule: true, default: jest.fn() }));
import returnDeposits from "pages/api/return-deposits";

const mockWord = (s: string | number) => toBeHex(s, 32);
const commitment = "77".repeat(32);
const address = utils.paymentAddressFromCommitment(commitment, utils.syscoinNetworks.mainnet);
const transfer: ITransfer = {
  id: "e8d6267c-f818-41b3-9ee0-09b71179c438", type: "nevm-to-sys", nevmAddress: "0x" + "11".repeat(20),
  amount: "1", status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
  utxoAddress: address, utxoXpub: address, paymentCommitment: commitment,
  agreedToTerms: true, logs: [], createdAt: 1, version: "v2",
};
const token = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const origin = "https://bridge.example";
const invalidGenesis = "0x" + "12".repeat(32);
const signedMessage = "0x" + "12".repeat(80) + "ff" + "34".repeat(5776);
const rules = { ...status, backend: { ...status.backend, p2mr: { ...status.backend.p2mr,
  bridgeActivationHeight: 60, nevmStartHeight: 20, bridgeRequiresP2MR: true,
  shrincsPaymentActive: true, paymentSignatureSuite: "shrincs-sha256-v1",
} } };
const supplied = () => ({
  "frameDepositsOnly()": 1, "paused()": 0, "SYSAssetGuid()": 123456,
  "trustedRelayerContract()": relay, "syscoinVaultManager()": vault, "p2mrActivationBlock()": 41,
});
let state: Record<string, number | string>;
const env = { ...process.env };
beforeEach(() => {
  Object.assign(process.env, { CHAIN_ID: "57", IS_TESTNET: "false",
    NEVM_RPC_URL: "https://offline.invalid", NEVM_FRAME_GENESIS_HASH: genesis,
    SECRET_COOKIE_PASSWORD: "a".repeat(32), ERC20_MANAGER_CONTRACT_ADDRESS: vault, RELAY_CONTRACT_ADDRESS: relay });
  jest.resetAllMocks();
  mockAuthorize.mockResolvedValue(true);
  state = supplied();
  jest.spyOn(global, "fetch").mockImplementation(async () => Response.json(rules));
  mockEth.getChainId.mockResolvedValue(57);
  mockEth.getBlock.mockResolvedValue({ number: 0, hash: genesis });
  mockEth.getBlockNumber.mockResolvedValue(81);
  mockEth.call.mockImplementation(async ({ data, to }: { data: string; to: string }, height: number) => {
    const key = Object.keys(state).find(name => id(name).slice(0, 10) === data)!;
    expect(to).toBe(key === "syscoinVaultManager()" ? relay : vault);
    expect(height).toBe(81);
    return mockWord(state[key]);
  });
});
afterEach(() => {
  process.env = { ...env };
  jest.restoreAllMocks();
});

it("cannot use missing pins to choose legacy signing after activation", async () => {
  delete process.env.NEVM_FRAME_GENESIS_HASH;
  await expect(checkFrameReadiness(transfer)).rejects.toMatchObject({ statusCode: 503 });
  expect(mockEth.call).not.toHaveBeenCalled();
});

it("cannot activate early by installing the deployment pins", async () => {
  jest.mocked(fetch).mockResolvedValueOnce(Response.json(status));
  await expect(checkFrameReadiness(transfer)).rejects.toMatchObject({ statusCode: 503 });
  expect(mockEth.call).not.toHaveBeenCalled();
});

it("advertises return deposits only with a ready SDK, an active vault and matching pins", async () => {
  const read = async (code: number) => {
    const response = { setHeader: jest.fn(), status: jest.fn(), json: jest.fn() };
    response.status.mockReturnValue(response);
    await returnDeposits({ method: "GET" } as NextApiRequest, response as unknown as NextApiResponse);
    expect(response.status).toHaveBeenCalledWith(code);
    expect(response.setHeader).toHaveBeenCalledWith("Cache-Control", "private, no-store");
    return response.json.mock.calls[0][0];
  };
  const capable = sdkVersion === "2.1.2";
  const profile = await read(capable ? 200 : 503);
  if (capable) expect(profile).toEqual({ frame: configuredFramePins() });
  else expect(profile).not.toHaveProperty("frame");
  state["paused()"] = 1;
  expect(await read(503)).not.toHaveProperty("frame");
  state["paused()"] = 0;
  jest.mocked(fetch).mockResolvedValueOnce(Response.json(status));
  expect(await read(503)).not.toHaveProperty("frame");
  delete process.env.NEVM_FRAME_GENESIS_HASH;
  expect(await read(200)).toEqual({ frame: undefined });
});

describe("Frame SDK", () => {
  if (sdkVersion === "2.1.1") {
    it("keeps the Frame cutoff closed before accepting a transfer on the public SDK", async () => {
      expect(utils.buildFrameEthProof).toBeUndefined();
      const unavailable = { statusCode: 503, message: "The bridge is waiting for the Frame and P2MR software and activation." };
      await expect(checkFrameReadiness(transfer)).rejects.toMatchObject(unavailable);
      const { challenge } = issueTransferCreationAuthorization(transfer, origin, token);
      const charge = jest.fn(async () => undefined);
      mockModel.findOne.mockReturnValue({ select: jest.fn<any>().mockResolvedValue(null) });
      await expect(new TransferService().upsertTransfer(transfer, token, {
        origin, authorization: { challenge, signedMessage }, charge,
        chargeContractVerification: jest.fn(async () => undefined),
      })).rejects.toMatchObject(unavailable);
      expect(charge).not.toHaveBeenCalled();
      expect(mockModel.create).not.toHaveBeenCalled();
      expect(mockEth.call).not.toHaveBeenCalled();
    });
    return;
  }

  it.each([57, 5700])("requires the consensus proxy even with a matching relay on %i", async chainId => {
    const testnet = chainId === 5700;
    const genesisHash = testnet ? "0x5fb22cd4425cea75d2ddaf5fbafb247bb682f407575c599d954b811214c3617c" : genesis;
    const config = { ...configuredFramePins()!, chainId, genesisHash };
    const current = { ...await getBridgeActivation(), isTestnet: testnet };
    mockEth.getChainId.mockResolvedValue(chainId);
    mockEth.getBlock.mockResolvedValue({ number: 0, hash: genesisHash });
    await expect(checkFrameDeployment(config, current)).resolves.toEqual(config);
    const different = "0x" + "22".repeat(20);
    state["syscoinVaultManager()"] = different;
    mockEth.call.mockClear();
    await expect(checkFrameDeployment({ ...config, vault: different }, current, { address: different, chainId }))
      .rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining("Syscoin bridge vault") });
    expect(mockEth.call).not.toHaveBeenCalled();
  });

  async function conversionIntent() {
    const response = { setHeader: jest.fn(), status: jest.fn(), json: jest.fn() };
    response.status.mockReturnValue(response);
    const request = { method: "GET", query: { id: transfer.id }, headers: { authorization: "Bearer " + token } };
    await signingIntent(request as unknown as NextApiRequest, response as unknown as NextApiResponse);
    return response;
  }

  it.each(["paused", "offline"])("converts already minted SYSX while NEVM is %s", async outage => {
    const testnet = outage === "offline";
    let destination = address;
    if (testnet) {
      Object.assign(process.env, { CHAIN_ID: "5700", IS_TESTNET: "true",
        NEVM_FRAME_GENESIS_HASH: "0x5fb22cd4425cea75d2ddaf5fbafb247bb682f407575c599d954b811214c3617c" });
      destination = utils.paymentAddressFromCommitment(commitment, utils.syscoinNetworks.testnet);
      jest.mocked(fetch).mockImplementation(async () => Response.json({ ...rules, backend: {
        ...rules.backend, chain: "test", p2mr: { ...rules.backend.p2mr,
          genesisHash: "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222" },
      } }));
      mockEth.getChainId.mockRejectedValue(new Error("offline"));
    } else {
      state["paused()"] = 1;
    }
    const payout = { ...transfer, utxoAddress: destination, utxoXpub: destination };
    jest.spyOn(TransferService.prototype, "getAuthorizedTransfer").mockResolvedValue({
      ...payout, status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX,
    });

    // The wallet fetches the intent before building and again before submitting.
    for (let i = 0; i < 2; i++) {
      const response = await conversionIntent();
      expect(response.status).toHaveBeenCalledWith(200);
      expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
        frame: configuredFramePins(), paymentCommitment: commitment, status: "burn-sysx",
        paymentStatus: expect.objectContaining({ chain: testnet ? "test" : "main", blocks: 100 }),
      }));
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const read of [mockEth.call, mockEth.getBlock, mockEth.getBlockNumber, mockEth.getChainId]) {
      expect(read).not.toHaveBeenCalled();
    }
    await expect(checkFrameReadiness(payout)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("requires a matching account and fresh UTXO payment rules on both conversion checks", async () => {
    const payout = { ...transfer, status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX } as const;
    const load = jest.spyOn(TransferService.prototype, "getAuthorizedTransfer").mockResolvedValue(payout);
    expect((await conversionIntent()).status).toHaveBeenCalledWith(200);
    jest.mocked(fetch).mockRejectedValue(new Error("Blockbook offline"));
    expect((await conversionIntent()).status).toHaveBeenCalledWith(503);
    jest.mocked(fetch).mockImplementation(async () => Response.json(status));
    expect((await conversionIntent()).status).toHaveBeenCalledWith(503);
    jest.mocked(fetch).mockImplementation(async () => Response.json(rules));
    load.mockResolvedValue({ ...payout, utxoXpub: "other" });
    expect((await conversionIntent()).status).toHaveBeenCalledWith(422);
    load.mockResolvedValue(payout);
    process.env.NEVM_FRAME_GENESIS_HASH = "0x" + "99".repeat(32);
    expect((await conversionIntent()).status).toHaveBeenCalledWith(503);
    expect(mockEth.call).not.toHaveBeenCalled();
  });

  it.each([false, true])("checks the browser proof capability before authorization and deposit signing (reported=%s)", async ready => {
    const headers = { host: "bridge.example", origin, authorization: "Bearer " + token,
      ...(ready && { "x-syscoin-frame-proof": "native-p2mr-v1" }) };
    jest.spyOn(TransferService.prototype, "getAuthorizedTransfer").mockResolvedValue(transfer);
    for (const [method, handler] of [["POST", creationIntent], ["GET", signingIntent]] as const) {
      const response = { setHeader: jest.fn(), status: jest.fn(), json: jest.fn() };
      response.status.mockReturnValue(response);
      const request = { method, query: { id: transfer.id }, headers, body: transfer, socket: { encrypted: true } };
      await handler(request as unknown as NextApiRequest, response as unknown as NextApiResponse);
      expect(response.status).toHaveBeenCalledWith(ready ? 200 : 422);
      if (!ready) expect(response.json).toHaveBeenCalledWith({ message: expect.stringContaining("Reload") });
      else expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ frame: configuredFramePins() }));
    }
  });

  it("requires matching Syscoin rules, genesis, vault, trusted relay and an unpaused Frame cutoff", async () => {
    await expect(checkFrameReadiness(transfer)).resolves.toEqual(configuredFramePins());
    expect(mockEth.call).toHaveBeenCalledTimes(6);
    expect(mockEth.getBlockNumber).toHaveBeenCalledTimes(1);
    mockEth.getBlock.mockResolvedValueOnce({ number: 0, hash: invalidGenesis });
    await expect(checkFrameReadiness(transfer)).rejects.toThrow();
    await expect(checkFrameReadiness({ ...transfer, utxoXpub: "" })).rejects.toThrow();
    await expect(checkFrameReadiness({ ...transfer, paymentCommitment: undefined })).rejects.toThrow();
    process.env.NEVM_FRAME_GENESIS_HASH = invalidGenesis;
    await expect(checkFrameReadiness(transfer)).rejects.toThrow();
  });

  it("stays closed through the first eligible next block and the paused cutover", async () => {
    for (const [tip, paused] of [[40, 1], [41, 1], [41, 0]]) {
      mockEth.getBlockNumber.mockResolvedValue(tip);
      const height = tip + 20;
      jest.mocked(fetch).mockResolvedValueOnce(Response.json({ ...rules, backend: {
        ...rules.backend, blocks: height - 1, headers: height - 1, p2mr: { ...rules.backend.p2mr, nextBlockHeight: height },
      } }));
      state["frameDepositsOnly()"] = Number(tip >= Number(state["p2mrActivationBlock()"]));
      state["paused()"] = paused;
      mockEth.call.mockImplementation(async ({ data }: { data: string }, block: number) => {
        expect(block).toBe(tip);
        const key = Object.keys(state).find(name => id(name).slice(0, 10) === data)!;
        return mockWord(state[key]);
      });
      if (paused) await expect(checkFrameReadiness(transfer)).rejects.toMatchObject({ statusCode: 503 });
      else await expect(checkFrameReadiness(transfer)).resolves.toEqual(configuredFramePins());
    }
  });

  it.each(Object.keys(supplied()))("keeps signing disabled if %s disagrees", async key => {
    state[key] = 42;
    await expect(checkFrameReadiness(transfer)).rejects.toThrow();
  });

  it("stores a verified authorization privately and treats a different deployment as history", async () => {
    const service = new TransferService();
    const { challenge } = issueTransferCreationAuthorization(transfer, origin, token);
    const charge = jest.fn(async () => undefined);
    const select = jest.fn<any>().mockResolvedValueOnce(null);
    mockModel.findOne.mockReturnValue({ select });
    mockModel.create.mockImplementation(async (data: unknown) => data);
    const saved = await service.upsertTransfer(transfer, token, {
      origin, authorization: { challenge, signedMessage }, charge, chargeContractVerification: charge,
    });
    expect(mockAuthorize).toHaveBeenCalledWith(expect.objectContaining({ signature: signedMessage, sender: transfer.nevmAddress }));
    expect(saved.transfer).not.toHaveProperty("frameAuthorization");
    const stored = mockModel.create.mock.calls[0][0] as { frameAuthorization: string };
    const fingerprint = createHash("sha256").update(signedMessage).digest("hex");
    expect(stored.frameAuthorization).toMatch(new RegExp("^[a-f0-9]{64}:0x" + fingerprint + "$"));
    expect(JSON.stringify(stored)).not.toContain(signedMessage);
    select.mockResolvedValue(stored);
    await expect(service.getAuthorizedTransfer(transfer.id, token)).resolves.toMatchObject({ id: transfer.id });
    const oldDomain = createHash("sha256").update(JSON.stringify(configuredFramePins())).digest("hex");
    select.mockResolvedValueOnce({ ...stored, frameAuthorization: oldDomain + ":0x" + "34".repeat(32) });
    await expect(service.getAuthorizedTransfer(transfer.id, token)).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
    process.env.RELAY_CONTRACT_ADDRESS = transfer.nevmAddress;
    await expect(service.getAuthorizedTransfer(transfer.id, token)).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
    await expect(service.getTransfer(transfer.id, [token])).resolves.toMatchObject({ id: transfer.id, viewOnly: true, previousDeployment: true });
    delete process.env.NEVM_FRAME_GENESIS_HASH;
    await expect(service.getAuthorizedTransfer(transfer.id, token)).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
  });
});

it("preserves legacy read access without allowing new writes or freeze attempts", async () => {
  const service = new TransferService();
  const row = { ...transfer, writeTokenHash: createHash("sha256").update(token).digest("hex") };
  mockModel.findOne.mockReturnValue({ select: jest.fn<any>().mockResolvedValue(row) });
  await expect(service.getTransfer(transfer.id, [token])).resolves.toMatchObject({ id: transfer.id, viewOnly: true, previousDeployment: true });
  await expect(service.upsertTransfer(transfer, token)).rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
  await expect(service.updateFreezeAttempt(transfer.id, "reserve", "aa".repeat(16), token))
    .rejects.toBeInstanceOf(TransferWriteUnauthorizedError);
});

it("never issues legacy signing requests for a bad genesis pin or incomplete configuration", () => {
  process.env.NEVM_FRAME_GENESIS_HASH = "yes";
  expect(configuredFramePins).toThrow();
  process.env.NEVM_FRAME_GENESIS_HASH = genesis;
  delete process.env.IS_TESTNET;
  expect(configuredFramePins).toThrow();
  process.env.IS_TESTNET = "true";
  expect(configuredFramePins).toThrow();
  process.env.IS_TESTNET = "false";
  delete process.env.RELAY_CONTRACT_ADDRESS;
  expect(configuredFramePins).toThrow();
  delete process.env.NEVM_FRAME_GENESIS_HASH;
  expect(configuredFramePins()).toBeUndefined();
});
