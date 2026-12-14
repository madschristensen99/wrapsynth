# wsXMR - Wrapped Monero (multi-chain endogenous CDP)


> **⚠️ LEGACY EVM DOCUMENT — not the live track.** The active deployment is the
> Solana program (`solana/anchor-program`, devnet live, mainnet-beta in progress).
> The multi-chain EVM strategy was parked because the endogenous oracle's
> manipulation resistance requires liquidity concentrated in one deep pool on one
> chain, and EVM's approve-then-act token flow is unacceptable UX. This document
> is retained as reference for the hardened EVM implementation in `ethereum/`.
A trust-minimized protocol for wrapping Monero (XMR) using a diamond proxy pattern with LP-backed minting and burning. Target chains: **BNB Chain** (QQQB collateral), **Base** (native USDC collateral), **Robinhood Chain** (SPY collateral), and **Ethereum mainnet** (DAI collateral). Robinhood contract/deployment tooling exists, but it is not currently exposed in the production frontend chain picker or active operations; treat it as activation-pending.

**The protocol uses no trusted third-party oracle.** Atomic execution is price-independent. Collateral risk is gated by the deployment's own wsXMR/collateral V3 pool once enough sustained depth exists, with current active liquidity capping stale historical samples. All new protocol co-LP is full-range canonical liquidity and can bootstrap oracle security. The oracle deliberately applies one circularity haircut to all canonical liquidity instead of pretending provenance or independence is provable on-chain: 2h/6h/24h TWAP windows gate minting and liquidation, while Dutch auctions remain the sole collateral-execution price mechanism. Before endogenous activation, vault/static thresholds provide the fallback floor.

## 🚀 Deployments

Fresh endogenous-CDP deployments are pending on the active chains. Robinhood deployment/test tooling is present, but frontend/ops activation is pending. Per-chain deploy:

```shell
# BNB Chain (chain 56) — QQQB collateral
npm run deploy -- bnb

# Base (chain 8453) — native USDC collateral
npm run deploy -- base

# Robinhood (chain 4663) — SPY collateral
npm run deploy -- robinhood

# Ethereum mainnet (chain 1) — DAI collateral
npm run deploy -- ethereum
```

Each script deploys the full stack — a CREATE2-mined `0xB00F…` vanity `wsXMR` token, `wsXmrHub` (with `MIN_THRESHOLD` immutable), the full facet set (vault/mint/burn/co-LP/oracle-LP/liquidation plus split support facets), `wsXMRLiquidityRouter`, and the V3 pool — registers facets, initializes the pool, configures the endogenous risk pool, and executes `lockHub()`/`lockDeployer()` as its final step so deployer powers are permanently disabled. On Base only, `SKIP_FINAL_LOCK=true` deliberately leaves those powers unlocked for an explicitly admin-upgradable beta deployment; do not use it for production. The Ethereum script also deploys the auxiliary `Ed25519Helper` used by the operational smoke scripts. The `npm run deploy -- <chain>` entry point is deploy-only: it writes both `deployments/<chain>-deployment.json` and `frontend/deployment.<chain>.json`, and deliberately does not send post-deploy live test transactions. `npm run deploy:test -- <chain>` is the explicit dangerous smoke-test variant for disposable beta deployments.

Required env: `PRIVATE_KEY`, the chain RPC var (`BNB_RPC_URL`, `BASE_RPC_URL`, `ROBINHOOD_RPC_URL`, `ETH_RPC_URL`), deliberate nonzero `ENDOGENOUS_MIN_LIQUIDITY` / `ENDOGENOUS_MIN_DEPTH_VALUE` activation floors, and either nonzero `BOOTSTRAP_GLOBAL_DEBT_CAP` / `BOOTSTRAP_VAULT_DEBT_CAP` or explicit `ALLOW_BOOTSTRAP_MINTING_DISABLED=true`. `ENDOGENOUS_MIN_LIQUIDITY` is the minimum worst-window V3 raw liquidity readability floor. Despite its name, `ENDOGENOUS_MIN_DEPTH_VALUE` is a normalized-collateral-denominated directional oracle-security floor compared against uniform canonical-liquidity manipulation-cost estimates — not raw pool TVL — so the appropriate magnitude depends on the collateral asset and expected liquidity mix. Scan keys such as `BSCSCAN_API_KEY`/`ETHERSCAN_API_KEY` are needed for `--verify`. The deploy script uses a fixed initial XMR input of **$420** (override with `XMR_INITIAL_PRICE_USD`) and fetches live collateral prices **off-chain** to initialize the V3 pool's starting tick and, on BNB, to derive an anti-dust static floor when `MIN_THRESHOLD` is unset. On Base, USDC is the dollar numeraire. These are deploy-time inputs, not runtime third-party oracle reads. See `../docs/ENDOGENOUS_CDP_BNB_BASE.md` for chain-specific QQQB/USDC parameter guidance.

Notes:
- Deploy scripts require `node` for CREATE2 vanity-salt mining. BNB also requires `curl` and `jq` for the off-chain collateral-price fetch used in pool initialization/static-floor derivation.
- Robinhood verification: `forge verify-contract` cannot resolve chain 4663 — generate `--show-standard-json-input` and POST it to `https://api.etherscan.io/v2/api?chainid=4663` with the unified scan API key.
- Ethereum timing caveat: timeout/auction constants are block-count based and were originally calibrated for faster chains. On Ethereum mainnet (~12s blocks) the same constants represent much longer wall-clock periods; changing that is a separate production-parameter decision, not part of the DAI port.
- Very small co-LP positions (<~500 wei of paired collateral) revert on the router's slippage floor due to wei rounding — keep test deposits above dust.

### Admin privilege lock

`wsXMR.lockHub()` permanently disables `setHub`/`replaceHub`; `wsXmrHub.lockDeployer()` permanently disables every `onlyDeployer` action (`registerFacets`, `addSelectors`, `removeSelectors`, `setLiquidityRouter`, `setExternalAddresses`, and endogenous risk configuration). Both are called as the final deploy step — regression-tested in `*SecurityGuardTest.t.sol`. There is no trusted `setPriceUpdater` role.

## 🏗️ Architecture

```
                      ┌────────────────────────────┐
                      │         wsXmrHub           │
                      │  state · collateral · token │
                      │  selector → facet dispatch  │
                      └──────────┬─────────────────┘
        ┌──────────┬─────────┬──┴──────┬──────────────┬─────────┬────────────────┐
   Core mutation facets: Vault · Mint · Burn · BurnSettlement · CoLP · OracleLP
   Co-LP support:      CoLPRequest · CoLPPosition
   Liquidation facets:   LiquidationKick · LiquidationAuction · LiquidationBackstop
   Split view facets:    VaultView · MintView
```

- **wsXmrHub / wsXmrStorage** — single owner of all state and collateral. Privileged facet entry is guarded by hub self-call provenance (`msg.sender == address(this)`) rather than EIP-1153 transient storage, so diamond-routed view functions remain usable under `eth_call`/`staticcall`. A handful of views (`getVault`, `getVaultDebt`, `getMintCapacity`, `auctionState`, …) are also implemented directly on the hub for frontend/test ergonomics.
- **VaultFacet** — vault lifecycle, raw collateral deposits/withdrawals (normalized to 18-dec at the boundary), `setThreshold`, `setMaxMintWsxmr`, `repayDebt`, and coverage-gated kick-cancel hooks (`depositCollateral`/`repayDebt` cancel a kick during grace only if coverage is restored).
- **MintFacet** — the atomic mint state machine; capacity checks are `(debt + pending + mint) × effective coverage threshold ≤ free collateral`; when endogenous pricing is active the market-priced 150% requirement can override low self-quotes. The LP's key bond locks `par × 110%` at `setMintReady`.
- **BurnFacet** — proportional par collateral locks (`~1.3 × free × wsxmr/debt` cap) plus the burn reward; settlement pays par at `thresholdAtRequest`.
- **LiquidationKickFacet** — bonded `kick` and one-shot `reauction` initiation. In `ACTIVE` endogenous confidence the kick must be objectively justified by market-priced liquidation coverage plus vault-specific canonical manipulation-cost requirements; below that confidence it remains a fallback bonded challenge rather than solvency proof. Before auction opening the trigger is rechecked, so successful market defense during the public grace window cancels the kick.
- **LiquidationAuctionFacet** — `openAuction` (settles in-flight burns + unwinds co-LP first), `bid` (Dutch collateral offer 5%→100%; whole-debt fallback bids and partial endogenous bids), and `resolveKick`/freeze handling.
- **LiquidationBackstopFacet** — `backstopVault` rescue for frozen vaults plus auction display views such as `auctionState`/`getKickBond`, split for EIP-170 size headroom.
- **BurnSettlementFacet** — burn completion/refund/recovery paths split out of `BurnFacet` so every deployed facet stays below the EIP-170 runtime size limit; selectors are routed through the same hub-facing burn ABI
- **CoLPFacet / CoLPRequestFacet / CoLPPositionFacet** — on-chain co-LP split across direct opening/configuration, request escrow/fulfillment, and position lifecycle/views. Direct `userOpenCoLP` is LP-only; third parties escrow wsXMR through `requestCoLP` and the LP fulfills on-chain via `fulfillCoLP` with value-matched amounts and a reference tick. No HTTP or off-chain quote channel exists. Range/market state comes from the pool's own `slot0.sqrtPriceX96`. In the simplified model every new protocol co-LP position is full-range canonical liquidity and is counted uniformly in oracle security. Concentrated market-making may exist outside the protocol but receives no canonical security credit. Legacy oracle-eligible co-LP entry points remain only as stricter unbonding compatibility paths; they receive no separate security weight.
- **OracleLPFacet** — externally funded direct oracle liquidity (`depositOracleLP`) with explicit unbonding. It is counted in the same uniform canonical-liquidity class as protocol co-LP; it receives no independence or provenance bonus.
- **Split view facets** — `VaultViewFacet` and `MintViewFacet` hold read-only logic split for EIP-170 size headroom. Selector routing through the hub makes the facet split invisible to callers.

### Units

- wsXMR amounts: **8 decimals** (matching XMR)
- Collateral at the contract boundary: **18-dec normalized units** (raw token × collateralScale). Human collateral = `units / 1e18` on every chain
- `pendingReturns`: **raw token units** (withdrawals transfer raw tokens)
- Threshold: normalized collateral per **1e8** wsXMR → `par = wsxmrAmount × threshold / 1e8`

## 🧪 Testing

Per-chain Foundry suites fork their chain and deploy the full stack. Mock suites use an 18-decimal mock collateral; fork suites (`*ForkTest`) exercise the real collateral token and V3 pool.

| Suite family | Coverage |
|---|---|
| `*MockTest`-family coverage files (`*MintBurnCoverage`, `*VaultFacetCoverage`, `*SecurityGuardTest`, `*LibraryCoverage`, `*CoLPTest`, …) | Unit/integration against mock collateral on a local Anvil fork |
| `*AuditRegressionTest` | Security regressions: delegate-context reentrancy, decimal handling, debt-index consistency, kick→auction bad-debt settlement |
| `*E2E*` suites | Full mint → burn → co-LP → withdraw cycles, timeouts, slashing, kick/auction lifecycle |
| `*ForkTest` | Real collateral token (QQQB on BNB, SPY on Robinhood, DAI on Ethereum) + real V3 pool; Base has dedicated native-USDC deployment/scaling/co-LP coverage plus the legacy cbBTC harness |
| `*EndogenousRiskTest` | Multi-window endogenous activation, canonical co-LP bootstrapping, asymmetric manipulation resistance, auction defense rechecks, and atomic execution under liquidation |

```shell
# Fork a chain into local Anvil first — public RPCs prune state (~128 blocks on
# BSC), so run tests immediately after starting the fork.
anvil --fork-url $BASE_RPC_URL --port 8545 &
BASE_RPC_URL=http://127.0.0.1:8545 forge test --match-path "test/Base*" --fork-url http://127.0.0.1:8545

anvil --fork-url $BNB_RPC_URL --port 8546 &
BSC_RPC_URL=http://127.0.0.1:8546 forge test --match-path "test/Bnb*" --fork-url http://127.0.0.1:8546


anvil --fork-url $ROBINHOOD_RPC_URL --port 8547 &
ROBINHOOD_RPC_URL=http://127.0.0.1:8547 forge test --match-path "test/Robin*" --fork-url http://127.0.0.1:8547

anvil --fork-url $ETH_RPC_URL --port 8548 &
ETH_RPC_URL=http://127.0.0.1:8548 forge test --match-path "test/Ethereum*"
```

Current status (last recorded local-fork runs, not a live CI badge): **Base 256/256**, **BNB 244/244**, **Ethereum 244/244**, **Robinhood 210/210**. Robinhood uses the default public RPC unless `ROBINHOOD_RPC_URL` is supplied.

## 📜 Operational scripts

`scripts/` holds per-chain JS smoke tests and utilities (ethers.js, `PRIVATE_KEY` + per-chain RPC env). All avoid external price feeds at runtime — there are no price-push transactions anywhere; endogenous risk state is read from the pool on-chain:

| Script | What it does |
|---|---|
| `deployOnly.js` | Safe per-chain deployer: deploys and writes manifests without live test transactions |
| `deployAndTestAll.js` | Explicit dangerous deploy+smoke-test variant for disposable beta deployments |
| `testFullCycleNow.<chain>.js` | Vault create + deposit → setThreshold/setMaxMintWsxmr → mint → burn (burn sized to the proportional lock) |
| `testCoLPNow.<chain>.js` | Mint if needed → `requestCoLP / fulfillCoLP` → unwind → withdraw returns |
| `testPoolSwaps.<chain>.js` | Both-direction swaps through the chain's V3 router |
| `burnOnly.<chain>.js` | Standalone burn against an existing vault |
| `checkAbiConformance.js` | Compares built artifacts against an on-chain deployment; flags stale selectors |
| `unstickAndExit.bnb.js` | Withdraw pending returns + vault collateral, deactivate vault |

## 📚 Foundry usage

```shell
forge build          # compile
forge test           # test
forge fmt            # format
forge snapshot       # gas snapshots
forge coverage       # coverage report
anvil                # local node
cast <subcommand>    # chain interaction
```

Built with Foundry — https://book.getfoundry.sh/
