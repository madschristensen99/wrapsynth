# ⛴️ WrapSynth

**A trust-minimized cross-chain ferry for Monero. wsXMR deploys per-chain on BNB Chain (QQQB collateral), Base (native USDC), and Ethereum mainnet (DAI); Robinhood Chain (SPY) contract tooling exists but frontend/ops activation is pending. Atomic mint/burn execution is enforced by Ed25519 key-reveal swaps, while collateral risk is gated by each deployment's own wsXMR/collateral market — one interface, pick your chain.**

🌐 **[wrapsynth.com](https://wrapsynth.com)**

WrapSynth brings Monero's anonymity set to DeFi and DeFi liquidity to Monero. Users swap XMR for wsXMR through atomic-swap mechanics enforced on-chain: LPs post collateral, mint/burn settlement is gated by Ed25519 secret reveals verified on-chain, and timeout-based collateral slashing protects both sides. Each chain runs an independent wsXMR deployment; there is no bridging between them.

**The protocol uses no trusted third-party oracle.** It does not read Chainlink, RedStone, Pyth, or an oracle-operator key. Atomic execution is price-independent. Collateral risk is separate: once the deployment's own wsXMR/collateral V3 pool has enough sustained readable liquidity and canonical manipulation-cost security, its multi-window TWAP gates minting and liquidation triggers. Canonical liquidity is one uniform full-range protocol-liquidity class: normal co-LP can bootstrap it, externally funded canonical LP receives the same weight, and one explicit circularity haircut applies because independence cannot be proven on-chain. Ordinary external or concentrated market-making liquidity may help trading but receives no canonical security credit. The endogenous pool oracle never sets a collateral seizure price — Dutch auctions remain the execution-price discovery mechanism. Before activation, the protocol runs in hard-capped static/bootstrap fallback mode.

---

## 🚀 Status: endogenous-CDP migration — redeployment in progress

- ✅ **Hardened endogenous-CDP implementation present** — multi-window market-priced collateral gating layered on top of third-party-oracle-free atomic execution; production auction-liquidity validation and Solana parity remain open
- ✅ Base/BNB/Ethereum/Robinhood mock+fork suites compile and pass in CI-style local runs; see `ethereum/README.md` for current exact counts
- ✅ Base native-USDC deployment/scaling coverage included
- 🔄 Fresh deployments pending for BNB, Base, and Ethereum; Robinhood contract deployment tooling is present but frontend/ops activation is pending
- 🔄 Solana port in development (`solana/`)

### Why no trusted third-party oracle

- RedStone public pull gateways are being sunset; Pyth Hermes requires a paid key
- Third-party XMR feeds are a censorship and availability liability for a privacy protocol
- Atomic completion/refund correctness does not depend on external prices
- Collateral risk still needs objective market pricing in a fungible issuance network; the protocol sources that pricing endogenously from its own deep pool rather than a trusted feed operator

Market prices are used conservatively: multi-window endogenous pricing decides when new risk may be created or challenged, while auctions decide the actual collateral execution price.

### Deployment manifests

Per-chain manifests live at `frontend/deployment.<chain>.json` and `ethereum/deployments/<chain>-deployment.json` after each `npm run deploy -- <chain>` deploy-only run. That entry point never sends post-deployment live test transactions; `npm run deploy:test -- <chain>` is the explicit disposable-beta smoke-test variant. See [`ethereum/README.md`](./ethereum/README.md) for deploy instructions.

---

## 🏗️ Architecture

### Hub + Facet (Diamond-style)

All protocol state and collateral live in a single contract, **wsXmrHub**, which dispatches calls to stateless logic facets via a selector → facet table:

- The Hub owns all state (`wsXmrStorage`), holds all collateral, and is the only address authorized to mint/burn wsXMR
- Facets contain logic only and access state through the Hub; only registered facets can mutate state
- Hub self-call provenance (`msg.sender == address(this)`) gates token/collateral control paths, preventing facet logic from moving hub assets outside the hub's dispatch path while keeping diamond-routed views staticcall-compatible

```
                      ┌────────────────────────────┐
                      │         wsXmrHub           │
                      │  state · collateral · token │
                      │  selector → facet dispatch  │
                      └──────────┬─────────────────┘
                                 │
   Core mutation facets: Vault · Mint · Burn · BurnSettlement · CoLP · OracleLP
   Co-LP support:      CoLPRequest · CoLPPosition
   Liquidation facets:   LiquidationKick · LiquidationAuction · LiquidationBackstop
   Split view facets:    VaultView · MintView
```

### Key components

- **Ed25519 on-chain verification** — atomic swap secrets are Ed25519 scalars; the contract computes `scalarMultBase(secret)` and checks it against the user's commitment, binding settlement to the same key material used on the Monero side
- **Per-chain collateral** — LP vaults hold the chain's collateral asset raw (QQQB on BNB, native USDC on Base, SPY on Robinhood, DAI on Ethereum), normalized to 18-decimal units at the contract boundary. No share tokens, no yield wrappers, no `convertToAssets`
- **Endogenous market-risk engine** — the wsXMR/collateral pool supplies 2h/6h/24h TWAP samples. Minting uses the highest window at 150% coverage; liquidation triggering uses the lowest window at 120%. Activation has two gates: raw readability liquidity (time-weighted and capped by current active liquidity) plus sustained directional manipulation-cost security measured against canonical full-range protocol liquidity. All canonical liquidity receives one uniform circularity haircut; manipulation resistance relies on conservative scaling, public defense time, and open-market response rather than unprovable liquidity provenance
- **LP-declared threshold** — `thresholdSharesPerWsxmr` remains the vault's settlement quote and a floor under its own terms: normalized collateral per 1e8 wsXMR. When endogenous pricing is active, the market-priced mint requirement can raise the effective coverage threshold above that quote
- **Bonded kick + Dutch haircut auction** — the endogenous engine determines whether a vault is objectively liquidatable; the auction determines execution price. Anyone posts a bond to `kick()` an eligible vault; the LP gets a public defense window to restore coverage or correct manipulated market pricing. Before auction opening the objective trigger is rechecked, so successful market defense cancels the kick. If uncancelled, a Dutch auction offers the vault's collateral at a share X(t) ascending from 5% → 100%; `bid(vault)` remains the whole-debt compatibility path; `bid(vault, wsxmrAmount)` supports partial-debt slices for objectively triggered `ACTIVE` endogenous auctions, while fallback bonded challenges remain whole-debt. No-bid vaults freeze rather than drain; `reauction`/`backstopVault` are the rescue paths
- **Co-LP liquidity router** — `wsXMRLiquidityRouter` deploys vault collateral as V3 liquidity (PancakeSwap on BNB, Uniswap on Base/Robinhood/Ethereum) paired against user-supplied wsXMR through on-chain `requestCoLP` escrow and LP `fulfillCoLP` execution. Every new protocol co-LP position is full-range canonical liquidity and contributes to the single uniform oracle-security measure. Externally funded direct canonical LP (`depositOracleLP`) is counted identically after the same circularity haircut; concentrated market-making outside the protocol can improve trading but receives no canonical security credit
- **LP server** (`lp-server-js/`) — headless event-driven daemon with zero HTTP endpoints; it monitors on-chain events, manages Monero RPC, fulfills Co-LP requests, finalizes mints/burns, and watches for kicks on its own vault (with optional seeded bidding)

---

## 📖 How It Works

### Minting (XMR → wsXMR)

1. **`initiateMint`** — user posts a claim commitment (Ed25519 point) and griefing deposit; the vault must have enough free collateral for the mint key bond while still covering its other debt/pending/inter-LP obligations at the effective coverage threshold. When active, the endogenous market-priced mint requirement overrides too-low self-quotes
2. User sends XMR to the LP's shared Monero address
3. **`setMintReady`** — LP confirms XMR receipt on-chain; the vault's key bond locks at `par × 110%` (par = amount × threshold snapshot `thresholdAtReady`)
4. **`finalizeMint`** — user reveals the secret scalar; the contract verifies `scalarMultBase(secret)` matches the commitment, mints wsXMR (minus the LP's mint fee), and refunds the deposit

### Burning (wsXMR → XMR)

1. **`requestBurn`** — user locks wsXMR and posts a hash commitment with their Monero destination; the vault locks proportional par collateral at the effective threshold snapshotted as `thresholdAtRequest` (~1.3× free × wsxmr/debt cap) plus the burn reward, and a deadline starts
2. **`proposeHash`** — LP posts its secret commitment and Monero public keys, then sends XMR to the shared burn address
3. The user independently verifies the amount, destination, commitment/key binding, and confirmations, then calls **`confirmMoneroLock`**
4. **`finalizeBurn`** settles with the LP secret reveal, burning the wsXMR and releasing collateral at par (`thresholdAtRequest`)
5. Escape hatches:
   - **`abortBurn`** — clean unwind before settlement, returning wsXMR to the user
   - **`claimSlashedCollateral`** / **`forceSettleBurn`** — if the LP misses the deadline, the user seizes the locked collateral at the threshold locked at request time

### Liquidation (no trusted third-party oracle)

- **`kick(vault)`** — when endogenous pricing is active, anyone may post a bond to challenge a vault that is below its market-priced liquidation coverage. During `GRACE`, `depositCollateral` or `repayDebt` by the LP can cancel the kick only if coverage is objectively restored
- **`openAuction(vault)`** — after grace (and a bid-lock delay), in-flight burns settle and co-LP positions unwind so the offered collateral is clean; the Dutch collateral share X(t) starts at 5% and ascends to 100%
- **`bid(vault)` / `bid(vault, wsxmrAmount)`** — the compatibility bid pays the vault's full remaining wsXMR debt and receives X(t)% of the remaining offered collateral. Objectively triggered `ACTIVE` endogenous auctions also accept partial-debt slices; fallback bonded challenges remain whole-debt. In static fallback mode, a final clearing X* ≤ 80% treats the kick as wrongful and pays the bond to the LP; once the objective endogenous trigger is active, the kick itself is already market-proven
- **No bid** — the vault freezes (never drains). `reauction` can retry price discovery once; `backstopVault` lets a healthy LP assume the debt + collateral as the manual escape

### For Liquidity Providers

1. Create a vault and deposit the chain's collateral asset via **VaultFacet**
2. Set the vault's terms: `setThreshold` (collateral per wsXMR settlement quote/floor), `setMaxMintWsxmr` (optional cap), `setVaultMarketMetrics` (mint fee / burn reward bps)
3. Optionally deploy collateral into the co-LP V3 position via the router
4. Run the LP server to serve mint/burn flow automatically — including the kick watcher that alerts (or auto-cancels during grace) if your vault is kicked
5. Keep collateral comfortably above both the static coverage requirement and the active market-priced requirement; `isVaultLiquidatable` is the objective liquidation view when endogenous pricing is active

---

## 🔐 Security

### Review history

The protocol has been through **two rounds of security review**, with all critical and high-severity findings resolved and locked in by regression tests (`BaseAuditRegressionTest.t.sol` and per-chain replicas). Notable findings fixed:

- **Delegate-context reentrancy** in the hub dispatch path — closed by requiring privileged hub asset/token entry points to be invoked through the hub itself (`msg.sender == address(this)`)
- **Inverted bad-debt socialization** logic in the liquidation flow (now: bad debt is absorbed by the auction bidder's discount, never socialized)
- **Burn flow redesign** — the original single-path burn was replaced with the `requestBurn` / `abortBurn` / `claimSlashedCollateral` state machine to remove griefing and stuck-funds paths
- **Open-ended deployer privileges** — the hub/token deployer held two permanent admin hooks
  (`wsXMR.replaceHub()`, `wsXmrHub.addSelectors()` / `removeSelectors()`) that could repoint the
  token at an arbitrary minter or add/brick facet routes at any time after launch. Both are now
  closed by a **one-way `lockHub()` / `lockDeployer()`** pair that the deployment script calls as
  its final step, so the admin key is permanently powerless once setup completes.

### Admin surface

| Power | Holder | Reachable after `lockDeployer()` / `lockHub()` |
|---|---|---|
| `registerFacets` | hub `deployer` | ❌ no (and already one-time) |
| `addFacet` (additional facets e.g. BurnSettlementFacet) | hub `deployer` | ❌ no |
| `addSelectors` / `removeSelectors` | hub `deployer` | ❌ no |
| `setLiquidityRouter` / `setExternalAddresses` | hub `deployer` | ❌ no |
| `wsXMR.replaceHub` / `setHub` | token `_deployer` | ❌ no |

✅ **Production deployments execute `lockHub()` / `lockDeployer()` as their final step** (Base beta deployments may explicitly opt out with `SKIP_FINAL_LOCK=true`, which must be disclosed as admin-upgradable) — the
deployer key can no longer repoint the minter, alter facet routes, or change the
endogenous risk configuration. There is no trusted oracle-updater key.

### Testing

- Per-chain Foundry suites (`test/Base*.t.sol`, `test/Bnb*.t.sol`, `test/Robin*.t.sol`) — mock-collateral unit/integration suites plus real-collateral fork suites
- `*AuditRegressionTest.t.sol` — security regression tests including the ported kick→auction bad-debt path
- `*MintBurnCoverage`, `*VaultFacetCoverage`, `*SecurityGuardTest`, `*ForkTest` — full lifecycle, timeouts, slashing, auctions
- Co-LP fork tests against BNB Chain mainnet state (`test/`)

### Honest risk disclosure

⚠️ This is early-stage protocol software. Reviews to date do not eliminate risk:

- No formal verification yet
- When endogenous pricing is inactive, LP-declared/static thresholds are the only collateral floor and are weaker than full market-priced enforcement
- The endogenous pool oracle can still be manipulated if canonical liquidity is insufficient or if honest market participants fail to defend the pool during the public challenge window. The uniform circularity haircut, sustained-depth activation, manipulation-cost scaling, defense recheck, and multi-window asymmetric pricing reduce manipulation risk but do not eliminate it
- Partial-debt bids are implemented only for objectively triggered `ACTIVE` endogenous auctions; fallback bonded challenges remain whole-debt, and competitive auction liquidity is not guaranteed during stress
- Backing XMR is controlled by independent LPs off-chain. Collateral compensates users for nonperformance but cannot physically prevent LP theft or key loss
- LP-side Monero payment confirmation is an off-chain step; the protocol's protection is economic (collateral slashing), not cryptographic proof of XMR transfer
- **LP liveness is assumed.** Only the LP can attest a Monero deposit (`setMintReady`) or release a user's XMR from the shared 2-of-2 address (by revealing `lpSecret`). After a mint timeout the LP has `LP_CLAIM_WINDOW_BLOCKS` (~1 hour at the deployment's block time) to reveal; a live LP always will — it earns the parked griefing deposit and loses nothing. If the LP is unresponsive past the window, the key bond is slashed to the user (`reclaimParkedDeposit` / `sweepUnclaimedExpiredMint`). This means an LP outage longer than the window forfeits the bond even for mints where the user never sent XMR — the chain cannot distinguish a real deposit from a phantom one
- Use amounts you can afford to lose

---

## 🛠️ Development

### Prerequisites

Node.js v18+, Foundry.

```bash
git clone https://github.com/madschristensen99/wrapsynth.git
cd wrapsynth/ethereum
npm install
cp .env.example .env   # add PRIVATE_KEY and per-chain RPC URLs (BNB_RPC_URL, BASE_RPC_URL, ROBINHOOD_RPC_URL, ETH_RPC_URL)

# Compile + test
forge build
forge test --fork-url $BASE_RPC_URL   # per-chain suite
```

### Run the LP server

```bash
cd lp-server-js
npm install
node server.js   # see README for config
```

### Solana (experimental devnet only)

The Solana port is not part of the Base beta and is hidden from normal chain discovery because it is still experimental. Developers can explicitly unlock it in the frontend with `?experimental=1`; the Solana LP node is headless like the EVM daemon.

```bash
cd solana/anchor-program
anchor build && anchor test
```

---

## 📁 Repo Layout

```
wrapsynth/
├── ethereum/
│   ├── contracts/
│   │   ├── core/             # wsXmrHub, wsXmrStorage
│   │   ├── facets/           # Core, oracle-LP, liquidation, and split view/position facets
│   │   ├── router/           # wsXMRLiquidityRouter (co-LP V3)
│   │   ├── Ed25519.sol       # On-chain Ed25519 scalar mult
│   │   └── wsXMR.sol         # ERC-20 (8 decimals, matching XMR)
│   ├── script/               # Deploy{Bnb,Base,Robinhood,Ethereum}.s.sol
│   ├── scripts/              # Operational JS (deployAndTestAll, testFullCycle*, …)
│   └── test/                 # Per-chain Foundry suites
├── lp-server-js/             # LP automation (mints, burns, kick watcher)
├── solana/anchor-program/    # Solana port (Anchor)
├── frontend/                 # Web app
└── docs/                     # Current risk/deployment docs plus historical decision records
```

---

## 🔮 Roadmap

The strategy is parallel collateral experiments across chains — deploy everywhere, let the market decide which venues get traction. Each deployment pairs wsXMR with a different collateral asset, spanning the censorship-resistance spectrum from native gas tokens to issuer-custodied tokenized equities.

| Chain | Collateral | Collateral type | Status |
|---|---|---|---|
| BNB Chain | QQQB (bStocks tokenized Nasdaq) | Tokenized equity | 🔄 Redeploying (endogenous CDP) |
| Base | Native USDC | Issuer-controlled USD stablecoin | 🔄 Redeploying (endogenous CDP) |
| Robinhood Chain | SPY (Robinhood tokenized S&P 500) | Tokenized equity | 🧰 Contract/test tooling present; frontend/ops activation pending |
| Ethereum | DAI (MakerDAO USD stablecoin) | Stablecoin | ✅ Fork tests passing; deployment pending |
| Solana | USDC-compatible 6-decimal SPL collateral (devnet substitute now; mainnet USDC planned in the beta runbook) | Issuer-controlled USD stablecoin | 🧪 Experimental devnet only — hidden in the production UI |
| HyperEVM | sUSDe (HyperLend) | Yield-bearing stablecoin | ⛔ Deprecated — removed from repo |
| Gnosis | sDAI | Yield-bearing stablecoin | ⛔ Beta (superseded) |

- 🔄 Additional LP onboarding + deeper liquidity
- ⏳ Third-party audit + bug bounty ahead of broader scaling

The endogenous model removes trusted third-party price operators from consensus: atomic execution is cryptographically enforced, market-priced collateral admission/liquidation is gated by deep on-chain pool history, and collateral execution is resolved by bonded auction. LP quotes still define settlement terms and act as a floor, but cannot undercut active market-priced mint requirements.

---

## 📚 Documentation

- [Endogenous oracle hardening spec](./docs/ENDOGENOUS_ORACLE_HARDENING_SPEC.md) — production target design
- [BNB QQQB and Base USDC deployment parameters](./docs/ENDOGENOUS_CDP_BNB_BASE.md) — current EVM deployment guide
- [CDP + TWAP decision record](./docs/CDP_TWAP_DECISION.md) — why the endogenous-CDP direction was chosen
- [Solana mainnet beta runbook](./docs/MAINNET_BETA_RUNBOOK.md) and [Solana invariant review](./docs/SOLANA_CDP_INVARIANTS.md)
- [Funding guide](./docs/FUNDING.md) — what assets each chain needs and where to get them
- Historical design records: [oracle-free migration spec](./docs/ORACLE_FREE_MIGRATION_SPEC.md), [bonded-kick auction design](./docs/AUCTION_LIQUIDATION.md), [live-but-insolvent LP gap analysis](./docs/LIVE_INSOLVENT_LP_GAP.md)
- [Sequence diagrams](./docs/sequenceDiagrams.md) — mint/burn/auction flows
- [Seed storage design](./docs/SEED_STORAGE_IMPLEMENTATION.md)
- [Ethereum contracts](./ethereum/README.md)
- [LP server](./lp-server-js/README.md)
- [Frontend](./frontend/README.md)

---

## ⚠️ Disclaimer

Experimental protocol software provided "as is." It has undergone security review but not formal third-party audit certification or formal verification. The developers assume no liability for losses. Interact at your own risk.

## 💜 Donations

If you find WrapSynth useful, consider supporting the project:

**XMR:** `83PvXnBHDNmN4TtRdKXMr4Vq1uHerTthZDRjrTG4hMUyeLSd7pNYwM31eCmDdX9D3F61FsdA2XvTmT92eQzqWFwR9CJ4gb8`

---

## 📄 License

MIT

---

Built with ❤️ for privacy and decentralization
