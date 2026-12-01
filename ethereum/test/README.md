# wsXMR Foundry Test Suite

Per-chain Foundry test suites for the endogenous-CDP protocol. Every suite forks its target chain into local Anvil and deploys the full stack — `wsXMR` token, `wsXmrHub` (with `MIN_THRESHOLD`), the full facet set (vault/mint/burn/co-LP/oracle-LP/liquidation plus split support facets), `wsXMRLiquidityRouter`, and the V3 pool.

## Layout

Test files are named per chain — `Base*` runs against a Base fork, `Bnb*` against BNB Chain, `Robin*` against Robinhood Chain, and `Ethereum*` against Ethereum mainnet. The suites share the same test bodies, generated from the ported `Base*` files with mechanical renames.

| Group | Files | Collateral |
|---|---|---|
| Mock suites | `*MintBurnCoverage`, `*VaultFacetCoverage`, `*SecurityGuardTest`, `*LibraryCoverage`, `*MintFlowTest`, `*BurnFlowTest`, `*CoLPTest`, `*VaultOperationsTest`, `*PoolSwapTest`, `*ForkRegressionTest` | 18-decimal `MockCollateral` deployed in `setUp` |
| Audit regressions | `*AuditRegressionTest` | Mock collateral — delegate-context reentrancy, decimal handling, debt-index consistency, kick→auction bad-debt settlement |
| E2E suites | `*E2EComprehensive`, `*E2EAdvancedScenarios`, `*E2EFinal`, `*E2EFullCycle` | Mock collateral — full mint→burn→co-LP→withdraw cycles, timeouts, slashing, kick/auction lifecycle |
| Real fork suites | `*ForkTest` | Real collateral token: QQQB on BNB, native USDC on current Base deployments, SPY on Robinhood, DAI on Ethereum; legacy cbBTC Base harnesses may still exist for regression history |

## Test bases

`test/BaseTestBase.sol`, `test/BnbTestBase.sol`, `test/RobinhoodTestBase.sol`, and `test/EthereumTestBase.sol` define the shared `setUp`:

- Deploys `wsXMR`, `wsXmrHub`, the full facet set (`Vault`, `Mint`, `Burn`, `BurnSettlement`, `CoLP`, `CoLPRequest`, `CoLPPosition`, `OracleLP`, `LiquidationKick`, `LiquidationAuction`, `LiquidationBackstop`, plus split views), `wsXMRLiquidityRouter`, and the V3 pool
- Registers facets, wires external addresses (collateral token + `collateralScale`), locks deployer
- Helpers: `_createVaultAndDeposit`, `_setThreshold`, `_mintFor`, `_kickVault`, `_bidOnAuction`, `_liquidateVault`, `_getPendingReturns`, `_hubView` (low-level helper retained in older coverage tests for facet-routed reads)

Endogenous-CDP specifics:

- No trusted third-party oracle mocks or stata wrappers — collateral is raw tokens normalized at the boundary; `*EndogenousRiskTest` uses a mock V3 observation pool only to exercise multi-window manipulation cases
- `BaseEndogenousDepthFloorTest` covers oracle-health edge cases with 6-decimal USDC collateral: exact decimal scaling at tick 0, the collateral-denominated depth floor (boundary exactness, weakest-window wsXMR valuation), cardinality gating, and missing-window fail-closed behavior
- `BaseUSDCRealPoolTwapTest` exercises the REAL Uniswap V3 pool oracle — no mock samples — by aging the pool with `vm.warp` plus tiny in-range liquidity mints. Two oracle mechanics matter for anyone writing similar tests:
  - Uniswap V3 `swap()` only writes an oracle observation when the tick CHANGES; `mint`/`burn` of an in-range position writes unconditionally. Constant-price oracle aging must use mints, not dust swaps.
  - On this foundry version, re-reading `block.timestamp` inside a warp loop can return the fork-pinned timestamp, so `vm.warp(block.timestamp + step)` does not accumulate. Track time in a local variable and warp to absolute increasing timestamps.
- `stata` is a compat alias: `IERC20 stata = IERC20(collateralToken)` so legacy test bodies keep working on the 18-dec mock where share≡asset
- Threshold helpers set `thresholdSharesPerWsxmr` directly (normalized collateral per 1e8 wsXMR)

## Running the suites

Public RPCs prune state (~128 blocks on BSC), so **run tests immediately after starting the Anvil fork** — stale forks fail with storage-fetch errors.

```bash
# Base
anvil --fork-url $BASE_RPC_URL --port 8545 &
BASE_RPC_URL=http://127.0.0.1:8545 forge test --match-path "test/Base*" --fork-url http://127.0.0.1:8545

# BNB
anvil --fork-url $BNB_RPC_URL --port 8546 &
BSC_RPC_URL=http://127.0.0.1:8546 forge test --match-path "test/Bnb*" --fork-url http://127.0.0.1:8546

# Robinhood — requires a reachable ROBINHOOD_RPC_URL
anvil --fork-url $ROBINHOOD_RPC_URL --port 8547 &
ROBINHOOD_RPC_URL=http://127.0.0.1:8547 forge test --match-path "test/Robin*" --fork-url http://127.0.0.1:8547

# Ethereum mainnet — DAI collateral
anvil --fork-url $ETH_RPC_URL --port 8548 &
ETH_RPC_URL=http://127.0.0.1:8548 forge test --match-path "test/Ethereum*"
```

For flaky upstream endpoints, anvil flags that help: `--fork-retry-backoff`, `--timeout 120000`, `--compute-units-per-second`.

## Current status

| Chain | Result |
|---|---|
| Base | ✅ 256/256 last recorded |
| BNB | ✅ 244/244 last recorded |
| Robinhood | ✅ 210/210 last recorded |
| Ethereum | ✅ 244/244 last recorded |

These are point-in-time local-fork results; rerun the suites after contract/test changes rather than treating the counts as a live CI badge.

## Notable test semantics

- **Burn lock is proportional** — `requestBurn` locks `~1.3 × freeCollateral × wsxmr/debt` capped at free collateral; tests burn half the minted amount (a full-debt burn is impossible by design — the lock would exceed free collateral)
- **Kicks are mode-dependent** — while endogenous pricing is inactive, `kick(vault)` + bond works without a solvency proof; once active, `isVaultLiquidatable` must objectively prove the vault below market-priced coverage
- **`auctionState` through the hub** — direct hub view; some older tests still read it through the low-level `_hubView` helper
- **`getMintCapacity`** — bond-reserved formula approximately `(free × 1e8 − threshold × existingObligations) / (threshold × 1.10)`, also capped by `maxMintWsxmr`/debt caps; the mint's own debt is excluded because the par key bond is the mutually exclusive failure reserve
- **Backstop** — `backstopVault` requires the absorbing vault to have no active kick/freeze and enough backing to assume the debt at its effective coverage threshold
