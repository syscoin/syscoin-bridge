import * as frameSDK from "utils/frame-sdk";
import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import { id, Interface, ZeroAddress } from "ethers";
import { utils } from "syscoinjs-lib";
import { ETH_TO_SYS_TRANSFER_STATUS, SYS_TO_ETH_TRANSFER_STATUS, type ITransfer } from "@contexts/Transfer/types";
import { issueTransferCreationAuthorization, verifyTransferCreationAuthorization } from "utils/api/transfer-creation-authorization";
import { frameAuthorizationTarget } from "utils/frame-transfer";
import walletBurn from "api/services/__tests__/fixtures/pali-p2mr-wallet-burn.json";
import { connectFrame, sendFrame, type FrameWallet } from "./frame-wallet";
import { requestTransferCreationAuthorization } from "./transfer-creation-authorization";

const mockAssert = jest.fn<any>();
jest.mock("api/services/frame-authorization", () => ({ assertFrameAuthorization: mockAssert }));

const sender = "0x" + "11".repeat(20);
const pins = {
  genesisHash: "0x2112327cad6deec6ada8bd7e5d33d263b57742a8495f3b641faa326b55b1c666",
  chainId: 57, vault: "0x" + "22".repeat(20), relay: "0x" + "33".repeat(20),
};
const hash = "0x" + "cc".repeat(32);
const origin = "https://bridge.example";
const writeToken = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const paymentCommitment = "42".repeat(32);
const utxoAddress = utils.paymentAddressFromCommitment(paymentCommitment, utils.syscoinNetworks.mainnet);
const transfer: ITransfer = {
  id: "e8d6267c-f818-41b3-9ee0-09b71179c438", type: "nevm-to-sys",
  status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
  amount: "0.1", logs: [], createdAt: 1, paymentCommitment, utxoAddress, utxoXpub: utxoAddress,
  nevmAddress: sender, version: "v2", agreedToTerms: true,
};
const intent = { ...transfer, frame: pins, nevmAddress: sender, utxoAddress, returnVault: { address: pins.vault, chainId: 57 } };
const account = { ...pins, sender, chainId: "0x39" };
const fixture = (result: unknown = account) => ({
  request: jest.fn<FrameWallet["request"]>(async ({ method }) => {
    switch (method) {
      case "eth_requestAccounts": return [pins.relay];
      case "eth_chainId": return "0x39";
      case "pali_getFrameAccount": return result;
      case "pali_sendFrameTransaction": return hash;
      default: throw new Error("Unexpected method");
    }
  }),
});
const env = { ...process.env };
const win = Object.getOwnPropertyDescriptor(global, "window");
beforeEach(() => {
  Object.assign(process.env, {
    CHAIN_ID: "0x39", NEVM_FRAME_GENESIS_HASH: pins.genesisHash,
    NEVM_RPC_URL: "https://example.invalid", IS_TESTNET: "false",
    SECRET_COOKIE_PASSWORD: "a".repeat(32), ERC20_MANAGER_CONTRACT_ADDRESS: pins.vault, RELAY_CONTRACT_ADDRESS: pins.relay,
  });
  Object.defineProperty(global, "window", { value: { location: { origin } }, configurable: true });
  mockAssert.mockReset();
  jest.spyOn(frameSDK, "hasFrameProofSupport").mockReturnValue(true);
});
afterEach(() => {
  process.env = { ...env };
  if (win) Object.defineProperty(global, "window", win);
  else Reflect.deleteProperty(global, "window");
  jest.restoreAllMocks();
});

it("uses the shared Frame address, never the EVM grant, and submits exactly the approved digest", async () => {
  const wallet = fixture();
  await expect(connectFrame(wallet, pins)).resolves.toBe(sender);
  const challenge = issueTransferCreationAuthorization(transfer, origin, writeToken);
  jest.spyOn(global, "fetch").mockResolvedValue(Response.json(challenge));
  const signed = await requestTransferCreationAuthorization({
    transfer, url: "/api/transfer/" + transfer.id, writeToken, frame: pins, expectedChainId: "57", getWallet: () => wallet,
  });
  expect(signed).toEqual({ challenge: challenge.challenge, frameTransactionHash: hash });
  expect(wallet.request.mock.calls.map(([arg]) => arg.method)).toEqual([
    "eth_requestAccounts", "eth_chainId", "pali_getFrameAccount", "eth_chainId", "eth_chainId", "pali_sendFrameTransaction",
  ]);
  expect(wallet.request.mock.calls.at(-1)![0].params).toEqual([{
    chainId: "0x39", genesisHash: pins.genesisHash, from: sender, to: frameAuthorizationTarget, value: "0x0",
    action: "authorize", data: id(challenge.message), message: challenge.message,
  }]);
  const charge = jest.fn(async () => undefined);
  await expect(verifyTransferCreationAuthorization(transfer, origin, writeToken, signed, charge)).resolves.toBe(true);
  expect(mockAssert).toHaveBeenCalledWith({ sender, hash, chainId: 57, genesisHash: pins.genesisHash, data: id(challenge.message) });
  expect(charge).toHaveBeenCalledTimes(1);
});

it.each([undefined, { sender: ZeroAddress }, { chainId: "0x1644" }, { genesisHash: hash }, { vault: sender }, { relay: sender }])(
  "refuses an unsupported or mismatched Frame account %p", async edit => {
    const wallet = fixture(edit ? { ...account, ...edit } : null);
    await expect(connectFrame(wallet, pins)).rejects.toThrow();
    expect(wallet.request.mock.calls.map(([arg]) => arg.method)).not.toContain("personal_sign");
  });

it("rejects another credential, account, amount, origin, role, deployment, legacy signature, or expired proof before RPC", async () => {
  const { challenge } = issueTransferCreationAuthorization(transfer, origin, writeToken);
  const signed = { challenge, frameTransactionHash: hash };
  const charge = jest.fn(async () => undefined);
  const check = (data = transfer, site = origin, token = writeToken, proof: unknown = signed, now = Date.now()) =>
    expect(verifyTransferCreationAuthorization(data, site, token, proof, charge, now)).resolves.toBe(false);
  await check({ ...transfer, nevmAddress: pins.relay });
  await check({ ...transfer, amount: "1.1" });
  await check({ ...transfer, status: ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX });
  await check({ ...transfer, utxoAddress: sender });
  await check(transfer, "https://other.invalid");
  await check(transfer, origin, transfer.id);
  await check(transfer, origin, writeToken, { challenge, signedMessage: "0x" });
  await check(transfer, origin, writeToken, { ...signed, signedMessage: "0x" });
  await check(transfer, origin, writeToken, signed, Date.now() + 1800000);
  process.env.ERC20_MANAGER_CONTRACT_ADDRESS = sender;
  await check();
  expect(charge).not.toHaveBeenCalled();
  expect(mockAssert).not.toHaveBeenCalled();
});

it("does not prompt for a downgraded or edited challenge", async () => {
  const wallet = fixture();
  const challenge = issueTransferCreationAuthorization(transfer, origin, writeToken);
  const request = jest.spyOn(global, "fetch");
  for (const body of [{ ...challenge, frame: undefined }, { ...challenge, message: challenge.message + "x" },
    { ...challenge, frame: { ...pins, vault: sender } }]) {
    request.mockResolvedValueOnce(Response.json(body));
    await expect(requestTransferCreationAuthorization({
      transfer, url: "/", writeToken, expectedChainId: "0x39", frame: pins, getWallet: () => wallet,
    })).rejects.toThrow();
  }
  expect(wallet.request).not.toHaveBeenCalled();
});

it("sends native SYS to the exact vault and payment commitment as a separate approval", async () => {
  const wallet = fixture();
  await expect(sendFrame(wallet, pins, sender, { action: "deposit", intent })).resolves.toBe(hash);
  expect(wallet.request.mock.calls.at(-1)![0].params).toEqual([{
    from: sender, chainId: "0x39", genesisHash: pins.genesisHash, action: "deposit", to: pins.vault, value: "0x16345785d8a0000",
    data: new Interface(["function freezeBurnP2MR(uint256,address,uint256,bytes32)"])
      .encodeFunctionData("freezeBurnP2MR", ["100000000000000000", ZeroAddress, 0, "0x" + paymentCommitment]),
  }]);
  for (const changed of [{ nevmAddress: pins.relay }, { frame: undefined }, { paymentCommitment: undefined },
    { returnVault: { address: sender, chainId: 57 } }, { utxoXpub: sender }]) {
    await expect(sendFrame(wallet, pins, sender, { action: "deposit", intent: { ...intent, ...changed } })).rejects.toThrow();
  }
  expect(wallet.request).toHaveBeenCalledTimes(2);
});

it("binds a wallet-funded relay to the approved v141 transaction, amount, recipient and relay", async () => {
  const wallet = fixture();
  const { psbt } = utils.importPsbtFromJson(walletBurn, utils.syscoinNetworks.mainnet);
  const tx = utils.bitcoinjs.Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
  const relay = { ...intent, type: "sys-to-nevm" as const, status: SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS,
    paymentCommitment: undefined, relaySourceHash: tx.getId() };
  const data = new Interface(["function relayTx(uint64,bytes,uint256,uint256[],bytes,bytes,uint256[])"])
    .encodeFunctionData("relayTx", [100, "0x" + tx.toHex(), 1, [1], "0x" + "ab".repeat(80), "0x0100000001" + "00".repeat(32) + "ffffffff", [2]]);
  const expiring = fixture();
  const preflight = async () => { throw new Error("Relay window closed"); };
  await expect(sendFrame(expiring, pins, sender, {
    action: "relay", data, intent: relay, preflight,
  })).rejects.toThrow("Relay window closed");
  expect(expiring.request.mock.calls.map(([request]) => request.method)).not.toContain("pali_sendFrameTransaction");
  const ready = async () => {};
  await expect(sendFrame(wallet, pins, sender, { action: "relay", data, preflight: ready, intent: relay })).resolves.toBe(hash);
  expect(wallet.request.mock.calls.at(-1)![0].params).toEqual([{
    from: sender, chainId: "0x39", genesisHash: pins.genesisHash, action: "relay", to: pins.relay, value: "0x0", data,
  }]);
  for (const change of [{ relaySourceHash: hash.slice(2) }, { amount: "1" }, { nevmAddress: pins.vault }]) {
    await expect(sendFrame(wallet, pins, sender, { action: "relay", data, preflight: ready, intent: { ...relay, ...change } })).rejects.toThrow();
  }
  expect(wallet.request).toHaveBeenCalledTimes(2);
});
