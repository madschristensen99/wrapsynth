# WrapSynth Frontend

The web application for trustless XMR ⇄ wsXMR atomic swaps: permissionless access between Monero's private monetary network and Solana's public liquidity markets. wsXMR is a publicly observable Solana asset; Monero's privacy properties apply to the XMR leg and do not automatically transfer to subsequent Solana transactions. **Solana is the live track** — the devnet deployment is publicly selectable and clearly labelled. The EVM chain picker entries (BNB Chain, Base, Ethereum) serve the parked legacy reference deployments; see the repository README for why liquidity is concentrated on Solana. Live at [wrapsynth.com](https://wrapsynth.com).

**The protocol uses no trusted third-party oracle.** No transaction the frontend sends pushes or depends on an external price feed — there is no `updateOraclePrices` step anywhere in mint, burn, or co-LP flows. Off-chain market prices (CoinGecko/Yahoo) appear only as display-only USD context. Capacity, coverage, and par use the vault's collateral-unit quote and, once active, the pool's endogenous multi-window risk thresholds; co-LP fulfillment amounts are checked on-chain against pool state rather than a trusted oracle feed.

---

## Quick Start

```bash
cd frontend
npm install
# Serve locally (the included server applies clean URLs and security headers)
node serve.mjs
# or
python3 serve.py
```

Open `http://localhost:8000` — for the live Solana devnet deployment, connect a Solana wallet (Phantom, Solflare, etc.). The legacy EVM entries use an EVM wallet (MetaMask, Rabby, etc.) and prompt a network switch if needed.

No build step is required. The app uses native ES modules with vendored browser bundles.

### Requirements

- Node.js v18+ (for `npm install` of local dependencies)
- A browser with EIP-1193 wallet support (MetaMask, Rabby, etc.)
- Network: Solana devnet for the live deployment. The legacy EVM picker entries are BNB Chain (56) or Base (8453); Ethereum appears when `deployment.ethereum.json` is present.

---

## Architecture

### Module Overview

```
frontend/
├── index.html              # Landing page — chain cards, sequence diagrams
├── app.html                # Main swap UI (mint/burn/co-LP tabs)
├── account.html            # Account page (balances + on-chain history)
├── lp-vault.html           # LP vault detail page (coverage, auction state)
├── styles.css              # Global styles
├── app-styles.css          # App-specific styles
├── config.js               # Contract addresses, ABIs, network config (per-chain deployment manifests)
├── deployment.<chain>.json # Per-chain deployment manifests
└── js/
    ├── main.js             # Entry point — orchestrates flows, wallet, tab switching
    ├── ui.js               # DOM controller — all element refs, show/hide/update helpers
    ├── viemClient.js       # Viem public + wallet clients, contract read/write helpers
    ├── mintFlow.js         # Mint state machine (XMR → wsXMR, 4-step atomic swap)
    ├── burnFlow.js         # Burn state machine (wsXMR → XMR, 5-step atomic swap)
    ├── mintFlowTimers.js   # Deadline countdown + status polling for mints
    ├── burnSweep.js        # Post-finalize burn key combiner; users import keys into a Monero wallet manually
    ├── prices.js           # Display-only market prices (CoinGecko/Yahoo) — never used for protocol calls
    ├── phantomAgent.js     # Seed-based per-swap Monero key/address derivation helpers
    ├── seedManager.js      # BIP-39 seed generation + Ed25519 key derivation
    ├── seedStorage.js      # Two-layer encrypted seed persistence (IndexedDB + signature)
    ├── seedUI.js           # Seed backup/restore UI modals
    ├── moneroCrypto.js     # Ed25519 point math + Monero address derivation
    ├── moneroRpc.js        # Monero daemon RPC client (height, fee, verification)
    ├── chainPicker.js      # Chain discovery/selection UI
    ├── fundingGuide.js     # Per-chain funding checklist and acquire links
    ├── mintRecovery.js     # Dead-mint Monero recovery-key helper
    ├── coLPFlow.js         # Co-LP position manager (on-chain request/fulfill flow)
    ├── lpPanel.js          # LP vault panel UI (deposit, withdraw, setThreshold, setMaxMintWsxmr)
    ├── storage.js          # LocalStorage swap state persistence (multi-swap)
    ├── swapHistory.js      # Completed swap history
    ├── activityFeed.js     # Real-time activity feed UI
    ├── protocolStats.js    # Protocol-level stats (supply, debt, threshold-relative coverage)
    ├── dashboard.js        # Dashboard summary widgets
    ├── diagnostics.js      # Connection + config diagnostics
    ├── animations.js       # Mint/burn success animations
    ├── icons.js            # SVG icon set
    └── account.js          # Account page logic (balances + transfer history)
```

### Data Flow

```
User Browser
  │
  ├── viemClient.js ──→ selected chain (wsXmrHub via diamond proxy)
  │                      ├── readHub()  → view calls (balances, vaults, requests, auctionState)
  │                      └── writeHub() → state-changing txs (mint, burn, co-LP)
  │
  ├── phantomAgent.js/moneroCrypto.js ──→ Monero key/address derivation
  │                      ├── Generates Ed25519 key material from BIP-39 seed
  │                      ├── Computes shared deposit/claim addresses (user + LP keys)
  │                      └── Produces combined keys for manual import into a Monero wallet
  │
  └── prices.js ──→ Off-chain quote APIs (CoinGecko, Yahoo Finance)
                     └── Display-only USD values. Never feeds a transaction.
```

### Key Concepts

**Phantom Agent** — A deterministic ephemeral Monero wallet generated per-swap from a BIP-39 seed phrase. The seed is encrypted with a non-extractable browser key (IndexedDB) plus a wallet signature, making it EIP-7702 safe. See [Seed Storage Design](../docs/SEED_STORAGE_IMPLEMENTATION.md) for details.

**Effective collateral-unit threshold** — Every vault declares `thresholdSharesPerWsxmr`: normalized collateral per 1e8 wsXMR. This is an LP quote/floor, not a protocol-verified solvency proof. When endogenous risk is active, mint coverage uses the stricter of the quote and the market-priced 150% threshold; liquidation uses the 120% lowest-window threshold. Request snapshots (`thresholdAtReady`/`thresholdAtRequest`) record the effective collateral-unit rate used for par settlement.

**Mint Flow** (XMR → wsXMR) — 4-step atomic swap:
1. `initiateMint` — user posts Ed25519 commitment + griefing deposit; capacity is checked at the effective coverage threshold, not merely the LP's static quote
2. LP provides keys + locks key bond → user sends XMR to shared deposit address
3. LP confirms receipt → `setMintReady` (bond locks `par × 110%` at `thresholdAtReady`)
4. User reveals secret → `finalizeMint` → wsXMR minted

**Burn Flow** (wsXMR → XMR) — 5-step atomic swap:
1. `requestBurn` — user escrows wsXMR, posts hash commitment + Monero destination; vault locks proportional par collateral at the effective rate snapshotted as `thresholdAtRequest` + reward
2. LP proposes hash + sends XMR → `proposeHash`
3. User confirms Monero lock → `confirmMoneroLock`
4. LP reveals secret → `finalizeBurn` → wsXMR burned, collateral released
5. User combines the private keys, imports them into a Monero wallet (GUI/Feather “Restore from keys”), and sweeps the XMR there

**Auction liquidation** — Vault cards show `auctionState` (phase: GRACE / OPEN_DELAY / ACTIVE / ENDED, or FROZEN). Kicks are bonded; as the Dutch collateral offer ascends 5%→100%, `bid(vault)` pays the full remaining debt for X(t)% of the offered collateral. The contracts also expose partial-debt slices via `bid(vault, wsxmrAmount)` for objectively triggered `ACTIVE` endogenous auctions; fallback bonded challenges remain whole-debt. The current frontend/seeded-keeper path uses the whole-debt compatibility bid.

**Co-LP** — Users pair wsXMR with LP vault collateral 100% on-chain: the user escrows wsXMR via `requestCoLP`, and the LP server watches `CoLPRequested` events and fulfills on-chain via `fulfillCoLP` using the pool reference tick/range rules, with `cancelCoLPRequest` refunding unfulfilled requests. All new protocol co-LP positions are full-range canonical liquidity. Users are not exposed to separate oracle-eligibility classes; legacy oracle-co-LP entry points are operator/compatibility paths only. The `coLPFlow.js` module handles capacity checks, on-chain requests, position opening, fee collection, and unwinding.

---

## Configuration

The frontend is multi-chain: `config.js` holds a registry of supported chains, each lazily loading its own `deployment.<key>.json` manifest (e.g. `deployment.bnb.json`). A chain appears in the picker only when its manifest exists and passes the current endogenous-CDP validation checks; the chain choice is persisted in localStorage and shareable via `?chain=` deep links. Robinhood is not currently registered here even though contract deployment tooling exists.

Contract addresses and validation rules are loaded directly from `deployment.<chain>.json` manifests by `js/config.js` and copied into the mutable per-chain `CONTRACTS` object when the active chain changes. Per-chain swap state is namespaced so history doesn't bleed across deployments. The prior Gnosis manifest is preserved as `deployment.gnosis.json` for historical reference only.

Manifest structure (per chain):

```json
{
  "network": "bnb",
  "chainId": 56,
  "riskModel": "endogenous-multi-window-twap-gated-cdp",
  "endogenousRisk": {
    "pool": "0x...",
    "minLiquidity": "...",
    "minDepthValue": "...",
    "windowsSeconds": [7200, 21600, 86400]
  },
  "deploymentFloors": {
    "minThreshold": "...",
    "kickBondMin": "...",
    "bootstrapGlobalDebtCap": "...",
    "bootstrapVaultDebtCap": "..."
  },
  "collateralAddress": "0x...",
  "wsXMR": "0x...",
  "wsXmrHub": "0x...",
  "liquidityRouter": "0x...",
  "pool": "0x...",
  "facets": {
    "VaultFacet": "0x...",
    "MintFacet": "0x...",
    "BurnFacet": "0x...",
    "BurnSettlementFacet": "0x...",
    "LiquidationAuctionFacet": "0x...",
    "CoLPFacet": "0x...",
    "OracleLPFacet": "0x...",
    "VaultViewFacet": "0x...",
    "MintViewFacet": "0x...",
    "CoLPPositionFacet": "0x...",
    "CoLPRequestFacet": "0x...",
    "LiquidationBackstopFacet": "0x...",
    "LiquidationKickFacet": "0x..."
  }
}
```

Validation requires the six core facets (`Vault`, `Mint`, `Burn`, `BurnSettlement`, `LiquidationAuction`, `CoLP`). Fresh hardened deployment manifests also record oracle-LP, co-LP request/position, split-view, kick, and backstop facet addresses for operators.

---

## LP Server Integration

The frontend is fully on-chain — it makes **no calls to the LP server**. The
LP server watches chain events independently (`lp-server-js/`); the frontend
discovers mint/burn state by reading contracts directly and picks up LP keys
and deposit addresses on-chain. There is no `LP_SERVER_CONFIG` and no
`lpClient.js` — do not reintroduce them.

---

## Pages

| Page | File | Purpose |
|------|------|---------|
| Landing | `index.html` | Chain cards, protocol stats, sequence diagrams |
| Swap | `app.html` | Main interface — mint, burn, co-LP tabs |
| Account | `account.html` | Wallet balances, wsXMR transfer history, pending returns |
| LP Vault | `lp-vault.html` | LP vault detail — effective coverage, auction state, configuration |

---

## Dependencies

| Package | Purpose |
|---------|---------|
| `viem` (via CDN) | EVM client — contract reads/writes, ABI encoding |
| `monero-ts` | Legacy npm dependency entry — no longer the browser sweep mechanism; Monero key/address derivation is local and claim keys are imported into an external wallet |
| `@noble/ed25519` (via CDN) | Ed25519 point arithmetic for shared address computation |
| `qrcode` | QR code generation for deposit addresses |
| `ethers` | Used by `lp-server-js`; frontend uses viem instead |

All imports are ES module `import` statements — no bundler needed. Viem and noble/ed25519 are loaded from `esm.sh` CDN.

---

## Development Notes

- **No build step**: The app runs directly as static files with native ES modules
- **Cache busting**: UI module imports use `?v=3.x` query params to bust browser cache on updates
- **State persistence**: Active swaps are saved to `localStorage` (key: `wrapsynth_active_swaps_v2`) so users can resume after page refresh
- **Wallet transport**: `viemClient.js` prefers MetaMask for RPC reads (bypasses CORS/rate limits), falls back to HTTP RPCs if wallet is locked
- **Manual XMR claim**: the browser derives/combined claim keys, but does not run an in-browser WASM Monero wallet sweep; users import the keys into GUI/Feather using “Restore from keys”
- **Normalized collateral**: `collateralShares`, `lockedCollateral`, `deployedCollateral`, thresholds, and all hub-returned collateral figures are 18-decimal normalized units — `/1e18` gives human collateral on every chain, regardless of the token's native decimals
