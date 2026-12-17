import { expect, jest, test } from "@jest/globals";
import { createPaliFrameMobile, type FrameMobileState } from "./mobile-frame";
import type { MobileSession, MobileWalletClient } from "./mobile-wallet";
import { sendFrame } from "components/Bridge/frame-wallet";

const topic = "ab".repeat(32);
const project = "bc".repeat(16);
const pins = { chainId: 57, genesisHash: "0x" + "11".repeat(32),
  vault: "0x" + "22".repeat(20), relay: "0x" + "33".repeat(20) };
const grant = "0x" + "44".repeat(20);
const sender = "0x" + "55".repeat(20);
const txid = "0x" + "66".repeat(32);
const chainId = "eip155:57";
const namespace = { accounts: [chainId + ":" + grant], chains: [chainId],
  methods: ["pali_getFrameAccount", "pali_sendFrameTransaction"], events: ["accountsChanged", "chainChanged"] };
const now = 1730000000000;
function fixture(changes: Partial<MobileSession> = {}, response: unknown = { ...pins, sender, chainId: "0x39" }) {
  const handlers = new Map<string, (data: unknown) => void>();
  let state: FrameMobileState = {};
  const session = { topic, expiry: now / 1000 + 600, namespaces: { eip155: namespace }, ...changes };
  let deferred: Promise<string> | undefined;
  const request = jest.fn<MobileWalletClient["request"]>(async ({ request }) =>
    request.method === "pali_getFrameAccount" ? response : deferred ?? txid);
  const client: MobileWalletClient = {
    async connect({ requiredNamespaces }) {
      expect(requiredNamespaces).toEqual({ eip155: { chains: [chainId], methods: namespace.methods, events: namespace.events } });
      return { uri: "wc:" + topic + "@2?relay-protocol=irn", approval: async () => session };
    },
    request, disconnect: jest.fn(async () => undefined),
    on: (ev, fn) => handlers.set(ev, fn), off: ev => { handlers.delete(ev); },
  };
  const mobile = createPaliFrameMobile(next => { state = next; }, async () => client, () => now);
  return { mobile, client, request, state: () => state, retire: () => handlers.get("session_update")?.({ topic }),
    delay: (pending: Promise<string>) => { deferred = pending; } };
}
test("pairs an independent EIP155 topic and sends only reviewed NEVM Frame requests", async () => {
  const f = fixture();
  try {
    await f.mobile.connect(project, pins);
    const selected = f.state().connected!;
    expect(selected.sender).toBe(sender);
    expect(selected.sender).not.toBe(grant);
    const { wallet } = selected;
    await expect(wallet.request({ method: "personal_sign", params: [] })).rejects.toThrow();
    await expect(sendFrame(wallet, pins, grant, { action: "authorize", message: "example" })).rejects.toThrow();
    await expect(sendFrame(wallet, pins, sender, { action: "authorize", message: "example" })).resolves.toBe(txid);
    expect(f.request.mock.calls.map(args => args[0])).toEqual([
      { topic, chainId, expiry: 300, request: { method: "pali_getFrameAccount", params: [] } },
      { topic, chainId, expiry: 300, request: { method: "pali_sendFrameTransaction",
        params: [expect.objectContaining({ from: sender, chainId: "0x39", action: "authorize" })] } },
    ]);
  } finally { f.mobile.disconnect(); }
});
test.each<Partial<MobileSession>>([
  { expiry: now / 1000 }, { namespaces: { bip122: namespace } },
  { namespaces: { eip155: { ...namespace, methods: [...namespace.methods, "personal_sign"] } } },
  { namespaces: { eip155: { ...namespace, accounts: ["eip155:5700:" + grant] } } },
])("refuses a mismatched, expired or overbroad mobile grant %#", async changes => {
  const f = fixture(changes);
  await f.mobile.connect(project, pins);
  expect(f.state().connected).toBeUndefined();
  expect(f.request).not.toHaveBeenCalled();
  expect(f.client.disconnect).toHaveBeenCalled();
});
test("rejects a late transaction response after grant replacement and never switches providers", async () => {
  const f = fixture();
  await f.mobile.connect(project, pins);
  let finish!: (value: string) => void;
  f.delay(new Promise(resolve => { finish = resolve; }));
  const wallet = f.state().connected!.wallet;
  const pending = sendFrame(wallet, pins, sender, { action: "authorize", message: "example" });
  for (let i = 0; i < 6; ++i) await Promise.resolve();
  expect(f.request).toHaveBeenCalledTimes(2);
  f.retire();
  finish(txid);
  await expect(pending).rejects.toThrow("session changed");
  await expect(sendFrame(wallet, pins, sender, { action: "authorize", message: "example" })).rejects.toThrow();
  expect(f.request).toHaveBeenCalledTimes(2);
  expect(f.state().connected).toBeUndefined();
});
