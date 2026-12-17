import type { UTXOTransaction } from "syscoinjs-lib";
import { buildApiUrl } from "utils/api-base-url";
import { isP2mrPaymentAddress, isValidSyscoinAddress, isValidUtxoAccount, matchesPaymentCommitment } from "utils/utxo-account";

const NETWORKS = {
  57: "0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab",
  5700: "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222",
} as const;
const METHODS = ["sys_getNetwork", "wallet_getAccount", "sys_sign", "sys_signAndSend"] as const;
const EVENTS = ["accountsChanged", "chainChanged"];
type Method = typeof METHODS[number];
type TopicEvent = { topic: string };
type SessionEvent = TopicEvent & { params: { chainId: string; event: { name: string; data: unknown } } };
type Namespace = { accounts: string[]; chains?: string[]; methods: string[]; events: string[] };
export type MobileSession = { topic: string; expiry: number; namespaces: Record<string, Namespace> };
type Handler = (event: any) => void;
type ClientEvent = "session_update" | "session_delete" | "session_expire" | "session_event";

export type MobileWalletClient = {
  connect(options: { requiredNamespaces: Record<string, { chains: string[]; methods: string[]; events: string[] }> }): Promise<{
    uri?: string; approval(): Promise<MobileSession>;
  }>;
  request(options: { topic: string; chainId: string; request: { method: Method | "pali_getFrameAccount" | "pali_sendFrameTransaction"; params: unknown[] }; expiry?: number }): Promise<unknown>;
  disconnect(options: { topic: string; reason: { code: number; message: string } }): Promise<void>;
  on(event: ClientEvent, handler: Handler): void;
  off(event: ClientEvent, handler: Handler): void;
};

export function mobileNetwork(config?: { chain_id?: string; isTestnet?: boolean } | null) {
  const chainId = Number(config?.chain_id);
  if ((chainId !== 57 && chainId !== 5700) || (config?.isTestnet !== (chainId === 5700))) {
    return undefined;
  }
  const genesis = NETWORKS[chainId];
  return { chainId, genesis, chain: `bip122:${genesis.slice(0, 32)}`, testnet: chainId === 5700 };
}
type Network = NonNullable<ReturnType<typeof mobileNetwork>>;
export const isMobileProject = (value?: string) => /^[a-f0-9]{32}$/i.test(value ?? "");
export const isPairingUri = (value?: string): value is string =>
  !!value && value.length <= 4096 && /^wc:[a-f0-9]{64}@2\?[\x21-\x7e]+$/i.test(value);
export const paliMobileLink = (uri: string) => {
  if (!isPairingUri(uri)) throw new Error("Invalid Pali mobile pairing link");
  return `pali://wc?uri=${encodeURIComponent(uri)}`;
};

export async function assertBlockbookGenesis(endpoint: string, genesis: string, signal: AbortSignal) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Bridge Blockbook must use HTTPS for Pali mobile");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/api/v2/block-index/0";
  const response = await fetch(url.href, { redirect: "error", credentials: "omit", cache: "no-store", signal });
  const data = response.ok && await response.json();
  if (data?.blockHash !== genesis) throw new Error("Bridge Blockbook does not match the Syscoin network");
}

class MobilePolicyBlocked extends Error {
  constructor() {
    super("Pali Mobile cannot verify the active Syscoin signing policy. Check the wallet and network, then reconnect.");
    this.name = "MobilePolicyBlocked";
    Object.setPrototypeOf(this, MobilePolicyBlocked.prototype);
  }
}
type MobilePolicy = Readonly<{
  bridgeRequiresP2MR: boolean;
  paymentProfile: "shrincs-sha256-v1" | "unavailable";
}>;
const samePolicy = (a: MobilePolicy, b: MobilePolicy) =>
  a.bridgeRequiresP2MR === b.bridgeRequiresP2MR && a.paymentProfile === b.paymentProfile;

export async function assertPaliMobilePolicy(network: Network, signal?: AbortSignal): Promise<MobilePolicy> {
  const response = await fetch(buildApiUrl("/api/pali-mobile-policy"), {
    redirect: "error", cache: "no-store", signal: signal ?? AbortSignal.timeout(5_000),
  });
  const value = response.ok && await response.json();
  if (value?.chainId !== network.chainId || value.genesisHash !== network.genesis ||
      value.allowed !== true || typeof value.bridgeRequiresP2MR !== "boolean" ||
      !["shrincs-sha256-v1", "unavailable"].includes(value.paymentProfile) ||
      (value.bridgeRequiresP2MR && value.paymentProfile !== "shrincs-sha256-v1")) {
    throw new MobilePolicyBlocked();
  }
  return { bridgeRequiresP2MR: value.bridgeRequiresP2MR, paymentProfile: value.paymentProfile };
}

const invalid = () => new Error("The Pali mobile connection changed. Reconnect Pali and review the transfer again.");
type MobileAccount = { paymentSignatureSuite?: "shrincs-sha256-v1"; address: string; xpub: string; paymentCommitment?: string; paymentFundingAddress?: string; partial: boolean };
export type MobileWalletState = { pairing?: string; connecting?: boolean; account?: MobileAccount; error?: string };
type Active = { policy: MobilePolicy; client: MobileWalletClient; session: MobileSession; network: Network; address: string; account?: MobileAccount; remove(): void };

async function initClient(projectId: string): Promise<MobileWalletClient> {
  const { SignClient } = await import("@walletconnect/sign-client");
  return SignClient.init({
    projectId,
    telemetryEnabled: false,
    metadata: {
      name: "Syscoin Bridge",
      description: "Bridge between Syscoin UTXO and NEVM",
      url: window.location.origin,
      icons: [new URL("/favicon.ico", window.location.origin).href],
    },
  });
}

// One WalletConnect client owns distinct UTXO and NEVM topics.
let shared: { project: string; client: Promise<MobileWalletClient> } | undefined;
export function sharedMobileClient(project: string): Promise<MobileWalletClient> {
  if (shared?.project === project) return shared.client;
  const entry = { project, client: initClient(project) };
  shared = entry;
  void entry.client.catch(() => { if (shared === entry) shared = undefined; });
  return entry.client;
}

function validateSession(session: MobileSession, network: Network, now: () => number) {
  const entries = Object.entries(session?.namespaces ?? {});
  const [key, ns] = entries[0] ?? [];
  const account = ns?.accounts?.[0];
  const prefix = network.chain + ":";
  const address = typeof account === "string" && account.startsWith(prefix) ? account.slice(prefix.length) : "";
  if (!/^[0-9a-f]{64}$/.test(session?.topic ?? "") || !Number.isSafeInteger(session.expiry) ||
      session.expiry * 1000 <= now() || entries.length !== 1 || (key !== "bip122" && key !== network.chain) ||
      !Array.isArray(ns?.accounts) || ns.accounts.length !== 1 ||
      !Array.isArray(ns.methods) || !METHODS.every(method => ns.methods.includes(method)) ||
      !ns.methods.every(method => (METHODS as readonly string[]).includes(method)) ||
      !Array.isArray(ns.events) || !EVENTS.every(event => ns.events.includes(event)) ||
      (ns.chains !== undefined && (!Array.isArray(ns.chains) || ns.chains.length !== 1 || ns.chains[0] !== network.chain)) ||
      !isValidSyscoinAddress(address, network.testnet)) {
    throw new Error("Approve exactly one Syscoin account and the requested Bridge permissions in Pali.");
  }
  return address;
}

function accountDetails(value: unknown, view: Active, fullGenesis: boolean): MobileAccount {
  const { address, xpub: identifier, paymentFundingAddress, paymentCommitment, paymentSignatureSuite, supportsPartialPsbt, isTrezorWallet, isLedgerWallet } =
    (value ?? {}) as Record<string, unknown>;
  const p2mr = isP2mrPaymentAddress(address, view.network.testnet);
  // A mnemonic wallet can elect one fixed funding address without disclosing
  // its watch window. This capability never authorizes sponsored inputs.
  if (paymentFundingAddress !== undefined &&
      (!p2mr || paymentFundingAddress !== view.address || identifier !== undefined ||
       isTrezorWallet || isLedgerWallet ||
       (supportsPartialPsbt !== undefined && supportsPartialPsbt !== false) ||
       view.policy.paymentProfile !== "shrincs-sha256-v1")) throw invalid();
  const xpub = paymentFundingAddress ?? identifier;
  if (address !== view.address || !isValidUtxoAccount(xpub, view.network.testnet, view.address) ||
      (paymentCommitment !== undefined && !matchesPaymentCommitment(address, paymentCommitment))) {
    throw invalid();
  }
  // The wallet must affirm the suite for the exact fixed funding account. A
  // redacted HD identifier, generic P2MR address, or legacy wallet response
  // never substitutes for this public capability.
  if ((!p2mr && view.policy.bridgeRequiresP2MR) ||
      (p2mr && (!fullGenesis || xpub !== address || view.policy.paymentProfile !== "shrincs-sha256-v1" ||
        paymentSignatureSuite !== "shrincs-sha256-v1"))) {
    throw new MobilePolicyBlocked();
  }
  return {
    address: view.address, xpub,
    ...(p2mr && typeof paymentCommitment === "string" && !isLedgerWallet && !isTrezorWallet &&
      { paymentSignatureSuite: "shrincs-sha256-v1" as const }),
    ...(paymentFundingAddress !== undefined && { paymentFundingAddress: view.address }),
    ...(typeof paymentCommitment === "string" && { paymentCommitment }),
    // Native account reads do not currently attest software custody for HD
    // accounts. For that case keep sponsor-funded partial signing unavailable.
    partial: p2mr && typeof paymentCommitment === "string" && !isTrezorWallet && !isLedgerWallet &&
      supportsPartialPsbt === true,
  };
}

export function createPaliMobileWallet(
  onState: (state: MobileWalletState) => void,
  init = sharedMobileClient,
  verifyGenesis = assertBlockbookGenesis,
  now = Date.now,
  verifyPolicy = assertPaliMobilePolicy,
) {
  let cached: { project: string; client: Promise<MobileWalletClient> } | undefined;
  let active: Active | undefined;
  let pending: AbortController | undefined;
  const quietDisconnect = (client: MobileWalletClient, topic: string) => {
    void client.disconnect({ topic, reason: { code: 6000, message: "Bridge session ended" } }).catch(() => undefined);
  };
  function invalidate(disconnect = true, error?: string) {
    pending?.abort();
    pending = undefined;
    const old = active;
    active = undefined;
    old?.remove();
    if (old && disconnect) quietDisconnect(old.client, old.session.topic);
    onState({ error });
  }
  const request = async (view: Active, method: Method, params?: unknown[]) => {
    const check = () => {
      if (active !== view || view.session.expiry * 1000 <= now()) throw invalid();
    };
    check();
    const value = await view.client.request({ topic: view.session.topic, chainId: view.network.chain, request: {
      method, params: params ?? [],
    } });
    check();
    return value;
  };
  async function readAccount(view: Active) {
    const network = await request(view, "sys_getNetwork") as { chainId?: unknown; genesisHash?: unknown; slip44?: unknown };
    // In current Pali builds the network read may omit genesisHash. The dapp
    // independently verified full genesis with configured Blockbook before
    // pairing; Pali independently binds its grant to its full-genesis scope.
    if (network?.chainId !== view.network.chainId ||
        (network.genesisHash !== undefined && network.genesisHash !== view.network.genesis)) {
      invalidate(true, invalid().message);
      throw invalid();
    }
    const result = await request(view, "wallet_getAccount");
    try { return accountDetails(result, view, network.genesisHash === view.network.genesis); }
    catch (error) {
      invalidate(true, error instanceof MobilePolicyBlocked ? error.message : invalid().message);
      throw error;
    }
  }
  async function assertCurrentPolicy(view: Active, signal?: AbortSignal) {
    try {
      const policy = await verifyPolicy(view.network, signal);
      if (active !== view || view.session.expiry * 1000 <= now()) throw invalid();
      if (!samePolicy(view.policy, policy)) throw new MobilePolicyBlocked();
    } catch (error) {
      if (active === view) invalidate(true, error instanceof MobilePolicyBlocked ? error.message : invalid().message);
      throw error;
    }
  }

  async function assertLiveAccount(view: Active, account: MobileAccount) {
    const selected = await readAccount(view);
    if (selected.address !== account.address || selected.xpub !== account.xpub ||
        selected.paymentFundingAddress !== account.paymentFundingAddress ||
        selected.paymentCommitment !== account.paymentCommitment || selected.partial !== account.partial) {
      if (active === view) invalidate(true, invalid().message);
      throw invalid();
    }
    await assertCurrentPolicy(view);
  }

  return {
    disconnect: () => invalidate(),
    async connect(project: string, network: Network, endpoint: string) {
      if (!isMobileProject(project)) return;
      invalidate();
      const abort = new AbortController();
      pending = abort;
      const current = () => pending === abort && !abort.signal.aborted;
      const timer = setTimeout(() => {
        if (current()) invalidate(true, "Pairing expired. Connect Pali mobile again.");
      }, 300_000);
      onState({ connecting: true });
      // Client approval may resolve after cancellation. Never attach that
      // session; the continuation below retires the late topic instead.
      try {
        const policy = await verifyPolicy(network, abort.signal);
        await verifyGenesis(endpoint, network.genesis, abort.signal);
        if (!current()) return;
        if (!cached || cached.project !== project) {
          const entry = { project, client: init(project) };
          cached = entry;
          void entry.client.catch(() => { if (cached === entry) cached = undefined; });
        }
        const client = await cached.client;
        if (!current()) return;
        const { uri, approval } = await client.connect({
          requiredNamespaces: { bip122: { chains: [network.chain], methods: [...METHODS], events: [...EVENTS] } },
        });
        if (current() && isPairingUri(uri)) onState({ connecting: true, pairing: uri });
        const session = await approval();
        let attached = false;
        try {
          if (!current()) return;
          const address = validateSession(session, network, now);
          const sameTopic = ({ topic }: TopicEvent) => active === view && topic === session.topic;
          const stale = (disconnect: boolean) => invalidate(disconnect, invalid().message);
          const handlers = {
            session_update: (event: TopicEvent) => { if (sameTopic(event)) stale(true); },
            session_delete: (event: TopicEvent) => { if (sameTopic(event)) stale(false); },
            session_expire: (event: TopicEvent) => { if (sameTopic(event)) stale(false); },
            session_event: (event: SessionEvent) => {
              if (!sameTopic(event)) return;
              const { chainId, event: detail } = event.params ?? {};
              if (chainId !== network.chain ||
                  (detail?.name === "accountsChanged" &&
                    !(Array.isArray(detail.data) && detail.data.length === 1 &&
                      [address, `${network.chain}:${address}`].includes(detail.data[0]))) ||
                  (detail?.name === "chainChanged" && detail.data !== network.chain)) stale(true);
            },
          };
          const expiryTimer = setTimeout(() => {
            if (active === view) stale(true);
          }, Math.max(0, Math.min(session.expiry * 1000 - now(), 2147483647)));
          const view: Active = { policy, client, session, network, address, remove: () => {
            clearTimeout(expiryTimer);
            Object.entries(handlers).forEach(([event, listener]) => client.off(event as ClientEvent, listener));
          } };
          active = view;
          attached = true;
          Object.entries(handlers).forEach(([event, listener]) => client.on(event as ClientEvent, listener));
          const account = await readAccount(view);
          await assertCurrentPolicy(view, abort.signal);
          if (!current() || active !== view) return;
          view.account = account;
          onState({ account });
        } finally {
          if (!attached && /^[a-f0-9]{64}$/.test(session?.topic ?? "")) quietDisconnect(client, session.topic);
        }
      } catch (error) {
        // Do not echo wallet-controlled text, URI, or relay errors into UI.
        if (current()) invalidate(true, error instanceof MobilePolicyBlocked ? error.message :
          "Could not connect Pali mobile to this Syscoin network. Check the selected network and account, then try again.");
      } finally {
        clearTimeout(timer);
        if (pending === abort) pending = undefined;
      }
    },
    assertAccount(account: MobileAccount | undefined) {
      if (!active || active.session.expiry * 1000 <= now() || !account || active.account !== account) throw invalid();
    },
    async assertTransferAccount(network: Network | undefined, account: MobileAccount | undefined,
      address: string | undefined, fundingAccount: string | undefined) {
      const view = active;
      if (!view || !network || network.genesis !== view.network.genesis || !account ||
          view.account !== account || address !== account.address || fundingAccount !== account.xpub) throw invalid();
      await assertLiveAccount(view, account);
    },
    async sign(
      network: Network | undefined, account: MobileAccount | undefined,
      method: "sys_sign" | "sys_signAndSend", psbt: UTXOTransaction, fundingAccount?: string,
    ) {
      const view = active;
      if (!view || !network || view.network.genesis !== network.genesis || !account ||
          view.account !== account || !fundingAccount || fundingAccount !== account.xpub) throw invalid();
      await assertLiveAccount(view, account);
      // Wallet-funded recovery also signs without broadcasting. The partial
      // flag controls sponsor UI eligibility, not the WalletConnect method.
      return request(view, method, [psbt]);
    },
  };
}
