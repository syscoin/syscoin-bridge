import { expect, jest, test } from "@jest/globals";
import { ETH_TO_SYS_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { utils } from "syscoinjs-lib";
import { frameCreationMessage } from "utils/frame-transfer";
import { createPaliFrameMobile, type FrameMobileState } from "./mobile-frame";
import type { MobileSession, MobileWalletClient } from "./mobile-wallet";
import { sendFrame } from "components/Bridge/frame-wallet";

const topic = "ab".repeat(32);
const project = "bc".repeat(16);
const pins = { chainId: 57, genesisHash: "0x" + "11".repeat(32),
  vault: "0x" + "22".repeat(20), relay: "0x" + "33".repeat(20) };
const other = "0x" + "44".repeat(20);
const sender = "0x" + "55".repeat(20);
const txid = "0x" + "66".repeat(32);
const signature = "0x" + "77".repeat(5857);
const chainId = "eip155:57";
const namespace = { accounts: [chainId + ":" + sender], chains: [chainId],
  methods: ["eth_signTypedData_v4", "eth_sendTransaction"], events: ["accountsChanged", "chainChanged"] };
const now = 1730000000000;
const paymentCommitment = "42".repeat(32);
const utxoAddress = utils.paymentAddressFromCommitment(paymentCommitment, utils.syscoinNetworks.mainnet);
const intent = {
  id: "e8d6267c-f818-41b3-9ee0-09b71179c438", type: "nevm-to-sys" as const, version: "v2" as const,
  status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS, createdAt: now, agreedToTerms: true, logs: [],
  amount: "0.1", paymentCommitment, utxoAddress, utxoXpub: utxoAddress, nevmAddress: sender,
  frame: pins, returnVault: { address: pins.vault, chainId: pins.chainId },
};
const message = frameCreationMessage(intent, pins, "https://bridge.example", "test", "80".repeat(32), now + 300_000);
const approval = { method: "eth_signTypedData_v4", params: [sender, message] };
const transaction = { method: "eth_sendTransaction", params: [{ from: sender, to: pins.vault, chainId: "0x39" }] };

function fixture(changes: Partial<MobileSession> = {}) {
  const handlers = new Map<string, (data: unknown) => void>();
  let state: FrameMobileState = {};
  const session = { topic, expiry: now / 1000 + 600, namespaces: { eip155: namespace }, ...changes };
  const request = jest.fn<MobileWalletClient["request"]>(async ({ request }) =>
    request.method === "eth_signTypedData_v4" ? signature : txid);
  const client: MobileWalletClient = {
    async connect({ requiredNamespaces }) {
      expect(requiredNamespaces).toEqual({ eip155: { chains: [chainId], methods: namespace.methods, events: namespace.events } });
      return { uri: "wc:" + topic + "@2?relay-protocol=irn", approval: async () => session };
    },
    request, disconnect: jest.fn(async () => undefined),
    on: (ev, fn) => handlers.set(ev, fn), off: ev => { handlers.delete(ev); },
  };
  const mobile = createPaliFrameMobile(next => { state = next; }, async () => client, () => now);
  return { mobile, client, request, state: () => state, retire: () => handlers.get("session_update")?.({ topic }) };
}

test("uses the EIP155 grant for reads and forwards only the typed approval and deposit", async () => {
  const f = fixture();
  try {
    await f.mobile.connect(project, pins);
    const selected = f.state().connected!;
    expect(selected.sender).toBe(sender);
    const { wallet } = selected;
    await expect(wallet.request({ method: "eth_accounts" })).resolves.toEqual([sender]);
    await expect(wallet.request({ method: "eth_chainId" })).resolves.toBe("0x39");
    expect(f.request).not.toHaveBeenCalled();
    await expect(wallet.request(approval)).resolves.toBe(signature);
    await expect(sendFrame(wallet, pins, sender, { action: "deposit", intent })).resolves.toBe(txid);
    expect(f.request.mock.calls.map(args => args[0])).toEqual([
      { topic, chainId, expiry: 300, request: approval },
      { topic, chainId, expiry: 300, request: { method: "eth_sendTransaction",
        params: [{ from: sender, chainId: "0x39", to: pins.vault, value: "0x16345785d8a0000",
          data: expect.stringMatching(new RegExp(paymentCommitment + "$")) }] } },
    ]);
  } finally { f.mobile.disconnect(); }
});

test("keeps requests within the granted method, account and chain", async () => {
  const f = fixture();
  try {
    await f.mobile.connect(project, pins);
    const { wallet } = f.state().connected!;
    for (const invalid of [
      { method: "personal_sign", params: [] },
      { method: "sys_sign", params: [] },
      { ...approval, params: [other, message] },
      { ...approval, params: [sender, message, message] },
      { ...transaction, params: [{ from: other, chainId: "0x39" }] },
      { ...transaction, params: [{ from: sender, chainId: "0x1644" }] },
    ]) await expect(wallet.request(invalid)).rejects.toThrow();
    expect(f.request).not.toHaveBeenCalled();
  } finally { f.mobile.disconnect(); }
});

test.each<Partial<MobileSession>>([
  { expiry: now / 1000 }, { namespaces: { bip122: namespace } },
  { namespaces: { eip155: { ...namespace, methods: [...namespace.methods, "personal_sign"] } } },
  { namespaces: { eip155: { ...namespace, methods: ["eth_sendTransaction"] } } },
  { namespaces: { eip155: { ...namespace, accounts: ["eip155:5700:" + sender] } } },
  { namespaces: { eip155: { ...namespace, accounts: [...namespace.accounts, chainId + ":" + other] } } },
])("refuses a mismatched, expired or overbroad mobile grant %#", async changes => {
  const f = fixture(changes);
  await f.mobile.connect(project, pins);
  expect(f.state().connected).toBeUndefined();
  expect(f.request).not.toHaveBeenCalled();
  expect(f.client.disconnect).toHaveBeenCalled();
});

test.each([approval, transaction])("rejects late $method responses after grant replacement", async request => {
  const f = fixture();
  await f.mobile.connect(project, pins);
  let finish!: (value: string) => void;
  f.request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const wallet = f.state().connected!.wallet;
  const pending = wallet.request(request);
  expect(f.request).toHaveBeenCalledTimes(1);
  f.retire();
  finish(request === approval ? signature : txid);
  await expect(pending).rejects.toThrow("session changed");
  await expect(wallet.request(request)).rejects.toThrow("session changed");
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.state().connected).toBeUndefined();
});
