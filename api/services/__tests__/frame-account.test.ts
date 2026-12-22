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

// Public bootstrap and synthetic signed birth from the paired chain-57 native
// account execution. Call matching and receipt inclusion have separate tests.
const implementation = "0x70b7426e91eeecda5f91dccd43165d074a93e6ce";
const proxy = "0x363d3d373d3d3d363d73" + implementation.slice(2) + "5af43d82803e903d91602b57fd5bf3";
function fixture() {
  const envelope = utils.decodeFrameTransaction(birth.raw);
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
      expect(() => decodeBridgeFrame(birth.raw)).toThrow("Frame-capable Syscoin SDK required");
      expect(mockEth.getCode).not.toHaveBeenCalled();
    });
    return;
  }

  it("checks the CREATE2 opening, native owner implementation and proof-bound successor", async () => {
    const { call, receipt } = fixture();
    await expect(assertPaliFrameAccount(call, receipt)).resolves.toBeUndefined();
    expect(mockEth.getCode).toHaveBeenCalledTimes(3);
    expect(mockEth.call).toHaveBeenCalledTimes(3);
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
