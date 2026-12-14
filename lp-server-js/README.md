# WrapSynth LP Node (JS)


> **⚠️ LEGACY EVM COMPONENT — not the live track.** The active LP daemon is
> `solana/lp-server/` (Solana). This JS daemon serves the parked EVM reference
> implementation in `ethereum/` and is retained for reference only.
Headless, 100% event-driven liquidity provider daemon for WrapSynth. Monitors on-chain events (`MintInitiated`, `BurnRequested`, `BurnCommitted`, `CoLPRequested`, `KickStarted`), scans/sends Monero via local `monero-wallet-rpc`, and submits settlement transactions on-chain. **Exposes zero HTTP endpoints and never communicates directly with the website.**

**No trusted third-party oracle** — atomic mint/burn execution never depends on an external price feed or price-push transaction. Risk admission can still read the deployment's own endogenous pool state on-chain.

---

## Quick Start

```bash
cd lp-server-js
npm install
cp .env.example .env
# Edit .env — set PRIVATE_KEY and MONERO_WALLET_RPC_URL (required for real XMR operations)
npm start
```

### Prerequisites

- Node.js v18+
- The LP vault wallet funded with each chain's native gas token (BNB on BNB Chain, ETH on Base / Robinhood Chain / Ethereum; Robinhood activation is currently tooling-only pending frontend/ops exposure)
- `monero-wallet-rpc` running locally (for XMR deposit scanning and burn sends) — shared across all chains
- The wallet must have an active vault on each chain's wsXmrHub with deposited collateral (QQQB on BNB, native USDC on Base, SPY on Robinhood, DAI on Ethereum) **and a declared threshold** (`setThreshold`)

### Starting monero-wallet-rpc

```bash
monero-wallet-rpc --wallet-file /path/to/lp-wallet --password <wallet_password> \
  --rpc-bind-port 18082 --disable-rpc-login \
  --daemon-address 127.0.0.1:18081
```

If using `--rpc-login user:pass`, set `MONERO_WALLET_RPC_USER` and `MONERO_WALLET_RPC_PASSWORD` in `.env`.

---

## Configuration

All configuration is via environment variables (`.env` file). See `.env.example` for the full list.

### Required

| Variable | Description |
|----------|-------------|
| `PRIVATE_KEY` | LP vault wallet private key (0x-prefixed) — the same key is used on every configured chain |

### Chains (`chains.json`)

The server is multi-chain: `chains.json` lists every chain to run. Each entry
points at that chain's deployment manifest (e.g. `../frontend/deployment.bnb.json`)
and an optional env var overriding its RPC list:

| Entry field | Description |
|-------------|-------------|
| `key` | Short chain label used in logs, secrets files, and CLI recovery scripts |
| `chainId` | EVM chain id |
| `manifest` | Path to the deployment manifest (flat forge output or curated nested shape) |
| `rpcEnv` | Env var holding comma-separated RPC URLs (e.g. `BNB_RPC_URLS`) |
| `rpcUrls` | Fallback RPC URLs when `rpcEnv` is unset |
| `logChunkSize` | `eth_getLogs` block-range cap for event scans |

A chain whose manifest file doesn't exist is skipped with a warning, so
`chains.json` can list BNB, Base, Robinhood, and Ethereum ahead of their deployments —
each activates once its manifest lands. The daemon also refuses stale pre-hardening
manifests: they must contain the endogenous-CDP risk model, the six core facets required
by daemon validation (including `BurnSettlementFacet`), and the expected collateral token.
Fresh deployments may carry additional entries for oracle-LP, co-LP request/position,
liquidation-kick/backstop, and split-view facets; those extra manifest fields are
informational for the daemon rather than required. Per-chain state is fully isolated:
provider, nonce manager, `pendingMints`, `pendingBurns`, and secrets files
(`lp-secrets-<key>.json`, `lp-burn-secrets-<key>.json`).

There is no HTTP chain-selection API. Each configured chain runs an isolated
event listener automatically; operational intervention uses the CLI scripts
listed below, not inbound HTTP requests.

### Monero

| Variable | Description |
|----------|-------------|
| `MONERO_WALLET_RPC_URL` | URL of running `monero-wallet-rpc` instance (e.g. `http://localhost:18082`) |
| `MONERO_VIEW_KEY` | LP's Monero private view key (hex, no 0x prefix) — needed to regenerate the main wallet if lost (mint deposit scanning uses the per-mint lpSecret as the view key) |
| `MONERO_DAEMON_ADDRESS` | Monero daemon address for wallet-rpc (default: local `127.0.0.1:18081`; use your own `monerod` for real funds) |
| `MONERO_WALLET_RPC_USER` | Basic auth username (only if `--rpc-login` enabled) |
| `MONERO_WALLET_RPC_PASSWORD` | Basic auth password (only if `--rpc-login` enabled) |

### Burn Processing

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTO_PROCESS_BURNS` | `true` | Automatically propose + finalize burns; set `false` only for manual operator recovery |
| `MONERO_MIN_CONFIRMATIONS` | `10` | Monero confirmations required before a mint deposit is accepted; do not lower for mainnet-sized swaps |
| `BURN_PROPOSE_DELAY_MS` | `5000` | Delay between burn request detection and `proposeHash` |
| `BURN_FINALIZE_DELAY_MS` | `30000` | Delay between user commit and `finalizeBurn` (allows XMR send confirmation) |
| `BURN_LP_PUBLIC_SPEND_KEY` | — | Default LP Ed25519 public spend key for burns (hex, 64 chars) |
| `BURN_LP_PUBLIC_VIEW_KEY` | — | Default LP Ed25519 public view key for burns (hex, 64 chars) |

### Kick Watcher

The server polls `KickStarted` / `ReauctionStarted` / `AuctionOpened` / `AuctionSettled` / `VaultFrozen` / `VaultBackstopped` events on every configured chain. Separately, `crKeeper.js` scans whether kicks should be started: it uses objective `isVaultLiquidatable` when endogenous liquidation is active, and otherwise runs in shadow/probe mode using display-only market prices unless real fallback kicking is explicitly enabled.

| Variable | Default | Description |
|----------|---------|-------------|
| `KICK_WATCH` | `1` | Set `0` to disable the watcher entirely |
| `KICK_WATCH_POLL_MS` | `30000` | Event poll interval |
| `KICK_AUTOCANCEL` | `false` | If `true`, when *this server's vault* is kicked during `GRACE`, automatically attempt the cheapest coverage-restoring cancel (`repayDebt` and/or sized `depositCollateral`); successful cancellation credits the bond to LP/vault equity |
| `KICK_DEPOSIT_RAW` | `10000` | Raw collateral units deposited per auto-cancel call |
| `SEEDED_BIDDER` | `false` | If `true`, act as a seeded keeper: bid on open auctions once the Dutch collateral offer reaches `SEEDED_BIDDER_MIN_X_BPS` |
| `SEEDED_BIDDER_MIN_X_BPS` | `7000` | Minimum share of offered collateral (bps) at which the seeded bidder will `bid()` — 70% default |

The seeded bidder is a market-side helper, not consensus — it simply clears the vault's debt in exchange for collateral once the ascending collateral offer is economically sufficient.

| Variable | Default | Description |
|----------|---------|-------------|
| `CR_KEEPER` | `1` | Set `0` to disable liquidation-kick scanning |
| `CR_KEEPER_POLL_MS` | `60000` | Keeper scan interval |
| `CR_FLOOR_PCT` | `100` | Fallback display-price collateral-ratio floor used only when endogenous liquidation is inactive |
| `CR_KICK_ENABLED` | `false` | Must be `true` to send real `kick()` transactions; otherwise shadow-log only |
| `CR_MAX_KICKS_PER_POLL` | `3` | Maximum kick transactions per scan |

### Co-LP On-Chain Fulfillment

Users escrow `wsXMR` on-chain via `requestCoLP`, emitting `CoLPRequested`. The LP daemon watches those events and fulfills via `fulfillCoLP` when pool spot is within `COLP_MAX_SPOT_DEVIATION_BPS` of its reference tick. When endogenous pricing is active the daemon uses the endogenous short-window price; before activation it may use operator-selected public market references for sizing. Those references are LP operating inputs only — the contract validates the fulfillment against pool state and never trusts the daemon as a price oracle. Unfulfilled requests can be cancelled on-chain via `cancelCoLPRequest`.

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTO_PROCESS_COLP` | `true` | Automatically fulfill `CoLPRequested` events targeting this vault |
| `COLP_MAX_SPOT_DEVIATION_BPS` | `100` | Maximum spot/reference deviation before skipping fulfillment |
| `COLP_MAX_COLLATERAL_RAW` | unset | Optional raw-collateral cap per fulfilled Co-LP |

---

## Architecture

```
lp-server-js/
├── server.js              # Main entry — headless daemon, per-chain mint & co-LP event listeners
├── chains.json            # Multi-chain registry: manifests, RPC env vars, log chunking
├── burnHandler.js         # Per-chain burn handler factory — proposeHash, finalizeBurn, slashes
├── kickWatcher.js         # Per-chain kick/auction watcher + optional grace-cancel and seeded bid
├── crKeeper.js            # Liquidation kick scanner/keeper (shadow mode by default)
├── nonceManager.js        # Per-chain nonce manager factory + withTimeout helper
├── moneroWallet.js        # monero-wallet-rpc wrapper — deposit scanning, XMR sends, sweeping (shared)
├── moneroCrypto.js        # Ed25519 key generation + shared address computation
├── commitment.js          # Secret hash computation for PTLC commitments
├── lp-secrets-<chain>.json      # Persisted LP mint secrets per chain (auto-generated)
├── lp-burn-secrets-<chain>.json # Persisted LP burn secrets per chain (auto-generated)
├── processPastBurns.js    # Script: re-process burns from recent blocks
├── cancel-mint.js         # Script: manually cancel a stuck mint
├── list-mints.js          # Script: list on-chain mint status for this vault
├── check-mint-keys.js     # Script: check LP key provisioning status
├── manual-setMintReady.js # Script: manually call setMintReady for a mint
├── finalize-mint-manual.js# Script: manually finalize a mint
├── create-monero-wallet.js# Script: create a new Monero wallet for the LP
└── test-ed25519-vector.js # Test: Ed25519 compatibility test vectors
```

### Startup Sequence

1. **Load config** — reads `.env` + `chains.json`
2. **Spawn deposit wallet-rpc** — dedicated `monero-wallet-rpc` for per-mint view-only wallets (shared by all chains)
3. **Open Monero wallet** — connects to main `monero-wallet-rpc`, fetches LP address (shared)
4. **Per chain** (independently, so one stalled chain never blocks the others):
   - Build context — provider/fallback RPCs, wallet binding, hub contract, nonce manager, burn handler, kick watcher
   - Start event listener — polls `MintInitiated`/`BurnRequested` events every 15s
   - Recover mints — scans from `deployedAtBlock` (bounded) for active mints needing `setMintReady`
   - Resolve stale — cancels timed-out mints, resolves stuck burn proposals
   - Sweep finalized — sweeps XMR from finalized mints where LP secret is persisted
   - Start periodic jobs — stale-burn check (60s), mint auto-retry (5min), kick watcher (30s default), CR keeper scan (60s default)

### Mint Processing Flow

```
MintInitiated event detected
  │
  ├── Generate Ed25519 key pair (LP spend key; view pub = spend pub)
  ├── provideLPKey() on-chain (lpPublicViewKey = lpSpendPub)
  ├── Compute shared deposit address (user pubkey + LP keys)
  ├── Scan for XMR deposit via view-only wallet (view key = lpSecret, 15s interval)
  │     └── Fallback: public daemon scan by tx hash/height — no user→LP messaging
  ├── Generate LP secret + commitment
  ├── Persist LP secret to lp-secrets.json (for crash recovery)
  └── setMintReady(requestId) on-chain — re-prices/locks par × 110% key bond at the effective coverage threshold
        │
        └── MintFinalized event detected later
              ├── Combine user's revealed secret + LP secret
              └── Sweep XMR from shared address to LP wallet
```

### Burn Processing Flow

```
BurnRequested event detected
  │
  ├── [If AUTO_PROCESS_BURNS=true]
  │     ├── Generate LP secret + hash
  │     ├── proposeHash() on-chain first (after BURN_PROPOSE_DELAY_MS)
  │     ├── Send XMR to the shared Monero address
  │     └── finalizeBurn() on-chain (after BURN_FINALIZE_DELAY_MS)
  │           — settles at par vs thresholdAtRequest (an LP/endogenous collateral-unit rate, not an external price push)
  │
  └── [If AUTO_PROCESS_BURNS=false]
        └── Request remains pending; use local CLI recovery scripts or restart with auto-processing enabled
```

### Kick Watch Flow

```
KickStarted(vault, kicker, bond, auctionEnd) detected
  │
  ├── vault == our LP vault?
  │     ├── yes → log alert; if KICK_AUTOCANCEL && phase == GRACE:
  │     │         repayDebt or depositCollateral; cancel only if coverage is restored → bond → LP
  │     └── no  → remember auction
  │
  ├── AuctionOpened(vault, offeredCollateral)
  │     └── if SEEDED_BIDDER: watch X(t); when xBps >= SEEDED_BIDDER_MIN_X_BPS,
  │         bid(vault) — seeded path pays full wsXMR debt, receives X(t)% of collateral
  │
  └── AuctionSettled / VaultFrozen / VaultBackstopped → final state log
```

---

## Operational Notes

### Vault terms

Every vault must declare `thresholdSharesPerWsxmr` (`setThreshold`) — normalized collateral per 1e8 wsXMR. It is the LP's collateral-unit quote/floor used for settlement and fallback coverage, **not a protocol-verified solvency line**. Once the endogenous risk engine is active, mint coverage uses the stricter of that quote and the market-priced 150% threshold; liquidation uses the 120% lowest-window threshold. `setMaxMintWsxmr` optionally caps total outstanding mints. Keep backing comfortably above obligations at the effective threshold; objectively undercovered vaults are kickable when endogenous liquidation is active, while fallback mode still relies on bonded challenge/auction discovery.

### Griefing deposit

Each vault's `mintGriefingDeposit` (set via `setMintGriefingDeposit`) is paid
by minters in the chain's **native gas token** — it's the bond that deters
abandoned mints. Keep it small enough not to be a UX barrier: the suggested
setting on BNB Chain is **0.001 BNB** (~$0.60). On ETH-gas chains prefer
something in the same dollar range, not 0.001 ETH.

### Crash Recovery

- **LP secrets** are persisted to `lp-secrets.json` so mint deposits can be swept even after a server restart
- On startup, the server scans the last 10,000 blocks (~3.5 days) for active mints and stale burns
- Finalized-but-unswept mints are retried on startup

### Mint Processing Mutex

`monero-wallet-rpc` can only have one wallet open at a time. Mint processing (which creates/closes view-only deposit wallets) is serialized via a promise chain (`serializeMint()`). Concurrent mints queue and process one-by-one.

### Manual Intervention Scripts

| Script | Command | Description |
|--------|---------|-------------|
| Cancel a stuck mint | `node cancel-mint.js <requestId>` | Calls `cancelMint()` on-chain |
| List on-chain mints | `node list-mints.js` | Shows status of recent mints for this vault |
| Check LP keys | `node check-mint-keys.js` | Verifies LP key provisioning status |
| Manual setMintReady | `node manual-setMintReady.js <requestId>` | Bypasses deposit scan, calls `setMintReady` directly |
| Manual finalize mint | `node finalize-mint-manual.js <requestId> <secret>` | Calls `finalizeMint()` with a known secret |
| Process past burns | `node processPastBurns.js` | Re-scans recent blocks for unprocessed burns |
| Create Monero wallet | `node create-monero-wallet.js` | Creates a new Monero wallet for the LP; never overwrites an existing `.env` (writes `.env.generated-monero-wallet` instead) |

### Logs

The server logs to stdout with prefixed tags:
- `[Mint]` — mint processing steps
- `[Burn]` — burn processing steps
- `[Kick]` — kick/auction watcher events
- `[Chain]` — on-chain transaction submissions and confirmations
- `[Sweep]` — XMR sweep operations
- `[Recovery]` — startup recovery
- `[Resolve]` — stale mint/burn resolution
- `[Event]` — event polling

`monero-wallet-rpc` logs are written to `monero-wallet-rpc.log` in the same directory.
