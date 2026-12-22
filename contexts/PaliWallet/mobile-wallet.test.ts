import { expect, jest, test } from "@jest/globals";
import { utils } from "syscoinjs-lib";
import type { UTXOTransaction } from "syscoinjs-lib";
import { assertBlockbookGenesis, assertPaliMobilePolicy, createPaliMobileWallet, mobileNetwork, paliMobileLink, type MobileSession, type MobileWalletClient, type MobileWalletState } from "./mobile-wallet";

const network = mobileNetwork({ chain_id: "0x1644", isTestnet: true })!;
const other = mobileNetwork({ chain_id: "0x39", isTestnet: false })!;
const topic = "a".repeat(64);
const project = "b".repeat(32);
const endpoint = "https://blockbook.example";
const commitment = "42".repeat(32);
const address = utils.paymentAddressFromCommitment(commitment, utils.syscoinNetworks.testnet);
const prePq = { bridgeRequiresP2MR: false, paymentProfile: "unavailable" } as const;
const pq = { bridgeRequiresP2MR: true, paymentProfile: "shrincs-sha256-v1" } as const;
const walletAccount = { address, xpub: address, paymentCommitment: commitment };
const wireUri = `wc:${"c".repeat(64)}@2?relay-protocol=irn&symKey=${"d".repeat(64)}`;
const psbt = { psbt: "synthetic bridge PSBT", assets: [] } as unknown as UTXOTransaction;
const now = 1730000000000;
const methods = ["sys_getNetwork", "wallet_getAccount", "sys_sign", "sys_signAndSend"];
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function fake(options: { session?: MobileSession; account?: unknown; address?: string; chainId?: number; genesisHash?: string; bridgePolicy?: typeof prePq | typeof pq } = {}) {
  const state = jest.fn<(value: MobileWalletState) => void>();
  let report: unknown = options.account ?? { ...walletAccount, paymentSignatureSuite: "shrincs-sha256-v1", supportsPartialPsbt: true };
  let deferredSign: Promise<unknown> | undefined;
  let resolveApproval!: (value: MobileSession) => void;
  const approval = new Promise<MobileSession>(resolve => { resolveApproval = resolve; });
  const session: MobileSession = {
    topic, expiry: now / 1000 + 601,
    namespaces: { bip122: {
      chains: [network.chain], accounts: [`${network.chain}:${options.address ?? address}`],
      methods, events: ["accountsChanged", "chainChanged"],
    } },
  };
  const handlers = new Map<string, (data: unknown) => void>();
  const calls: Parameters<MobileWalletClient["request"]>[0][] = [];
  const client: MobileWalletClient = {
    connect: jest.fn(async () => ({ uri: wireUri, approval: () => approval })),
    request: jest.fn<MobileWalletClient["request"]>(async args => {
      calls.push(args);
      if (args.request.method === "sys_getNetwork") {
        return { chainId: options.chainId ?? network.chainId, genesisHash: options.genesisHash ?? (options.bridgePolicy ? undefined : network.genesis) };
      }
      if (args.request.method === "wallet_getAccount") return report;
      return deferredSign ?? (args.request.method === "sys_sign" ? { psbt: "synthetic signed" } : { txid: "a".repeat(64) });
    }),
    disconnect: jest.fn(async () => undefined),
    on: (event, handler) => { handlers.set(event, handler); },
    off: (event) => { handlers.delete(event); },
  };
  const verify = jest.fn(async () => undefined);
  const policy = jest.fn(async () => options.bridgePolicy ?? pq);
  const wallet = createPaliMobileWallet(state, async () => client, verify, () => now, policy);
  const approve = () => resolveApproval(options.session ?? session);
  return { state, client, calls, handlers, verify, policy, wallet, approve, session,
    setAccount: (account: unknown) => { report = account; },
    defer: (value: Promise<unknown>) => { deferredSign = value; },
    async connect() {
      const pairing = wallet.connect(project, network, endpoint);
      await flush(); approve(); await pairing;
      return state.mock.calls.at(-1)?.[0].account;
    },
  };
}

test("Pali mobile sends exact typed bridge PSBTs on the approved Syscoin account only", async () => {
  const f = fake();
  const account = await f.connect();
  expect(f.verify).toHaveBeenCalledWith(endpoint, network.genesis, expect.any(AbortSignal));
  expect(f.client.connect).toHaveBeenCalledWith({ requiredNamespaces: { bip122: {
    chains: [network.chain], methods, events: ["accountsChanged", "chainChanged"],
  } } });
  expect(f.state).toHaveBeenCalledWith({ connecting: true, pairing: wireUri });
  expect(paliMobileLink(wireUri)).toBe(`pali://wc?uri=${encodeURIComponent(wireUri)}`);
  expect(() => paliMobileLink("javascript:alert(1)")).toThrow();
  expect(account).toEqual({ ...walletAccount, paymentSignatureSuite: "shrincs-sha256-v1", partial: true });
  await expect(f.wallet.sign(network, account, "sys_sign", psbt, address)).resolves.toEqual({ psbt: "synthetic signed" });
  await expect(f.wallet.sign(network, account, "sys_signAndSend", psbt, address)).resolves.toEqual({ txid: "a".repeat(64) });
  expect(f.calls.slice(-3)).toEqual([
    { topic, chainId: network.chain, request: { method: "sys_getNetwork", params: [] } },
    { topic, chainId: network.chain, request: { method: "wallet_getAccount", params: [] } },
    { topic, chainId: network.chain, request: { method: "sys_signAndSend", params: [psbt] } },
  ]);
  f.wallet.disconnect();
});

test("a wrong chain, funding account or fresh remote account cannot dispatch a bridge signature", async () => {
  const f = fake();
  const account = await f.connect();
  await expect(f.wallet.sign(other, account, "sys_sign", psbt, address)).rejects.toThrow();
  await expect(f.wallet.sign(network, account, "sys_sign", psbt, "other")).rejects.toThrow();
  f.setAccount({ ...walletAccount, xpub: "wrong" });
  await expect(f.wallet.sign(network, account, "sys_sign", psbt, address)).rejects.toThrow();
  expect(f.calls.map(call => call.request.method)).not.toContain("sys_sign");
  expect(f.client.disconnect).toHaveBeenCalled();
});

test("session renegotiation rejects an in-flight response and never dispatches again to a retired topic", async () => {
  const f = fake();
  const account = await f.connect();
  let finish!: (value: unknown) => void;
  f.defer(new Promise(resolve => { finish = resolve; }));
  const signing = f.wallet.sign(network, account, "sys_signAndSend", psbt, address);
  const result = expect(signing).rejects.toThrow(/connection changed/);
  await flush();
  f.handlers.get("session_update")?.({ topic });
  finish({ txid: "b".repeat(64) });
  await result;
  await expect(f.wallet.sign(network, account, "sys_signAndSend", psbt, address)).rejects.toThrow();
  expect(f.calls.filter(call => call.request.method === "sys_signAndSend")).toHaveLength(1);
  expect(f.state.mock.calls.at(-1)?.[0]).not.toHaveProperty("account");
});

test.each(["wrong-method", "wrong-chain", "extra-account", "genesis", "canceled"])("%s never exposes a mobile account", async (fault) => {
  const f = fake(fault === "genesis" ? { genesisHash: network.genesis.slice(0, 32) + "ff".repeat(16) } : {});
  if (fault === "wrong-method") f.session.namespaces.bip122.methods = ["wallet_getAccount"];
  if (fault === "wrong-chain") f.session.namespaces.bip122.chains = [other.chain];
  if (fault === "extra-account") f.session.namespaces.bip122.accounts.push(f.session.namespaces.bip122.accounts[0]);
  const pairing = f.wallet.connect(project, network, endpoint);
  await flush();
  if (fault === "canceled") f.wallet.disconnect();
  f.approve();
  await pairing;
  expect(f.state.mock.calls.at(-1)?.[0]).not.toHaveProperty("account");
  expect(f.client.disconnect).toHaveBeenCalled();
  expect(f.calls.every(call => !call.request.method.startsWith("sys_sign"))).toBe(true);
  f.wallet.disconnect();
});

test("ignores a different topic and retires the current session on an account event", async () => {
  const f = fake();
  await f.connect();
  const event = { params: { chainId: network.chain, event: { name: "accountsChanged", data: [] } } };
  f.handlers.get("session_event")?.({ ...event, topic: "f".repeat(64) });
  expect(f.state.mock.calls.at(-1)?.[0]).toHaveProperty("account");
  f.handlers.get("session_event")?.({ ...event, topic });
  expect(f.state.mock.calls.at(-1)?.[0]).not.toHaveProperty("account");
});

test("verifies full Blockbook genesis, not just the prefix", async () => {
  const response = jest.spyOn(global, "fetch").mockResolvedValueOnce({
    ok: true, json: async () => ({ blockHash: network.genesis.slice(0, 32) + "ff".repeat(16) }),
  } as Response);
  try {
    const signal = new AbortController().signal;
    await expect(assertBlockbookGenesis(endpoint, network.genesis, signal)).rejects.toThrow(/does not match/);
    expect(response).toHaveBeenCalledWith(endpoint + "/api/v2/block-index/0", {
      redirect: "error", credentials: "omit", cache: "no-store", signal,
    });
    expect(mobileNetwork({ chain_id: "1", isTestnet: false })).toBeUndefined();
    expect(mobileNetwork({ chain_id: "57", isTestnet: true })).toBeUndefined();
  } finally {
    response.mockRestore();
  }
});

test("unavailable next-block eligibility stops any mobile signing request", async () => {
  const f = fake();
  const account = await f.connect();
  f.policy.mockRejectedValueOnce(new Error("SYS policy unavailable"));
  await expect(f.wallet.sign(network, account, "sys_signAndSend", psbt, address)).rejects.toThrow("SYS policy unavailable");
  expect(f.calls.every(call => !call.request.method.startsWith("sys_sign"))).toBe(true);
  f.wallet.disconnect();
});

test("native HD wallet_getAccount supplies public xpub without balance or hardware flags", async () => {
  const coin = utils.syscoinNetworks.testnet;
  const key = utils.bitcoinjs.bip32.fromSeed(Buffer.alloc(32, 7), coin);
  const xpub = key.neutered().toBase58();
  const child = key.derive(0).derive(0);
  const anchor = utils.bitcoinjs.payments.p2wpkh({ pubkey: Buffer.from(child.publicKey), network: coin }).address!;
  const f = fake({ bridgePolicy: prePq, address: anchor, account: { id: 0, label: "Syscoin HD", address: anchor, xpub } });
  const account = await f.connect();
  expect(account).toEqual({ address: anchor, xpub, partial: false });
  await expect(f.wallet.sign(network, account, "sys_sign", psbt, xpub)).resolves.toEqual({ psbt: "synthetic signed" });
  await expect(f.wallet.sign(network, account, "sys_signAndSend", psbt, xpub)).resolves.toEqual({ txid: "a".repeat(64) });
  f.wallet.disconnect();
});

test("native redaction of an internal account identifier does not make the address a funding identity", async () => {
  const f = fake({ account: { id: 0, label: "Redacted account", address, isImported: true } });
  expect(await f.connect()).toBeUndefined();
  expect(f.client.disconnect).toHaveBeenCalled();
});


const mnemonicAccount = { address, paymentFundingAddress: address, paymentSignatureSuite: "shrincs-sha256-v1" };

test("explicit HD funding is address-only and wallet-funded through each live check", async () => {
  const f = fake({ genesisHash: network.genesis, bridgePolicy: pq, account: mnemonicAccount });
  const account = await f.connect();
  expect(account).toEqual({ address, paymentFundingAddress: address, xpub: address, partial: false });
  await f.wallet.assertTransferAccount(network, account, address, address);
  await expect(f.wallet.sign(network, account, "sys_sign", psbt, address)).resolves.toEqual({ psbt: "synthetic signed" });
  f.setAccount({ address, xpub: address, paymentSignatureSuite: mnemonicAccount.paymentSignatureSuite });
  await expect(f.wallet.sign(network, account, "sys_signAndSend", psbt, address)).rejects.toThrow();
  expect(f.calls.filter(call => call.request.method.startsWith("sys_sign"))).toHaveLength(1);
  expect(f.client.disconnect).toHaveBeenCalled();
});

test("an HD receive commitment must match the funding address and cannot enable partial signing", async () => {
  const f = fake({ genesisHash: network.genesis, bridgePolicy: pq, account: { ...mnemonicAccount, paymentCommitment: commitment } });
  const account = await f.connect();
  expect(account).toEqual({ address, paymentFundingAddress: address, xpub: address, paymentCommitment: commitment, paymentSignatureSuite: "shrincs-sha256-v1", partial: false });
  f.setAccount({ ...mnemonicAccount, paymentCommitment: "16".repeat(32) });
  await expect(f.wallet.sign(network, account, "sys_sign", psbt, address)).rejects.toThrow();
  expect(f.calls.some(call => call.request.method === "sys_sign")).toBe(false);
});

test.each([
  { paymentFundingAddress: "other" }, { xpub: address }, { paymentCommitment: "16".repeat(32) },
  { paymentSignatureSuite: undefined }, { paymentSignatureSuite: "legacy-shake" }, { supportsPartialPsbt: true },
  { isTrezorWallet: true }, { isLedgerWallet: true },
])("HD funding rejects ambiguous capabilities %j", async (override) => {
  const f = fake({ genesisHash: network.genesis, bridgePolicy: pq, account: { ...mnemonicAccount, ...override } });
  expect(await f.connect()).toBeUndefined();
  expect(f.client.disconnect).toHaveBeenCalled();
});

test("HD funding requires the public policy and full genesis", async () => {
  for (const f of [fake({ bridgePolicy: pq, account: mnemonicAccount }),
    fake({ genesisHash: network.genesis, bridgePolicy: prePq, account: mnemonicAccount })]) {
    expect(await f.connect()).toBeUndefined();
    expect(f.client.disconnect).toHaveBeenCalled();
  }
});

test("the mandatory PQ policy only dispatches for a fixed SHA-256 wallet with full genesis", async () => {
  const f = fake({ genesisHash: network.genesis, bridgePolicy: pq,
    account: { ...walletAccount, paymentSignatureSuite: "shrincs-sha256-v1" } });
  const account = await f.connect();
  expect(account).toEqual({ ...walletAccount, paymentSignatureSuite: "shrincs-sha256-v1", partial: false });
  await expect(f.wallet.assertTransferAccount(network, account, address, address)).resolves.toBeUndefined();
  await expect(f.wallet.assertTransferAccount(network, account, address, "wrong")).rejects.toThrow();
  // Signing a wallet-funded recovery without broadcasting remains available.
  await expect(f.wallet.sign(network, account, "sys_sign", psbt, address)).resolves.toEqual({ psbt: "synthetic signed" });
  await expect(f.wallet.sign(network, account, "sys_signAndSend", psbt, address)).resolves.toEqual({ txid: "a".repeat(64) });
  expect(f.calls.filter(call => call.request.method.startsWith("sys_sign")).map(call => call.request.method)).toEqual(["sys_sign", "sys_signAndSend"]);
  f.wallet.disconnect();
});

test.each(["missing full genesis", "missing suite", "wrong suite", "redacted identity"])(
  "mandatory PQ stays unavailable with %s", async (fault) => {
    const f = fake({ genesisHash: fault === "missing full genesis" ? undefined : network.genesis,
      bridgePolicy: pq, account: {
        ...walletAccount, xpub: fault === "redacted identity" ? undefined : address,
        paymentSignatureSuite: fault === "missing suite" ? undefined :
          fault === "wrong suite" ? "legacy-shake" : "shrincs-sha256-v1",
      },
    });
    expect(await f.connect()).toBeUndefined();
    expect(f.client.disconnect).toHaveBeenCalled();
    expect(f.calls.every(call => !call.request.method.startsWith("sys_sign"))).toBe(true);
  },
);

test("profile transitions retire the bound session before transfer creation or signing", async () => {
  const f = fake();
  const account = await f.connect();
  f.policy.mockResolvedValueOnce(prePq);
  await expect(f.wallet.assertTransferAccount(network, account, address, address)).rejects.toThrow(/policy/);
  await expect(f.wallet.sign(network, account, "sys_signAndSend", psbt, address)).rejects.toThrow();
  expect(f.calls.every(call => !call.request.method.startsWith("sys_sign"))).toBe(true);
  expect(f.client.disconnect).toHaveBeenCalled();
});

test("the client rejects a server's mandatory policy without exact genesis and typed SHA", async () => {
  const read = jest.spyOn(global, "fetch");
  try {
    read.mockResolvedValueOnce(Response.json({ chainId: network.chainId, allowed: true, ...pq }));
    await expect(assertPaliMobilePolicy(network)).rejects.toThrow(/policy/);
    read.mockResolvedValueOnce(Response.json({
      chainId: network.chainId, allowed: true, genesisHash: network.genesis, ...pq, paymentProfile: "legacy-shake",
    }));
    await expect(assertPaliMobilePolicy(network)).rejects.toThrow(/policy/);
    read.mockResolvedValueOnce(Response.json({ chainId: network.chainId, genesisHash: network.genesis, allowed: true, ...pq }));
    await expect(assertPaliMobilePolicy(network)).resolves.toEqual(pq);
  } finally { read.mockRestore(); }
});


test("SHA sponsor eligibility requires explicit capability and a validated commitment", async () => {
  const f = fake({ genesisHash: network.genesis, bridgePolicy: pq,
    account: { ...walletAccount, paymentSignatureSuite: "shrincs-sha256-v1", supportsPartialPsbt: true } });
  expect(await f.connect()).toEqual({ ...walletAccount, paymentSignatureSuite: "shrincs-sha256-v1", partial: true });
  f.wallet.disconnect();
});

test("Pali's testnet SHA-256 payment opening signs without exposing the HD window", async () => {
  // Pin the Pali shrincsReleasePaymentOpening vector independently of the Bridge SDK.
  const address = "tsys1z2j38scxjzknrqlt70xv0g5wcht48syjs69j36mglsykraw6uc4jql5wf5x";
  const paymentCommitment = "9bc321a3aa32914c4145facf0fc9366b58b951f912b2cfc15336df809e955067";
  const account = { address, paymentFundingAddress: address, paymentCommitment, paymentSignatureSuite: "shrincs-sha256-v1" };
  const f = fake({ address, account, genesisHash: network.genesis, bridgePolicy: pq });
  const selected = await f.connect();
  expect(selected).toEqual({ address, xpub: address, paymentFundingAddress: address, paymentCommitment, paymentSignatureSuite: "shrincs-sha256-v1", partial: false });
  await f.wallet.assertTransferAccount(network, selected, address, address);
  await expect(f.wallet.sign(network, selected, "sys_sign", psbt, address)).resolves.toEqual({ psbt: "synthetic signed" });
  f.setAccount({ ...account, paymentCommitment: undefined });
  await expect(f.wallet.sign(network, selected, "sys_sign", psbt, address)).rejects.toThrow();
  expect(f.calls.filter(call => call.request.method === "sys_sign")).toHaveLength(1);
});
