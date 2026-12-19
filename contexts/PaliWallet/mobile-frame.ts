import { type FrameWallet, shareFrame } from "components/Bridge/frame-wallet";
import { type FramePins, parseFramePins } from "utils/frame-mode";
import { isValidNevmRecipient } from "utils/nevm-recipient";
import { isMobileProject, isPairingUri, sharedMobileClient, type MobileSession, type MobileWalletClient } from "./mobile-wallet";

const methods = ["pali_getFrameAccount", "pali_sendFrameTransaction"];
const events = ["accountsChanged", "chainChanged"];
export type FrameMobileState = {
  pairing?: string; connecting?: boolean; error?: string;
  connected?: { sender: string; pins: FramePins; wallet: FrameWallet };
};

function validateSession(session: MobileSession, chain: string, now: number) {
  const namespaces = Object.entries(session?.namespaces ?? {});
  const [key, ns] = namespaces[0] ?? [];
  const account = ns?.accounts?.[0];
  const prefix = chain + ":";
  const exact = (actual: string[], expected: string[]) =>
    Array.isArray(actual) && actual.length === expected.length && expected.every(item => actual.includes(item));
  if (!/^[0-9a-f]{64}$/.test(session?.topic ?? "") || !Number.isSafeInteger(session.expiry) ||
      session.expiry * 1000 <= now || namespaces.length !== 1 || (key !== "eip155" && key !== chain) ||
      !Array.isArray(ns?.accounts) || ns.accounts.length !== 1 || typeof account !== "string" ||
      !account.startsWith(prefix) || !isValidNevmRecipient(account.slice(prefix.length)) ||
      !exact(ns.methods, methods) || !exact(ns.events, events) ||
      (ns.chains !== undefined && !exact(ns.chains, [chain]))) {
    throw new Error("Invalid NEVM Frame grant.");
  }
}

// The EIP155 grant identifies an HD account. Only a separate, reviewed
// disclosure supplies a Frame sender. Never use the bip122 topic here.
export function createPaliFrameMobile(
  update: (state: FrameMobileState) => void,
  init = sharedMobileClient,
  now = Date.now
) {
  let generation = 0;
  let retire: ((disconnect: boolean) => void) | undefined;
  const close = (client: MobileWalletClient, topic: string) => {
    if (/^[0-9a-f]{64}$/.test(topic)) {
      void client.disconnect({ topic, reason: { code: 6000, message: "Bridge session ended" } }).catch(() => undefined);
    }
  };
  const invalidate = (disconnect = true, error?: string) => {
    ++generation;
    retire?.(disconnect);
    retire = undefined;
    update({ error });
  };
  return {
    disconnect: () => invalidate(),
    async connect(project: string, pins: FramePins) {
      invalidate();
      const current = generation;
      const chain = "eip155:" + pins.chainId;
      const stale = "The Pali Mobile session changed. Reconnect and review the transfer.";
      const failed = "Open Pali Mobile on the selected NEVM network and approve the Frame account for this site.";
      const timer = setTimeout(() => {
        if (generation === current) invalidate(true, failed);
      }, 300_000);
      retire = () => clearTimeout(timer);
      update({ connecting: true });
      try {
        parseFramePins(pins);
        if (!isMobileProject(project)) throw new Error(failed);
        const client = await init(project);
        if (generation !== current) return;
        const { uri, approval } = await client.connect({
          requiredNamespaces: { eip155: { chains: [chain], methods: [...methods], events: [...events] } },
        });
        if (generation === current && isPairingUri(uri)) update({ connecting: true, pairing: uri });
        const session = await approval();
        if (generation !== current) { close(client, session.topic); return; }
        try { validateSession(session, chain, now()); }
        catch (error) { close(client, session?.topic); throw error; }
        const expire = setTimeout(() => {
          if (generation === current) invalidate(true, stale);
        }, Math.min(session.expiry * 1000 - now(), 2147483647));
        const changed = ({ topic }: { topic: string }) => {
          if (generation === current && topic === session.topic) invalidate(true, stale);
        };
        const removed = ({ topic }: { topic: string }) => {
          if (generation === current && topic === session.topic) invalidate(false, stale);
        };
        const handlers = { session_update: changed, session_event: changed, session_delete: removed, session_expire: removed };
        retire = disconnect => {
          clearTimeout(timer);
          clearTimeout(expire);
          for (const [event, fn] of Object.entries(handlers)) client.off(event as keyof typeof handlers, fn);
          if (disconnect) close(client, session.topic);
        };
        for (const [event, fn] of Object.entries(handlers)) client.on(event as keyof typeof handlers, fn);
        const check = () => {
          if (generation !== current || session.expiry * 1000 <= now()) throw new Error(stale);
        };
        let sender: string | undefined;
        const wallet: FrameWallet = {
          async request({ method, params }) {
            check();
            if (method === "eth_chainId") return "0x" + pins.chainId.toString(16);
            if (method === "pali_getFrameAccount" ? sender || params?.length !== 0 :
                method !== "pali_sendFrameTransaction" || !sender || params?.length !== 1 ||
                params[0]?.from?.toLowerCase() !== sender.toLowerCase() ||
                params[0]?.genesisHash !== pins.genesisHash || params[0]?.chainId !== "0x" + pins.chainId.toString(16)) {
              throw new Error(stale);
            }
            const result = await client.request({ topic: session.topic, chainId: chain,
              request: { method: method as "pali_getFrameAccount" | "pali_sendFrameTransaction", params: params! },
              expiry: 300 });
            check();
            return result;
          },
        };
        update({ connecting: true });
        sender = await shareFrame(wallet, pins);
        check();
        update({ connected: { wallet, pins, sender } });
      } catch {
        if (generation === current) invalidate(true, failed);
      } finally { clearTimeout(timer); }
    },
  };
}
