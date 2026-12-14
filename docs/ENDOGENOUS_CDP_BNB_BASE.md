# Endogenous-CDP EVM Deployments: BNB QQQB and Base USDC


> **⚠️ LEGACY EVM DOCUMENT — not the live track.** The active deployment is the
> Solana program (`solana/anchor-program`, devnet live, mainnet-beta in progress).
> The multi-chain EVM strategy was parked because the endogenous oracle's
> manipulation resistance requires liquidity concentrated in one deep pool on one
> chain, and EVM's approve-then-act token flow is unacceptable UX. This document
> is retained as reference for the hardened EVM implementation in `ethereum/`.
> **Status: current simplified canonical-liquidity model.**
> These deployments are **third-party-oracle-free**, not literally oracle-free:
> the protocol's own wsXMR/collateral pool is the endogenous market oracle.
> Atomic mint/burn execution remains independent of price data. The Solidity
> implementation and tests are authoritative for exact behavior.
>
> `ENDOGENOUS_ORACLE_HARDENING_SPEC.md` is a historical design document for the
> earlier direct-vs-oracle-co-LP weighting model. It is not the current deployed
> model.

## 1. Shared protocol model

BNB and Base run the same hub/facet stack and the same risk rules:

| Component | Current rule |
|---|---|
| Atomic execution | Ed25519 key-reveal mint/burn completion and refund paths do not depend on market prices |
| Endogenous price source | the deployment's own wsXMR/collateral V3 pool |
| TWAP windows | 2 hours, 6 hours, 24 hours |
| Oracle confidence | `DISABLED` / `BOOTSTRAP` / `ACTIVE` / `DEGRADED` |
| Mint gate | highest of the three window prices, scaled to 150% coverage, plus bootstrap caps or canonical-security admission |
| Liquidation trigger | lowest of the three window prices, scaled to 120% coverage, only in `ACTIVE` and only when vault-specific security passes |
| Collateral execution | Dutch auction only; the TWAP never sets the seizure price |
| Raw readability floor | all three windows must be available, cardinality must be sufficient, and time-weighted harmonic liquidity — capped by current active liquidity — must meet `ENDOGENOUS_MIN_LIQUIDITY` |
| Canonical liquidity | every new protocol co-LP position is full-range and joins one uniform canonical-liquidity class; externally funded canonical LP through `depositOracleLP` is counted identically |
| Security weighting | one circularity haircut applies to all canonical liquidity because independence/provenance cannot be proven on-chain |
| Fallback mode | `DISABLED`/`BOOTSTRAP` use hard global and per-vault bootstrap debt caps. If those caps are zero, fallback minting is paused. Fallback bonded kicks remain available but are not objective solvency proof |
| Co-LP backing | liquidation coverage uses conservative forced-unwind co-LP credit, not original deployed-collateral face value |

The asymmetric windows are intentional:

- manipulating the price **down** should not create cheap minting capacity, so minting uses the highest window;
- manipulating the price **up briefly** should not liquidate vaults, so liquidation uses the lowest window;
- collateral is never seized at either TWAP value.

## 2. Canonical oracle security

The simplified model does not try to prove which liquidity is honest. Sybil
capital can fake any direct/co-LP label. Instead it:

1. measures canonical full-range liquidity;
2. estimates the directional cost of a 2× price move;
3. applies one conservative circularity haircut;
4. requires security to remain continuous for a recovery period;
5. gives the market a public defense window before auction opening;
6. keeps auction execution separate from oracle triggering.

Current beta defaults:

| Parameter | Default |
|---|---:|
| canonical-liquidity haircut | 50% |
| directional stress move | 2× (`sqrt(2)-1 ≈ 41.42%`) |
| system activation security throttle | 10% of system debt value |
| vault debt security component | 10% of vault debt value |
| extractable-equity security component | 25% of extractable vault equity |
| sustained security recovery | 12 hours |
| pool observation maturity | 36 hours |
| kick defense/grace window | 14,400 blocks |

The system compares the weaker directional manipulation-cost proxy against:

```text
max(ENDOGENOUS_MIN_DEPTH_VALUE, 10% × system debt value)
```

For vault-level liquidation proof it additionally compares upward manipulation
capital with vault debt value and extractable excess equity. These are beta
throttles, not a claim that circular liquidity is independently trustworthy.
The economic defense assumption is explicit: honest LPs/arbitrageurs can see
manipulation and have time to fight it. If no honest capital is watching, no
endogenous oracle design is safe.

## 3. Public defense window and auctions

A kick during `ACTIVE` endogenous confidence must be objectively justified by
market-priced liquidation coverage and vault-specific security. The kick then
enters a public grace/defense window. Before auction opening the objective
trigger is rechecked:

- if market pricing recovered and the vault is no longer objectively
  liquidatable, the kick is cancelled and the bond compensates the vault;
- if liquidity withdrawal merely made oracle security unreadable, a valid kick
  is **not** cancelled;
- degraded or unreadable pricing fails closed rather than opening an auction
  on bad data.

Objectively triggered `ACTIVE` endogenous auctions support partial-debt bids
through `bid(vault, wsxmrAmount)`. Fallback bonded challenges remain
whole-debt. Partial fills remove proportional collateral slices so later
bidders face the same debt/collateral ratio. Competitive bidder depth still
requires production validation.

## 4. Deployment parameter safety

`ENDOGENOUS_MIN_LIQUIDITY`, `ENDOGENOUS_MIN_DEPTH_VALUE`, bootstrap debt caps,
`MIN_THRESHOLD`, and `KICK_BOND_MIN` are deployment-sensitive parameters. After
`lockDeployer()` they cannot be repaired.

### `ENDOGENOUS_MIN_LIQUIDITY` — raw readability floor

This value is in Uniswap/PancakeSwap V3 virtual liquidity units `L`, not
dollars and not token units. For rough calibration of a balanced full-range
position:

```text
L ≈ sqrt(collateral_raw_amount × wsxmr_raw_amount)
```

This floor only says the pool has enough persistent raw liquidity for the
TWAP/liquidity samples to be meaningful. It is not the manipulation-security
measurement. Concentrated external liquidity can create misleadingly large
virtual `L`, so choose this conservatively and operationally monitor current
active liquidity.

### `ENDOGENOUS_MIN_DEPTH_VALUE` — security floor

Despite the name, this is a normalized-collateral-denominated directional
oracle-security floor. It is compared against `oracleSecuritySystem` after the
canonical circularity haircut and directional stress factor. It is not raw
pool TVL or raw Uniswap liquidity `L`.

- On Base/USDC, one normalized unit is approximately one dollar.
- On BNB/QQQB, one normalized unit is one QQQB, **not one dollar**.

### Static and bootstrap parameters

`MIN_THRESHOLD` is the immutable static collateral floor per `1e8` raw wsXMR
units. If unset, deploy scripts derive it at 150% of the deploy-time initial
XMR/collateral ratio. `XMR_INITIAL_PRICE_USD` is only a deploy-time pool-init
and static-floor input; it is not a runtime oracle.

`KICK_BOND_MIN` is the immutable absolute anti-spam bond floor. If unset, the
scripts derive roughly $50 of collateral.

`BOOTSTRAP_GLOBAL_DEBT_CAP` and `BOOTSTRAP_VAULT_DEBT_CAP` bound minting while
the oracle is not `ACTIVE`. Setting both to zero disables fallback minting and
requires explicit acknowledgement.

---

## 5. BNB Chain — QQQB collateral

| Item | Value |
|---|---|
| Chain | BNB Smart Chain, chain id 56 |
| Collateral | QQQB — `0x205812CdBed920aFf76C6580abD681a46D11efc7` |
| Collateral decimals | 18 |
| `collateralScale` | 1 |
| AMM | PancakeSwap V3 |
| Pool fee | 500 (0.05%) |
| Tick spacing | 10 |
| Factory | `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865` |
| Position manager | `0x46A15B0b27311cedF172AB29E4f4766fbE7F4364` |

Because QQQB has 18 decimals and wsXMR has 8, raw pool prices require a `1e10`
decimal correction when initializing or interpreting whole-token ratios.

Illustrative static floor at XMR $420 and QQQB $600:

```text
spot collateral per wsXMR = 0.70 QQQB
150% fallback floor       = 1.05 QQQB
MIN_THRESHOLD             = 1.05e18
```

Deploy command:

```bash
cd ethereum
PRIVATE_KEY=<deployer-key> \
BNB_RPC_URL=<bnb-rpc> \
ENDOGENOUS_MIN_LIQUIDITY=<raw-L-readability-floor> \
ENDOGENOUS_MIN_DEPTH_VALUE=<normalized-collateral-security-floor> \
BOOTSTRAP_GLOBAL_DEBT_CAP=<wsxmr-cap> \
BOOTSTRAP_VAULT_DEBT_CAP=<wsxmr-cap> \
npm run deploy -- bnb
```

BNB-specific risks:

- QQQB is an upgradeable tokenized-stock proxy with issuer controls, including freeze/blacklist risk.
- Tokenized-stock liquidity can be thin and discontinuous, especially outside equity-market hours.
- QQQB can deviate from underlying QQQ; the protocol does not use a third-party QQQ oracle.
- PancakeSwap observation cardinality must be populated by real pool activity over time.

---

## 6. Base — USDC collateral

| Item | Value |
|---|---|
| Chain | Base, chain id 8453 |
| Collateral | native USDC — `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Collateral decimals | 6 |
| `collateralScale` | `1e12` |
| AMM | Uniswap V3 on Base |
| Pool fee | 3000 (0.3%) |
| Tick spacing | 60 |
| Factory | `0x33128a8fC17869897dcE68Ed026d694621f6FDfD` |
| Position manager | `0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1` |

USDC raw amounts have 6 decimals. The hub multiplies them by `1e12` to produce
normalized 18-decimal collateral units.

Illustrative static floor at XMR $390 and USDC $1:

```text
spot collateral per wsXMR = 390 USDC
150% fallback floor       = 585 USDC
MIN_THRESHOLD             = 585e18
```

Deploy command:

```bash
cd ethereum
PRIVATE_KEY=<deployer-key> \
BASE_RPC_URL=<base-rpc> \
ENDOGENOUS_MIN_LIQUIDITY=<raw-L-readability-floor> \
ENDOGENOUS_MIN_DEPTH_VALUE=<normalized-collateral-security-floor> \
BOOTSTRAP_GLOBAL_DEBT_CAP=<wsxmr-cap> \
BOOTSTRAP_VAULT_DEBT_CAP=<wsxmr-cap> \
npm run deploy -- base
```

On Base only, `SKIP_FINAL_LOCK=true` deliberately leaves deployer powers
unlocked for an explicitly admin-upgradable beta deployment. Do not use it for
production, and disclose it prominently if used.

Base-specific risks:

- USDC is an upgradeable Circle-issued asset with issuer freeze/blacklist risk.
- All raw contract amounts must respect the 6-decimal/`1e12` normalization boundary.
- Do not reuse cbBTC-era floor or liquidity numbers.

---

## 7. Post-deployment activation checklist

1. Verify the manifest contains the correct wsXMR/collateral pool and nonzero `endogenousRisk.minLiquidity` / `endogenousRisk.minDepthValue`.
2. Verify `minThreshold`, bootstrap debt caps, and oracle-security parameters are nonzero and economically meaningful in the correct units.
3. Confirm pool cardinality expansion transactions succeeded; separately confirm observations mature over time.
4. Seed canonical protocol liquidity. Normal protocol co-LP is full-range and bootstraps canonical liquidity; `depositOracleLP` is an externally funded path counted under the same uniform model.
5. Keepers should call `pokeOracleSecurity()` regularly so continuity checkpoints record both health and interruptions.
6. Wait for the 12h sustained-security recovery period and 36h pool-observation maturity requirement.
7. Read `getEndogenousRisk()`:
   - `confidence` should move from `BOOTSTRAP` to `ACTIVE` only when current measurements and stored checkpoints both pass;
   - `harmonicLiquidity` is raw readability liquidity, not canonical security;
   - `canonicalLiquidity`, `oracleSecuritySystem`, and `securityRequirement` determine activation;
   - `mintThreshold` should reflect the highest window at 150%;
   - `liquidationThreshold` should reflect the lowest window at 120%.
8. Monitor `isVaultLiquidatable(vault)` rather than relying only on LP self-declared threshold coverage.
9. Keep watching auction liquidity and defense behavior. The endogenous trigger does not guarantee competitive bidder depth.

## 8. Fork-test coverage

The chain-specific endogenous suites exercise collateral/AMM-specific behavior:

- `test/BnbEndogenousRiskTest.t.sol` — BNB fork risk-engine coverage;
- `test/BaseEndogenousRiskTest.t.sol` — Base risk-engine coverage;
- `test/BaseEndogenousDepthFloorTest.t.sol` — decimal scaling, cardinality/window fail-closed behavior, and depth/security floor boundaries;
- `test/BaseUSDCRealPoolTwapTest.t.sol` — real Uniswap V3 oracle observations on Base/USDC rather than mock samples.

Current coverage includes:

- activation gating by raw readability liquidity and canonical-security checkpoints;
- normal full-range protocol co-LP bootstrapping canonical liquidity;
- uniform canonical circularity haircuts;
- market-priced mint admission replacing the static dust floor;
- sustained versus short-window manipulation behavior;
- auction-opening defense rechecks and anti-cancellation regression tests;
- conservative forced-unwind co-LP backing;
- post-reveal mint completion and committed atomic-burn paths surviving liquidation.
