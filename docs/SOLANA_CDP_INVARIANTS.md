# Solana CDP invariant spec + adversarial self-review (first pass)

Program reviewed: `8avpPRoygFnvfxxXbSXvhhDxjVkybwzncuYk7o3cT7Em`. The sha256
`f0bda2db…f048c62` recorded here was the devnet/source-build binary hash at
the time of review; treat it as a dated review artifact, not a guarantee that
the current working tree or a later devnet upgrade is byte-identical. Rebuild
and re-record the hash before relying on this review for deployment.
Scope: `solana/anchor-program/programs/wrapsynth-vault-manager/src` (8,386 lines
at review time).
Purpose: the exact properties the system must maintain, and the adversarial
findings against them. This substitutes (weakly) for an external audit; every
invariant here should eventually become a test or a proof argument. Fix logs
below document only the fixes verified at review time.

## I. Invariants

### A. Collateral conservation
- A1. Every collateral base unit is accounted in exactly one place: vault idle
  escrow (`collateral_amount`, incl. `locked_collateral`), vault-deployed
  co-LP (`deployed_collateral`), pool reserve (`collateral_reserve`), bond
  escrow, pending-return accounts, or a user ATA. No instruction creates or
  destroys collateral except slash (explicit, documented) and auction payout.
- A2. `collateral_amount` is the true idle escrow token balance (mod donation attacks
  — see F7); it never goes negative; `locked_collateral ≤ collateral_amount`.
- A3. `total_backing = collateral_amount - locked_collateral + deployed_collateral`
  is the coverage numerator everywhere.

### B. Debt accounting
- B1. `actual_debt = normalized_debt × global_debt_index / 1e18` (floor);
  normalization rounds UP (ceil) so rounding can never favor the borrower.
- B2. `global_total_debt` decreases exactly when a vault's debt decreases
  (repay, unwind-burn, auction settle), by the same amount.
- B3. wsXMR total supply = Σ actual vault debt + wsXMR-in-flight (user wallets,
  pool reserves, request escrows). Minting only happens in `mint_finalize`
  against a fully-verified handshake; burning only against debt repayment,
  burn settlement, unwind debt-burn, or auction settlement.
- B4. `pending_debt` (reserved mint capacity) is added at mint-initiate and
  removed at finalize/cancel/timeout — never double-counted, never leaked.

### C. Coverage enforcement
- C1. No state transition may leave `total_backing < required(obligations, threshold)`
  where `obligations = actual_debt + pending_debt` and `threshold =
  max(vault_declared, endogenous_mint_threshold)`. Enforced at: deposit (n/a),
  withdraw, co-LP open/unwind, config change, mint finalize.
- C2. When co-LP is deployed, ≥20% of required backing stays idle
  (`MIN_IDLE_REDEMPTION_BPS`) so par redemption is always partially serviceable.
- C3. The static floor `MIN_THRESHOLD_COLLATERAL = 630` collateral units per
  wsXMR applies even when the endogenous oracle is inactive.
- C4. Liquidation trigger: `backing < required(debt, liquidation_threshold)`
  where `liquidation_threshold = 1.2 × min_window_price` when active.

### D. Endogenous oracle correctness
- D1. Bucket accrual is exact: pre-transition state is integrated over elapsed
  time before every reserve/share mutation (`accrue_market` first).
- D2. Windows report "inactive" (fail-closed) if: any window price or liquidity
  is zero, harmonic liquidity < floor or < current shares, or depth < floor.
- D3. Harmonic liquidity is capped by CURRENT `total_shares` — withdrawn
  liquidity cannot activate via stale buckets.
- D4. Empty/one-sided book time saturates inverse-liquidity, driving harmonic
  liquidity toward zero — never silently neutral.
- D5. Mint terms use MAX price across windows (strict); liquidation uses MIN
  price (manipulation-resistant, see R1 for the solvency tradeoff).

### E. Market/co-LP accounting
- E1. Constant product with 0.3% fee retained in pool; shares minted floor-
  proportional (min of both legs); initial deposit sqrt(c×w).
- E2. Position unwind is pro-rata of CURRENT reserves, split 50/50 per token;
  vault wsXMR half burns against debt first; odd units favor the user.
- E3. Concentration: one vault's shares ≤ 50% of `min_liquidity` activation floor.
- E4. `protocol_colp_shares ≤ total_shares` always; both updated in lockstep.
- E5. Escrowed request wsXMR is only released by fulfill (into pool) or
  cancel (back to user) — deadline-expired cancel is permissionless.

### F. Liquidation lifecycle
- F1. Kick requires demonstrated undercoverage at the liquidation threshold,
  posts a bond, enforces grace + cooldown; healthy-vault kick is rejected.
- F2. Auction opens only after all burns resolved and co-LP fully unwound
  (`active_burn_count == 0 && deployed_collateral == 0`); nonces invalidate
  stale mint/burn requests.
- F3. Settlement: bidder burns exactly the whole actual debt in wsXMR,
  receives `offered_collateral × X(t)/10000`; kicker receives chip 0.5% of
  surplus; bond returns to vault if X ≤ 8000 bps (wrongful inference),
  else to kicker.
- F4. Inconclusive auction → frozen vault: only repay/deposit/reauction/backstop.
- F5. `offered_collateral` excludes locked collateral; deployed collateral must
  already be zero by F2.
- F6. Kick bond can never be released to anyone except kicker (correct kick)
  or vault (wrongful kick / cancel paths).

### G. Access control / account validation
- G1. Every PDA verified by seeds; every token account validated for correct
  mint+owner; token program (legacy vs 2022) never substitutable.
- G2. Only LP owner mutates vault config, withdraws, direct-opens co-LP;
  only position parties unwind (except permissionless unwind during kick).
- G3. Mint/burn handshake: Ed25519 key provision by LP, secret reveal by user,
  replay rejected via request-id/nullifier, nonces invalidate on auction open.

## II. First-pass adversarial findings

### R1 (HIGH, solvency) — liquidation lag during sustained price rise
`liquidation_threshold = 1.2 × min(short, medium, long TWAP)`. During a real
sustained XMR pump the long window lags up to 24h; the coverage requirement
stays anchored to the stale low price, so vaults that are undercollateralized
in reality cannot be kicked for many hours. Combined with whole-debt-only
auctions, the protocol can accumulate unbacked wsXMR before liquidation even
becomes legal. This is the deliberate anti-manipulation tradeoff (a max-price
trigger would let a manipulated spike liquidate healthy vaults), but it is NOT
neutral: it trades wrongful-liquidation risk for insolvency risk. Beta
mitigation: high static mint ratios, small caps, active keeper monitoring with
fast manual intervention. Permanent mitigation candidates: shorter long
window, asymmetric windows (fast-up/slow-down), or liquidation threshold
referenced to a faster window with a manipulation-cost margin.

### R2 (HIGH, solvency) — deployed co-LP collateral counted at face value
`total_backing` counts `deployed_collateral` at ORIGINAL deposit face. In a
constant-product pool, when wsXMR price falls the pool's collateral leg shrinks
(arbitrageurs extract it); the recoverable collateral per share is then LESS
than face. Coverage checks (C1) and the liquidation trigger (C4) therefore
overstate backing exactly in the states where accuracy matters. The offsetting
effect (larger wsXMR leg burning against debt at unwind) is real but
price-path-dependent and is not valued conservatively anywhere. Net: an LP can
behave as if backed while materially underbacked. Mitigation candidates:
haircut deployed collateral by a worst-case price-move factor in
`total_backing`, or value the position as min(collateral leg, wsxmr leg ×
liquidation price) rather than face.

### R3 (MEDIUM, circularity) — self-referential activation
`total_shares` includes protocol co-LP shares, so vault-deployed collateral
helps satisfy the activation floor of the very oracle that judges that vault
(D3 mitigates withdrawal, not circularity). Concentration cap (E3) bounds one
vault to 50% of the floor — but TWO colluding vaults (or one LP with two
vaults) can jointly bootstrap activation with zero external liquidity. For
beta: acceptable with curated LPs. Before scaling: require a minimum share of
non-protocol (user-direct) liquidity or cap aggregate protocol share of total
liquidity, not just per-vault.

### R4 (MEDIUM, economics) — static floor decouples from reality when oracle inactive
If the market never activates, minting proceeds at LP-declared terms bounded
only by the 630 floor (≈$420-XMR reference). If XMR trades above that, vaults
can mint undercollateralized at inception. The LP is the first-loss party, but
wsXMR holders and co-LP users share the tail risk. Mainnet-beta decision
needed: either require endogenous activation for minting, or set the floor
from a conservative externally-verified XMR price at deploy time with
governance update path.

### R5 (LOW-MEDIUM, mechanism) — permissionless unwind during kick
`unwind_co_lp` allows ANY caller once `kick_active`. Required by F2 (auction
needs deployed=0), but note the unwind burns debt pro-tanto and changes the
collateral composition mid-auction. `offered_collateral` is snapshotted at
open AFTER the unwind requirement, so the snapshot is clean — verified — but a
keeper bot racing unwinds vs open affects auction terms. Acceptable; document.

### R6 (LOW) — auction settlement arithmetic observations
- `bidder_payout` uses `unwrap_or(0)` on overflow → payout 0, meaning an
  overflowed auction would burn bidder debt for nothing. u64×u64 as u128
  cannot overflow for any real values (max ~3.4e29 < u128), so unreachable in
  practice; note as defensive-code smell, not exploitable.
- `vault.collateral_amount` subtraction is saturating; if offered >
  available due to some accounting drift, the bidder is short-paid silently.
  F2/F5 make this unlikely; flag for the harness to assert exact equality.

### R7 (LOW) — co-LP unwind rounding favors user by design (documented);
`deployed_collateral` subtracts original face regardless of pro-rata outcome —
correct-by-construction given face-value accounting, but interacts with R2.


### R8 (HIGH, griefing) — FIXED and deployed to devnet (upgrade tx 2XRWhqhu…) — unjustified kicks possible when oracle inactive; bond refunded even without justification
`kick` validates undercoverage ONLY `if risk.active`. When the endogenous
oracle is inactive (thin book, young market, post-withdrawal), ANY vault with
debt can be kicked at any time regardless of actual coverage. Kick_active
blocks mints/burns/withdrawals/config for the entire grace(1h)+delay(30m)+
auction(24h) window — a ~26h freeze. Worse: if no bid arrives, `resolve_kick`
freezes the vault permanently (one reauction retry) AND returns the bond to
the kicker — so a successful grief costs the attacker nothing but gas. The
wrongful-kick bond penalty only fires if a bid lands at x ≤ 8000 bps, i.e. it
depends on keeper participation the beta cannot guarantee. Mitigations, in
order of preference: (1) when oracle inactive, fall back to the static
vault-declared threshold for the kick coverage check (never skip the check);
(2) send the bond to the VAULT on inconclusive auctions rather than refunding
the kicker; (3) raise KICK_BOND materially above 2%. Note interplay with R3:
an attacker can also DEACTIVATE the oracle by withdrawing liquidity (D3 caps
liquidity at current shares) and then kick — the activation floor + depth floor
are the only defenses, and they only apply to activation, not to the kick path.

### R9 (MEDIUM, mechanism) — FIXED and deployed to devnet (upgrade tx 2XRWhqhu…) — bond sizing uses idle collateral only
`bond = collateral_amount × 2%` where collateral_amount EXCLUDES deployed
co-LP collateral. A vault that is mostly deployed can be kicked for a bond
sized against its shrunken idle balance — near-zero cost freeze. Same
mitigation family as R8; bond should be sized on total_backing.

### R10 (LOW, note) — `x_bps ≤ 8000` wrongful inference depends on bid timing
A genuinely insolvent vault in a thin market might only receive a late bid
(x < 80%) — then the kick is deemed wrongful and the bond returns to the
vault: the honest kicker loses their bond for a correct kick. Not a solvency
bug (the vault benefits), but it weakens keeper incentives exactly when the
auction is slow — see keeper economics in the main report.

### Open questions for the harness (item 2)
- Q1. Cost to hold TWAP x% above market for the short window vs profit from
  minting against inflated threshold? (threshold uses max — attack needs the
  LONG window moved, raising cost; quantify.)
- Q2. Cost to suppress min-window price to trigger wrongful kick vs kick bond
  + auction chip profit?
- Q3. Exact impermanent-loss haircut on deployed collateral per price move —
  feeds R2 mitigation sizing.


## IV. Fix log

- R8a: `kick` now ALWAYS requires proven undercoverage — endogenous liquidation
  threshold when the oracle is active, else the vault's own declared par terms
  as the static fallback. Open-season kicking is closed.
- R8c: inconclusive auctions now forfeit the bond to the VAULT (via
  `cancel_kick_bond_to_lp`) instead of refunding the kicker. A freeze always
  costs the attacker.
- R9: kick bond is now sized on `total_backing` (idle + deployed), closing the
  mostly-deployed near-zero-bond vector.
- Tradeoff accepted (owner decision): an honest but ignored correct kick now
  also loses its bond on inconclusive resolution (R10 amplified) — accepted
  because beta solvency depends on deterrence of freezes, and correct kicks at
  beta scale are expected to attract bids.

## III. Review coverage map (honest status)

| Area | Status |
|---|---|
| utils/math.rs, utils/market.rs | reviewed line-by-line |
| state/*.rs (all) | reviewed line-by-line |
| co_lp.rs: initialize/commit/open/unwind/health | reviewed line-by-line |
| co_lp.rs: request/fulfill/cancel + escrow/mint/owner constraints | reviewed line-by-line (pinning verified) |
| co_lp.rs: swap | pending |
| auction.rs: bid/resolve logic | reviewed line-by-line |
| auction.rs: kick/reauction/open/current_x_bps | reviewed line-by-line |
| auction.rs: backstop, bid/resolve account constraints | pending |
| vault_management.rs: withdraw/slash | reviewed line-by-line |
| vault_management.rs: deposit/repay/config/grace-cancel, constraints | pending |
| mint_flow.rs / burn_flow.rs (2,700 lines) | prior-session reviewed; value-transfer sites pending re-check |
| withdrawals.rs | reviewed line-by-line (CEI/pull pattern sound) |
| initialize.rs, lib.rs top-level account constraints | pending |
| ed25519_verify.rs, whirlpool.rs | pending (whirlpool may be dead code — verify) |

Severity key: HIGH = can lose user/LP funds at beta scale; MEDIUM = economic or
scaling risk; LOW = hygiene. Nothing found so far is a direct theft primitive —
the top risks are solvency/economic, consistent with a mechanism-design system.


## IVb. Fix log — second pass

- R8c-consistency: `resolve_kick_to_frozen_inline` (backstop path) still
  refunded the kick bond to the kicker, bypassing the R8c deterrent through a
  side door. Fixed: bond now forfeits to the frozen vault's equity and is
  absorbed by the backstopping vault. Backstop authorization itself verified
  SAFE (absorbing LP must sign; adoption of bad debt is voluntary).
- swap reviewed line-by-line: correct fee retention in reserves (Uniswap v2
  semantics — k grows by the fee), strict out < reserve_out, min_out user
  protection, accrual-before-mutation ordering, no reentrancy surface
  (hook-less mints). CLEAN.
- burn settlement reviewed: exact lock release, reward physically backed
  before credit, ceil-normalized debt reduction capped at vault debt,
  pending-burn accounting exact. CLEAN.
- mint finalize reviewed: supply minted == debt added exactly, borrow-scoping
  around CPIs correct. CLEAN.
- burn-request invariant refinement: supply + global_pending_burn_debt ==
  total debt while burns are in flight (tokens burn at request, debt clears
  at settlement; cancellation re-mints — verified consistent).

## V. Manipulation-cost analysis (item 2, harness output)

Harness: `solana/anchor-program/scripts/manipulation-harness.js` (analytic layer
complete; on-chain verification layer pending).

Corrected threat model:
- Mint-direction oracle manipulation is WEAK: `coverage_threshold = max(declared,
  endogenous)` means pushing price down just hits the static declared floor (R4
  is the real issue there, not manipulation).
- Kick-direction is the STRONG attack: pump pool so min-window TWAP rises k >
  coverage/1.2, kick the now-"undercovered" vault, self-bid early at x>80%
  (bond returned), receive ~90% of collateral + chip for par debt.
  Profit: 35% of debt value at 150% coverage, 58% at 175%, 80% at 200%.

Defense arithmetic (fractions of pool collateral depth, 24h long window):
- single push +25%: 0.12x depth; round-trip loss only 0.4%
- HOLD +25% across deviation-hours of the long window WITH efficient arb:
  1.4x-170x depth depending on arb restore latency (1h..30s)
- WITHOUT any arbitrageur: cost collapses to the 0.4% round-trip — attack
  profit exceeds cost by ~100x at ANY depth or cap.

Conclusions for beta caps:
1. The oracle's security IS the presence of arbitrage capital hedged against
   external XMR liquidity. This is not optional infrastructure — without it
   manipulation is profitable at any parameters. Beta REQUIREMENT: run an
   arbitrage/keeper bot ourselves that trades pool-vs-external price; it is
   the security model, not just a service.
2. Caps: vault backing small relative to pool depth (target: worst-case
   profit < 1/3 of minimum realistic hold cost). With self-run arb at ~2-10min
   restore, hold cost ~5-20x depth — so even vault backing EQUAL to depth is
   comfortably uneconomic to attack (35-80% of debt vs 500%+ of depth cost).
3. R2 sizing input: crash to k=0.5 shrinks deployed collateral recovery to
   sqrt(0.5)=70.7% of face — overstatement factor 1.41x. Any R2 haircut fix
   should use at least this factor at the liquidity floor price range.
