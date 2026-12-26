import { utils as syscoinUtils } from "syscoinjs-lib";

const accountVersions: Record<
  string,
  { isTestnet: boolean; public: number; private: number }
> = {
  xpub: { isTestnet: false, public: 0x0488b21e, private: 0x0488ade4 },
  ypub: { isTestnet: false, public: 0x049d7cb2, private: 0x049d7878 },
  zpub: { isTestnet: false, public: 0x04b24746, private: 0x04b2430c },
  tpub: { isTestnet: true, public: 0x043587cf, private: 0x04358394 },
  upub: { isTestnet: true, public: 0x044a5262, private: 0x044a4e28 },
  vpub: { isTestnet: true, public: 0x045f1cf6, private: 0x045f18bc },
};

const syscoinNetwork = (isTestnet: boolean) => isTestnet
  ? syscoinUtils.syscoinNetworks.testnet
  : syscoinUtils.syscoinNetworks.mainnet;

/** Pali uses the lowercase native witness v2/32 address itself as its account ID. */
export const isP2mrPaymentAddress = (
  value: unknown, isTestnet?: boolean
): value is string => {
  if (typeof value !== "string" || !/^t?sys1z/.test(value) || value.length > 90) return false;
  const prefix = value.startsWith("tsys1") ? "tsys" : "sys";
  if (isTestnet !== undefined && prefix !== syscoinNetwork(isTestnet).bech32) return false;
  try {
    const { address } = syscoinUtils.bitcoinjs;
    const { version, data } = address.fromBech32(value);
    return version === 2 && data.length === 32 && address.toBech32(data, version, prefix) === value;
  } catch {
    return false;
  }
};

export const matchesPaymentCommitment = (address: unknown, commitment: unknown): boolean => {
  if (!isP2mrPaymentAddress(address) || typeof commitment !== "string") return false;
  try {
    return syscoinUtils.paymentAddressFromCommitment(commitment, syscoinNetwork(address.startsWith("tsys1"))) === address;
  } catch {
    return false;
  }
};

export const isValidSyscoinAddress = (
  value: unknown, isTestnet = process.env.IS_TESTNET === "true"
): value is string => {
  if (typeof value !== "string" || !value || value.length > 90) return false;
  const network = syscoinNetwork(isTestnet);
  try {
    const { address } = syscoinUtils.bitcoinjs;
    if (value.toLowerCase().startsWith(network.bech32 + "1")) {
      const { version } = address.fromBech32(value);
      if (version >= 2) return isP2mrPaymentAddress(value, isTestnet);
    }
    address.toOutputScript(value, network);
    return true;
  } catch {
    return false;
  }
};

export const assertMatchingPaymentAddress = (account?: string, transferAddress?: string) => {
  if (isP2mrPaymentAddress(account) && account !== transferAddress) {
    throw new Error("Single-address UTXO account does not match the transfer address");
  }
};

const isValidHdAccount = (
  value: unknown,
  isTestnet: boolean
): value is string => {
  if (
    typeof value !== "string" ||
    value.length !== 111 ||
    !/^[1-9A-HJ-NP-Za-km-z]+$/.test(value)
  ) {
    return false;
  }

  const version = accountVersions[value.slice(0, 4)];
  if (!version || version.isTestnet !== isTestnet) return false;

  try {
    const account = syscoinUtils.bitcoinjs.bip32.fromBase58(value, {
      ...syscoinNetwork(isTestnet),
      bip32: { public: version.public, private: version.private },
    });
    return account.isNeutered() && account.toBase58() === value;
  } catch {
    return false;
  }
};

export const getUtxoAccountKind = (
  value: unknown, isTestnet = process.env.IS_TESTNET === "true"
): "address" | "xpub" | undefined => {
  if (isP2mrPaymentAddress(value, isTestnet)) return "address";
  if (isValidHdAccount(value, isTestnet)) return "xpub";
};

/** The account is optional on older transfers. If provided, a payment ID must equal the address. */
export const isValidUtxoAccount = (
  value: unknown, isTestnet = process.env.IS_TESTNET === "true", transferAddress?: string
): value is string => {
  const kind = getUtxoAccountKind(value, isTestnet);
  return kind === "xpub" || (kind === "address" && (transferAddress === undefined || transferAddress === value));
};
