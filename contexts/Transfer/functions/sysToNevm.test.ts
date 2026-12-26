import { expect, it, jest } from "@jest/globals";
import { SYS_TO_ETH_TRANSFER_STATUS, type ITransfer } from "../types";
import burnSysx from "./burnSysx";
import runWithSysToNevmStateMachine from "./sysToNevm";

jest.mock("./burnSysx", () => ({ __esModule: true, default: jest.fn() }));

const transfer: ITransfer = {
  id: "legacy-burn", type: "sys-to-nevm", status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
  amount: "0.1", logs: [], createdAt: 1, utxoAddress: "tsys1qqyqszqgpqyqszqgpqyqszqgpqyqszqgpmtdx9f",
  utxoXpub: "legacy-xpub", nevmAddress: "0x" + "11".repeat(20),
  version: "v2", agreedToTerms: true,
};

it.each(["0x", "0X"])("passes exactly 20 recipient bytes to the legacy %s burn", async prefix => {
  const prepared = { psbt: "prepared", assets: "[]" };
  const build = burnSysx as jest.Mock;
  build.mockReset().mockResolvedValue(prepared as never);
  const send = jest.fn(async () => ({ tx: "aa".repeat(32) }));
  await runWithSysToNevmStateMachine({
    transfer: { ...transfer, nevmAddress: prefix + "11".repeat(20) },
    dispatch: jest.fn(), syscoinInstance: {} as any, web3: {} as any,
    sendUtxoTransaction: send, relayContract: {} as any,
    confirmTransaction: jest.fn() as any,
  });
  expect(build).toHaveBeenCalledWith(expect.anything(), "0.1", expect.any(String),
    transfer.utxoAddress, transfer.utxoXpub, "11".repeat(20));
  expect(send).toHaveBeenCalledTimes(1);
});

it("rejects a malformed legacy recipient before preparing or sending", async () => {
  const build = burnSysx as jest.Mock;
  build.mockReset();
  const send = jest.fn(async () => ({ tx: "aa".repeat(32) }));
  await expect(runWithSysToNevmStateMachine({
    transfer: { ...transfer, nevmAddress: "0X" + "11".repeat(19) },
    dispatch: jest.fn(), syscoinInstance: {} as any, web3: {} as any,
    sendUtxoTransaction: send, relayContract: {} as any,
    confirmTransaction: jest.fn() as any,
  })).rejects.toThrow("Invalid NEVM address");
  expect(build).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
