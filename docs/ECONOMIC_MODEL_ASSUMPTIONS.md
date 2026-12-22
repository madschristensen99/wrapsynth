# WrapSynth economic model assumptions and source discrepancies

Status: living model-assumptions document for `solana/economic-stress`.
Generated for the implementation present in this working tree. This document is
part of the evidence package; it does not claim that the model is a complete or
audited reproduction of the Solana program.

## 1. Authoritative source revision

Recorded at framework generation time:

- Git commit: `094a8f5439d204fdf22c3bd05d4ccfda5f6c703f`
- Source-tree program id: `5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN`
- Local `target/deploy/wrapsynth_vault_manager.so` SHA256:
  `ebb58bf6e5e3781d6c554539794cf960357ca7932047f4f2c01aae4a58eda444`
- Devnet read-only snapshot at slot `533156971` observed the same executable
  hash for program `5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN`.
- Devnet genesis hash verified:
  `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`.

Authoritative behavior was taken from the Rust source, principally:

- `solana/anchor-program/programs/wrapsynth-vault-manager/src/constants.rs`
- `solana/anchor-program/programs/wrapsynth-vault-manager/src/utils/math.rs`
- `solana/anchor-program/programs/wrapsynth-vault-manager/src/utils/market.rs`
- `solana/anchor-program/programs/wrapsynth-vault-manager/src/state/*.rs`
- `solana/anchor-program/programs/wrapsynth-vault-manager/src/instructions/*.rs`

Documentation and older scripts may refer to superseded program ids. The
invariants documentation itself warns that historical reviewed ids are stale.
The framework therefore records source/deployment evidence in every manifest
rather than silently resolving contradictory assumptions.

## 2. Production constants represented in the model

The simulator uses the reviewed production values unless a configuration is
explicitly marked `hypothetical`:

- minimum static collateral floor: 12 WSOL per wsXMR;
- mint key/par lock ratio: 110%;
- burn lock: 1.3× par plus configured reward;
- static liquidation trigger: 80% of declared par backing terms;
- endogenous mint/liquidation ratios: 150%/120%;
- deployed co-LP collateral beta haircut: 70%;
- oracle minimum external credit: 5% of current shares;
- user-requested co-LP oracle credit: 50% of position shares;
- production auction open delay/duration in non-test builds: 1,800s/86,400s;
- production kick bond: 2% of nominal backing with a 0.05 WSOL floor;
- swap effective input: floor(input × 997/1000), with exact integer output
  `floor(effectiveIn × reserveOut / (reserveIn + effectiveIn))`.

Configurations are illustrative research inputs, not operator-approved mainnet
settings. Hypothetical floors/caps are marked `hypothetical` and production
profiles reject floors below the compiled 15 SOL/wsXMR minimum.

## 3. Exact or high-confidence model components

The following components are intended to be integer-exact for the implemented
abstraction:

1. token custody and conservation in the simulator ledger;
2. constant-product swap input-fee arithmetic;
3. par collateral, mint par lock, burn lock and pro-rata redemption arithmetic;
4. static collateral floor validation;
5. initial supply/debt allocation completeness validation;
6. debt/supply reconciliation including the protocol's pending-burn exception:
   outstanding circulating supply plus pending burn debt reconciles to vault debt;
7. integer deterministic replay for a fixed seed and unchanged model version.

The production debt index is currently fixed at 1e18 in the reviewed source.
The simulator therefore models actual debt directly. If a future source revision
makes the debt index variable, this becomes an unvalidated model divergence.

## 4. Approximations and unvalidated components

These are deliberately separated from exact accounting and must not be reported
as full program fidelity.

### 4.1 Endogenous oracle

The oracle model implements multi-window time-weighted prices, harmonic
liquidity, minimum depth, external-credit activation and a 1bp/s input clamp.
It uses piecewise-constant simulator observations. It does **not** reproduce
Solana bucket-boundary proration byte-for-byte. Exact bucket-boundary parity is
an open differential-validation item.

LP self-opened co-LP receives zero external credit. User-requested positions are
currently modeled as one aggregate liquidity source receiving a configurable
credit fraction (default 50%). Mixed LP-self/user books require a per-position
credit ledger before exact parity can be claimed.

### 4.2 Co-LP accounting

Initial co-LP deployment is modeled as aggregate pool shares attributed to
vaults. Oracle-active backing uses the production conservative formula shape:
invariant shares at the weakest fully-elapsed window price, capped at original
deployed face and haircut at 70%, with accrued fees ignored.

The unwind implementation is a pro-rata asset-leg approximation. Production
uses short-TWAP/entry-value splitting, checkpointed input-fee indices and
position ownership. The approximation is suitable for stress exploration but is
not claimed as exact settlement parity.

### 4.3 Mint and burn handshakes

LP reaction time represents Monero confirmation, secret reveal, user action and
Solana inclusion latency in aggregate. It is not stagenet evidence. The simulator
does not model cryptographic secret correctness, Monero fee behavior, wallet
restart recovery, chain reorganizations or transaction-level Solana inclusion.

Unmet redemption demand is a stock estimate, not cumulative retry volume. Aggregate users are not individually indexed, so repeated rejected retries cannot be distinguished from new demand; the model records the largest currently rejected aggregate request and reduces that stock when later burns are accepted. This avoids fabricating demand greater than total supply while remaining an approximation rather than a per-holder queue.

Burn settlement follows the documented economic terminal states:

- successful LP completion pays native XMR and the configured collateral reward;
- cancellation before proposal restores wsXMR;
- post-proposal failure can be collateral-compensated at par without reward.

Actual production intermediate states are richer than the model.

### 4.4 Auctions and liquidation actors

The model mirrors the on-chain tranche `bid(wsxmr_amount)`: each tick the
liquidator clears as much auctionable debt as it can fund from finite
inventory, external sourcing liquidity and explicit sourcing cost, offered
collateral shrinks pro-rata per tranche, and the kicker bond refunds only on
the tranche that zeroes circulating debt. It does not yet implement every
cure, reauction, backstop-vault or in-flight-burn resolution edge case.
Auction keeper operational latency is represented only coarsely.

An auction may legitimately receive no bid, or settle only partially before
its deadline. In particular, once external debt value approaches or exceeds
total offered collateral, even a tranche bid cannot be profitable at the
current clearing fraction. This is an economic finding, not automatically an
accounting bug.

### 4.5 Markets and external liquidity

The internal market uses the production-style constant-product integer formula.
The external market is only a finite constant-product approximation of a future
external venue. It is not a Raydium integration and does not imply that real
external liquidity exists. External reference prices are simulation ground truth
and are never injected into protocol decisions unless the production mechanism
actually uses them.

External arbitrage capital is finite and explicitly injected. No free wsXMR is
created for replenishment.

### 4.6 Actors and demand

Users are aggregated into behavioral groups rather than modeled as thousands of
independent Solana accounts. Mint/burn/trade demand is configurable and partly
confidence-sensitive, but it is not calibrated to real adoption. LP availability,
keeper latency, liquidator funding and transaction delays are scenario inputs.
Monte Carlo paths jitter actor latency and demand deterministically, but these
distributions are research assumptions rather than measured operational facts.

### 4.7 Costs and LP profitability

The LP profitability module separately reports mint-fee revenue, burn rewards,
estimated transaction cost placeholders, operating cost, capital opportunity
cost and an upper bound on co-LP fee income. Token appreciation is not counted
as operating revenue. Exact per-position fee checkpoints and real Monero/Solana
cost evidence remain incomplete. Short-run returns are not annualized.

### 4.8 Localnet and devnet evidence

The localnet command currently validates environment availability and fails
closed. It does not yet execute the complete instruction-level model-versus-
program matrix. The pre-existing Anchor lifecycle suite is valuable lifecycle
evidence but is not automatically claimed as simulator differential parity.

The devnet adapter is read-only. It verifies genesis hash, decodes core public
state and fixed-layout request/position/pending-return/auction accounts, and
computes the deployed executable hash. Hidden LP native-XMR inventory, keeper
inventory and off-chain operational state cannot be inferred from public chain
state; offline initialization requires explicit assumptions.

## 5. Economic valuation assumptions

Three concepts are intentionally distinct:

1. **protocol coverage** — collateral terms enforced by the static/endogenous
   program model;
2. **economic coverage** — external reference value of collateral relative to
   external reference value of outstanding wsXMR;
3. **realizable coverage** — finite executable/recoverable collateral after
   modeled haircuts, locks and liquidity constraints.

A static-beta vault can remain protocol-compliant while economically
undercollateralized at external market prices. This is measured explicitly and
is not treated as an accounting invariant failure.

A mark-to-market shortfall is not automatically a realized user loss. Realized
losses arise only from modeled settlement paths. Recovery and unresolved
obligations are reported separately.

## 6. Monte Carlo assumptions

The stochastic model supports correlated returns, heavy-tailed scale mixtures,
discrete jumps, seeded volatility clustering, changing correlation regimes and
path-dependent actor latency/demand jitter. It is not a calibrated market-risk
model. Path frequencies are conditional on assumptions and must not be reported
as real-world probabilities.

Invalid paths are counted and their seeds/errors are stored. They are never
silently discarded.

## 7. Known source/deployment discrepancies and uncertainties

- Historical docs mention superseded program ids; current source declares
  `5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN`.
- The current devnet executable hash matched the local artifact in the read-only
  snapshot cited above, but the snapshot is partial public-chain evidence only.
- Devnet observed state is small and not a production-like liquidity proof.
- Oracle activation on devnet cannot be inferred merely from pool existence:
  external credit, depth, harmonic liquidity and full-window maturity are all
  required.
- Program account offsets are derived from the current source layout. Any future
  layout change invalidates the snapshot decoder until updated.
- The framework does not know operator-selected production caps, keeper capital,
  LP native-XMR inventory or actual infrastructure costs unless supplied in an
  operator-approved configuration.

## 8. Safety boundaries

- No mainnet mode exists.
- Simulation mode is offline and does not need RPC, wallets or secrets.
- Devnet mode is read-only by default and refuses unknown/mainnet genesis.
- Stateful devnet execution requires explicit `--execute`, isolated deployment
  manifest and spending budget; the current operational drill runner remains
  intentionally closed.
- Production program behavior and constants were not changed for this framework.
- No privileged test instructions were introduced.
