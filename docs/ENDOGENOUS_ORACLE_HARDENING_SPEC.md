> **Historical design note:** this document describes the earlier direct-vs-oracle-co-LP weighted security model. The current implementation uses the simplified uniform canonical-liquidity model documented in `ENDOGENOUS_CDP_BNB_BASE.md`; this file is retained for design history and attack analysis, not as exact current behavior.

# Endogenous Oracle Hardening — Implementation Specification

> **Status: active target design, partially implemented in the EVM working
> tree as of 2026-11-30.** Implemented directionally on EVM: oracle confidence
> states, direct oracle LP with unbonding, oracle-eligible full-range co-LP,
> leg-specific circularity weights, own-vault co-LP exclusion, debt-scaled
> security requirements, bootstrap debt caps, divergence breakers, recovery /
> maturity checkpoints, last-good thresholds, and conservative forced-unwind
> co-LP backing valuation.
>
> This remains the production-hardening target, not a claim that production
> hardening is complete. Partial-debt bids are implemented directionally for
> objectively triggered `FULL_ACTIVE` endogenous auctions, but exhaustive
> adversarial validation, production pool maturation, proven competitive
> bidder depth, some exact interface/details in this spec (for example any
> fee-collection interface differences), and Solana parity are not complete. Where this document and the
> Solidity implementation differ, the contracts and tests are authoritative;
> update one or the other deliberately rather than treating the mismatch as
> accidental drift.
>
> The protocol may remain a capped beta, but it must not scale to production
> value until the mechanisms below are implemented and adversarially validated.

## 1. Purpose

The protocol needs an endogenous wsXMR/collateral price because BNB Chain and
Base do not have a keyless production XMR oracle. The design keeps the current
high-level shape:

- the pool TWAP gates minting and liquidation triggering;
- the Dutch auction remains the sole collateral-execution price mechanism;
- co-LP remains a first-class capital-efficiency and market-making feature.

The hardening goal is not to prove that the endogenous oracle is impossible to
manipulate. That is impossible in the presence of anonymous, sybilable,
attacker-controlled liquidity. The goal is instead:

1. prevent the same vault collateral from receiving full credit both as backing
   and as independent oracle security;
2. measure manipulation resistance using committed, wide, non-reused liquidity
   rather than raw pool balances or spoofable virtual liquidity;
3. scale permitted system debt to conservative manipulation-cost estimates;
4. fail closed for new risk creation when the oracle is uncertain;
5. avoid wrongful irreversible collateral transfer when auction competition is
   thin;
6. preserve atomic mint/burn completion guarantees in every oracle state.

## 2. Non-goals and hard limits

### 2.1 Ownership independence cannot be proven on-chain

A direct LP position controlled by an attacker is indistinguishable from a
position controlled by an honest external LP. Sybil vaults and sybil users are
assumed. No liquidity counter, address count, volume measure, or per-vault cap
can prove independence.

The design therefore uses an explicit **adversarial-liquidity haircut**. This
is a security assumption, not a measurement. It must be disclosed in user-facing
documentation and conservative enough that the system remains safe even if a
large fraction of apparent liquidity is attacker-controlled.

### 2.2 Ordinary direct pool liquidity cannot be valued conservatively

For a fixed Uniswap V3 virtual liquidity `L`, an arbitrarily narrow position can
commit arbitrarily little real token value and disappear after a small price
move. Therefore ordinary pool liquidity of unknown width has no useful positive
lower bound as manipulation resistance.

Raw pool token balances are also insufficient because they include:

- out-of-range one-sided positions that do not resist further movement;
- direct donations to the pool contract, which are not liquidity at all;
- co-LP collateral that is already backing vault debt.

Consequently, production oracle credit may be assigned only to liquidity whose
range and ownership class are known because it entered through a
protocol-mediated oracle-liquidity path.

### 2.3 This spec does not solve auction liquidity by itself

Oracle hardening and liquidation hardening are coupled. Even a correct trigger
can produce bad outcomes if the attacker is the only bidder. Partial bids and
validated competitive auction liquidity remain mandatory before production scaling.

## 3. Threat model

Assume an attacker who can:

- control many vaults, users, LP positions, and wallet addresses;
- self-mint wsXMR where the minting rules allow it;
- supply both sides of co-LP through different sybil addresses;
- provide direct pool liquidity outside protocol-mediated paths;
- wash trade against their own liquidity;
- add narrow/out-of-range liquidity and direct token donations;
- hold an extreme pool price for hours when liquidity is thin;
- corner a large fraction of liquid wsXMR float;
- bid in their own triggered auctions;
- use significant external capital;
- wait through long TWAP windows and exploit LP offline periods.

Assume also that:

- upward wsXMR price corrections are slow because creating new wsXMR requires
  the XMR atomic-mint path;
- downward corrections depend on burn/redemption liquidity and LP liveness;
- auction participants may be scarce precisely during manipulation;
- collateral assets can have issuer, transfer, or market-hour discontinuities.

## 4. Core design invariant

The system should satisfy this economic invariant under conservative modeling:

```text
costToManipulateAndHoldOracle
    ≥ safetyMultiple × maximumExtractableValueFromOracleManipulation
```

Because exact attacker cost and exact extractable value are unknowable, the
implementation uses deliberately conservative proxies:

- committed full-range oracle-eligible liquidity rather than total pool `L`;
- an adversarial-ownership haircut;
- discounted co-LP credit;
- own-vault co-LP exclusion for vault liquidation decisions;
- debt-proportional activation requirements;
- divergence circuit breakers;
- conservative forced-unwind valuation of co-LP backing;
- hard system debt caps while confidence is below the strongest tier.

## 5. Terminology and units

| Term | Meaning |
|---|---|
| `P2`, `P6`, `P24` | normalized collateral per `1e8` wsXMR from the 2h/6h/24h TWAP windows |
| `Pmin` | minimum of the three window prices |
| `Pmax` | maximum of the three window prices |
| `Pmed` | median of the three window prices |
| `L` | Uniswap/PancakeSwap V3 virtual liquidity units |
| `OEL` | oracle-eligible liquidity — protocol-mediated liquidity whose range/class is known |
| `DOL` | direct oracle liquidity — user-owned two-sided liquidity, not vault collateral |
| `coLP-OEL` | oracle-eligible co-LP liquidity — circular and therefore discounted |
| collateral units | normalized 18-decimal collateral units unless explicitly raw |
| debt value | `wsxmrDebt × price / 1e8`, in normalized collateral units |

The static oracle-security floor is **collateral-denominated**, not inherently dollar-denominated.
For USDC it approximates dollars; for QQQB or another non-dollar collateral it
does not. Deployment output must display both collateral units and an off-chain
USD estimate. Despite the legacy variable name `endogenousMinDepthValue`, this is
a weighted directional-security requirement, not raw pool TVL.

## 6. Oracle-eligible liquidity model

### 6.1 Liquidity classes

There are three mutually exclusive liquidity classes:

1. **DOL — direct oracle liquidity**
   - user supplies both wsXMR and collateral;
   - no vault collateral is used;
   - position is opened through the protocol router/hub so its range and claim
     ownership are tracked;
   - capital cannot simultaneously count as vault collateral;
   - receives the highest oracle weight, subject to the adversarial haircut.

2. **coLP-OEL — oracle-eligible co-LP**
   - existing co-LP structure: user wsXMR paired with vault collateral;
   - capital-efficient and useful for market making;
   - circular because the collateral leg also backs vault debt;
   - receives discounted oracle weight;
   - the vault whose collateral is supplied receives zero credit from that
     liquidity when that vault itself is being judged for liquidation.

3. **non-OEL pool liquidity**
   - ordinary direct Uniswap/PancakeSwap liquidity not opened through the
     oracle-liquidity path;
   - useful market liquidity but receives **zero oracle activation credit**;
   - still affects real execution and arbitrage, but is not relied upon for
     consensus security because width/provenance cannot be measured.

### 6.2 Eligibility requirements

For a position to receive OEL credit:

- it must be full-range or the closest representable full-range position for
  the pool's tick spacing;
- it must be opened through the hub/router path that records its class;
- it must remain active and unwithdrawn;
- withdrawal must use an unbonding queue rather than instant exit;
- leverage or reuse of the same collateral in another oracle-credit position
  must be impossible within protocol-mediated paths.

Full-range eligibility is intentionally strict. It makes the position active at
every price, removes narrow-range spoofing, and lets aggregate liquidity be
valued linearly from aggregate `L` without iterating every position.

Concentrated co-LP remains supported for market making and fee generation, but
it simply receives no oracle activation credit. This preserves co-LP as a
feature without pretending all co-LP depth is oracle security.

### 6.3 Unbonding

DOL positions use mandatory unbonding:

```text
requestOracleLPUnwind(position) → UNBONDING
after ORACLE_LP_UNBONDING_SECONDS → withdrawOracleLP(position)
```

Recommended starting value for modeling: **48–72 hours** in seconds.

During unbonding:

- liquidity remains in the pool;
- the position continues to count as current liquidity;
- no new manipulation-sensitive action may treat withdrawal as instantaneous;
- after the unbonding delay, withdrawal is permissionless.

Co-LP positions may optionally opt into oracle-eligible unbonding. Co-LP that
retains instant withdrawal remains fully functional but receives zero OEL
credit. Liquidation forced-unwinds override voluntary unbonding because vault
solvency has priority.

### 6.4 Oracle-liquidity interfaces

Direct oracle liquidity uses a separate claim type rather than bare pool NFTs:

```text
depositOracleLP(collateralAmount, wsxmrAmount, minLiquidity, deadline)
    → positionId

requestOracleLPUnwind(positionId)
withdrawOracleLP(positionId)
collectOracleLPFees(positionId)
```

Rules:

- the router mints one full-range pool position per deposit; batched/share
  accounting is explicitly out of scope for v1 because it adds accounting and
  withdrawal complexity without improving oracle security;
- the NFT/custodial position is held by the router or hub, while the owner has
  a recorded claim;
- input legs are value-matched at current pool tick within explicit slippage;
  leftovers are refunded or credited, never silently donated;
- fees accrue to the recorded owner while liquidity remains deployed;
- the collateral used for DOL cannot simultaneously be vault collateral;
- withdrawal before unbonding is impossible;
- owner claims are transferrable only if transfer does not weaken accounting;
  non-transferable is the conservative default.

Oracle-eligible co-LP uses the existing co-LP flow plus an explicit opt-in:

```text
oracleEligible = fullRange && acceptsUnbonding
```

For oracle-eligible co-LP:

- either capital owner may request unwind, matching today's control model;
- completion is possible only after the unbonding delay;
- proceeds distribution remains the existing fixed 50/50 split in both assets;
- rebalancing is not treated as oracle-eligible because changing range breaks
  the full-range invariant; a party seeking a new range exits after unbonding
  and opens a new position;
- forced liquidation unwind remains possible and immediately removes OEL credit.

Non-eligible co-LP must behave exactly as it does today from the user's
perspective, except that it receives no oracle activation credit. Concentrated
non-eligible positions are still included in conservative forced-unwind backing
valuation; oracle credit and backing valuation are separate questions.

## 7. Oracle-security measurement

### 7.1 Aggregate tracked liquidity

Maintain:

```text
directOracleLiquidityTotal      // aggregate L of active DOL full-range positions
coLPOracleLiquidityTotal        // aggregate L of active oracle-eligible co-LP positions
coLPOracleLiquidityByVault[v]   // aggregate oracle-eligible co-LP L attributable to vault v
```

These are exact because only full-range protocol-mediated positions are counted.

### 7.2 Valuing full-range liquidity

For aggregate liquidity `L` at the current pool sqrt price, calculate token
amounts using standard Uniswap V3 `LiquidityAmounts` math for the full-range
ticks. Convert token ordering correctly:

```text
collateralAmount_raw(L, sqrtPrice)
wsxmrAmount_raw(L, sqrtPrice)
```

Normalize collateral and value the wsXMR side at the weakest window price:

```text
collateralLeg(L) = normFromRaw(collateralAmount_raw)
wsxmrLeg(L)      = wsxmrAmount_raw × Pmin / 1e8
positionValue(L) = collateralLeg(L) + wsxmrLeg(L)
```

Because all credited positions are full-range, these values are linear in `L`
and can be computed from aggregate `L` without iterating positions.

### 7.3 Leg-specific circularity weights

A two-sided oracle-liquidity position does not have uniform provenance risk:

- the collateral leg of DOL is fresh, non-reused collateral locked in the pool;
- the wsXMR leg of DOL may still be attacker-self-minted, so it is partially
  circular even though the position is direct;
- the collateral leg of coLP-OEL is explicitly vault collateral and therefore
  highly circular;
- the wsXMR leg of coLP-OEL is user-supplied, but may still be attacker-controlled
  or attacker-self-minted through sybil accounts.

The oracle therefore weights legs separately instead of assigning one weight to
an entire position.

Weight parameters:

```text
ASSUMED_HONEST_DIRECT_BPS       // adversarial-ownership haircut for all OEL, 3000–5000 initial modeling range
DOL_WSXMR_WEIGHT_BPS            // discount for possibly self-minted direct wsXMR, 5000–8000 initial range
COLP_COLLATERAL_WEIGHT_BPS      // discount for circular vault collateral, 1000–3000 initial range
COLP_WSXMR_WEIGHT_BPS           // discount for user/sybil wsXMR, 2500–5000 initial range
```

First compute class-level side values from aggregate full-range `L`:

```text
directCollateral = collateralLeg(directOracleLiquidityTotal)
directWsxmr      = wsxmrLeg(directOracleLiquidityTotal)
coLPCollateral   = collateralLeg(coLPOracleLiquidityTotal)
coLPWsxmr        = wsxmrLeg(coLPOracleLiquidityTotal)
```

Effective system-side values:

```text
effectiveCollateralSystem =
    ASSUMED_HONEST_DIRECT_BPS × directCollateral / 10000
  + ASSUMED_HONEST_DIRECT_BPS × COLP_COLLATERAL_WEIGHT_BPS × coLPCollateral / 100000000

effectiveWsxmrSystem =
    ASSUMED_HONEST_DIRECT_BPS × DOL_WSXMR_WEIGHT_BPS × directWsxmr / 100000000
  + ASSUMED_HONEST_DIRECT_BPS × COLP_WSXMR_WEIGHT_BPS × coLPWsxmr / 100000000
```

For a liquidation decision against vault `v`, first exclude that vault's own
coLP liquidity:

```text
otherCoLPLiquidity(v) =
    coLPOracleLiquidityTotal − min(coLPOracleLiquidityTotal, coLPOracleLiquidityByVault[v])
```

Then compute `coLPCollateral` and `coLPWsxmr` from `otherCoLPLiquidity(v)`
rather than total coLP liquidity. The result is `effectiveCollateralForVault(v)`
and `effectiveWsxmrForVault(v)`.

This directly addresses the worst circularity: a vault's own deployed
collateral cannot help activate the market judgment against that same vault.
It also avoids treating freshly self-minted wsXMR as equivalent to fresh
collateral capital.

### 7.4 Directional manipulation-cost proxies

For a constant-product full-range approximation, the capital input required to
move price by factor `r` is approximately:

```text
upwardCost   ≈ effectiveCollateralSide × (sqrt(r) − 1)  // buy wsXMR / push price up
downwardCost ≈ effectiveWsxmrSide      × (sqrt(r) − 1)  // sell wsXMR / push price down
```

Use a stress factor `ORACLE_STRESS_RATIO` with initial modeling range
**1.5–2.0**. The fixed-point square root must use deterministic integer math
and explicit rounding. These are capital-input proxies, not claims of realized
attacker loss. The adversarial haircut and safety multiples exist partly
because a self-owned-liquidity attacker can recover much of the mechanical
cost.

Activation security metrics:

```text
upwardOracleSecuritySystem      = upwardCost(effectiveCollateralSystem)
downwardOracleSecuritySystem    = downwardCost(effectiveWsxmrSystem)
oracleSecuritySystem            = min(upwardOracleSecuritySystem, downwardOracleSecuritySystem)

upwardOracleSecurityForVault(v) = upwardCost(effectiveCollateralForVault(v))
oracleSecurityForVault(v)       = upwardOracleSecurityForVault(v)
```

Vault liquidation primarily uses the upward cost because the wrongful-
liquidation attack is a wsXMR price pump. The system-level mint/activation
metric uses the weaker direction so downward manipulation cannot cheaply
expand minting or suppress risk enforcement.

`oracleCapitalSystem` and `oracleCapitalForVault(v)` remain separate monitoring
views equal to the unweighted current position value of effective liquidity;
activation compares directional manipulation-cost metrics, not raw capital,
pool balances, or raw liquidity.

## 8. Price integrity and divergence rules

The three windows remain:

- 2h short;
- 6h medium;
- 24h long.

Minting uses `Pmax`; liquidation uses `Pmin`.

Add explicit divergence measurement:

```text
divergenceBps = (Pmax − Pmin) × 10000 / Pmed
```

Oracle price integrity fails when either condition holds:

```text
divergenceBps > ORACLE_MAX_DIVERGENCE_BPS
spotPrice deviates from Pmed by more than ORACLE_SPOT_MAX_DEVIATION_BPS
```

Initial modeling ranges:

- `ORACLE_MAX_DIVERGENCE_BPS`: 1000–1500 (10–15%);
- `ORACLE_SPOT_MAX_DEVIATION_BPS`: 500–1000 (5–10%).

When price integrity fails:

- no new mint initiation or LP key engagement;
- no new endogenous liquidation kicks while divergence is active;
- fallback bonded kicks remain available, and rescue/cancellation uses the
  retained last-good endogenous coverage threshold described in §9.5 rather
  than reverting immediately to a stale static floor;
- post-reveal mint completion still succeeds;
- committed/refundable atomic burn paths still succeed;
- existing auctions continue;
- LP rescue/repayment remains available;
- fallback bonded-kick behavior is governed by the confidence state rules below.

This is intentionally conservative because extreme short-lived ticks can move a
geometric long-window TWAP without requiring the attacker to hold a moderate
price for the full window.

## 9. Oracle confidence state machine

Replace the current binary `active` flag with:

```solidity
enum OracleConfidence {
    DISABLED,       // no pool/config/cardinality/window data, or read failure
    BOOTSTRAP,      // readable but insufficient security/maturity
    MINT_ACTIVE,    // sufficient for market-priced mint admission only
    FULL_ACTIVE,    // sufficient for mint admission and liquidation triggering
    DEGRADED        // divergence/stress state; fail closed for new risk
}
```

### 9.1 Readability requirements

A pool is readable only if:

- configured pool, collateral token, and wsXMR token are nonzero;
- observation cardinality meets the minimum;
- all three window observations succeed;
- all prices and liquidity samples are nonzero;
- the pool has enough observation history for the long window;
- current liquidity is nonzero.

Cardinality alone must not be treated as maturity. Deployment/monitoring must
also verify oldest-observation age and observation density where the pool type
exposes them.

### 9.2 Security requirements

Define collateral-denominated system debt value using `Pmed`, the median window
price. Mint coverage itself still uses `Pmax`; `Pmed` is used here because the
security requirement should not be trivially expandable or contractible by a
short-lived spike in either direction:

```text
systemDebtValue = globalTotalDebt × Pmed / 1e8
```

Define requirements:

```text
mintSecurityRequirement = max(
    MIN_ORACLE_SECURITY_MINT,
    systemDebtValue × MINT_SECURITY_MULTIPLE_BPS / 10000
)

fullSystemSecurityRequirement = max(
    MIN_ORACLE_SECURITY_FULL,
    systemDebtValue × FULL_SECURITY_MULTIPLE_BPS / 10000
)

liquidationSecurityRequirement(v) = max(
    fullSystemSecurityRequirement,
    vaultObligationValue(v) × VAULT_SECURITY_MULTIPLE_BPS / 10000,
    vaultExcessCollateralValue(v) × EXCESS_SECURITY_MULTIPLE_BPS / 10000
)
```

`vaultObligationValue(v)` uses `Pmed` and includes public debt, pending debt,
and inter-LP payables. `vaultExcessCollateralValue(v)` is:

```text
max(0, hardenedBacking(v) − vaultObligationValue(v))
```

The excess term exists because a manipulated auction against a healthy vault can
transfer equity beyond the debt amount when auction competition is thin.

Beta correction: the initially proposed 1–3× gross-debt multiples are
mathematically infeasible for a full-range endogenous pool. Even if all wsXMR
supply is locked as balanced direct oracle liquidity, weighted mechanical
manipulation capital is only a fraction of total debt value. The beta model
therefore treats debt multiples as growth throttles and puts the principal
wrongful-liquidation comparison on vault-level extractable equity:

- `MINT_SECURITY_MULTIPLE_BPS`: 1000 (10% of system debt value);
- `FULL_SECURITY_MULTIPLE_BPS`: 1500 (15% of system debt value);
- `VAULT_SECURITY_MULTIPLE_BPS`: 1000 (10% of vault obligation value);
- `EXCESS_SECURITY_MULTIPLE_BPS`: 2500 (25% of vault excess collateral).

These are security-capital multiples, not liquidity TVL multiples. They are
beta-tunable before deployer lock and still require attack-cost simulation and
production sign-off.

### 9.3 State transitions

For minting/system confidence:

```text
if not readable:                                      DISABLED
else if priceIntegrityFails:                          DEGRADED
else if fullCandidate now and full checkpoints old:   FULL_ACTIVE
else if mintCandidate now and mint checkpoints old:   MINT_ACTIVE
else:                                                 BOOTSTRAP
```

For a liquidation decision against vault `v`, `FULL_ACTIVE` is effective only
if both conditions hold:

```text
system state == FULL_ACTIVE
oracleSecurityForVault(v) ≥ liquidationSecurityRequirement(v)
```

Thus a vault cannot be liquidated by an oracle whose security materially depends
on that vault's own circular co-LP.

### 9.4 Hysteresis

- Loss of price integrity enters `DEGRADED` immediately for new mints.
- Loss of security depth exits `FULL_ACTIVE` immediately for new liquidation
  kicks.
- Re-entering `FULL_ACTIVE` requires a full-strength recovery checkpoint to be
  at least `FULL_RECOVERY_SECONDS` old.
- Re-entering `MINT_ACTIVE` requires a mint-strength recovery checkpoint to be
  at least `MINT_RECOVERY_SECONDS` old.
- A valid kick snapshots the confidence state and relevant price data at kick
  time. Later destruction of liquidity by the liquidation itself does not
  retroactively invalidate that kick.
- A kick started during `FULL_ACTIVE` may proceed through auction even if the
  oracle later degrades. New kicks are governed by the then-current state.

Maturity and recovery checkpoints are explicit rather than implicit:

```text
fullCandidate = readable && priceIntegrityOk
             && oracleSecuritySystem ≥ fullSystemSecurityRequirement

mintCandidate = readable && priceIntegrityOk
             && oracleSecuritySystem ≥ mintSecurityRequirement

if fullCandidate:
    fullRecoveryStartedAt = fullRecoveryStartedAt or now
else:
    fullRecoveryStartedAt = 0

if mintCandidate:
    mintRecoveryStartedAt = mintRecoveryStartedAt or now
else:
    mintRecoveryStartedAt = 0
```

`_updateOracleSecurityCheckpoints()` performs these updates. It is called after
every mutating path that changes DOL, coLP-OEL, debt, or oracle configuration,
and by a permissionless `pokeOracleSecurity()` function. Because checkpoint
writes cannot occur inside the risk view, activation uses the stored checkpoint
plus the current read: a state is active only if the current read satisfies the
relevant candidate condition and the stored checkpoint is old enough.

```text
FULL_ACTIVE requires:
    fullCandidate now
    fullRecoveryStartedAt ≠ 0
    now ≥ fullRecoveryStartedAt + FULL_RECOVERY_SECONDS
    now ≥ oracleSecuritySince + FULL_MATURITY_SECONDS

MINT_ACTIVE requires:
    mintCandidate now
    mintRecoveryStartedAt ≠ 0
    now ≥ mintRecoveryStartedAt + MINT_RECOVERY_SECONDS
```

`oracleSecuritySince` tracks continuity of the static minimum security base:

```text
if oracleSecuritySystem ≥ MIN_ORACLE_SECURITY_FULL:
    oracleSecuritySince = oracleSecuritySince or now
else:
    oracleSecuritySince = 0
```

Because all oracle-credited liquidity enters and exits through protocol-mediated
paths, capital exits reset the checkpoints deterministically. Price-only
interruptions can only be checkpointed when a keeper or user pokes; monitoring
keepers should call `pokeOracleSecurity()` regularly. This is conservative for
capital withdrawal and exact at action time, but it is not a proof that every
intermediate second was healthy. Initial modeling ranges:

- `FULL_MATURITY_SECONDS`: 24–48 hours;
- `FULL_RECOVERY_SECONDS`: 6–24 hours;
- `MINT_RECOVERY_SECONDS`: 1–6 hours.

### 9.5 Last-good thresholds and circuit-breaker griefing resistance

A divergence breaker creates a griefing vector if it simply disables all
liquidation: an underwater LP can repeatedly disturb the pool to keep the
oracle degraded. The design therefore retains last-good conservative risk data
for a bounded period.

Whenever a checkpoint-writing path observes state `MINT_ACTIVE` or
`FULL_ACTIVE`, update:

```text
lastGoodMintThreshold         = active mint threshold
lastGoodLiquidationThreshold  = active liquidation threshold
lastGoodObservedAt            = now
```

These values are stored only through `_updateOracleSecurityCheckpoints()` or an
explicit poke; the risk view itself remains read-only.

In `DEGRADED`, for up to `LAST_GOOD_TTL_SECONDS`:

```text
effectiveCoverageThreshold = max(staticThreshold, lastGoodMintThreshold)
```

Consequences:

- new risk creation remains paused;
- new automatic endogenous kicks remain paused;
- fallback bonded kicks are still possible;
- an LP cannot cancel such a kick merely by satisfying a stale low static
  threshold when a recent last-good market threshold exists;
- after `LAST_GOOD_TTL_SECONDS`, the system is genuinely in long-term fallback
  and bootstrap caps/static rules govern.

Initial modeling range for `LAST_GOOD_TTL_SECONDS`: 24–48 hours. This does not
make fallback liquidation objective, but it removes the cheapest
oracle-griefing escape in which creating divergence instantly erases recent
solvency evidence.

## 10. Behavior by confidence state

| Operation | DISABLED | BOOTSTRAP | MINT_ACTIVE | FULL_ACTIVE | DEGRADED |
|---|---|---|---|---|---|
| post-reveal mint completion | yes | yes | yes | yes | yes |
| atomic burn refund/completion | yes | yes | yes | yes | yes |
| new mint initiation | capped static bootstrap only | capped static bootstrap only | yes, market-priced | yes, market-priced | no |
| provideLPKey / setMintReady for new risk | capped static bootstrap only | capped static bootstrap only | yes | yes | no |
| new endogenous liquidation kick | no | no | no | yes, if vault-specific security passes | no |
| fallback bonded kick | yes | yes | yes | yes | yes, subject to existing anti-griefing rules |
| auction continuation | yes | yes | yes | yes | yes |
| co-LP open | yes, but zero oracle credit if not eligible | yes | yes, subject to coverage | yes | no new positions counted; existing positions unaffected |

### 10.1 Bootstrap hard caps

Fallback/static mode is not production mode. While below `MINT_ACTIVE`:

```text
globalTotalDebt ≤ BOOTSTRAP_GLOBAL_DEBT_CAP
perVaultDebt      ≤ BOOTSTRAP_VAULT_DEBT_CAP
```

The caps are deployment parameters. If they are zero, fallback minting is fully
paused. This avoids stale immutable `minThreshold` becoming the real security
model during oracle stress.

## 11. Conservative co-LP backing valuation

The pre-hardening backing formula `freeCollateral + deployedCollateral` was not a
valid liquidation-trigger input because `deployedCollateral` was original face
value while unwind proceeds are split 50/50 in both assets and vary with price.
The implemented replacement is conservative forced-unwind coverage credit; this
section is the design rationale and exact target semantics.

### 11.1 Position simulation

For each vault `v`, price scenario `q`, and coverage threshold `T`:

1. simulate draining every co-LP position of `v` at price `q` using exact V3
   position math;
2. aggregate `collateralOut(q)` and `wsxmrOut(q)`;
3. normalize collateral output to 18-decimal collateral units;
4. allocate exactly 50% of each token to the vault;
5. cap debt cancellation at total obligations:

```text
vaultCollateralOut(q) = normFromRaw(collateralOut(q)) / 2
vaultWsxmrOut(q)      = wsxmrOut(q) / 2
burnableDebt(q)       = min(obligations(v), vaultWsxmrOut(q))

scenarioCredit(q, T) =
    vaultCollateralOut(q)
  + T × burnableDebt(q) / 1e8
```

The second term is coverage-credit, not a market-price conversion: burning one
wsXMR reduces the collateral requirement by exactly `T` collateral units.

### 11.2 Stress scenarios

Evaluate at minimum:

- current spot price;
- `Pmin`;
- `Pmax`;
- 50% of spot;
- 200% of spot;
- each position's tick-boundary prices where relevant.

Because positions outside their ranges stop changing composition, boundary
prices are important. The implementation may reduce the scenario set if it can
prove monotonicity for a position configuration, but it must document that proof.

### 11.3 Haircuts and caps

```text
coLPBackingCredit(v, T) =
    COLP_BACKING_CREDIT_BPS × min_q scenarioCredit(q, T) / 10000
```

Initial modeling range for `COLP_BACKING_CREDIT_BPS`: 7000–8500 (70–85%). The current EVM implementation uses 8000 (80%).

Then:

```text
backing(v, T) = freeCollateral(v) + coLPBackingCredit(v, T)
```

Use this backing in:

- mint coverage checks;
- collateral withdrawal checks;
- co-LP post-open coverage checks;
- endogenous liquidation coverage checks;
- `getVaultHealth` display.

If a vault has too many positions to evaluate within gas limits, or scenario
math fails, co-LP backing credit must be zero for liquidation-trigger purposes.
New deployments should enforce `MAX_COLP_POSITIONS_PER_VAULT` (recommended
initial range 16–32) so evaluation is bounded. The current EVM implementation uses 24.

## 12. Mint integration

Mint admission uses the stricter of:

- LP's static threshold;
- immutable `minThreshold`;
- market-priced threshold when at least `MINT_ACTIVE`;

subject to confidence-state availability.

Additional requirements:

1. projected system debt after the mint must satisfy the current security
   requirement;
2. projected vault debt must satisfy the vault's own caps;
3. co-LP backing used in coverage must use conservative forced-unwind credit;
4. no new mint initiation or LP engagement is allowed in `DEGRADED`;
5. post-reveal completion is never blocked by oracle state.

The mint key-bond logic remains economically necessary, but bond sizing must use
the same hardened backing and threshold values.

## 13. Liquidation integration

`kick(v)` may use endogenous triggering only when:

- global state is `FULL_ACTIVE`;
- price integrity passes;
- `oracleSecurityForVault(v)` meets the vault-specific requirement;
- hardened backing is below liquidation coverage at `Pmin × 120%`.

The kick stores a snapshot:

```text
oracleConfidenceAtKick
liquidationThresholdAtKick
oracleSecurityForVaultAtKick
backingAtKick
obligationsAtKick
```

The snapshot is evidence for the kick lifecycle. It does not set seizure price.
Auction execution still determines collateral transfer.

Fallback bonded kicks remain available when endogenous triggering is inactive,
but they must not be represented as objective solvency proof.

## 14. Auction dependency

Partial-debt bids are now implemented directionally on EVM:
`bid(vault, wsxmrAmount)` is available when the kick was objectively triggered
in `FULL_ACTIVE` endogenous confidence. Each partial fill removes a
proportional collateral slice so subsequent bidders face the same
debt/collateral ratio. Fallback bonded challenges remain whole-debt because
their ex-post wrongful-kick classification is defined for one clearing
haircut.

The following liquidation work is still a hard dependency for production
scaling:

1. adversarial validation of partial-slice accounting and edge cases;
2. liquidation slices small enough for independent bidders in practice;
3. monitoring of liquid wsXMR float and bidder concentration;
4. a runbook/keeper for seeded but non-trusted auction participation;
5. evidence that real auctions attract competitive bids.

Even with partial bids implemented, a correct endogenous trigger can still be
exploited through auction thinness. Auction validation is not optional
hardening; it is part of the oracle-security model.

## 15. Storage and configuration changes

Indicative new storage:

```solidity
enum OracleConfidence { DISABLED, BOOTSTRAP, MINT_ACTIVE, FULL_ACTIVE, DEGRADED }

struct OracleSecuritySnapshot {
    bool readable;
    OracleConfidence confidence;
    uint256 shortPrice;
    uint256 mediumPrice;
    uint256 longPrice;
    uint256 minPrice;
    uint256 maxPrice;
    uint256 medianPrice;
    uint256 directOracleValue;
    uint256 coLPOracleValue;
    uint256 upwardOracleSecuritySystem;
    uint256 downwardOracleSecuritySystem;
    uint256 oracleSecuritySystem;
    uint256 systemDebtValue;
    uint256 mintSecurityRequirement;
}

uint256 directOracleLiquidityTotal;
uint256 coLPOracleLiquidityTotal;
mapping(address => uint256) coLPOracleLiquidityByVault;
uint256 oracleSecuritySince;
uint64 mintRecoveryStartedAt;
uint64 fullRecoveryStartedAt;
uint256 lastGoodMintThreshold;
uint256 lastGoodLiquidationThreshold;
uint64 lastGoodObservedAt;
```

Direct oracle liquidity positions need claim metadata:

```solidity
struct OracleLPPosition {
    address owner;
    uint128 liquidity;
    uint256 collateralOriginal;
    uint256 wsxmrOriginal;
    uint256 createdAt;
    uint256 unbondingStart;
    bool unbonding;
}
```

Indicative deployment parameters:

```text
ORACLE_LP_UNBONDING_SECONDS
ASSUMED_HONEST_DIRECT_BPS
DOL_WSXMR_WEIGHT_BPS
COLP_COLLATERAL_WEIGHT_BPS
COLP_WSXMR_WEIGHT_BPS
ORACLE_STRESS_RATIO
ORACLE_MAX_DIVERGENCE_BPS
ORACLE_SPOT_MAX_DEVIATION_BPS
MIN_ORACLE_SECURITY_MINT
MIN_ORACLE_SECURITY_FULL
MINT_SECURITY_MULTIPLE_BPS
FULL_SECURITY_MULTIPLE_BPS
VAULT_SECURITY_MULTIPLE_BPS
EXCESS_SECURITY_MULTIPLE_BPS
MINT_RECOVERY_SECONDS
FULL_RECOVERY_SECONDS
FULL_MATURITY_SECONDS
LAST_GOOD_TTL_SECONDS
BOOTSTRAP_GLOBAL_DEBT_CAP
BOOTSTRAP_VAULT_DEBT_CAP
COLP_BACKING_CREDIT_BPS
MAX_COLP_POSITIONS_PER_VAULT
```

Because current deployment parameters are immutable before `lockDeployer()`,
production hardening implies a new deployment/migration rather than patching
live configuration in place.

### 15.1 Conservative initial values for simulation and beta deployment

These are starting points, not proof of safety. Production activation requires
the simulation results in §18.3.

| Parameter | Conservative initial value |
|---|---:|
| `ASSUMED_HONEST_DIRECT_BPS` | 8000 (80%) |
| `DOL_WSXMR_WEIGHT_BPS` | 9000 (90%) |
| `COLP_COLLATERAL_WEIGHT_BPS` | 3000 (30%) |
| `COLP_WSXMR_WEIGHT_BPS` | 5000 (50%) |
| `ORACLE_STRESS_RATIO` | 2× |
| `ORACLE_MAX_DIVERGENCE_BPS` | 1200 (12%) |
| `ORACLE_SPOT_MAX_DEVIATION_BPS` | 750 (7.5%) |
| `MINT_SECURITY_MULTIPLE_BPS` | 1000 (10%) |
| `FULL_SECURITY_MULTIPLE_BPS` | 1500 (15%) |
| `VAULT_SECURITY_MULTIPLE_BPS` | 1000 (10%) |
| `EXCESS_SECURITY_MULTIPLE_BPS` | 2500 (25%) |
| `ORACLE_LP_UNBONDING_SECONDS` | 259200 (72h) |
| `FULL_MATURITY_SECONDS` | 129600 (36h) |
| `FULL_RECOVERY_SECONDS` | 43200 (12h) |
| `MINT_RECOVERY_SECONDS` | 7200 (2h) |
| `LAST_GOOD_TTL_SECONDS` | 129600 (36h) |
| `COLP_BACKING_CREDIT_BPS` | 8000 (80%) |
| `MAX_COLP_POSITIONS_PER_VAULT` | 24 |
| `MIN_TWAP_CARDINALITY` | 256 |

`MIN_ORACLE_SECURITY_MINT`, `MIN_ORACLE_SECURITY_FULL`,
`BOOTSTRAP_GLOBAL_DEBT_CAP`, and `BOOTSTRAP_VAULT_DEBT_CAP` are chain-specific
collateral-denominated or wsXMR-denominated values and must be computed in the
deployment script rather than copied across chains.

## 16. Required events and monitoring

Events:

- `OracleConfidenceChanged(oldState, newState, reason)`;
- `OracleLPDeposited(positionId, owner, liquidity)`;
- `OracleLPUnbondingStarted(positionId, owner, withdrawableAt)`;
- `OracleLPWithdrawn(positionId, owner, liquidity)`;
- `CoLPOracleCreditAdded(vault, user, tokenId, liquidity)`;
- `CoLPOracleCreditRemoved(vault, user, tokenId, liquidity)`;
- `OracleDivergencePaused(Pmin, Pmax, divergenceBps)`;
- `EndogenousKickSnapshotted(vault, backing, obligations, security, threshold)`.

Monitoring must track:

- DOL/coLP-OEL/non-OEL shares;
- estimated manipulation cost;
- system debt value versus security requirements;
- largest vault obligation versus vault-specific security;
- spot/TWAP divergence;
- observation age/density;
- free-floating wsXMR outside attacker-controllable pool positions;
- auction bidder count and bid depth;
- co-LP unwind concentration;
- collateral issuer risk events.

## 17. Deployment and bootstrap sequence

1. Deploy with conservative immutable parameters and explicit nonzero floors.
2. Initialize pool at a conservative externally informed price; this input is a
   bootstrap convenience, not a persistent oracle.
3. Seed ordinary market liquidity for user execution.
4. Seed DOL through the oracle-liquidity path. Do not count non-OEL liquidity
   toward activation.
5. Seed co-LP as desired for market making. Only full-range co-LP positions that
   opt into the unbonding rules may receive discounted OEL credit.
6. Remain in bootstrap debt-capped mode until all windows mature.
7. Verify readability, cardinality, observation density, and divergence.
8. Verify `oracleSecuritySystem` and per-vault security margins on-chain.
9. Enable or recognize `MINT_ACTIVE` only after mint requirements are met.
10. Enable or recognize `FULL_ACTIVE` only after liquidation-strength security
    and auction participation requirements are met.
11. Scale debt caps gradually; never treat static liquidity floors as sufficient
    for future debt growth.

## 18. Test plan

### 18.1 Unit/invariant tests

- weighted liquidity math exactness;
- own-vault co-LP exclusion;
- DOL versus coLP-OEL weight differences;
- full-range amount valuation at multiple prices and token orderings;
- confidence transitions and hysteresis;
- divergence fail-closed behavior;
- bootstrap debt caps;
- bounded co-LP valuation gas usage;
- forced-unwind credit never exceeding rigorous post-unwind coverage;
- atomic mint/burn completion in every confidence state.

### 18.2 Adversarial fork tests

- sybil vault circular activation attempt;
- same economic actor controlling both co-LP legs;
- direct attacker-owned liquidity dominance;
- narrow-position spoof attempt receiving zero credit;
- direct donation to pool receiving zero credit;
- 100×/10,000× short tick spike and resulting long-window movement;
- withdrawal/unbonding behavior during manipulation;
- co-LP unwind cascade;
- manipulated trigger plus single-bidder auction;
- sustained wsXMR discount and premium;
- cardinality gaps and sparse observations.

### 18.3 Economic simulation

Build a parameter-search harness that calculates:

```text
attack cost
attack duration
capital lockup
swap fees
impermanent loss
arbitrage loss
auction profit
wrongful-liquidation profit
probability of LP/keeper response
```

Sweep:

- DOL/coLP shares;
- adversarial ownership fraction;
- total debt;
- vault concentration;
- liquidity width;
- stress ratio;
- auction bidder count;
- XMR transfer/mint latency;
- burn/redemption latency.

Acceptance criterion: no tested profitable attack path within conservative
assumptions. If profitability depends on assuming honest behavior from
unverifiable liquidity, the debt cap or adversarial haircut is too high.

## 19. Open production decisions

These do not block implementation of the mechanism, but they block production
activation and parameter sign-off:

1. exact initial parameter values after simulation;
2. whether DOL incentives are needed to attract non-reused liquidity;
3. whether full-range-only oracle credit attracts enough participation, or
   whether a later version should add wider-range eligibility with additional
   haircuts (v1 remains full-range-only);
4. exact partial-auction interface and settlement rules;
5. migration path for existing vaults/users;
6. how far Solana parity should go beyond the current experimental program-owned endogenous market;
7. whether any external oracle sanity anchor is acceptable when available on
   future chains, even if BNB/Base remain endogenous-only.

## 20. Recommended implementation order

1. **Specification sign-off** — agree on the security model and parameters to
   simulate.
2. **Co-LP backing valuation** — implemented directionally: face-value `deployedCollateral` removed from liquidation-trigger accounting in favor of conservative forced-unwind credit.
3. **Oracle confidence state machine** — implemented directionally: divergence, bootstrap caps, recovery/hysteresis.
4. **Oracle-eligible liquidity accounting** — implemented directionally: DOL path, full-range requirement, coLP weighting, own-vault exclusion.
5. **Debt-proportional activation** — implemented directionally: security requirements scale with system and vault obligations.
6. **Partial liquidation/auction hardening** — partial endogenous bids implemented directionally; adversarial validation and competitive bidder depth still required before production value.
7. **Adversarial validation** — unit, fork, and economic attack simulations.
8. **Capped beta deployment** — real transactions but strict debt caps.
9. **Production scaling review** — only after observed non-reused liquidity and
   competitive auctions exist.

## 21. Success criterion

Co-LP remains useful and capital-efficient, but the protocol no longer depends
on the false premise that liquidity is independent merely because it is large.

The hardened system should be able to say precisely:

- which liquidity receives oracle credit;
- why that liquidity is not the same collateral being judged;
- how much of it is assumed adversarial;
- how much manipulation capital it represents;
- how much debt that manipulation resistance can safely protect;
- what happens when the answer becomes uncertain.

Until those answers are implemented and tested, the endogenous oracle is a beta
risk mechanism, not production-grade economic security.
