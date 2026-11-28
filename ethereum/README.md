# wsXMR - Wrapped Monero (multi-chain endogenous CDP)

A trust-minimized protocol for wrapping Monero (XMR) using a diamond proxy pattern with LP-backed minting and burning. Target chains: **BNB Chain** (QQQB collateral), **Base** (cbBTC collateral), **Robinhood Chain** (SPY collateral), and **Ethereum mainnet** (DAI collateral).

**The protocol uses no trusted third-party oracle.** Atomic execution is price-independent. Collateral risk is gated by the deployment's own wsXMR/collateral V3 pool once enough sustained total liquidity exists (including trusted protocol co-LP liquidity), with current active liquidity capping stale historical samples: 2h/6h/24h TWAP windows gate minting and liquidation, while Dutch auctions remain the sole collateral-execution price mechanism. Before endogenous activation, vault/static thresholds provide the fallback floor.

## 🚀 Deployments

Fresh endogenous-CDP deployments are pending on all four chains. Per-chain deploy:

```shell
# BNB Chain (chain 56) — QQQB collateral
forge script script/DeployBnb.s.sol --rpc-url bnb --broadcast --verify -vvvv

# Base (chain 8453) — cbBTC collateral
forge script script/DeployBase.s.sol --rpc-url base --broadcast --verify -vvvv

# Robinhood (chain 4663) — SPY collateral
forge script script/DeployRobinhood.s.sol --rpc-url robinhood --broadcast -vvvv

# Ethereum mainnet (chain 1) — DAI collateral
forge script script/DeployEthereum.s.sol --rpc-url ethereum --broadcast --verify -vvvv
```

Each script deploys the full stack — a CREATE2-mined `0xB00F…` vanity `wsXMR` token, `wsXmrHub` (with `MIN_THRESHOLD` immutable), Vault/Mint/Burn/BurnSettlement/LiquidationAuction/CoLP facets, `wsXMRLiquidityRouter`, and the V3 pool — registers facets, initializes the pool, configures the endogenous risk pool, and executes `lockHub()`/`lockDeployer()` as its final step so deployer powers are permanently disabled. The Ethereum script also deploys the auxiliary `Ed25519Helper` used by the operational smoke scripts. Each script writes a manifest to `deployments/<chain>-deployment.json`; copy it to `frontend/deployment.<chain>.json` for the web app.

Required env: `PRIVATE_KEY`, the chain RPC var (`BNB_RPC_URL`, `BASE_RPC_URL`, `ROBINHOOD_RPC_URL`, `ETH_RPC_URL`), and a deliberate nonzero `ENDOGENOUS_MIN_LIQUIDITY` activation floor. Scan keys such as `BSCSCAN_API_KEY`/`ETHERSCAN_API_KEY` are needed for `--verify`. The deploy script uses a fixed initial XMR input of **$420** (override with `XMR_INITIAL_PRICE_USD`) and fetches live collateral prices **off-chain** to initialize the V3 pool's starting tick and, on BNB/Base, to derive an anti-dust static floor when `MIN_THRESHOLD` is unset. These are deploy-time inputs, not runtime third-party oracle reads. See `../docs/ENDOGENOUS_CDP_BNB_BASE.md` for chain-specific QQQB/cbBTC parameter guidance.

Notes:
- Deploy scripts require `node` for CREATE2 vanity-salt mining. BNB/Base also require `curl` and `jq` for the off-chain collateral-price fetch used in pool initialization/static-floor derivation.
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
        ┌──────────┬─────────┬──┴──────┬──────────────┬─────────┐
   VaultFacet  MintFacet  BurnFacet  LiquidationAuction  CoLPFacet
                                    Facet (kick + Dutch auction)
```

- **wsXmrHub / wsXmrStorage** — single owner of all state and collateral; EIP-1153 transient storage tracks delegate-context so facet logic can't run outside the dispatch path. A handful of views (`getVault`, `getVaultDebt`, `getMintCapacity`, `auctionState`, …) are implemented directly on the hub so `eth_call` reads don't hit the TSTORE-in-staticcall restriction.
- **VaultFacet** — vault lifecycle, raw collateral deposits/withdrawals (normalized to 18-dec at the boundary), `setThreshold`, `setMaxMintWsxmr`, `repayDebt`, and the kick-cancel hooks (`depositCollateral`/`repayDebt` cancel a kick during grace).
- **MintFacet** — the atomic mint state machine; capacity checks are `(debt + pending + mint) × effective coverage threshold ≤ free collateral`; when endogenous pricing is active the market-priced 150% requirement can override low self-quotes. The LP's key bond locks `par × 110%` at `setMintReady`.
- **BurnFacet** — proportional par collateral locks (`~1.3 × free × wsxmr/debt` cap) plus the burn reward; settlement pays par at `thresholdAtRequest`.
- **LiquidationAuctionFacet** — `kick` (bonded), grace cancel, `openAuction` (settles in-flight burns + unwinds co-LP first), `bid` (Dutch collateral offer 5%→100%, pays full debt, takes X(t)% collateral), freeze on no-bid, `reauction`, `backstopVault`.
- **BurnSettlementFacet** — burn completion/refund/recovery paths split out of `BurnFacet` so every deployed facet stays below the EIP-170 runtime size limit; selectors are routed through the same hub-facing burn ABI
- **CoLPFacet** — negotiated co-LP: `userOpenCoLP(vault, wsxmrAmount, collateralAmount, deadline)`; range/market state comes from the pool's own `slot0.sqrtPriceX96`. Co-LP liquidity is tracked publicly and counted as trusted endogenous oracle liquidity because it is the protocol's primary market-making mechanism. This is an explicit circularity tradeoff, not independent manipulation resistance.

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
| `*ForkTest` | Real collateral token (QQQB on BNB, cbBTC on Base, SPY on Robinhood, DAI on Ethereum) + real V3 pool |
| `*EndogenousRiskTest` | Multi-window endogenous activation, asymmetric manipulation resistance, trusted co-LP liquidity inclusion, and atomic execution under liquidation |

```shell
# Fork a chain into local Anvil first — public RPCs prune state (~128 blocks on
# BSC), so run tests immediately after starting the fork.
anvil --fork-url $BASE_RPC_URL --port 8545 &
BASE_RPC_URL=http://127.0.0.1:8545 forge test --match-path "test/Base*" --fork-url http://127.0.0.1:8545

anvil --fork-url $BNB_RPC_URL --port 8546 &
BSC_RPC_URL=http://127.0.0.1:8546 forge test --match-path "test/Bnb*" --fork-url http://127.0.0.1:8546


anvil --fork-url $ETH_RPC_URL --port 8548 &
ETH_RPC_URL=http://127.0.0.1:8548 forge test --match-path "test/Ethereum*"
```

Current status: **Base 243/243**, **BNB 243/243**, **Ethereum 243/243**, each on its own mainnet Anvil fork. Robinhood compiles but its public RPC times out from test environments — supply a reachable `ROBINHOOD_RPC_URL` to run `test/Robin*`.

## 📜 Operational scripts

`scripts/` holds per-chain JS smoke tests and utilities (ethers.js, `PRIVATE_KEY` + per-chain RPC env). All are third-party-oracle-free at runtime — no price pushes anywhere:

| Script | What it does |
|---|---|
| `deployAndTestAll.js` | Generic per-chain deployer driving the Foundry deploy scripts |
| `testFullCycleNow.<chain>.js` | Vault create + deposit → setThreshold/setMaxMintWsxmr → mint → burn (burn sized to the proportional lock) |
| `testCoLPNow.<chain>.js` | Mint if needed → `userOpenCoLP(vault, wsxmr, collateral, deadline)` → unwind → withdraw returns |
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
