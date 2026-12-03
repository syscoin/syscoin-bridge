import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { hashPersonalMessage } from "ethereumjs-util";
import Web3 from "web3";
import { withContractVerificationSlot } from "api/services/contract-verification-limit";
import { TransferCreateLimitError } from "api/services/transfer-create-quota";
import { ETH_TO_SYS_TRANSFER_STATUS, type ITransfer } from "@contexts/Transfer/types";
import { issueTransferCreationAuthorization, verifyTransferCreationAuthorization } from "./transfer-creation-authorization";
import verifyNevmContractSignature from "./verify-nevm-contract-signature";

const mockCall = jest.fn<(call: unknown, block: string) => Promise<string>>();
const mockGetChainId = jest.fn<() => Promise<number>>();

jest.mock("api/services/contract-verification-limit", () => ({ withContractVerificationSlot: jest.fn() }));
const gate = jest.mocked(withContractVerificationSlot);

const address = "0x1111111111111111111111111111111111111111";
const message = "Syscoin Bridge transfer creation";
const signature = "0x" + "22".repeat(90);
const original = process.env.NEVM_RPC_URL;

describe("NEVM contract wallet verification", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    process.env.NEVM_RPC_URL = "https://nevm.example";
    mockGetChainId.mockResolvedValue(57);
    gate.mockImplementation(verify => verify(() => new AbortController().signal));
    jest.spyOn(global, "fetch").mockImplementation(async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      const result = request.method === "eth_chainId" ? await mockGetChainId() : await mockCall(request.params[0], request.params[1]);
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (original === undefined) delete process.env.NEVM_RPC_URL;
    else process.env.NEVM_RPC_URL = original;
  });

  it("accepts the contract's ERC-1271 magic value for the EIP-191 digest on the configured chain", async () => {
    mockCall.mockResolvedValue("0x1626ba7e" + "0".repeat(56));
    await expect(verifyNevmContractSignature(address, message, signature, "0x39")).resolves.toBe(true);
    const digest = hashPersonalMessage(Buffer.from(message)).toString("hex");
    expect(mockCall).toHaveBeenCalledWith({
      to: address, data: expect.stringMatching(new RegExp(`^0x1626ba7e${digest}`)), gas: Web3.utils.numberToHex(269_600),
    }, "latest");
  });

  it("preserves basic authentication on configured RPC URLs", async () => {
    process.env.NEVM_RPC_URL = "https://fixture:p%40ss@nevm.example";
    mockCall.mockResolvedValue("0x1626ba7e");
    await expect(verifyNevmContractSignature(address, message, signature, "0x39")).resolves.toBe(true);
    for (const [url, options] of jest.mocked(fetch).mock.calls) {
      expect(String(url)).toBe("https://nevm.example/");
      expect(new Headers(options?.headers).get("Authorization")).toBe("Basic " + Buffer.from("fixture:p@ss").toString("base64"));
    }
  });

  it("propagates exhausted shared capacity without contacting NEVM", async () => {
    const limit = new TransferCreateLimitError(1);
    gate.mockRejectedValueOnce(limit);
    await expect(verifyNevmContractSignature(address, message, signature, "0x39")).rejects.toBe(limit);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses to read signatures from another chain", async () => {
    mockGetChainId.mockResolvedValue(5700);
    await expect(verifyNevmContractSignature(address, message, signature, "0x39")).resolves.toBe(false);
    expect(mockCall).not.toHaveBeenCalled();
  });

  it.each(["0x", "0xffffffff", "0x1626ba7eff"])("rejects a nonvalid result %s", async (result) => {
    mockCall.mockResolvedValue(result);
    await expect(verifyNevmContractSignature(address, message, signature, "0x39")).resolves.toBe(false);
  });

  describe("transfer creation signatures", () => {
    const originalSecret = process.env.SECRET_COOKIE_PASSWORD;
    const originalChainId = process.env.CHAIN_ID;
    const origin = "https://bridge.example";
    const token = "019aa721-0d63-4320-823f-b28324544a40";
    const transfer: ITransfer = {
      id: "e8d6267c-f818-41b3-9ee0-09b71179c438",
      type: "nevm-to-sys",
      status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
      amount: "1",
      logs: [],
      createdAt: 1,
      utxoAddress: "sys1qtrgef9gy95ree902dkltyt4vcku8sg8ank49zp",
      nevmAddress: address,
      version: "v2",
      agreedToTerms: true,
    };
    const charge = jest.fn(async () => undefined);
    const authorize = (challenge: string, signedMessage: string) =>
      verifyTransferCreationAuthorization(transfer, origin, token, { challenge, signedMessage }, charge);

    beforeEach(() => {
      process.env.CHAIN_ID = "57";
      process.env.SECRET_COOKIE_PASSWORD = "test-transfer-creation-authorization-secret";
    });
    afterEach(() => {
      if (originalSecret === undefined) delete process.env.SECRET_COOKIE_PASSWORD;
      else process.env.SECRET_COOKIE_PASSWORD = originalSecret;
      if (originalChainId === undefined) delete process.env.CHAIN_ID;
      else process.env.CHAIN_ID = originalChainId;
    });

    it("accepts an approved empty envelope through the configured chain's contract verifier", async () => {
      const intent = issueTransferCreationAuthorization(transfer, origin, token);
      mockCall.mockResolvedValue("0x1626ba7e" + "0".repeat(56));
      await expect(authorize(intent.challenge, "0x")).resolves.toBe(true);
      expect(charge).toHaveBeenCalledTimes(1);
      const digest = hashPersonalMessage(Buffer.from(intent.message)).toString("hex");
      const offset = "40".padStart(64, "0");
      expect(mockCall).toHaveBeenCalledWith({
        to: address, data: `0x1626ba7e${digest}${offset}${"0".repeat(64)}`, gas: Web3.utils.numberToHex(260_000),
      }, "latest");

      mockCall.mockClear();
      mockGetChainId.mockResolvedValue(5700);
      await expect(authorize(intent.challenge, "0x")).resolves.toBe(false);
      expect(mockCall).not.toHaveBeenCalled();
    });

    it.each([
      { owners: 1, bytes: 4180, gas: 679_200 },
      { owners: 50, bytes: 12148, gas: 1_476_000 },
    ])("forwards the complete $owners-owner ECDSA-plus-SLH envelope", async ({ owners, bytes, gas }) => {
      const abi = new Web3().eth.abi;
      const ecdsaSignatures = Array.from({ length: owners }, (_, i) =>
        "0x" + (i + 1).toString(16).padStart(2, "0").repeat(65));
      const ecdsa = owners === 1 ? ecdsaSignatures[0] : abi.encodeParameter("bytes[]", ecdsaSignatures);
      const children = abi.encodeParameter("bytes[]", [ecdsa, "0x" + "22".repeat(3856)]);
      const envelope = address + children.slice(2);
      expect((envelope.length - 2) / 2).toBe(bytes);

      const intent = issueTransferCreationAuthorization(transfer, origin, token);
      const digest = "0x" + hashPersonalMessage(Buffer.from(intent.message)).toString("hex");
      mockCall.mockResolvedValueOnce("0x1626ba7e").mockResolvedValueOnce("0xffffffff");
      await expect(authorize(intent.challenge, envelope)).resolves.toBe(true);
      expect(mockCall).toHaveBeenCalledWith(expect.objectContaining({
        to: address, data: "0x1626ba7e" + abi.encodeParameters(["bytes32", "bytes"], [digest, envelope]).slice(2),
        gas: Web3.utils.numberToHex(gas),
      }), "latest");
      await expect(authorize(intent.challenge, envelope)).resolves.toBe(false);
      expect(charge).toHaveBeenCalledTimes(2);
    });

    it("admits a 64 KiB envelope with a bounded RPC gas allowance", async () => {
      const { challenge } = issueTransferCreationAuthorization(transfer, origin, token);
      mockCall.mockResolvedValue("0x1626ba7e");
      await expect(authorize(challenge, "0x" + "aa".repeat(65536))).resolves.toBe(true);
      expect(mockCall).toHaveBeenCalledWith(expect.objectContaining({ gas: Web3.utils.numberToHex(3_000_000) }), "latest");
      expect(charge).toHaveBeenCalledTimes(1);
    });

    it.each([["EOA", "0x"], ["unapproved contract", "0xffffffff"]])(
      "refuses empty signatures for an %s", async (_kind, result) => {
        const { challenge } = issueTransferCreationAuthorization(transfer, origin, token);
        mockCall.mockResolvedValue(result);
        await expect(authorize(challenge, "0x")).resolves.toBe(false);
        expect(charge).toHaveBeenCalledTimes(1);
      }
    );

    it.each([["missing", ""], ["unprefixed", "00"], ["odd-length", "0x0"], ["non-hex", "0xzz"], ["oversized", "0x" + "aa".repeat(65537)]])("rejects %s bytes before contract verification", async (_kind, value) => {
      const { challenge } = issueTransferCreationAuthorization(transfer, origin, token);
      await expect(authorize(challenge, value)).resolves.toBe(false);
      expect(charge).not.toHaveBeenCalled();
      expect(mockGetChainId).not.toHaveBeenCalled();
    });
  });
});
