# WrapSynth economic stress-testing framework

This directory contains a permanent offline economic stress-testing framework
for the current Solana implementation of WrapSynth. It is an evidence-generation
and operator decision-support tool. It is **not** an audit, a proof of safety, or
a mainnet launch approval.

The implementation is TypeScript/Node.js and uses BigInt integer accounting for
protocol-equivalent token movement. External prices and statistical summaries
use floating-point arithmetic only as model inputs/reporting, never as token
ledger arithmetic.

## Execution modes and hard boundaries

There are exactly three execution modes:

1. **simulate** — default. Entirely offline, deterministic, no wallet, no RPC,
   no real transactions, and no production environment variables.
2. **localnet** — isolated local-validator validation using the repository's
   test-lifecycle program build. Generated test identities only. Disruptive
   scenarios belong here or in simulate mode.
3. **devnet** — read-only by default. The adapter verifies the Solana devnet
   genesis hash `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`, refuses mainnet
   and unknown clusters, and never uses production Monero wallets or real XMR.

There is intentionally **no mainnet execution mode**.

Stateful devnet execution is not silently enabled. It requires all of:

- `--execute`
- `--manifest <file>` describing an isolated operator-owned test deployment
- `--spending-budget-sol <amount>`
- a passing preflight

The implemented CLI currently exposes the preflight/evidence surface and fails
closed for operational drills until a reviewed isolated-deployment drill runner
is supplied. It never stops, restarts or reconfigures existing VPS services and
never interacts with unrelated user vaults or the shared public soak deployment.

No private keys, seeds, secret scalars, wallet credentials or Monero recovery
data are required or logged.

## Install and test

```bash
cd solana/economic-stress
npm ci
npm test
```

The test suite covers mathematical fixtures, exact integer constant-product
arithmetic, configuration rejection of incomplete economic starting states,
production collateral-floor rejection, deterministic replay, static-vs-economic
coverage separation, finite redemption capacity and historical CSV validation.

## CLI commands

```bash
npm run stress:baseline
npm run stress:all                    # smoke catalog; use -- --full for full catalog
npm run stress:beta                   # canonical scenarios applicable to beta-static
npm run stress:oracle                 # canonical scenarios applicable to oracle-active

npm run stress:monte-carlo -- \
  --paths 10000 \
  --days 30 \
  --seed 42

npm run stress:scenario -- \
  --scenario combined-shock \
  --profile beta-static \
  --seed 42

npm run stress:scenario -- \
  --scenario bank-run \
  --profile beta-static

npm run stress:sweep -- --parameter collateral-floor
npm run stress:sweep -- --parameter keeper-inventory
npm run stress:historical -- --input fixtures/historical/prices.csv
npm run stress:replay -- --run-id example --path 42

npm run stress:localnet
npm run stress:devnet:snapshot -- \
  --rpc https://api.devnet.solana.com \
  --program-id 5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN
npm run stress:devnet:preflight -- \
  --rpc https://api.devnet.solana.com \
  --program-id 5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN
npm run stress:devnet:observe -- --duration 24h
npm run stress:report
```

Notes:

- No RPC endpoint or program id is silently defaulted for devnet commands.
- `stress:devnet:observe` is read-only, explicitly bounded to at most 48 hours,
  requires explicit RPC/program arguments, and writes repeated immutable
  snapshots. It does not submit transactions or touch services.
- `stress:localnet` without `--execute-localnet` is a NOT RUN environment
  surface. With the flag it validates local prerequisites but still fails closed.
  Setting `WRAPSYNTH_STRESS_RUN_LIFECYCLE=1` additionally runs the existing
  test-lifecycle mocha suite with the production binary copied aside and restored;
  that is lifecycle evidence, not yet instruction-level simulator parity.
- `stress:all` uses a bounded smoke catalog by default. Canonical beta/oracle
  suites are invoked through `stress:beta` and `stress:oracle` or with
  `stress:all -- --full`.

## Configurations

Validated profiles live in `configs/`:

- `beta-static.json` — illustrative source-informed static beta configuration.
- `oracle-active.json` — illustrative future oracle-active configuration.
- `conservative.json` / `extreme.json` — bounded sensitivity configurations.
- `monte-carlo.json` — stochastic research profile with heavy tails, jumps,
  volatility clustering, correlation regimes and stochastic actor latency.

Configurations are validated before simulation. In particular, initial wsXMR
held by users, keepers, liquidators, the internal pool and the external pool
must exactly equal modeled initial vault debt/supply. The simulator rejects an
incomplete economic starting state instead of inventing inventory.

Production profiles reject collateral floors below the compiled 12 SOL/wsXMR
minimum. Lower floors can only be run under the explicitly marked
`hypothetical` profile.

## Output artifacts

Each run writes an immutable directory under `results/RUN_ID/` containing:
`manifest.json`, `configuration.json`, `assumptions.json`, `summary.json`,
`summary.md`, `scenarios.csv`, `timeseries.csv`, `vaults.csv`, `actors.csv`,
`accounting.json`, `invariant-results.json`, `worst-paths.json`,
`model-validation.json` and `evidence/`.

Manifests record timestamp, model version, git commit, source-tree program id,
program binary hash when present, Node version and relevant protocol config.
Historical source/deployment mismatch evidence is explicit.

Monte Carlo output stores aggregate statistics and a bounded number of worst
paths rather than unmanageably large per-path timeseries.

## Historical replay input

`stress:historical` accepts local CSV input with the exact header:

```csv
timestamp,sol_usd,xmr_usd
```

Timestamps may be Unix seconds or ISO/UTC date strings. Rows are sorted,
duplicate timestamps are rejected, positive prices are required, material gaps
are reported and missing prices are never fabricated or silently interpolated.
Replay uses the latest observation not after the simulated time. Historical
asset prices do **not** establish that historical wsXMR liquidity would have
existed.

## Implemented model scope

Implemented major components:

- deterministic discrete-time/event-queue simulator;
- integer ownership ledger with explicit issuance, burns, transfers and capital
  injections;
- static-beta collateral valuation, locks, caps, burn settlement and pro-rata
  liquidation redemption approximation;
- endogenous multi-window oracle approximation with harmonic liquidity,
  depth/credit activation requirements and production input clamp approximation;
- exact production constant-product swap integer formula (997/1000 fee input);
- finite internal and external liquidity;
- finite LP, keeper and liquidator inventories;
- LP availability/outage and finite collateral top-up budget;
- tranche liquidation auction approximation matching on-chain `bid(wsxmr_amount)`:
  each tick clears as much debt as the liquidator can fund, offered collateral
  shrinks pro-rata per tranche, and the kicker bond refunds only on the final
  clearing tranche;
- deterministic stress catalog, Monte Carlo, parameter sweeps, historical replay,
  acceptance evaluation and reproducible artifacts;
- read-only devnet genesis-validated snapshot and gated preflight surface.

Important limitations are documented in `../../docs/ECONOMIC_MODEL_ASSUMPTIONS.md`.
Do not claim full simulator fidelity for unvalidated components.
