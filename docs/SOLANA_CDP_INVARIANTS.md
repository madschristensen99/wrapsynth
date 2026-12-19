# Solana CDP invariant spec + adversarial self-review (first pass)

Program reviewed: `DtHeijz8eBf3WfqmRHSTaZ9cMwqwfrzWJpycERnWRHHE`. **This is superseded historical review evidence** and does not cover the current source tree. The currently deployed devnet program is `2vCLnjBEyb95nDLQLrRpy5Sx2MbyzxZepMoDf5mkefCP`, but the December mainnet-readiness remediation in this tree changes the instruction surface again and has not been deployed. The old R2/R3-hardened source-build binary hash was sha256 `6faf16eb0b5d7aba3b1958fd89f84e45d0322a76616de5fa3549556bf5104b8a` (devnet upgrade transaction `2bTfNBfgDVCqoLLGKmxdts7DoMJwFLNcKn4HLVFyKZmNjcRwazDXNVbhZZN7ka5SraNA5QZxFA75PnV8Z5qZSpxA`). Treat every hash here as a dated review artifact: rebuild, redeploy, re-review, and re-record before relying on this document for any later deployment.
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
- A3. Solvency-sensitive `total_backing` is idle free collateral plus a
  conservative valuation of only the vault-owned collateral leg deployed in co-LP:
  `0.7 × min(original deployed face, pro-rata collateral principal reserve)`.
  Collateral principal reserve excludes the unclaimed-fee ledger. User-owned
  wsXMR legs never count as backing. Nominal undeployed-plus-deployed collateral
  is used only for sizing kick bonds/incentives, never for solvency checks.

### B. Debt accounting
- B1. `actual_debt = normalized_debt × global_debt_index / 1e18` (floor);
  normalization rounds UP (ceil) so rounding can never favor the borrower.
- B2. `global_total_debt` decreases exactly when a vault's debt decreases
  (repay, burn settlement, auction settle), by the same amount.
- B3. wsXMR total supply = Σ actual vault debt + wsXMR-in-flight (user wallets,
  pool reserves, request escrows). Minting only happens in `mint_finalize`
  against a fully-verified handshake; burning only against debt repayment,
  burn settlement, or auction settlement.
- B4. `pending_debt` (reserved mint capacity) is added at mint-initiate and
  removed at finalize/cancel/timeout — never double-counted, never leaked.

### C. Coverage enforcement
- C1. No state transition may leave `total_backing < required(obligations, threshold)`
  where solvency-transition `obligations = actual_debt + pending_debt` and `threshold =
  max(vault_declared, endogenous_mint_threshold)`. Enforced at: deposit (n/a),
  withdraw, co-LP open/unwind, config change, mint finalize. Kick/cure accounting
  counts full actual debt as the obligation and adds `burn_locked_collateral`
  back to backing, making an in-flight burn coverage-neutral; mint debt remains
  outside liquidation because its 110% key bond is separately reserved.
- C2. When co-LP is deployed, ≥40% of required backing stays idle
  (`MIN_IDLE_REDEMPTION_BPS`) so par redemption is always partially serviceable.
- C3. The static floor `MIN_THRESHOLD_COLLATERAL = 15_000_000_000` WSOL lamports per
  wsXMR (15 SOL/wsXMR) applies even when the endogenous oracle is inactive.
- C4. Liquidation trigger: `kick_backing < required(actual_debt, liquidation_threshold)`
  where `kick_backing = idle_free + burn_locked_collateral + conservative_coLP_backing`.
  When the endogenous oracle is active, `liquidation_threshold = 1.2 × min_window_price`;
  when inactive, the static trigger is 80% of the vault's declared terms so the
  kick bar is strictly below the 100%-of-declared mint bar.

### D. Endogenous oracle correctness
- D1. Bucket accrual is exact: pre-transition state is integrated over elapsed
  time before every reserve/share mutation (`accrue_market` first).
- D2. Windows report "inactive" (fail-closed) if: any window price or liquidity
  is zero, harmonic liquidity < floor or < current shares, depth < floor, or
  risk-weighted external liquidity credit is below 5% of current shares, or the authority-held `oracle_enabled` flag is off.
- D3. Harmonic liquidity is capped by CURRENT `total_shares` — withdrawn
  liquidity cannot activate via stale buckets.
- D4. Empty/one-sided book time saturates inverse-liquidity, driving harmonic
  liquidity toward zero — never silently neutral.
- D5. Mint terms use MAX price across windows (strict); liquidation uses MIN
  price (manipulation-resistant, see R1 for the solvency tradeoff).

### E. Market/co-LP accounting
- E1. Constant product with 0.3% input-token fee retained in pool; shares minted
  floor-proportional (min of both legs); initial deposit sqrt(c×w). The exact
  retained input amount is `amount_in - floor(amount_in×997/1000)`, including
  integer-rounding dust.
- E2. The market maintains cumulative collateral/wsXMR fee-per-share indices.
  Positions checkpoint both indices at open. On unwind, fee entitlement since
  open is first subtracted from the pro-rata reserve withdrawal. Principal is
  then split by value at the short-window TWAP (not asset-leg identity), using
  collateral first and wsXMR for any imbalance. Accrued fees in each token split
  50/50, with odd units favoring the user. Vault collateral principal plus the
  vault collateral-fee half returns to vault collateral. The vault's wsXMR share
  is canceled against debt only up to debt excluding `pending_burn_debt`;
  in-flight burns already own the right to settle that portion. Any non-burnable
  excess is returned to the LP's wsXMR account. User-owned wsXMR principal is
  never burned.
- E2b. Unclaimed exact input fees are tracked only as a conservative backing
  haircut ledger. Index/rounding dust may make that ledger slightly high (which
  is safe for backing); dust economically remains in reserves and can be
  distributed as principal. The ledger must never be used to user-price exact
  fee entitlement — the checkpointed indices are authoritative for that.
- E3. Concentration: one vault's shares ≤ 90% of `min_liquidity` activation floor.
- E4. `protocol_colp_shares ≤ total_shares` and `external_colp_credit ≤ total_shares`
  always; all are updated in lockstep. LP self-opened positions contribute zero
  external credit; user-requested positions contribute 50% of their shares.
- E5. Escrowed request wsXMR is only released by fulfill (into pool) or
  cancel (back to user) — deadline-expired cancel is permissionless.

### F. Liquidation lifecycle
- F1. Kick requires demonstrated undercoverage at the liquidation threshold,
  posts a bond, enforces grace + cooldown; healthy-vault kick is rejected.
  Static mode uses an 80%-of-declared liquidation bar, and in-flight burns are
  coverage-neutral through explicit `burn_locked_collateral` accounting, so a
  user cannot manufacture a kick without real LP undercoverage.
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
- F5b. Holder exit during a kick/freeze is atomic `redeem_par`, paying
  `min(par(amount,T), amount × redeemable_collateral / actual_debt)`. It never
  pays a premium over the vault's pro-rata backing, so a self-inflicted kick
  cannot drain collateral for dust wsXMR. Redemption opens only after
  `open_auction` (or an equivalent post-grace auction state), so grace cures and
  co-LP unwinds land before holder payouts; once open it also shrinks
  `offered_collateral` one-for-one.
- F6. Kick bond can never be released to anyone except kicker (correct kick)
  or vault (wrongful kick / cancel paths).

### G. Access control / account validation
- G1. Every PDA verified by seeds; every token account validated for correct
  mint+owner; token program (legacy vs 2022) never substitutable.
- G2. Only LP owner mutates vault config, withdraws, direct-opens co-LP;
  only position parties unwind (except permissionless unwind during kick).
- G3. Mint/burn handshake: Ed25519 key provision by LP, secret reveal by user,
  replay rejected via request-id/nullifier, nonces invalidate on auction open.

### H. Request-lifecycle termination and burn exit pricing
- H1. Every non-terminal mint or burn request has a defined exit if either party
  disappears. Burn slots and collateral locks cannot be occupied permanently by
  dust, an absent requester, or a silent LP; permissionless cleanup is available
  after the requester's exclusive choice window (`abort_burn` for unproposed
  burns, `park_expired_commit` for committed unrevealed burns, and
  `expire_slash_claim` after the long slash-claim expiry).
- H2. `settle_declined_at_market` prices collateral only from the program-owned
  `MarketPool`: the lowest fully usable 2h/6h/24h time-weighted average,
  further bounded by the price saved at burn request. It never reads spot,
  Pyth, Switchboard, RedStone, a keeper-pushed price, or an external pool, and
  is independent of `oracle_enabled` (which still governs mint/liquidation
  terms). Par remains the penalty only when LP fault is objectively provable
  (no proposal, or no reveal after user confirmation).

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

### R2 (HIGH, solvency) — beta-mitigated, not exactly solved — deployed co-LP collateral valuation
Asset-leg co-LP makes this risk sharper than the old design: the vault owns the
collateral leg, while the user owns the wsXMR leg, so a larger wsXMR inventory
after a price crash cannot be burned against vault debt. The solvency backing
calculation now uses the current pro-rata collateral principal reserve
(excluding unclaimed fees), caps it at original deployed face, and applies a
70% beta haircut. This is materially more honest than face-value accounting
and never counts user-owned wsXMR, but it is still not a proof of recovery
under a future price path: in the limit the collateral leg can approach zero.
Beta safety therefore still depends on caps, liquidation timing, the idle
redemption buffer, and the arbitrage keeper. Before scaling, replace the beta
haircut with a position-aware risk model or explicit LP underwriting limits.

### R3 (MEDIUM, circularity) — FIXED in beta hardening — self-referential activation
`total_shares` includes protocol co-LP shares, so vault-deployed collateral
helps satisfy the activation floor of the very oracle that judges that vault
(D3 mitigates withdrawal, not circularity). Concentration cap (E3) bounds one
vault to 90% of the floor — but TWO colluding vaults (or one LP with two
vaults) can jointly bootstrap activation with zero external liquidity. For
beta: acceptable with curated LPs. Before scaling: require a minimum share of
non-protocol (user-direct) liquidity or cap aggregate protocol share of total
liquidity, not just per-vault.

### R4 (MEDIUM, economics) — FIXED in beta hardening — static floor decouples from reality when oracle inactive
If the market never activates, minting proceeds at LP-declared terms bounded
only by the 15 SOL/wsXMR floor. If XMR trades above that, vaults
can mint undercollateralized at inception. The LP is the first-loss party, but
wsXMR holders and co-LP users share the tail risk. Beta hardening now implements
the spec's bootstrap-cap behavior instead of treating the static floor as the
security model: while the endogenous oracle is inactive, mint initiation and LP
engagement are bounded by authority-configured global and per-vault debt caps.
Pending mint exposure is reserved at initiation so parallel requests cannot race
the global cap. Zero caps disable static-fallback minting. The caps bind in BOTH static and oracle-active modes; oracle activation changes pricing/liquidation evidence, never the beta exposure limit. Activation itself additionally requires the authority-held `oracle_enabled` flag, and capped-beta vault creation requires an authority-controlled per-LP allowlist entry.

### R5 (LOW-MEDIUM, mechanism) — permissionless unwind during kick
`unwind_co_lp` allows ANY caller once `kick_active`. Required by F2 (auction
needs deployed=0). Unwind returns the vault-owned collateral value to the vault,
cancels the vault-owned wsXMR value against vault debt up to the outstanding
obligation, and returns only debtless excess wsXMR to the LP while user-owned
wsXMR principal always goes to the position user. `offered_collateral` is
snapshotted at open AFTER the unwind requirement,
so the snapshot is clean — verified — but a keeper bot racing unwinds vs open
affects auction timing. Acceptable; document.

### R6 (LOW) — auction settlement arithmetic observations
- `bidder_payout` uses `unwrap_or(0)` on overflow → payout 0, meaning an
  overflowed auction would burn bidder debt for nothing. u64×u64 as u128
  cannot overflow for any real values (max ~3.4e29 < u128), so unreachable in
  practice; note as defensive-code smell, not exploitable.
- `vault.collateral_amount` subtraction is saturating; if offered >
  available due to some accounting drift, the bidder is short-paid silently.
  F2/F5 make this unlikely; flag for the harness to assert exact equality.

### R7 (LOW) — co-LP fee rounding favors users by design (documented)
Odd fee units favor the position user; vaults receive floor halves. Fee-index
division dust is not exactly claimable through indices and is treated
conservatively as principal/reserve value rather than as a user fee. Positions
opened after a fee do not receive that fee because they checkpoint the current
indices. The interaction between CPMM reserve-proportional share minting and
checkpointed historical fee ownership can transfer some principal value between
entering and existing LPs; it does not create unbacked value because every
unwind is bounded by its current pro-rata reserve share, but the exact economic
fairness of multi-entry timing needs a dedicated property test before scaling.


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

### R11 (LOW, documented) — LP threshold decreases are unrestricted while debt is open
`set_threshold` lets a vault LP lower its declared par rate to the 15 SOL floor
at any time, including with debt outstanding. Lowering the threshold reduces
holders' `redeem_par` payout rate and the static-mode kick bar in the same
transaction. Beta mitigation: vault creation is allowlisted and LPs are
curated, `redeem_par` is pro-rata capped so a lowered floor cannot pay out more
than backing, and every threshold change is visible on-chain to the deadline
alerter. Accepted for beta; before scaling, rate-limit decreases or gate them
behind a notice period while debt is open.

### R12 (LOW, documented) — co-LP unwind splits value at the 2h TWAP
`unwind_co_lp` values the pool legs at the long-window TWAP, not spot. Either
party can therefore choose to unwind when the TWAP lags spot in their favour
(e.g. unwinding after a fast pump before the TWAP catches up). The split is
symmetric and bounded by the window length; the vault's collateral leg always
returns to vault backing regardless of pricing, so the bias only reallocates
value between the LP and the user side of one position. Accepted for beta;
candidates considered: min/max of TWAP and spot per side, or an unwind notice
period.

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
- R9: kick bond is now sized on nominal controlled collateral (idle + deployed
  face value), closing the mostly-deployed near-zero-bond vector without using
  risk-haircut backing as an incentive-sizing input.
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

## IVc. R2/R3 beta hardening implemented

- Deployed co-LP collateral is no longer counted at original face value in
  solvency-sensitive backing. The backing numerator uses current collateral
  principal reserves net of unclaimed input fees, values the vault's pro-rata
  collateral leg, caps it at original deployed face, and applies the 70%
  `DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS` beta haircut. User-owned wsXMR is
  never counted. This is a conservative beta capital-efficiency tradeoff, not
  a claim of exact future position valuation.
- Endogenous oracle activation now fails closed unless risk-weighted external
  liquidity credit is at least 5% of current pool shares
  (`ORACLE_MIN_EXTERNAL_CREDIT_BPS`). LP self-opened positions receive zero
  credit; user-requested positions receive 50% credit because the vault still
  supplies the collateral leg. In practice user-requested positions must represent at
  least 10% of current shares for activation. This closes zero-external/multi-vault-only bootstrap
  without making activation practically impossible during beta; it is a floor,
  not a claim that minority external liquidity proves independence.
- Asset-leg co-LP v2 uses clean resized v2 accounts rather than trailing-slack
  migration. `MarketPool` carries cumulative collateral/wsXMR fee indices plus
  unclaimed-fee backing ledgers; `CoLPPosition` checkpoints both indices at
  open. Because mainnet is a fresh deployment, devnet markets/positions must
  be reinitialized after this upgrade rather than migrated.
- R4 bootstrap hardening: `MarketPool` now carries authority-configured global
  and per-vault bootstrap debt caps plus global pending-mint exposure accounting.
  While the oracle is inactive, `initiate_mint`, `provide_lp_key`, and
  `set_mint_ready` enforce those caps; pending reservations are released on
  finalization/cancellation/abandonment. The cap values remain deployment
  governance parameters, but zero now means fallback minting is disabled rather
  than uncapped. Deployed to devnet in upgrade
  `YkPVHhMKWx5xwCm6JdkxhnrS4QcNKLRtkuy3sYxUppxJ6BEfNoKxs67FHMzjJVgsunJqaPc7Ka3XFPGVWbtEGF5`;
  devnet caps were set to 25 wsXMR global / 5 wsXMR per vault in
  `3qHktNQEuRUiLNtdadBeYCVcNaDSjgHLiW147vkwLtBtbeYYesc26sGLsFaZYc6rHBGoJNnQ8iFxnccTVKK9jTjL`.
  Live simulation verification: a 10 wsXMR mint simulation fails with
  `BootstrapDebtCapExceeded`, while a 0.01 wsXMR mint simulation succeeds and
  emits the canonical mint-initiated lifecycle event.
- Integration verification: the test-lifecycle `vault_manager` suite passes 8/8,
  covering mint/finalize replay rejection, bootstrap-cap rejection, LP/user co-LP
  bootstrapping with external credit, swap execution, burn settlement/abort,
  endogenous activation and mint/kick gating, kick→open→bid liquidation, and
  pending-return withdrawal.
- Devnet external-liquidity bootstrap is in place: active co-LP liquidity is
  82,420,082 shares with 29,304,165 risk-weighted external credit (~35.5%).
  Main and smoke user requests were fulfilled by the normal LP daemons; the
  rehearsal position was fulfilled manually because no rehearsal daemon exists.
  Oracle activation is still deliberately time-weighted: current gates are met,
  but the pool must remain above the liquidity/depth floors until the low/empty
  history leaves the longest configured window.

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
   Solana implementation: `solana/lp-server/scripts/pegBot.js` (`npm run peg`
   from `solana/`; dry-run by default, `PEG_DRY_RUN=0` for live operation).
2. Caps: vault backing small relative to pool depth (target: worst-case
   profit < 1/3 of minimum realistic hold cost). With self-run arb at ~2-10min
   restore, hold cost ~5-20x depth — so even vault backing EQUAL to depth is
   comfortably uneconomic to attack (35-80% of debt vs 500%+ of depth cost).
3. R2 sizing input: crash to k=0.5 shrinks deployed collateral recovery to
   sqrt(0.5)=70.7% of face — overstatement factor 1.41x. Any R2 haircut fix
   should use at least this factor at the liquidity floor price range.
