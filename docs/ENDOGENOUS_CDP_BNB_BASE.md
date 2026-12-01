# Endogenous-CDP EVM Deployments: BNB QQQB and Base USDC

> **Status: current EVM deployment/risk-model write-up, updated 2026-11-30.**
> This version supersedes the earlier “trusted co-LP depth” description. The
> current hardened implementation does **not** treat ordinary pool liquidity or
> instant-exit concentrated co-LP as independent oracle security.
>
> These deployments are **third-party-oracle-free**, not literally oracle-free:
> the protocol's own wsXMR/collateral pool is an endogenous market oracle.
> Atomic mint/burn execution remains independent of price data. The Solidity
> implementation and tests are authoritative for exact behavior;
> `ENDOGENOUS_ORACLE_HARDENING_SPEC.md` is the target-design specification.

## 1. Shared protocol model

BNB and Base run the same hub/facet stack and the same risk rules:

| Component | Current rule |
|---|---|
| Atomic execution | Ed25519 key-reveal mint/burn completion and refund paths do not depend on market prices |
| Endogenous price source | the deployment's own wsXMR/collateral V3 pool |
| TWAP windows | 2 hours, 6 hours, 24 hours |
| Oracle confidence | `DISABLED` / `BOOTSTRAP` / `MINT_ACTIVE` / `FULL_ACTIVE` / `DEGRADED`; this is not a binary active flag |
| Mint gate | highest of the three window prices, scaled to 150% coverage, plus debt-scaled oracle-security admission |
| Liquidation trigger | lowest of the three window prices, scaled to 120% coverage, only in `FULL_ACTIVE` and only when vault-specific security passes |
| Collateral execution | Dutch auction only; the TWAP never sets the seizure price |
| Raw readability floor | all three windows must be available, cardinality must be sufficient, and time-weighted harmonic liquidity — capped by current active liquidity — must meet `ENDOGENOUS_MIN_LIQUIDITY` |
| Oracle-security credit | only protocol-mediated oracle-eligible liquidity receives positive weight: direct oracle LP (DOL) and unbonding-delayed full-range co-LP. Ordinary direct pool liquidity and instant-exit/concentrated co-LP receive zero security credit |
| Fallback mode | `DISABLED`/`BOOTSTRAP` use hard global and per-vault bootstrap debt caps. If those caps are zero, fallback minting is paused. Fallback bonded kicks remain available but are not objective solvency proof |
| Co-LP backing | liquidation coverage uses conservative forced-unwind co-LP credit, not original deployed-collateral face value |

The asymmetric windows are intentional:

- manipulating the price **down** should not create cheap minting capacity, so minting uses the highest window;
- manipulating the price **up briefly** should not liquidate vaults, so liquidation uses the lowest window;
- collateral is never seized at either TWAP value.

### Oracle-eligible liquidity

There are three liquidity classes:

1. **Direct oracle liquidity (DOL)** — externally owned collateral plus wsXMR deposited through `depositOracleLP` into a protocol-mediated full-range position. Exit requires `startOracleLPUnbonding` plus the 72h unbonding delay. This is the least circular oracle liquidity class.
2. **Oracle-eligible co-LP** — ordinary co-LP economic structure, but opened full-range through `userOpenOracleCoLP` or `requestOracleCoLP`/`fulfillCoLP` and subject to the same 72h unbonding delay. It receives discounted credit because the collateral leg also backs vault debt.
3. **Non-oracle liquidity** — ordinary pool positions and instant-exit/concentrated co-LP. These are useful market liquidity and can affect real execution, but receive **zero oracle-security credit** because their width, persistence, and provenance are not measurable enough for consensus security.

The engine weights legs rather than counting raw pool TVL:

| Leg | Effective weight before the directional stress factor |
|---|---|
| DOL collateral leg | 80% (`ASSUMED_HONEST_DIRECT_BPS`) |
| DOL wsXMR leg | 72% (80% × 90%) |
| oracle-co-LP collateral leg | 24% (80% × 30%) |
| oracle-co-LP wsXMR leg | 40% (80% × 50%) |

A 2× directional stress move is then applied (`sqrt(2) − 1 ≈ 41.42%`).
Oracle-eligible co-LP is additionally capped so it can supply at most 40% of
each directional security leg; circular co-LP cannot activate the oracle by
itself. When judging a vault for liquidation, that vault's own oracle-eligible
co-LP is excluded from the security calculation.

### Current liquidation limitation

The EVM contracts now expose partial-debt auction slices through
`bid(vault, wsxmrAmount)`, but only for auctions whose kick was objectively
triggered in `FULL_ACTIVE` endogenous confidence. Fallback bonded challenges
still require whole-debt bids because their wrongful-kick bond classification
is defined for one clearing haircut. Partial fills remove a proportional
collateral slice so later bidders face the same debt/collateral ratio. This
reduces the capital-efficiency problem, but competitive bidder depth, keeper
behavior, and liquidation-slice performance still require production
validation, especially during wsXMR liquidity stress.

## 2. Deployment parameter safety

`ENDOGENOUS_MIN_LIQUIDITY`, `ENDOGENOUS_MIN_DEPTH_VALUE`, bootstrap debt caps,
`MIN_THRESHOLD`, and `KICK_BOND_MIN` are set before `lockDeployer()` and cannot
be repaired afterwards.

The deploy scripts refuse a zero liquidity value unless the operator explicitly
sets:

```bash
ALLOW_ENDOGENOUS_DISABLED=true
```

That escape hatch is only for a deliberate permanent floor-only deployment. It
should not be used for the intended endogenous-CDP launch.

When the endogenous engine is enabled, deploy entry points also require
`ENDOGENOUS_MIN_DEPTH_VALUE` unless `ALLOW_ENDOGENOUS_ZERO_DEPTH=true` is set
for a disposable test deployment.

### What `ENDOGENOUS_MIN_DEPTH_VALUE` actually means

Despite the name, the current contract uses `ENDOGENOUS_MIN_DEPTH_VALUE` as a
**minimum directional oracle-security requirement**, not as a measurement of
raw pool balances. It is denominated in normalized 18-decimal collateral units.

- On Base/USDC, one normalized unit is approximately one dollar.
- On BNB/QQQB, one normalized unit is one QQQB, **not one dollar**.
- It is compared against `oracleSecuritySystem`, the weaker directional
  manipulation-capital proxy **after** ownership/circularity haircuts and the
  2× directional stress factor.
- It is not raw pool TVL, raw token balances, or raw Uniswap liquidity `L`.

Debt-proportional requirements can dominate this static floor:

```text
mint security requirement = max(ENDOGENOUS_MIN_DEPTH_VALUE, 0.10 × system debt value)
full security requirement = max(ENDOGENOUS_MIN_DEPTH_VALUE, 0.15 × system debt value)
```

Values are in normalized collateral units using the median TWAP window for debt
value. See `ENDOGENOUS_ORACLE_HARDENING_SPEC.md` for the security model.

`MIN_THRESHOLD` is also immutable. If not supplied, the BNB/Base deploy scripts
derive it at **150% of the initial XMR/collateral ratio**, using a fixed **$420
XMR input** unless `XMR_INITIAL_PRICE_USD` is set. Base treats USDC as the $1
numeraire; non-dollar collateral chains may still fetch collateral prices
off-chain for pool initialization/static-floor derivation. This is only an
anti-dust static fallback floor. It is not a substitute for active endogenous
pricing and it can go stale as market prices move. Production operators can
instead set it explicitly:

```bash
MIN_THRESHOLD=<normalized-collateral-per-1e8-wsXMR>
```

All collateral thresholds use normalized 18-decimal collateral units per `1e8`
raw wsXMR units (one whole wsXMR).

`KICK_BOND_MIN` is immutable too. If not supplied, the deploy scripts derive
approximately **$50 of collateral** from the same deploy-time collateral-price
input. The 2% vault-collateral bond dominates for meaningful vaults; the
absolute minimum only prevents dust-sized vaults from being griefed for free.

`BOOTSTRAP_GLOBAL_DEBT_CAP` and `BOOTSTRAP_VAULT_DEBT_CAP` should be set
deliberately. They are the security bound while the oracle is below
`MINT_ACTIVE`. Setting both to zero disables fallback minting; the scripts
require an explicit acknowledgement for that choice.

## 3. Choosing the activation floors

### `ENDOGENOUS_MIN_LIQUIDITY` — raw readability floor

This value is in Uniswap/PancakeSwap V3 **virtual liquidity units `L`**, not
dollars and not token units. For rough calibration of a balanced full-range
position:

```text
L ≈ sqrt(collateral_raw_amount × wsxmr_raw_amount)
```

This floor only says that the pool has enough persistent raw liquidity for the
TWAP/liquidity samples to be meaningful. It is not the manipulation-security
measurement. Concentrated liquidity can create a large virtual `L` with little
actual value and can disappear when price leaves the range, so the floor should
include a large safety discount and current active liquidity must also be
monitored operationally.

### `ENDOGENOUS_MIN_DEPTH_VALUE` — weighted security floor

This value cannot be derived from pool TVL alone. Estimate the weighted
directional security created by the actual expected DOL/coLP-OEL mix instead.
For intuition, consider balanced direct oracle liquidity whose collateral leg
and wsXMR leg are each worth `C` collateral units before haircuts:

```text
upward security   ≈ 0.80 × C × 0.4142 ≈ 0.3314 C
downward security ≈ 0.72 × C × 0.4142 ≈ 0.2982 C
system security   = min(upward, downward) ≈ 0.2982 C
```

Thus one collateral unit of static security requires roughly **3.35 collateral
units of balanced direct-oracle-liquidity collateral-side value** before any
additional safety margin, or about 6.71 collateral units of total two-sided
balanced DOL value. This illustrates why raw pool depth is not a substitute for
the weighted calculation. Deployment tooling should measure/simulate the real
liquidity mix rather than copying a nominal dollar target.

The floor is static and does not by itself scale with future wsXMR debt, but
the contract adds debt-proportional mint/full requirements at runtime. In the
corrected beta model these debt multiples are growth throttles (10%/15% of
system debt value), not the primary wrongful-liquidation profit comparison.
Vault-level liquidation proof instead compares manipulation capital with the
relevant vault obligations and extractable excess equity. Choose the static
floor for the minimum viable oracle security bootstrap, then monitor the
debt-scaled and vault-scaled requirements as supply grows.

The alpha model documented here previously used 150%/250% debt multiples. That
model was retired because it is mathematically infeasible for a full-range
endogenous pool: even if 100% of supply is locked as balanced direct oracle
liquidity, the weighted mechanical manipulation-capital proxy is only about
29.8% of debt value under the beta 2× stress weights.

---

# 4. BNB Chain — QQQB collateral

## Chain and asset facts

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

## Illustrative static-floor calculation

At purely illustrative prices of XMR = $420 and QQQB = $600:

```text
spot collateral per wsXMR = 420 / 600 = 0.70 QQQB
150% fallback floor       = 1.05 QQQB
MIN_THRESHOLD             = 1.05e18 = 1050000000000000000
```

Do not copy this number blindly. Recalculate or explicitly choose it at
deployment time.

## Illustrative raw-L calibration

At the same illustrative prices, roughly $100k of balanced full-range
two-sided liquidity corresponds to:

```text
wsXMR side: 119.05 wsXMR = 1.1905e10 raw
QQQB side:   83.33 QQQB  = 8.333e19 raw
L ≈ sqrt(1.1905e10 × 8.333e19) ≈ 9.96e14
```

A hypothetical $250k balanced full-range position is therefore around
`2.49e15` raw `L` at those prices. This calibrates only the readability floor;
it says nothing about weighted oracle security after the haircuts above.

## BNB-specific risks

- QQQB is an upgradeable tokenized-stock proxy with issuer controls, including freeze/blacklist risk.
- Tokenized-stock liquidity can be thinner and more discontinuous than crypto-native collateral, especially outside equity-market hours.
- QQQB can deviate from the underlying QQQ price; the protocol does not use a third-party QQQ oracle to correct that.
- PancakeSwap observation cardinality must actually be populated by enough pool activity over time. Increasing cardinality capacity is not the same as having mature observations.

## Deploy command

Use the manifest-writing deploy-only entry point. It deliberately does not run
live mint/burn/co-LP test transactions after deployment:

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

Optional explicit parameters:

```bash
MIN_THRESHOLD=<18dec-normalized-floor>
KICK_BOND_MIN=<18dec-normalized-bond-floor>
```

For a dry run:

```bash
ENDOGENOUS_MIN_LIQUIDITY=<raw-L-readability-floor> \
ENDOGENOUS_MIN_DEPTH_VALUE=<normalized-collateral-security-floor> \
BOOTSTRAP_GLOBAL_DEBT_CAP=<wsxmr-cap> \
BOOTSTRAP_VAULT_DEBT_CAP=<wsxmr-cap> \
PRIVATE_KEY=<deployer-key> \
npm run deploy:dry:bnb
```

`npm run deploy:test -- bnb` is explicitly dangerous beta infrastructure: it
deploys and then sends live full-cycle/co-LP/pool-swap test transactions. Never
use it for a clean production deployment.

---

# 5. Base — USDC collateral

## Chain and asset facts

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

USDC has 6 raw decimals and wsXMR has 8. Internally, raw USDC is multiplied by
`collateralScale = 1e12` to produce normalized 18-decimal collateral units.
Pool initialization and quote math must therefore account for the two-decimal
raw-unit difference between USDC and wsXMR.

## Illustrative static-floor calculation

At a purely illustrative price of XMR = $390 and USDC = $1:

```text
spot collateral per wsXMR = 390 USDC
150% fallback floor       = 585 USDC
MIN_THRESHOLD             = 585e18 = 585000000000000000000
```

Do not copy this number blindly. Recalculate or explicitly choose it at
deployment time.

## Illustrative raw-L calibration

At the same illustrative price, roughly $100k of balanced full-range two-sided
liquidity corresponds to:

```text
wsXMR side: 128.2 wsXMR = 1.282e10 raw
USDC side:  50,000 USDC = 5.0e10 raw
L ≈ sqrt(1.282e10 × 5.0e10) ≈ 2.53e10
```

A hypothetical $250k balanced full-range position is around `6.33e10` raw `L`
at those prices. Again, this calibrates only the readability floor, not the
weighted oracle-security floor.

## Base-specific risks

- USDC is an upgradeable Circle-issued asset with issuer freeze/blacklist risk.
- USDC has 6 decimals; all raw contract amounts must respect the 6-decimal/`1e12` normalization boundary.
- Base block production is fast, but the TWAP windows are time-based rather than block-count-based. Observation cardinality still must be mature enough for all three windows.
- Because USDC is the numeraire, collateral-price input is effectively 1 for deployment quote purposes. Do not reuse cbBTC-era floor or liquidity numbers.

## Deploy command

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

Optional explicit parameters:

```bash
MIN_THRESHOLD=<18dec-normalized-floor>
KICK_BOND_MIN=<18dec-normalized-bond-floor>
```

For a dry run:

```bash
ENDOGENOUS_MIN_LIQUIDITY=<raw-L-readability-floor> \
ENDOGENOUS_MIN_DEPTH_VALUE=<normalized-collateral-security-floor> \
BOOTSTRAP_GLOBAL_DEBT_CAP=<wsxmr-cap> \
BOOTSTRAP_VAULT_DEBT_CAP=<wsxmr-cap> \
PRIVATE_KEY=<deployer-key> \
npm run deploy:dry:base
```

On Base only, `SKIP_FINAL_LOCK=true` deliberately leaves deployer powers
unlocked for an explicitly admin-upgradable beta deployment. Do not use it for
production, and disclose it prominently if used.

---

# 6. Post-deployment activation checklist

1. Verify that the manifest contains the correct wsXMR/collateral pool and nonzero `endogenousRisk.minLiquidity`.
2. Verify `minThreshold`, bootstrap debt caps, and `endogenousMinDepthValue` are nonzero and economically meaningful in the correct units.
3. Confirm the pool cardinality increase transaction succeeded; separately confirm that observations actually mature over time.
4. Seed real pool liquidity for market function, but do not confuse it with oracle security. Seed direct oracle liquidity through `depositOracleLP`; optionally add unbonding-delayed full-range oracle co-LP. Ordinary concentrated co-LP remains useful market making but contributes zero oracle-security credit.
5. Keepers should call `pokeOracleSecurity()` regularly so continuity/recovery checkpoints record both health and interruptions.
6. Wait for recovery/maturity requirements: mint confidence requires sustained mint-strength security; full liquidation confidence additionally requires full-strength recovery and maturity.
7. Read `getEndogenousRisk()` on the hub:
   - `confidence` should progress through `BOOTSTRAP` → `MINT_ACTIVE` → `FULL_ACTIVE` only when current measurements and stored checkpoints both pass;
   - `harmonicLiquidity` is the raw readability liquidity sample capped by current active liquidity;
   - `oracleSecuritySystem`, `mintSecurityRequirement`, and `fullSecurityRequirement` are the values that determine confidence;
   - `mintThreshold` should reflect the highest window at 150%;
   - `liquidationThreshold` should reflect the lowest window at 120%.
8. Monitor `isVaultLiquidatable(vault)` rather than relying on LP self-declared threshold coverage.
9. Keep watching auction liquidity. Partial endogenous bids reduce the capital requirement, but the endogenous trigger still does not guarantee competitive bidder depth; fallback bonded challenges remain whole-debt.

# 7. Fork-test coverage

The chain-specific endogenous suites exercise collateral/AMM-specific behavior:

- `test/BnbEndogenousRiskTest.t.sol` — BNB fork risk-engine coverage;
- `test/BaseEndogenousRiskTest.t.sol` — Base risk-engine coverage;
- `test/BaseEndogenousDepthFloorTest.t.sol` — decimal scaling, cardinality/window fail-closed behavior, and depth/security floor boundaries;
- `test/BaseUSDCRealPoolTwapTest.t.sol` — real Uniswap V3 oracle observations on Base/USDC rather than mock samples.

Current coverage includes:

- activation gating by raw harmonic/current liquidity and oracle-security checkpoints;
- zero oracle credit for concentrated instant-exit co-LP;
- discounted credit and 72h unbonding for full-range oracle co-LP;
- direct oracle-LP accounting and unbonding;
- market-priced mint admission replacing the static dust floor;
- sustained versus short-window manipulation behavior;
- conservative forced-unwind co-LP backing;
- post-reveal mint completion and committed atomic-burn paths surviving liquidation.
