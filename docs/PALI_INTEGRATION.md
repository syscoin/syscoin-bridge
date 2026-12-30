# Pali Wallet Integration Guide

## NEVM Frame account

On 57 and 5700, the bridge accepts the ordinary single-owner profile in
[Pali 8194f315](https://github.com/syscoin/pali-wallet/blob/8194f315df9a267c0f589e6c69e3622f118f2b83/source/wallet/guardianDeployment.mjs).
The [profile constants](../api/services/frame-profile.ts) pin the implementation,
runtime, proxy, CREATE2 creation prefix and factory. Both the signature verifier
and the settled receipt checks use these pins. A profile change also changes
the transfer authorization domain. The separate NEVM Guardian deployment
is outside this policy.

The bridge requests one signed transfer challenge followed by a separate
transaction approval. It does not request atomic batching. The account and
chain checks remain independent of the capabilities a wallet advertises.

### Reproduce the offline fixtures

Use Node 26.15.1 with the locked dependencies installed in both repositories.
Set `PALI` to a clean checkout of the commit above. From the bridge root run

```sh
fixtures=api/services/__tests__/fixtures
node "$fixtures/generate-pali-frame-birth.mjs" "$PALI" | cmp - "$fixtures/pali-frame-birth.json"
yarn test --runInBand --runTestsByPath api/services/__tests__/frame-account.test.ts api/services/__tests__/frame-authorization.test.ts
```

The fixtures include signed creation and deposit transactions plus a separate
zero-salt account for ERC-6492 and ERC-1271. The signature covers an offline
test digest. The tests use simulated RPC responses to check the bridge's
validation and encoding. Never fund these addresses or broadcast the vectors.

## External RPC Support

When the Syscoin Bridge needs to add a custom network to Pali wallet, it uses the `wallet_addEthereumChain` method. This document describes the recent improvements to this integration.

### Network Configuration

When calling `wallet_addEthereumChain`, the bridge uses the standard EIP-3085 format:

```typescript
interface ChainConfig {
  chainId: string;           // Hex-encoded chain ID (e.g., "0x39")
  chainName: string;         // Network name (e.g., "Syscoin NEVM")
  nativeCurrency: {
    name: string;            // Currency name (e.g., "Syscoin")
    symbol: string;          // Currency symbol (e.g., "SYS")
    decimals: number;        // Currency decimals (e.g., 18)
  };
  rpcUrls: string[];         // Array of RPC URLs
  blockExplorerUrls: string[];  // Array of block explorer URLs
  apiUrl?: string;           // Pali extension: Block explorer API URL (EVM only)
}
```

### API URL Field

The `apiUrl` field is a Pali wallet extension that enables enhanced features for **EVM networks only**:

- **Enhanced Transaction History**: Fetch detailed transaction data from block explorer APIs
- **Token Detection**: Automatically detect and display tokens owned by the user
- **Gas Estimation**: More accurate gas price estimates using real-time data
- **Transaction Status**: Real-time transaction confirmation tracking

**Important**: API URLs are only used for EVM networks. UTXO networks use Blockbook which has a different API structure and don't require separate API URLs.

### Field Mapping

Pali wallet internally converts EIP-3085 format to its own INetwork format:

| EIP-3085 Field | Pali INetwork Field |
|----------------|-------------------|
| `chainName` | `label` |
| `rpcUrls[0]` | `url` |
| `blockExplorerUrls[0]` | `explorer` |
| `nativeCurrency.symbol` | `currency` |
| `apiUrl` | `apiUrl` (EVM only) |

### Environment Variables

The bridge now supports these environment variables:

```bash
# NEVM Configuration (EVM)
NEVM_RPC_URL=https://rpc.syscoin.org
NEVM_EXPLORER=https://explorer.syscoin.org
NEVM_API_URL=https://explorer.syscoin.org/api  # EVM only

# UTXO Configuration (no API URL needed)
UTXO_RPC_URL=https://explorer-blockbook.syscoin.org
UTXO_EXPLORER=https://explorer-blockbook.syscoin.org
```

### Implementation Example

```typescript
// When switching to mainnet
const networkParams = {
  chainId: "0x39",
  chainName: "Syscoin NEVM",
  nativeCurrency: {
    name: "Syscoin",
    symbol: "SYS",
    decimals: 18
  },
  rpcUrls: ["https://rpc.syscoin.org"],
  blockExplorerUrls: ["https://explorer.syscoin.org"],
  apiUrl: "https://explorer.syscoin.org/api"  // Only for EVM networks
};

window.ethereum.request({
  method: "wallet_addEthereumChain",
  params: [networkParams]
});
```

### What Happens in Pali

1. **Format Conversion**: EIP-3085 format is converted to Pali's INetwork format
2. **RPC Validation**: Pali tests the RPC connection before adding the network
3. **Chain ID Verification**: Ensures the RPC reports the expected chain ID
4. **API URL Testing**: If provided (EVM only), tests the API URL accessibility
5. **Network Addition**: Only adds the network if all validations pass

### Error Handling

The external RPC component now provides better error messages:
- RPC connection failures
- Chain ID mismatches
- API URL validation errors (EVM only)
- Rate limiting detection

### Benefits

1. **Better UX**: Users see validation progress and clear error messages
2. **Reliability**: Networks are only added if they actually work
3. **Enhanced Features**: API URLs enable richer wallet functionality for EVM networks
4. **Consistency**: External RPCs behave the same as manually added custom RPCs
5. **Protocol Compliance**: Uses standard EIP-3085 format with Pali extensions 