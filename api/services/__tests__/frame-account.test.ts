import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { id, ZeroHash } from "ethers";
import { utils } from "syscoinjs-lib";
import { version as sdkVersion } from "syscoinjs-lib/package.json";
import { decodeBridgeFrame } from "utils/frame-receipt";
import type { TransactionReceipt } from "web3-core";
import birth from "./fixtures/pali-frame-birth.json";

const mockEth = { getCode: jest.fn<any>(), call: jest.fn<any>() };
jest.mock("utils/get-web3", () => ({ __esModule: true, default: { eth: mockEth } }));
import { assertPaliFrameAccount } from "../frame-account";

// Public bootstrap and synthetic signed transactions from the paired NEVM native
// account execution. Call matching and receipt inclusion have separate tests.
const implementation = "0xdeef7ecc03f37e06cdd4535bafcb9a62ea070797";
const proxy = "0x363d3d373d3d3d363d73" + implementation.slice(2) + "5af43d82803e903d91602b57fd5bf3";
function fixture(raw = birth.samples[0].raw) {
  const envelope = utils.decodeFrameTransaction(raw);
  const call = { envelope, index: envelope.frames.length - 1 };
  const receipt = { payer: envelope.sender, blockNumber: 12, status: true } as unknown as TransactionReceipt;
  mockEth.getCode.mockImplementation(async (address: string, block: number) => {
    expect(block).toBe(12);
    return address === envelope.sender ? proxy : address === implementation ? birth.implementationCode : birth.factoryCode;
  });
  mockEth.call.mockResolvedValue(ZeroHash);
  return { call, receipt, frames: envelope.frames };
}

beforeEach(() => { jest.resetAllMocks(); });

describe("Frame SDK", () => {
  if (sdkVersion === "2.1.1") {
    it("rejects a real Pali birth before account reads without a Frame decoder", () => {
      expect(utils.decodeFrameTransaction).toBeUndefined();
      expect(() => decodeBridgeFrame(birth.samples[0].raw)).toThrow("Frame-capable Syscoin SDK required");
      expect(mockEth.getCode).not.toHaveBeenCalled();
    });
    return;
  }

  it.each(birth.samples)("checks the CREATE2 opening, runtime and deployed deposit on $chainId", async sample => {
    const { call, receipt } = fixture(sample.raw);
    expect(call.envelope.chainId).toBe(BigInt(sample.chainId));
    await expect(assertPaliFrameAccount(call, receipt)).resolves.toBeUndefined();
    expect(mockEth.getCode).toHaveBeenCalledTimes(3);
    expect(mockEth.call).toHaveBeenCalledTimes(3);
    const deployed = fixture(sample.deposit);
    expect(deployed.call.envelope.sender).toBe(call.envelope.sender);
    await expect(assertPaliFrameAccount(deployed.call, deployed.receipt)).resolves.toBeUndefined();
    expect(mockEth.getCode).toHaveBeenCalledTimes(5);
    expect(mockEth.call).toHaveBeenCalledTimes(6);
  });

  it.each([
    "0x71e9258f6075db445bb4efef14c1336610e0d0c3",
    "0x53a368f6e7aaa269d4338be64f25e81cc3d66a8b",
  ])("refuses the superseded or Guardian implementation %s even with zero policy reads", async other => {
    const { call, receipt } = fixture(birth.samples[0].deposit);
    mockEth.getCode.mockResolvedValueOnce(proxy.replace(implementation.slice(2), other.slice(2)));
    await expect(assertPaliFrameAccount(call, receipt)).rejects.toThrow();
  });

  it.each(["validator()", "recoveryModule()", "approvalCommitment()"])("refuses a second policy at %s", async signature => {
    const { call, receipt } = fixture();
    mockEth.call.mockImplementation(async ({ data }: {data: string}) => data === id(signature).slice(0, 10)
      ? "0x" + "01".repeat(32) : ZeroHash);
    await expect(assertPaliFrameAccount(call, receipt)).rejects.toThrow();
  });

  it.each(["runtime", "factory", "claim", "opening", "successor", "index", "policy", "roll", "extra", "receipt"])(
    "requires the canonical Pali profile for %s", async change => {
      const { call, receipt, frames } = fixture();
      switch (change) {
        case "runtime": mockEth.getCode.mockResolvedValueOnce(birth.factoryCode).mockResolvedValueOnce("0x"); break;
        case "factory": mockEth.getCode.mockResolvedValueOnce("0x"); break;
        case "claim": frames[0].data = ZeroHash + frames[0].data.slice(66); break;
        case "opening": frames[2].data = ZeroHash + frames[2].data.slice(66); break;
        case "successor": frames[3].data = frames[3].data.slice(0, 10) + ZeroHash.slice(2); break;
        case "index": call.index--; break;
        case "policy": frames[2].flags = 2; break;
        case "roll": frames[3].mode = 0; break;
        case "extra": frames.push(frames[0]); break;
        case "receipt": receipt.status = false;
      }
      await expect(assertPaliFrameAccount(call, receipt)).rejects.toThrow();
    });
});
