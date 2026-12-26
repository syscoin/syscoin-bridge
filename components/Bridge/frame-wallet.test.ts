import * as frameSDK from "utils/frame-sdk";
import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import { Interface, sha256, toUtf8Bytes, TypedDataEncoder, ZeroAddress, ZeroHash } from "ethers";
import { utils } from "syscoinjs-lib";
import { ETH_TO_SYS_TRANSFER_STATUS, SYS_TO_ETH_TRANSFER_STATUS, type ITransfer } from "@contexts/Transfer/types";
import { issueTransferCreationAuthorization, verifyTransferCreationAuthorization } from "utils/api/transfer-creation-authorization";
import walletBurn from "api/services/__tests__/fixtures/pali-p2mr-wallet-burn.json";
import { connectFrame, sendFrame, type FrameWallet } from "./frame-wallet";
import { requestTransferCreationAuthorization } from "./transfer-creation-authorization";

const mockVerify = jest.fn<any>();
jest.mock("api/services/frame-authorization", () => ({ verifyFrameAuthorization: mockVerify }));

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
const signature = "0x" + "12".repeat(80) + "ff" + "34".repeat(5776);
const fixture = (accounts: unknown = [sender], chainId = "0x39", signed: unknown = signature) => ({
  request: jest.fn<FrameWallet["request"]>(async ({ method }) => {
    switch (method) {
      case "eth_requestAccounts": return [sender];
      case "eth_chainId": return chainId;
      case "eth_accounts": return accounts;
      case "eth_signTypedData_v4": return signed;
      case "eth_sendTransaction": return hash;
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
  mockVerify.mockReset().mockResolvedValue(true);
  jest.spyOn(frameSDK, "hasFrameProofSupport").mockReturnValue(true);
});
afterEach(() => {
  process.env = { ...env };
  if (win) Object.defineProperty(global, "window", win);
  else Reflect.deleteProperty(global, "window");
  jest.restoreAllMocks();
});

const approve = (wallet: FrameWallet, data = transfer) => requestTransferCreationAuthorization({
  transfer: data, url: "/api/transfer/" + data.id, writeToken, frame: pins, expectedChainId: "57", getWallet: () => wallet,
});

it("signs the exact five-minute BridgeTransfer with the connected account and submits no transaction", async () => {
  const wallet = fixture();
  await expect(connectFrame(wallet, pins)).resolves.toBe(sender);
  const now = Date.now();
  const challenge = issueTransferCreationAuthorization(transfer, origin, writeToken, now);
  jest.spyOn(global, "fetch").mockResolvedValue(Response.json(challenge));
  const signed = await approve(wallet);
  expect(signed).toEqual({ challenge: challenge.challenge, signedMessage: signature });
  const checkAccount = ["eth_chainId", "eth_accounts", "eth_chainId"];
  expect(wallet.request.mock.calls.map(([arg]) => arg.method)).toEqual([
    "eth_requestAccounts", ...checkAccount, ...checkAccount, "eth_signTypedData_v4", ...checkAccount,
  ]);
  expect(wallet.request.mock.calls.find(([arg]) => arg.method === "eth_signTypedData_v4")![0].params).toEqual([sender, challenge.message]);
  expect(challenge.message).not.toContain(writeToken);
  const { domain, types, primaryType, message } = JSON.parse(challenge.message);
  expect(domain).toEqual({ name: "Syscoin Bridge", version: "1", chainId: 57 });
  expect(primaryType).toBe("BridgeTransfer");
  expect(message).toEqual({
    origin, genesisHash: pins.genesisHash, vault: pins.vault, relay: pins.relay, transferId: transfer.id,
    direction: transfer.type, sender, utxoAddress, paymentCommitment: "0x" + paymentCommitment,
    amountBaseUnits: "10000000", sourceAsset: "SYS", initialStep: transfer.status,
    credentialCommitment: sha256(toUtf8Bytes(writeToken)), nonce: "0x" + challenge.challenge.split(".")[0],
    expiresAtMs: String(now + 300000),
  });
  const charge = jest.fn(async () => undefined);
  await expect(verifyTransferCreationAuthorization(transfer, origin, writeToken, signed, charge)).resolves.toBe(true);
  expect(mockVerify).toHaveBeenCalledWith({ sender, signature, chainId: 57, genesisHash: pins.genesisHash,
    digest: TypedDataEncoder.hash(domain, { BridgeTransfer: types.BridgeTransfer }, message) });
  expect(charge).toHaveBeenCalledTimes(1);
});

it.each([false, true])("binds outbound asset and initial step when using SYSX=%s", async useSysx => {
  const data: ITransfer = { ...transfer, type: "sys-to-nevm", paymentCommitment: undefined, useSysx,
    status: useSysx ? SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX : SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS };
  const challenge = issueTransferCreationAuthorization(data, origin, writeToken);
  jest.spyOn(global, "fetch").mockResolvedValue(Response.json(challenge));
  const signed = await approve(fixture(), data);
  expect(JSON.parse(challenge.message).message).toMatchObject({
    direction: data.type, sourceAsset: useSysx ? "SYSX" : "SYS", paymentCommitment: ZeroHash, initialStep: data.status,
  });
  const charge = jest.fn(async () => undefined);
  await expect(verifyTransferCreationAuthorization({ ...data, useSysx: !useSysx }, origin, writeToken, signed, charge))
    .resolves.toBe(false);
  expect(charge).not.toHaveBeenCalled();
  await expect(verifyTransferCreationAuthorization(data, origin, writeToken, signed, charge)).resolves.toBe(true);
});

it.each([null, [], [ZeroAddress], [pins.relay], [123]].map(accounts => ({ accounts })))(
  "refuses an unavailable or changed account $accounts", async ({ accounts }) => {
    const wallet = fixture(accounts);
    await expect(connectFrame(wallet, pins)).rejects.toThrow();
    await expect(sendFrame(wallet, pins, sender, { action: "deposit", intent })).rejects.toThrow();
    expect(wallet.request.mock.calls.map(([arg]) => arg.method)).not.toContain("eth_sendTransaction");
  });

it("refuses a different network on connect or while reading the account", async () => {
  await expect(connectFrame(fixture([sender], "0x1644"), pins)).rejects.toThrow(/network/);
  const wallet = fixture();
  wallet.request.mockResolvedValueOnce("0x39").mockResolvedValueOnce([sender]).mockResolvedValueOnce("0x1644");
  await expect(sendFrame(wallet, pins, sender, { action: "deposit", intent })).rejects.toThrow(/network/);
  expect(wallet.request).toHaveBeenCalledTimes(3);
});

it("rejects a changed signer, cancellation and ordinary signatures without falling back to payment", async () => {
  jest.spyOn(global, "fetch").mockImplementation(async () =>
    Response.json(issueTransferCreationAuthorization(transfer, origin, writeToken)));
  const changed = fixture([pins.relay]);
  await expect(approve(changed)).rejects.toThrow(/account/);
  expect(changed.request.mock.calls.map(([arg]) => arg.method)).not.toContain("eth_signTypedData_v4");
  changed.request.mockResolvedValueOnce("0x39").mockResolvedValueOnce([sender]).mockResolvedValueOnce("0x39");
  await expect(approve(changed)).rejects.toThrow(/account/);
  expect(changed.request.mock.calls.map(([arg]) => arg.method)).toContain("eth_signTypedData_v4");
  const cancelled = fixture();
  cancelled.request.mockResolvedValueOnce("0x39").mockResolvedValueOnce([sender]).mockResolvedValueOnce("0x39")
    .mockRejectedValueOnce({ code: 4001 });
  await expect(approve(cancelled)).rejects.toThrow(/cancelled/);
  const ordinary = fixture([sender], "0x39", "0x" + "11".repeat(65));
  await expect(approve(ordinary)).rejects.toThrow(/Frame account/);
  for (const wallet of [changed, cancelled, ordinary]) {
    expect(wallet.request.mock.calls.map(([arg]) => arg.method)).not.toContain("eth_sendTransaction");
  }
});

it("rejects another credential, account, amount, origin, role, deployment, legacy signature, or expired proof before RPC", async () => {
  const { challenge } = issueTransferCreationAuthorization(transfer, origin, writeToken);
  const signed = { challenge, signedMessage: signature };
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
  await check(transfer, origin, writeToken, { challenge, frameTransactionHash: hash });
  await check(transfer, origin, writeToken, { ...signed, frameTransactionHash: hash });
  await check(transfer, origin, writeToken, { ...signed, challenge: challenge.slice(0, -64) + "00".repeat(32) });
  await check(transfer, origin, writeToken, signed, Number(challenge.split(".")[1]));
  process.env.ERC20_MANAGER_CONTRACT_ADDRESS = sender;
  await check();
  expect(charge).not.toHaveBeenCalled();
  expect(mockVerify).not.toHaveBeenCalled();
});

it("requires a valid result while the challenge is still live", async () => {
  const { challenge } = issueTransferCreationAuthorization(transfer, origin, writeToken);
  const check = () => verifyTransferCreationAuthorization(transfer, origin, writeToken,
    { challenge, signedMessage: signature }, async () => {});
  mockVerify.mockResolvedValueOnce(false);
  await expect(check()).resolves.toBe(false);
  mockVerify.mockImplementationOnce(async () => {
    jest.spyOn(Date, "now").mockReturnValue(Number(challenge.split(".")[1]));
    return true;
  });
  await expect(check()).resolves.toBe(false);
  expect(mockVerify).toHaveBeenCalledTimes(2);
});

it("uses the same 18-digit base unit limit as the Frame wallet", () => {
  const issue = (amount: string) => issueTransferCreationAuthorization({ ...transfer, amount }, origin, writeToken);
  expect(JSON.parse(issue("9999999999.99999999").message).message.amountBaseUnits).toBe("999999999999999999");
  expect(() => issue("10000000000")).toThrow(/limit/);
});

it("does not prompt for a downgraded, edited or out-of-window challenge", async () => {
  const wallet = fixture();
  const challenge = issueTransferCreationAuthorization(transfer, origin, writeToken);
  const request = jest.spyOn(global, "fetch");
  for (const body of [{ ...challenge, frame: undefined }, { ...challenge, message: challenge.message + "x" },
    issueTransferCreationAuthorization(transfer, origin, writeToken, Date.now() - 300001),
    issueTransferCreationAuthorization(transfer, origin, writeToken, Date.now() + 60000),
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
    from: sender, chainId: "0x39", to: pins.vault, value: "0x16345785d8a0000",
    data: new Interface(["function freezeBurnP2MR(uint256,address,uint256,bytes32)"])
      .encodeFunctionData("freezeBurnP2MR", ["100000000000000000", ZeroAddress, 0, "0x" + paymentCommitment]),
  }]);
  for (const changed of [{ nevmAddress: pins.relay }, { frame: undefined }, { paymentCommitment: undefined },
    { returnVault: { address: sender, chainId: 57 } }, { utxoXpub: sender }]) {
    await expect(sendFrame(wallet, pins, sender, { action: "deposit", intent: { ...intent, ...changed } })).rejects.toThrow();
  }
  expect(wallet.request.mock.calls.map(([arg]) => arg.method)).toEqual([
    "eth_chainId", "eth_accounts", "eth_chainId", "eth_sendTransaction",
  ]);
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
  expect(expiring.request.mock.calls.map(([request]) => request.method)).not.toContain("eth_sendTransaction");
  const ready = async () => {};
  await expect(sendFrame(wallet, pins, sender, { action: "relay", data, preflight: ready, intent: relay })).resolves.toBe(hash);
  expect(wallet.request.mock.calls.at(-1)![0].params).toEqual([{
    from: sender, chainId: "0x39", to: pins.relay, value: "0x0", data,
  }]);
  for (const change of [{ relaySourceHash: hash.slice(2) }, { amount: "1" }, { nevmAddress: pins.vault }]) {
    await expect(sendFrame(wallet, pins, sender, { action: "relay", data, preflight: ready, intent: { ...relay, ...change } })).rejects.toThrow();
  }
  expect(wallet.request.mock.calls.map(([arg]) => arg.method)).toEqual([
    "eth_chainId", "eth_accounts", "eth_chainId", "eth_sendTransaction",
  ]);
});
