# WrapSynth economic stress-testing framework

This document describes how to run, verify and extend the permanent economic
stress-testing framework in `solana/economic-stress`.

The framework provides quantitative evidence for operator review. It does not
declare WrapSynth safe, audited or mainnet-ready and it does not replace the
existing launch gates, independent security review or operational rehearsals.

## 1. Repository layout

```text
solana/economic-stress/
  package.json
  README.md
  src/
    cli.ts
    analysis.ts
    engine/          deterministic clock/event loop, seeded randomness, ledger, metrics
    models/          protocol, vault, markets, oracle, auction, redemption, actors
    scenarios/       deterministic catalog and historical replay
    adapters/        localnet/devnet/snapshot interfaces
    reports/         JSON/CSV/Markdown writers
    validation/      fixtures, invariants, acceptance and differential matrix
  configs/           validated profiles
  fixtures/          operator-supplied historical/protocol inputs
  tests/             automated framework tests
  results/           immutable run artifacts

docs/
  ECONOMIC_STRESS_TESTING.md
  ECONOMIC_MODEL_ASSUMPTIONS.md
  ECONOMIC_STRESS_RESULTS.md
```

The implementation uses TypeScript and Node.js. BigInt arithmetic is used for
authoritative token accounting. Floating point is restricted to statistical
price generation, valuations and reporting.

## 2. Safety model

### Simulation mode

Default mode. It is entirely offline and requires:

- no wallet;
- no RPC;
- no production environment variables;
- no real transactions;
- no Monero wallet or real XMR.

Randomness is deterministic and seed-controlled.

### Localnet mode

Localnet mode is reserved for the repository's isolated test validator and
test-lifecycle build. It must use generated test identities and synthetic funds.
It must not load production wallets. Production timing constants are not weakened
in the production binary; the repository's separate `test-lifecycle` feature is
the only supported accelerated timing build.

Current status: the harness surface validates environment availability and fails
closed. Full instruction-level model-versus-program differential execution is
explicitly reported as `NOT RUN` until wired to generated identities and a
persistent validator. Do not represent the existing lifecycle suite alone as
simulator differential parity.

### Devnet mode

Devnet mode is read-only by default. It:

- verifies genesis hash `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`;
- refuses mainnet and unknown clusters;
- requires explicit RPC and program-id arguments;
- scans public program accounts only;
- records incomplete/partial completeness rather than inventing state;
- computes the deployed executable hash;
- never logs keys, seeds, wallet credentials or Monero recovery data.

Stateful execution requires `--execute`, an isolated operator-owned deployment
manifest and `--spending-budget-sol`. The operational drill runner currently
fails closed. Disruptive shocks must be run offline or in isolated localnet, not
on the shared devnet deployment. The framework never stops/restarts/reconfigures
VPS services.

There is no mainnet execution mode.

## 3. Setup and verification

```bash
cd solana/economic-stress
npm ci
npm test
```

Expected current result: **10/10 automated tests passing**.

The tests include mandatory mathematical fixtures A-G, exact integer CPMM
arithmetic, rejection of incomplete starting states, rejection of sub-15 SOL
production floors, deterministic replay, static-vs-economic coverage separation,
bank-run ledger reconciliation and historical CSV validation.

Run fixtures directly:

```bash
node dist/src/cli.js fixtures
```

An accounting invariant failure fails the affected simulation. Economic loss in
a severe scenario is reported as economic evidence and is not automatically an
accounting failure.

## 4. Deterministic scenario execution

Representative commands:

```bash
npm run stress:baseline
npm run stress:all                    # bounded smoke catalog
npm run stress:all -- --full          # full catalog for selected profile
npm run stress:beta
npm run stress:oracle

npm run stress:scenario -- \
  --scenario combined-shock \
  --profile beta-static \
  --seed 42

npm run stress:scenario -- \
  --scenario bank-run \
  --profile beta-static

npm run stress:compare-profiles -- \
  --scenario combined-shock \
  --seed 42
```

Implemented deterministic categories:

1. stable baseline;
2. SOL crash matrix (10%-90% over 5m/1h/6h/24h/7d);
3. XMR rally matrix (10%-400% over the same durations);
4. combined SOL/XMR shock matrix;
5. redemption bank-run matrix (5%-100% over 5m/30m/2h/12h/24h);
6. liquidity withdrawal;
7. keeper inventory exhaustion;
8. keeper outages;
9. LP outages including permanent unavailability;
10. auction liquidity stress;
11. static/oracle/hypothetical profile comparison command;
12. correlated operational failure;
13. prolonged adverse market;
14. oracle lifecycle including deterioration and user-liquidity re-entry.

Bank-run demand is measured against modeled outstanding supply, but wsXMR that
is already deployed in pools or held by keepers is not magically available to
ordinary holders. Rejected/unsubmitted demand is tracked as unmet demand rather
than treated as permanent loss.

## 5. Monte Carlo

```bash
npm run stress:monte-carlo -- \
  --paths 10000 \
  --days 30 \
  --seed 42
```

Supported path counts:

- 100 for smoke tests;
- 1,000 for development;
- 10,000 for standard research;
- up to 100,000 as an extended profile, subject to runtime budget.

The stochastic model supports correlated returns, heavy tails, jumps, seeded
volatility clustering, changing correlation regimes, path-dependent actor
latency and demand jitter. Liquidity contraction is represented by explicit
liquidity-withdrawal/reduced-external-liquidity scenarios; a fully endogenous
liquidity-withdrawal response to realized volatility remains a documented model
limitation.

Reports include path counts, invalid path details, fractions with adverse
outcomes, medians, adverse percentiles, worst observations, conditional expected
shortfall and normal confidence intervals. Seeds/configuration/events for the
worst stored paths are saved in `worst-paths.json` and can be replayed.

Synthetic frequencies are conditional on uncalibrated assumptions and are not
real-world probability estimates.

## 6. Historical replay

```bash
npm run stress:historical -- \
  --input fixtures/historical/prices.csv
```

Required CSV header:

```csv
timestamp,sol_usd,xmr_usd
```

The parser supports Unix/UTC timestamps, arbitrary spacing, duplicate rejection,
positive-price validation, UTC normalization and explicit material-gap reporting.
It does not fabricate or silently interpolate missing prices. Replay uses the
latest historical observation not after the current simulated time.

The evidence file records worst observed 24h/7d/30d relative movements. Rolling
launch-date and block-bootstrap Monte Carlo replay are not yet implemented as
separate commands and are marked incomplete rather than implied.

## 7. Parameter sweeps

```bash
npm run stress:sweep -- --parameter collateral-floor
npm run stress:sweep -- --parameter debt-cap
npm run stress:sweep -- --parameter pool-depth
npm run stress:sweep -- --parameter idle-collateral
npm run stress:sweep -- --parameter keeper-inventory
npm run stress:sweep -- --parameter keeper-reaction
```

Implemented values follow the requested research grid. Sub-15 SOL floors are
run only under the explicitly marked hypothetical profile. USD-denominated debt
cap inputs are converted to token caps at initialization and are not represented
as permanent USD caps.

The framework deliberately avoids a prohibitive full Cartesian product by
default. Sweeps are one-dimensional; selected interaction sampling remains an
extension point.

## 8. Devnet evidence commands

Read-only snapshot:

```bash
npm run stress:devnet:snapshot -- \
  --rpc https://api.devnet.solana.com \
  --program-id 5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN
```

Preflight (fails closed without manifest/execution/spending budget):

```bash
npm run stress:devnet:preflight -- \
  --rpc https://api.devnet.solana.com \
  --program-id 5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN
```

Bounded read-only observation:

```bash
npm run stress:devnet:observe -- \
  --rpc https://api.devnet.solana.com \
  --program-id 5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN \
  --duration 24h \
  --interval-seconds 300
```

Observation is capped at 48 hours in one invocation and writes immutable
snapshot files. It performs no writes to chain.

## 9. Differential-validation matrix

Current status:

| Operation | Offline model | Localnet program | Devnet | Status |
|---|---|---|---|---|
| Mint accounting | Implemented | Harness surface only | Read-only scan | **NOT RUN for instruction-level parity** |
| Burn accounting | Implemented | Harness surface only | Read-only scan | **NOT RUN for instruction-level parity** |
| Debt reconciliation | Implemented | Harness surface only | Read-only scan | **NOT RUN for instruction-level parity** |
| Co-LP accounting | Approximation implemented | Harness surface only | Read-only scan | **UNVALIDATED approximation** |
| Oracle observation/risk | Approximation implemented | Harness surface only | Read-only scan | **UNVALIDATED bucket-boundary parity** |
| Auction accounting | Approximation implemented | Harness surface only | Read-only scan | **UNVALIDATED approximation** |
| Pending returns | Ledger implemented | Harness surface only | Read-only scan | **NOT RUN for instruction-level parity** |

Exact equality is required for integer token accounting once a differential case
is executed. No parity is claimed for components that have not been executed.

## 10. Output artifacts and reproduction

Every run writes `results/RUN_ID/` with manifest, config, assumptions, summary,
Markdown/CSV reports, accounting snapshot, invariant results, events and model
validation notes. Manifests include model version, timestamp, seed-independent
environment data, git commit, source program id and local program binary hash
where available.

To reproduce a result:

1. check out the recorded git commit or confirm the intentional working-tree
   difference;
2. run `npm ci && npm test`;
3. rerun the documented command with the same seed/config;
4. compare `summary.json`, `timeseries.csv` and `accounting.json`.

For Monte Carlo worst paths:

```bash
npm run stress:replay -- \
  --run-id <monte-carlo-run-id> \
  --path <seed>
```

## 11. Acceptance criteria implemented

Mandatory correctness:

- zero unexplained accounting discrepancies;
- deterministic replay for identical seeds;
- no negative balances or invented inventory;
- explicit supply/debt reconciliation including pending-burn exceptions;
- no hidden capital injections.

Normal-operation research targets:

- zero realized user losses;
- no expired unresolved legitimate claims after modeled deadlines;
- no unexplained persistent depeg;
- positive LP operating margin under explicitly selected assumptions.

Stress research targets are reported quantitatively rather than converted into
a claim of safety. Severe scenarios may legitimately produce economic loss,
unresolved demand, illiquid auctions or persistent depeg; those outcomes are
reported honestly.
