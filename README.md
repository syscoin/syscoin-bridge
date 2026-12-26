# Syscoin Bridge

This project is a bridge between Syscoin UTXO and Syscoin NEVM. It allows Syscoin assets to be moved to Syscoin NEVM and back.

https://bridge.syscoin.org/

> Trustless transfer of SYS back and forth between the Syscoin UTXO and Syscoin NEVM blockchains without middlemen !

## Screenshots

![Home Page](./docs/home.png)
![UTXO to NEVM](./docs/utxo-to-nevm.png)
![NEVM to UTXO](./docs/nevm-to-utxo.png)

## How it works

### UTXO to NEVM

1. User burns SYS to create SYS on the Syscoin UTXO chain by via `syscoinBurnToAssetAllocation` RPC call.
2. User burns SYSX to create SYS on the Syscoin NEVM chain by via `assetAllocationBurn` RPC call and specifying the NEVM address which receives the SYS on NEVM chain.
3. Once both transactions are mined, the user can now use the transaction data to build a SPV proof `fetchBackendSPVProof` . This proof is then send to a Smart Contract on Syscoin NEVM chain.
4. The Smart Contract verifies the SPV proof and if valid, mints SYS on the Syscoin NEVM chain to the address indicated on the SPV proof.

### NEVM to UTXO

1. After activation and reopening, a Pali NEVM Frame account deposits native SYS through `freezeBurnP2MR` with the public commitment for the receiving P2MR address.
2. After the required confirmations, the Frame SDK builds the deposit proof and the recipient signs the SYSX mint with Pali. Keep native SYS at the receiving address for fees.
3. Once SYSX is minted, this again can be burned using `assetAllocationBurn` to get native SYS on UTXO.

### Bridge UI

The bridge UI is a ReactJS application that allows users to interact with the bridge. It is a NextJS application that uses Mongodb for storage. This allows users to interact with the bridge without having to install any software.

Each step taken on the Bridge is stored in MongoDB. This allows the user to resume the process at any time.

Transfer history and redacted transfer details are public. The active bridge mode determines how a transfer starts.

#### Frame-only transfers

Use a Pali single-owner NEVM Frame account and a native Syscoin P2MR payment account.
Keep native SYS on both networks for fees. Entering a payment address for another
person requires the matching public payment commitment. That address must pay for
the SYSX mint and conversion. Check who can complete those steps before depositing.

On NEVM → Syscoin returns, the 0.001 SYS balance check is a starting minimum.
Both UTXO transactions are wallet-funded. Their combined fee depends on the
deposit proof and the number of inputs. For example, one 1 SYS test deposit in
a block with 1,390 other transactions cost 0.00122430 SYS to mint and 0.00031700 SYS
to convert at 10 sat/vB. If the balance falls short, add native SYS to the same
receiving address and resume the existing transfer. Do not repeat the NEVM deposit.

Connect the Frame account you intend to use. For an injected wallet, the browser
requests the selected account with `eth_requestAccounts`. The bridge checks
`eth_accounts` before each approval.
Review the amount, direction, payment address and network in Pali. Starting a
transfer signs a **free, five-minute EIP-712 request** using
`eth_signTypedData_v4`. This registers the transfer without moving funds,
broadcasting a transaction or rotating the payment key.

The `BridgeTransfer` message binds the HTTPS origin, chain and genesis, vault,
relay, both addresses, payment commitment, direction, initial step, source
asset, amount, transfer ID, credential commitment, nonce and expiry. The API
checks the challenge HMAC and verifies the signature against both finalized
and latest NEVM state. It uses ERC-1271 for a deployed account and a read-only
ERC-6492 simulation for first use. If the connection drops while saving, retry
on the same page to reuse the signature. If it expires, review a fresh request.

The NEVM relay accepts proof blocks at or above its configured minimum. Sysgeth can read the previous 50,000 blocks at execution. If the proof is already 50,000 blocks behind the current tip, it cannot land in time. The wallet submission checks both limits before signing and warns during the last 100 blocks. Inclusion can still be delayed while the wallet is open. Drain outstanding burns before pausing because the settlement window continues to advance during a pause.

The deposit or relay requires a separate `eth_sendTransaction` approval and
a network fee. Only the selected account submits the relay in this UI. The
bridge still observes verified permissionless payouts. For a submitted deposit,
use the original Frame ID for recovery. Avoid sending a second deposit when the
first request has an uncertain outcome.

This profile requires the reviewed native Pali account with a single SHRINCS
owner. Protected accounts, external validators, separate recovery modules,
hardware wallets, ordinary Ethereum signatures and other contract wallets are
unavailable. Keep any existing protection intact. Use a separately supported
account or wait for a compatible release.

#### Before P2MR activation

**New NEVM to UTXO deposits are closed.** The bridge has no ordinary-wallet
fallback. It checks Core, the SDK and the unpaused Frame vault before showing
the return form and again before authorizing a deposit. Both the browser and
server need the Frame receipt and proof SDK. Reload any tabs opened before an
upgrade. An old browser cannot start a return with a newly enabled API.

For UTXO to NEVM, the selected NEVM wallet can still sign a free five-minute
challenge covering both addresses, the route, asset, amount, deployment and
transfer credential during the pre-upgrade period. This signer controls the
NEVM destination. The UTXO transaction later proves spending authority.

**Drain legacy deposits on the previous compatible deployment before installing
this build.** The bundled SDK can build proofs only for Frame deposits. Neither
the recipient wallet nor the sponsor can create a legacy mint here, even before
activation. If the Syscoin mint already confirmed, open the original authorized
transfer and choose **Recover an already confirmed mint**. Provide its Syscoin
transaction ID or let the bridge look up a recorded sponsored mint. Recovering
the NEVM deposit hash alone does not complete a mint. For an unresolved deposit,
retain both transaction references where available and contact bridge support.
Do not send the deposit again. After cutover old transfers are read-only.

For a Frame deposit, use **Recover existing transaction** with the original
NEVM transaction hash if progress was interrupted.
If the wallet returns a hash, the bridge records it privately for the same
dispatched attempt before saving progress. Reopening the authorized transfer
can present that hash for receipt verification. The recorded hash is not chain
evidence and never advances the transfer by itself. If the wallet did not
return a hash or the recording request did not reach the bridge, use the
transaction hash from the original wallet activity. Do not send another
deposit or pick a candidate by amount when the result is uncertain.
Before the upgrade, UTXO to NEVM also accepts ERC-1271 approvals from deployed contract wallets. API replicas sharing the bridge database admit up to four concurrent contract checks and 30 starts per rolling minute. An exhausted budget returns HTTP 429 with `Retry-After`. Each verification has a five-second deadline. An interrupted worker’s slot expires after 15 seconds.

New records must start at the first transaction step. Their route, accounts,
asset and amount cannot subsequently change. The original transfer credential
authorizes updates and requests for sponsorship, including proof submission via
POST. Existing transfers can still resume using their original credential.
Progress and transaction references
are verified against the configured chains before saving, and receipt/proof payloads
are replaced with canonical backend evidence. Pending submissions and the existing
zero-confirmation SYSX steps remain supported. Before accepting `completed`, the
backend additionally requires matching confirmed settlement evidence. Saved history
cannot be removed or rewritten, and concurrent updates use an optimistic version
check. Error diagnostics and messages remain client-reported, not proof of payment.
These checks do not deduplicate records that reference the same real transactions.

Public history and transfer detail require a verified source transaction.
Outgoing UTXO history uses the confirmed SYSX bridge spend and matches only
proven source addresses or accounts. Pending drafts are visible in the
creator's browser under **Your drafts** and require the original transfer token.

### Recover verified history for older transfers

After all instances are on the current bridge version, operators can backfill
public history for older records from their verified source transactions. Run
from a checkout with dependencies installed and with the deployment's contract
and network settings in the environment. Set `NEVM_RPC_URL` and
`UTXO_RPC_URL` (or `UTXO_EXPLORER`) to the deployment's chain providers and
use a Mongo URI that reaches its database from the operator host.

```bash
npm exec --yes --package=tsx@4.20.6 -- tsx deploy/backfill-transfer-history.ts --limit 25
npm exec --yes --package=tsx@4.20.6 -- tsx deploy/backfill-transfer-history.ts --limit 25 --apply
```

The first command is a dry run. With `--apply`, pass the reported `nextAfter`
value as `--after` on the next batch and continue until it is `null`. Rows
without verified evidence stay private. If a batch reports `retry`, run that
batch again with its original cursor after checking the configured chain
providers. Successfully updated rows are excluded from subsequent runs.

### Admin access before P2MR activation

Each deployment has a separate admin allowlist in its MongoDB database. Open
`/admin/login`, connect the registered NEVM account on the network shown by the
page, and sign the login message. The signature is free and does not submit a
transaction.

Provisioning an admin requires the deployment's `ADMIN_API_KEY`:

```bash
curl -X POST https://bridge.example/api/admin \
  -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H "Content-Type: application/json" \
  --data '{"address":"0x...","name":"Admin"}'
```

Admin addresses are normalized to lowercase. Never expose `ADMIN_API_KEY` in
frontend configuration.

### Sponsored Transactions before P2MR activation

When `FOUNDATION_FUNDED=true`, the bridge can sponsor eligible destination-side transactions. Users still sign and pay the source-chain transaction.

- `sys-to-nevm`: the configured NEVM sponsor wallet signs the final NEVM `submit-proofs` transaction, so the destination NEVM address does not need pre-existing gas to receive SYS.
- For a previous `nevm-to-sys` deposit, only an existing signed mint can be reconciled. The recipient still needs Pali to convert SYSX to SYS.
- `sys-to-nevm` with existing SYSX: the same split-signature UTXO flow is attempted for the SYSX burn. If the SYSX input already carries native SYS, the bridge uses the normal user-funded Pali path so native change never crosses ownership boundaries.

UTXO sponsorship reserves individual sponsor outputs by `txid:vout` in MongoDB before signing. Pre-split the UTXO sponsor wallet into multiple outputs to support concurrent users. The backend never gives a sponsor signature to the browser: it verifies the Pali-signed PSBT against the stored unsigned transaction, adds its signature last, and broadcasts atomically.

For native P2MR burns in either direction, a payment address alone does not grant partial
signing. The bridge requests a sponsor only when the selected software wallet
provides a matching SHA-256 payment commitment and explicitly reports
`supportsPartialPsbt: true`. Current Pali SHRINCS accounts fund the SYSX burn
and its fee from the same payment address.

If Pali sent a SYSX burn to NEVM and the transfer failed to save, copy its
Syscoin transaction ID. **Retry save** resends the same transfer record.
After a reload, open the original transfer and choose **Save** if the browser
kept the ID. Otherwise use **Recover existing burn** and paste the ID from
Pali Activity. Saving an existing burn never requires a new burn signature.
If a wallet-funded burn disappears before the first save, use **Recover saved
burn** in the original browser. It checks the stored transaction against its
reserved inputs and can resend the original signed bytes. If those bytes
are unavailable and the transaction ID matches the saved unsigned burn,
**Sign and resubmit the saved burn** asks Pali to sign that transaction again.
Use the original payment account. The bridge requires the same transaction ID
before broadcasting. If it cannot match the ID, keep it and contact support.

If Pali shows several different burn IDs, keep all of them and contact support.
Each confirmed burn has a separate proof and payout.

If a wallet request was interrupted during a SYS-to-SYSX or SYSX-to-SYS
conversion, check the selected account’s activity in Pali before signing again.
Open the same transfer in the original browser profile and recover the existing
Syscoin transaction ID. The bridge checks the ID against the transfer before
saving it. If the request is still pending in Pali, wait for the result.
Only confirm that nothing was sent after checking Pali.

Max initially sets aside 0.001 SYS. Spending many small inputs can cost more,
especially with SHRINCS signatures. Before you sign a SYS to SYSX conversion,
the bridge checks whether your wallet can also pay for the subsequent SYSX
burn. A sponsor can reserve an output only at that later step.

If the estimate comes up short, add SYS or review a smaller amount in a new
draft. Address-only accounts need the funds at the selected payment address.
Fees and available outputs can change between steps. If the conversion already
went through, check for an existing burn transaction before retrying the SYSX
burn. You do not need to convert the SYS again.

An already confirmed sponsored mint can be checked without connecting the recipient’s wallet. Frame mints and later spends require the recipient’s wallet.

Sponsorship is idempotent per transfer/action and source transaction inputs, so refreshing or aliasing a transfer cannot repeatedly spend sponsor outputs. If the sponsor is disabled or has no available output, the UI falls back to the existing user-funded flow.

Sponsor signing keys are configured through deployment secrets/env vars. MongoDB stores sponsorship usage and UTXO reservations only; it does not store sponsor private keys.

NEVM sponsorship is server-broadcast: the backend durably stores each signed
transaction, broadcasts it in nonce order, and returns only the accepted hash
to the browser. Pending raw transactions are replayed by later requests before
another nonce is signed.

#### Foundation-funded V2 cutover

Treat enabling `FOUNDATION_FUNDED=true` as an atomic V2 backend cutover:

1. Keep funding disabled while all pre-V2/older backend instances are stopped.
2. Configure `NEVM_V2_ACTIVATION_BLOCK` to the immutable first NEVM block
   eligible for V2 sponsorship. Funding fails closed if it is missing
   or invalid.
3. Reconcile every legacy signed sponsor row that lacks `action` or
   `sourceTxHash`. Confirm/broadcast or replace its nonce as appropriate, then
   archive the row; do not copy it into the V2 sponsor namespace.
4. Reconcile duplicate historical transfer IDs. Startup checks for duplicates
   and synchronously creates the unique transfer-ID index before serving public
   writes.
5. Deploy the V2 backend and frontend together to every instance and allow its
   MongoDB indexes to be created. New transfers receive a per-transfer write
   capability. The browser retains the active capability in memory and local
   storage, while accepted writes refresh an HttpOnly backup cookie scoped to
   that transfer's API path. The backend stores only the capability hash.
   Pre-cutover rows without one are intentionally read-only through the public
   API.
6. Enable foundation funding only after all instances run the same V2 sponsor
   protocol.

Startup fails closed when foundation funding is enabled while an unreconciled
legacy signed row remains. A rolling deployment with old sponsor-signing
instances is unsupported.

## How to run

### Prerequisites

- Node.js 26.15.1 or newer 26.x (recommended to use `nvm` to install Node.js)
- Yarn (recommended to use `npm install -g yarn` to install Yarn)

### Node Version Management with nvm

This project uses Node.js v26.15.1. We recommend using [nvm](https://github.com/nvm-sh/nvm) to manage Node versions:

Vercel currently offers only Node.js 24 for this project's managed builds. The
package engine range also permits patched Node.js 24.24.0 or newer 24.x for that
platform; local development, CI, and Docker remain on Node.js 26.15.1 or newer 26.x.

```bash
# Install nvm (if not already installed)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.4/install.sh | bash

# Restart your terminal or run:
source ~/.bashrc  # or ~/.zshrc

# Install and use the correct Node version (reads from .nvmrc)
nvm install
nvm use

# Or manually install Node v26.15.1
nvm install 26.15.1
nvm use 26.15.1
```

### Install dependencies

```bash
yarn install
```

### Run Dev Server

Runs NextJS Dev Server on port `3000`

```bash
yarn dev
```

## Production Deployment

### Production Build

```bash
yarn build
```

### Production Docker

```bash
docker build -t syscoin/bridge .
```

### Keep both frontends on the legacy release during the drain

Before merging, check that the Vercel projects `syscoin-bridge` (mainnet)
and `bridge-testnet` (Tanenbaum) use this repository's root and `main` as
their production branch. The root [vercel.json](vercel.json) disables
[automatic Git deployments from main](https://vercel.com/docs/project-configuration/git-configuration#git.deploymentenabled).
Other branches can still build previews. Keep manual deployments and domain
changes on hold too. This frontend cannot mint legacy deposits, and the old
API cannot prepare wallet-funded outbound burns for it.

For each network, keep the old site available until the legacy drain below
is complete. Once the release is cleared and the matching backend is running,
verify the exact revision, network and API origin before explicitly deploying
that revision to production in the corresponding Vercel project. Keep the
vault paused through the separate activation checks.

Leave the hold in place for the other network. To resume automatic deployments,
remove the `main` rule and its regression test in a separate reviewed change
only after **both** networks are cleared. Merging that change can deploy both sites.

### Promote one backend after the legacy drain

A push to `main` builds a candidate image tagged `sha-<full revision>`.
The workflow records its digest in the build summary. Publishing the image
leaves both running backends untouched. Keep the old compatible deployment
available until the drain in step 2 of the cutover below is complete. Hold
any separate frontend promotion (including Vercel) independently.

1. Protect the `staging` (Tanenbaum) and `production` (mainnet) GitHub
   environments with required reviewers and restrict promotions to `main`.
   Keep the host credentials and clearance in the corresponding environment.
   Do not set a repository or organization default for the clearance.
2. Reconcile both chains through the finalized pause, including transactions
   made outside the app. Retain the per-transfer ledger privately. An operator
   must verify its contents, pinned block hashes, pause state and image against
   the intended release. The workflow checks the operator's summary and
   cannot establish chain inclusion or completeness by itself.
3. Set that environment's `LEGACY_BRIDGE_CLEARANCE` variable to one JSON object.
   Supply the following fields. Use JSON numbers for counts, heights and chain
   IDs. Keep customer data, transaction lists and secrets out of the summary.

   | Fields | Required values |
   | --- | --- |
   | `chainId` | 5700 for Tanenbaum or 57 for mainnet |
   | `revision` | Full 40-character lowercase Git SHA on main |
   | `imageSha256`, `ledgerSha256` | Published image digest and SHA-256 of the approved ledger |
   | `finalizedPauseHeight`, `finalizedPauseHash` | Finalized NEVM pause block height and hash |
   | `syscoinHeight`, `syscoinBlockHash` | Corresponding reconciled Core height and hash |
   | `unmatchedDeposits`, `unmatchedBurns`, `pendingWalletRequests`, `pendingSponsorJobs` | All four must be zero |

   Each hash or digest is 64 lowercase hexadecimal digits without a prefix.
   Heights must be positive integers.
4. Dispatch **Build bridge image or promote one backend** from `main` for
   that single network. Review the exact commit before approval. The job
   checks clearance before host access and verifies the image's revision
   before starting Compose. The host needs Python 3 and Docker Compose with
   JSON output. Before running a service, promotion checks the effective
   service environment, including any `BRIDGE_ENV_FILE` override. Set
   `CHAIN_ID` and `IS_TESTNET` to `57` and `false` on mainnet or `5700` and
   `true` on Tanenbaum. The published loopback port must be 3000 or 4000,
   respectively. If the host selects a Frame genesis, the service must keep
   it. A Frame configuration must match the chain, enable SYS5 and Pali NEVM,
   keep foundation funding off, supply a nonempty NEVM RPC URL and use distinct
   nonzero relay and vault addresses. Promotion checks these settings before
   replacing the backend. A pre-Frame deployment can leave the genesis unset.
   For manual Compose validation, set `BRIDGE_IMAGE`
   to the approved `ghcr.io/syscoin/syscoin-bridge@sha256:<digest>`.
   Remove the clearance after promotion or if the pause, ledger or candidate
   changes. Leave the bridge closed until the separate activation checks pass.

### Environment Variables (for Production Docker)

The [example environment](.env.example) uses Tanenbaum chain 5700 and host port
4000. The API listens on port 3000 inside the container on both networks.
For mainnet, use chain 57 and host port 3000. Set both public and backend
network flags and chain IDs together, and use the existing ports, endpoints
and three external Mongo volumes for the selected host.

The backend deployment treats the Compose environment files as authoritative:

- Tanenbaum: `/home/ubuntu/syscoin-bridge-testnet/.env`
- Mainnet: `/home/ubuntu/syscoin-bridge-mainnet/.env`

The deployment copies application images and Compose configuration but does not
generate, replace, or import these files from Vercel. `MONGO_ROOT_USER` and
`MONGO_ROOT_PASSWORD` initialize an empty Mongo volume only. The Docker backend
derives its internal Mongo URI from those existing credentials. The managed
Compose service explicitly ignores `MONGODB_URI` so a legacy URI with embedded
credentials cannot drift from the initialized database volume; the override
remains available to non-Compose runtimes. Never change initialized root
credentials or delete/recreate a database volume to apply an environment
change. Before validation, deployment reconciles the root settings from the
healthy running Mongo container without logging them. It also recovers the
existing data, configuration, and backup volume names from the running
containers. All three volumes are then attached as explicit external volumes,
so Compose never offers to recreate an existing Mongo data volume.

| Name                            | Description                                    | Default |
| ------------------------------- | ---------------------------------------------- | ------- |
| `MONGO_ROOT_USER`               | Existing Mongo root user used by Docker Compose and URI derivation |         |
| `MONGO_ROOT_PASSWORD`           | Existing Mongo root password used by Docker Compose and URI derivation |         |
| `MONGO_APP_DB`                  | Mongo application database                    | bridge  |
| `MONGODB_URI`                   | Optional MongoDB URI override for non-Compose runtimes; managed Compose ignores it |         |
| `MONGO_DATA_VOLUME`             | Existing external Mongo `/data/db` volume name |         |
| `MONGO_CONFIG_VOLUME`           | Existing external Mongo `/data/configdb` volume name |         |
| `MONGO_BACKUP_VOLUME`           | Existing environment-specific external Docker volume for Mongo backups |         |
| `CONFIRM_TRANSACTION_TIMEOUTS`  | Transaction confirmation timeout               |         |
| `MINIMUM_AMOUNT`                | Minimum SYSX burned for foundation-sponsored proof submission | 100 |
| `TRANSFER_CREATE_LIMIT`        | New transfers allowed per client in 10 minutes, or per wallet pair behind a private proxy without a trusted client address | 120 |
| `TRANSFER_TRUST_CLOUDFLARE`    | Use the Cloudflare client address for creation quotas only behind trusted, header-sanitizing ingress | false |
| `ADMIN_API_KEY`                 | Admin API Key                                  |         |
| `SECRET_COOKIE_PASSWORD`        | At least 32 characters; required for transfer challenges and admin sessions |         |
| `ADMIN_COOKIE_DOMAIN`           | Optional domain for admin session cookie       |         |
| `NEVM_RPC_URL`                  | NEVM RPC URL                                   |         |
| `NEVM_EXPLORER`                 | NEVM Explorer URL                              |         |
| `NEVM_API_URL`                  | NEVM Block Explorer API URL (EVM only)        |         |
| `UTXO_RPC_URL`                  | UTXO RPC URL                                   |         |
| `UTXO_CORE_RPC_URL`             | Private authenticated Syscoin Core JSON-RPC for return mint and payout ChainLock checks; required on the backend |         |
| `UTXO_EXPLORER`                 | UTXO Explorer URL                              |         |
| `IS_TESTNET`                    | Is Testnet                                     |         |
| `CHAIN_ID`                      | Chain ID                                       |         |
| `RELAY_CONTRACT_ADDRESS`        | Relay contract address                         |         |
| `ERC20_MANAGER_CONTRACT_ADDRESS`| ERC20 Manager contract address                 |         |
| `SYS5_ENABLED`                  | Enable Sys5 features                           | true    |
| `PALI_V2_NEVM_ENABLED`          | Enable Pali V2 NEVM features                    | true    |
| `NEVM_FRAME_GENESIS_HASH`         | Verified NEVM execution genesis hash including 0x, required for P2MR transfers | |
| `FOUNDATION_FUNDED`             | Enable direct NEVM and UTXO transaction fee sponsorship | false   |
| `NEVM_V2_ACTIVATION_BLOCK`      | First NEVM block eligible for V2 foundation-funded transactions; required when funding is enabled |         |
| `NEVM_SPONSOR_PRIVATE_KEY`      | Private key for the NEVM sponsor wallet used to sign sponsored `submit-proofs` transactions |         |
| `UTXO_SPONSOR_ADDRESS`          | Syscoin UTXO address used to fund sponsored SYSX burn fees |         |
| `UTXO_SPONSOR_WIF`              | WIF private key for the UTXO sponsor address    |         |
| `NEXT_PUBLIC_API_BASE_URL`      | Base URL the frontend uses for API requests    |         |
| `INTERNAL_API_BASE_URL`         | Trusted backend origin used by server-side admin requests |         |
| `CORS_ALLOWED_ORIGIN`           | Allowed frontend origin(s) for API CORS responses (comma-separated, no `*` for admin cookie auth) |         |

**Note**: API URLs are only used for EVM networks. UTXO networks use Blockbook which has a different API structure.

The backend uses `UTXO_CORE_RPC_URL` to call Core `gettxchainlocks` for the exact
v140 mint and v138 native payout transaction IDs. Configure a Core node on the
same UTXO chain as `UTXO_RPC_URL`, with the transaction index or retained block
history needed for that RPC to find both transactions. Keep the endpoint private
and authenticated; URL userinfo is supported. The mint may advance to the v138
conversion after its normal confirmation. Only terminal `Completed` waits for
both active-chain transactions to be ChainLocked. If Core is unavailable, the
completion save stays pending; older saved completions are shown as read-only
pending on history and detail reads until finality is checked, without another
wallet signature.

### Split Frontend/Backend Deployments

When hosting the frontend separately from the backend services, set `NEXT_PUBLIC_API_BASE_URL` to the backend origin (for example, `https://backend.test.com`). Browser requests use that base URL when provided and otherwise remain relative to the current origin. The same variable enables a framework rewrite so hitting `/api/*` on the frontend domain proxies to the backend.

Set `INTERNAL_API_BASE_URL` to the trusted backend origin used by server-side admin requests. Use the external backend origin for split deployments and `http://127.0.0.1:3000` when the API runs in the same service. When this variable is missing, server-side admin requests use the same trusted API target as the framework proxy; if neither target is available, they fail closed. They never derive their destination from request headers.

Vercel testnet previews automatically proxy `/api/*` to `https://bridge-api.tanenbaum.io` when no explicit API base is configured. The testnet backend accepts HTTPS `*.vercel.app` origins for these preview requests. Mainnet previews are never automatically connected to the production backend, and the mainnet backend continues to require an exact `CORS_ALLOWED_ORIGIN` match.

### Env Files

Next.js automatically loads `.env.local` and `.env` (and env-specific files like `.env.production`).
So a production build will pick up `.env.local` if it exists in the project root.

## Contact

### Developers

- [Ted](https://github.com/osiastedian)

### Channels

- [Discord](https://discord.gg/RkK2AXD)
- [Telegram](https://t.me/Syscoin_Official)
- [Twitter](https://twitter.com/syscoin)
- [Facebook](https://www.facebook.com/Syscoin/)
- [Reddit](https://www.reddit.com/r/SysCoin/)
- [LinkedIn](https://www.linkedin.com/company/syscoin/)


### SHA-256 SHRINCS sponsor verifier candidate

This candidate selects an explicit `0xc4` verifier only from an authenticated
next-block snapshot with `shrincsPaymentActive: true`,
`paymentSignatureSuite: "shrincs-sha256-v1"`, exact native genesis, and a
synchronized Core/Blockbook view. It compares the saved suite before verifying
user signatures, rereads the capability before fee signing, and verifies again
with a fresh verifier over the signed PSBT. Another fresh check immediately
before relay refuses to send if the suite changed; an uncertain dispatched
attempt stays frozen on the recorded transaction. Every P2MR spend requires
the SHA-256 profile. Ordinary accounts retain their existing pre-PQ policy.
When Blockbook confirms the matching chain, the burn builder uses the
stateless SHRINCS fee estimate for that funding address only.
Before release, test a matching Core, Blockbook and wallet that produces the
same SHA-256 payment commitment and supplies full authenticated parents.

The WASM bytes pin the Pali v1 payment worker (Pali Git blob
`8dd0751e083e7486e027b3bdd715acfe2c27398d`,
`source/wallet/regtestShrincsPaymentBytes.ts`). Verify the blob with `git hash-object` and rebuild
with `scripts/shrincs-dev/build-worker.sh` (Rust 1.97.1; AppliedPQC
shrincs-rs `0ba917d9f0a9989d033d9fc2a31b97de9e1de35f` with the pinned
grind-padding and SHA-256 prefix-cache patches). Decoded SHA-256:
`9add66a071ce32107fe73fdf2c825126ec9f0ffe246cef14c33dee45e2d20b87`.
The bridge uses only the public verification exports in payment context 0
(`SYS_P2MR_SHRINCS_PAYMENT_SPEND_V1`, also used for the named Core release suite).
The pinned worker accepts the exact 5,777-byte stateless proof and the
548/564/580-byte compact proofs, not all compact shapes that Core can parse.
Software native payment signing currently uses the stateless path.

Regression vectors come from the exact Core #634
`0a8d0e034ef4c766e3ed4481eb50460b77b5ed7d`
`src/test/data/shrincs_payment_vectors.h`. The bridge test checks the compact
and stateless Core proofs in their original digest context and validates a
locally generated, two-parent synthetic PSBT through the actual verifier.
It verifies rejection when the suite or genesis is wrong or missing, or when
the signature, role, control, unsigned outputs, or authenticated prevouts change.
No broadcast or live deployment is required for these tests.

### Coordinating the P2MR and Frame cutoff

The vault uses one height for both changes. For Syscoin's bridge activation
height `A`, set `p2mrActivationBlock = A - nNEVMStartBlock + 1`.
`frameDepositsOnly()` reports whether the vault has reached that nonzero block.
It remains true while paused. From that block a P2MR return requires a native
NEVM Frame. Core requires the corresponding Frame proof and P2MR payment
commitment for every mint, including claims for earlier deposits.

1. Qualify the matching Core, Sysgeth, Blockbook, vault, relay, Pali deployment
   profile and Frame-capable Syscoin SDK. Pin the HTTPS site, execution genesis
   and contract identities in Pali. Core and the SDK require the vault proxy at
   `0x28bD37C0926575f2568ea8f297c0745EF16174Ab` on chains 57 and 5700.
   Keep deposits closed if the registry is empty.
2. Stop new requests on the old deployment. Keep its compatible wallet and SDK
   available for the drain. Reconcile canonical vault deposits against confirmed
   Syscoin mints by deposit transaction hash, including deposits outside the
   bridge database. Resolve pending wallet requests and signed sponsor jobs.
   Settle SYS-to-NEVM relays before calling `setPaused(true)`, which also stops
   payouts. Recheck both chains through the finalized pause block for late
   submissions. Match every Syscoin burn to its NEVM payout as well as
   every NEVM deposit to its confirmed Syscoin mint. Record both chain tips
   and the matching transaction IDs for the backend promotion check above.
   Require zero outstanding transfers before upgrading the proxy or installing
   this build. Complete every legacy mint by Syscoin height `A - 1`. If anything
   remains outstanding, stop the cutover and reconcile on the old deployment.
3. Upgrade the paused vault proxy to the Frame-only implementation. Verify
   that the proxy is still paused. Call `scheduleP2MRActivation(p2mrActivationBlock)`
   with at least two NEVM blocks of lead time. Keep the vault paused through
   activation. The upgraded vault has no string-address deposit method.
4. Configure `FOUNDATION_FUNDED=false` and `NEVM_FRAME_GENESIS_HASH` on every
   backend. Set `CHAIN_ID` to 57 or 5700 and match `IS_TESTNET`, `NEVM_RPC_URL`,
   `ERC20_MANAGER_CONTRACT_ADDRESS` and `RELAY_CONTRACT_ADDRESS`. Use an RPC
   with historical account code and state for the receipt block. For transfer
   creation it must also support the finalized tag, canonical block-hash reads
   for code, nonce and `eth_call`, and contract creation simulation. These settings
   identify the deployment. They cannot move the cutoff. Early configuration
   blocks new transfers until activation. Missing pins or SDK support after
   activation also block them.
5. At or after the scheduled height, verify Core's rules, synchronized heights,
   vault and relay identities and the derived Frame requirement. Explicitly
   reopen the vault with `setPaused(false)`. Reload the UI and verify the Frame
   prompt, wallet policy, payout and recovery on both routes before public use.

Before signing a return deposit, the bridge compares Core's next-block rules
with the vault at the corresponding NEVM tip. Unscheduled, pre-activation or
paused vaults cannot accept new deposits. Keep the vault paused if checks
disagree. The old `freezeBurn` calls and `TokenFreeze` logs are used only for
historical verification. A Frame receipt containing either a legacy payment
event alone or both payment event types fails verification. Historical transfers
remain readable under existing access controls. This release requires a fresh
typed authorization. Records created with earlier transaction-based approvals
remain read-only even when the chain, vault and relay are unchanged. The pinned
Frame deployment disables sponsor signing and legacy wallet-based admin changes.

### Pali Mobile for the Syscoin UTXO leg

For transport qualification, set the Bridge API's `BRIDGE_WALLETCONNECT_PROJECT_ID` to a public WalletConnect project ID and allow the Bridge frontend's origin in that project. Leave it unset to keep the existing injected-wallet-only UI. The configured HTTPS Blockbook must serve `/api/v2/block-index/0` to the frontend and match the configured Syscoin mainnet or Tanenbaum genesis.

Before exposing qualification traffic, apply the deployment's ingress rate limit to `/api/pali-mobile-policy`. Each API process bounds waiting calls and shares overlapping Blockbook lookups; it does not cache settled policy or replace the shared ingress limit.

In a browser with a separate NEVM injection rather than Pali's combined extension mode, choose **Connect Pali Mobile (UTXO)** and scan the code from Pali's connection screen. The app can only approve one account on that Syscoin network; switching accounts or chains requires a new session. Reloading the browser also requires explicit re-pairing. This is direct Pali-branded pairing, not a WalletConnect Explorer listing or verification.

Before P2MR activation, keep a separate supported NEVM wallet connected in the Bridge browser. When SYS requires P2MR, the mobile session needs a synchronized typed SHA-256 SHRINCS profile and a WalletConnect peer that reports full genesis plus `paymentSignatureSuite: "shrincs-sha256-v1"` for the approved fixed payment account. Unknown profiles, changed rules and redacted HD identities fail closed. A SHA-256 peer must also affirm `supportsPartialPsbt: true` to offer sponsored partial signing. The Bridge does not ask for or expose a private watch descriptor. Current Pali builds that do not report the typed capability remain ineligible.

### Pali Mobile for the NEVM Frame leg

Choose **Connect Pali Mobile (NEVM)** on the transfer page. Pair the selected
NEVM network separately from UTXO. Pali must recognize the verified HTTPS
origin and have a compatible software account active. Approve one Frame
account in the EIP-155 session for the selected network. The session requests
only `eth_signTypedData_v4` and `eth_sendTransaction`. The bridge reads
the account and chain directly from that grant. Reconnect after expiry,
account changes or network switches. If a wallet disconnects during a send,
check the existing wallet activity and recover the submitted transaction
before attempting another.

Test both connection types with matched software on physical devices before
enabling the feature. Offline tests do not qualify the deployed wallet,
WalletConnect Verify service, same-phone handoff or actual settlement.
