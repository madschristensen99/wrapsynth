# External-pool oracle + external co-LP v2 design (design only)

Status: design document only. No code in this document is approval to implement.
The beta launch architecture remains: Raydium CPMM is the public trading venue,
the internal `MarketPool` is the co-LP venue and oracle input, and the
endogenous oracle stays disabled for capped beta.

## 1. External oracle observations

Raydium CPMM/CLMM and Meteora DLMM do retain on-chain observation data; the
earlier blanket claim that Solana cannot observe external AMM history was wrong.
A v2 oracle could read Raydium observation accounts permissionlessly, but the
read must be designed around window coverage rather than merely decoding the
latest observation.

### Open questions to resolve before implementation

- Exact observation-account layout and versioning for the selected Raydium
  program deployment, including upgrade compatibility.
- Ring-buffer length, observation cadence, and worst-case gaps under low pool
  activity.
- Whether 2h/6h/24h windows can be reconstructed with sufficient coverage on
  real mainnet liquidity, or whether observations require a permissionless
  snapshot crank that writes normalized samples into our own state.
- Alignment between Raydium token ordering, decimals, and wsXMR/WSOL price
  units.

Recommended shape: a permissionless `snapshot_external_pool` crank reads the
venue observation account, validates pool/mint/config PDAs, normalizes price
and liquidity, and appends to program-owned ring buffers. This keeps consensus
execution dependent only on data already imported through a deterministic
instruction and makes coverage explicit. The crank must never be trusted for
price selection beyond copying signed/on-chain venue state; it must not be an
oracle key.

## 2. Replacing the harmonic-liquidity gate

The internal oracle uses harmonic/minimum-side liquidity because concentrated
or one-sided prints must not count as deep two-sided liquidity. A Raydium CPMM
pool has full-range reserves, so an equivalent reserve-based measure is easy to
define. CLMM is harder: observation buffers carry price/tick cumulatives, not a
simple reserve depth history. A v2 design must therefore either:

1. restrict the first external oracle input to full-range CPMM reserves; or
2. reconstruct in-range liquidity at multiple stress prices from pool liquidity
   distribution accounts and require sustained depth under adverse price moves.

Option 2 is substantially more state and validation complexity. For v2, CPMM is
the only recommended initial source. Any CLMM follow-up needs a separate audit
of active-liquidity measurement and manipulation cost.

## 3. External co-LP via CPI

Replacing internal co-LP with CPI-supplied external liquidity is a rewrite of
core collateral accounting, not an integration shim.

Required design work:

- position valuation at conservative/stressed price rather than spot;
- treatment of unclaimed fees and fee-token leg composition;
- deposit/withdrawal slippage and atomicity inside `commit_liquidity` and
  `unwind_co_lp`;
- vault/user unwind split, including the current value-split-at-TWAP rules and
  odd-unit fee attribution;
- liquidation haircuts for concentrated positions and out-of-range positions;
- how recalled collateral interacts with `MIN_IDLE_REDEMPTION_BPS`;
- proof that an external pool position cannot be double-counted across vaults.

A CPI position is not a passive SPL token balance. If the position is an NFT or
venue-specific account, the program needs custody, valuation, and close/unwind
paths for every lifecycle state including liquidation auctions.

## 4. Dependency and upgrade risk

External CPI introduces a hard dependency on another upgradeable or operationally
mutable program. If that program changes account layouts, instruction semantics,
fee behavior, or pause/authority state, calls needed by `unwind_co_lp` can fail.
Because liquidation depends on unwinds and `open_auction` can depend on those
unwinds, a breaking venue upgrade could impede liquidation execution.

Our protocol deliberately has no pause/kill switch and program upgrades are
expected to sit behind a 48h timelock. That means we cannot safely respond to a
venue breaking change by halting user activity or instantly shipping a fix.
Before external co-LP is accepted, the design needs a graceful-degradation path
that does not require the external venue to cooperate for holder exit. For
example: venue CPI failure must leave vault collateral accounting conservative
but still permit par redemption/auction accounting from non-deployed reserves,
or external deployment must be isolated behind a separate risk bucket that can
be written down without blocking non-deployed collateral. Any such write-down
changes user outcomes and requires audit.

## 5. Audited code paths rewritten

This v2 work materially rewrites at least:

- `commit_liquidity` / `fulfill_co_lp` / direct co-LP open paths;
- `unwind_co_lp` and liquidation-triggered co-LP recall;
- collateral backing and deployed-position valuation (`total_backing*` mirrors
  in keepers/frontend);
- oracle bucket accrual, activation, floors, and TWAP sampling;
- liquidation/kick coverage checks and auction sizing;
- LP coverage guards, peg keeper inventory accounting, and liquidator bidding.

It therefore invalidates prior review evidence for those paths. It must be a
separate post-beta project with a fresh audit/review, not a patch release.

## 6. Non-goals for v2 initial design

- Jupiter submission or reliance on Jupiter as a correctness dependency;
- trusting Raydium/PumpSwap metadata APIs for security-critical state;
- PumpSwap as a price source;
- concentrated liquidity as the first external oracle input.
