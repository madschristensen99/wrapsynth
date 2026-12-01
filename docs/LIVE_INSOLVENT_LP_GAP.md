# Live-but-Insolvent LP — Gap Analysis

> **Status: historical gap analysis with the main trigger fix now implemented
> directionally on EVM.** Phase 1 (coverage-gated grace cancel) is implemented,
> and the deeper market-metric direction is implemented in hardened form:
> when the endogenous engine reaches `FULL_ACTIVE`, a kick must be justified by
> market-priced liquidation coverage and vault-specific oracle security. Below
> `FULL_ACTIVE`, fallback bonded kicks are still challenges rather than objective
> solvency proof. Solana has an experimental endogenous port but not full EVM
> hardening parity. Read this as the analysis that motivated the current design,
> not as a statement that the deeper trigger fix remains open.
>
> **The historical problem in one line:** the pre-endogenous kick lifecycle
> tested *liveness*, not *solvency* — an LP that was online but
> undercollateralized could cancel kicks without restoring real coverage.

---

## 1. The failure mode

`depositCollateral` during kick `GRACE` cancels the kick unconditionally
(`VaultFacet.sol` — `if (k.active && _kickPhase(k) == KickPhase.GRACE)
_cancelKickBondToLP`). Any amount > 0 qualifies. `repayDebt` during grace
cancels the same way.

Concretely, with XMR = $500 → $1,000 and QQQB flat at $600:

1. LP vault: 100 QQQB collateral, 80 wsXMR debt, threshold 1.25 QQQB/wsXMR
   (150% CR *at mint time*). XMR pumps → real CR = 75%. The threshold never
   re-validates — it is a stale self-declared quote.
2. Anyone kicks: bond = 2% of collateral = 2 QQQB (~$1,200), escrowed.
3. LP dust-deposits $0.01 during grace → kick cancelled → the kicker's
   **entire 2 QQQB bond is added to `collateralShares`**. The LP ends the
   cycle *more* collateralized than it started and down only gas.
4. Repeat every `KICK_COOLDOWN_BLOCKS` (~6h) forever.

Kicker economics enforce this: kicking a vault whose LP responds is a
guaranteed 2%-of-collateral loss. Rational keepers only kick vaults that
look dead. A live-but-insolvent LP is therefore un-kickable in practice.

### What the LP actually loses

Not nothing — but only market-bounded losses:

- Posted collateral is the maximum extractable value. Burns lock
  collateral; users who get rugged claim slashed collateral until the
  vault is empty, then residual debt becomes `globalBadDebt` /
  `backstopVault` material.
- Mint/burn fees and any wsXMR the LP can sell before exiting.
- Reputation / vault-selection flight (users pick `lpVault` per mint).

What it never loses: a protocol-enforced penalty. No slash, no freeze,
no forced auction. And each survived kick *increases* its collateral.

### Why the design allows it

The spec's stated trust basis for the threshold is "mis-quoting is
self-harm" — true for *issuance bounds*, but the kick lifecycle was
designed around the assumption that the failure mode is a **dead LP**
("prove liveness by acting"). "Online but insolvent" is the case the
mechanism waves through: acting ≠ solvency, and any coverage check would
be circular anyway because the only solvency line the protocol knows is
the LP's own threshold.

---

## 2. How the protocols this was based on handle it

The spec cites Ajna, Maker clip auctions, and Liquity redemption pricing
as the model (`ORACLE_FREE_MIGRATION_SPEC.md` §1). They solve — or
sidestep — this problem three different ways.

### Ajna — closest analog, and it does NOT have this hole

Ajna is also oracle-free, also uses a bonded kick + Dutch auction. The
differences are structural:

- **The trigger is a market-validated quote, not a self-declared one.**
  Each loan sits in a price bucket set by *lenders* who have real quote
  tokens deposited at that price. The pool's LUP (Lowest Utilized Price)
  is the marginal lender's price — capital is standing behind it, and
  arbitrageurs continuously push/pull bucket occupancy if quotes go
  stale. WrapSynth's `thresholdSharesPerWsxmr` has no capital behind it
  and no market validation — it is a free number the LP can leave stale.
- **A kicked loan cannot be saved.** Per Ajna's docs: "Once a loan goes
  to liquidation it cannot be saved." There is no grace window where the
  borrower cancels by *acting*. The only pre-kick escape is restoring
  health *before* the trigger condition holds — and that requires posting
  real collateral proportional to debt at the quoted (market) price,
  which an insolvent borrower cannot fake.
- **The borrower's "threshold" (TP = debt × 1.04 / collateral) is
  arithmetic on real balances**, not a declared quote. Insolvency is a
  state, not a claim someone has to prove.

Net: Ajna's kick is a *consequence* of a market-priced state, not a
challenge to liveness. The bonded kick exists only to prevent *spurious*
kicks on loans that aren't actually eligible (TP ≤ LUP) — the bond
forfeits when the clearing price proves the kick was wrong. There is no
analog of "cancel by dust deposit" because there is nothing to cancel:
eligibility is computed, not asserted.

### Liquity / Maker — they don't have the problem at all

Both are oracle-based, and that's precisely why the dodge doesn't
exist:

- Liquidation is a **state transition**, not a challenge. When ICR < MCR
  (Liquity: 110%; Maker: `liquidationRatio`), `liquidate()` is callable
  by anyone and there is no window in which the borrower "responds" —
  the oracle price is the trigger.
- The borrower's only escape is topping up collateral or repaying
  *before* liquidation lands, and that genuinely cures the position
  because the trigger is an objective price. There is no way to "act"
  without actually restoring health.
- Maker's clip auctions and Liquity's redistribution/stability-pool
  liquidation are settlement mechanisms — orthogonal to the trigger.
  WrapSynth already ported this part correctly (Dutch auction ≈ clip
  auction).

Lesson: the "live insolvent actor" problem is *created* by removing the
oracle. With an objective price, "prove solvency by acting" degenerates
to "restore health," which is exactly what we want. Without one, "act"
collapsed to "send any transaction."

### UMA Optimistic Oracle — the oracle-free answer to subjective facts

For claims that can't be measured on-chain ("this vault is insolvent at
price P"), UMA's pattern is:

1. **Asserter** posts a bond + assertion ("vault V is insolvent; fair
   collateral value = $X") + liveness window.
2. **Disputer** counters with their own bond + counter-assertion during
   the window.
3. Uncontested → assertion accepted. Contested → escalation to the DVM
   (UMA stakers vote) or a custom escalation manager.

Applied here, the analog would be: a kick isn't "prove you're alive" —
it's an **assertion of insolvency at a specific implied valuation**.
The LP's only defense is a counter-assertion committing to a price,
which the auction then tests with real money. An insolvent LP can't
win by dust-depositing; they'd have to defend a valuation the market
will falsify. This converts liveness into *willingness to stand behind a
number* — which is the thing actually in question.

Cost: it reintroduces an external dependency (UMA OO / DVM, or a custom
escalation game) — a philosophical retreat from "no external trust,"
though UMA's oracle is itself credibly-neutral rather than a price feed.

---

## 3. Options for WrapSynth

Roughly ordered by invasiveness.

### Option A — Remove the dust-cancel (cheap patch)

Grace-cancel via `depositCollateral` only counts if the deposit restores
`freeCollateral ≥ requiredCollateral(debt + pendingDebt)` at the vault's
*own* threshold — or simply require a minimum deposit size.

- Pro: one-line-ish change; kills the $0.01 dodge.
- Con: **circular.** The LP can satisfy its own stale threshold while
  being truly insolvent. An insolvent LP that was honestly quoting
  150% and got rugged by an XMR pump may *already* fail this check —
  good — but one that lowered its threshold ex-ante passes trivially.
  It raises the cost of dodging (must post real collateral), not the
  impossibility of it.

### Option B — Ajna-ify the trigger (structural)

Replace the lone LP threshold with ** lender-quoted prices backed by
capital**: users depositing mint-griefing bonds (or a new LP-note
instrument) quote the collateral-per-wsXMR price they're willing to
honor, bucketed. Vault "solvency" = debt coverage at the *lowest
utilized quote*, not the LP's self-declared threshold. Kick eligibility
becomes computed (like Ajna's TP > LUP), and once kicked, no cancel —
only the auction.

- Pro: actually solves it; the quote has skin in the game and market
  validation; matches the protocol the spec already cites.
- Con: large redesign — new quoting instrument, bucket math, migration
  of threshold semantics. Essentially Ajna's core IP.

### Option C — UMA-style assertion layer (moderate)

Keep the auction; change what a kick *is*. Kick = bonded assertion
"vault insolvent at implied collateral value V." LP defends by
counter-asserting within the window (or by `repayDebt` in full — the
existing honest cure). Uncontested assertions proceed to auction;
contested ones escalate to UMA DVM or a wrapsynth-run escalation game.

- Pro: directly targets "insolvency is a claim, not a measurable state";
  the LP must commit to a price to defend itself.
- Con: external dependency; dispute latency (UMA liveness ~2h+);
  complexity; arguably abandons the pure oracle-free posture.

### Option D — Consequence escalation on repeated kicks (incentive patch)

Track per-vault kick count. Each kick the LP cancels by action during
grace could escrow a small slash (e.g. 0.5–1% of collateral) *in
addition* to giving the bond back — so surviving kicks gets
expensive/risky for the LP. Wrongful-kick protection (KICK_SANE) already
compensates solvent LPs, so a modest slash may be acceptable to them.

- Pro: no new external deps; makes "dodge every kick" costly over time.
- Con: still lets a *well-capitalized* insolvent LP buy time; slash on
  cancelled kicks punishes solvent LPs that were wrongly kicked (unless
  sized carefully); doesn't fix the circularity — just taxes it.

### Option E — Accept + mitigate off-chain (status quo+)

Document as a known limitation. Rely on: collateral-at-risk bound,
per-mint user vault choice, frontend vault-health display (display-only
prices are already exempt), and keeper infrastructure that flags
live-but-insolvent vaults to users.

- Pro: zero protocol risk.
- Con: doesn't fix the hole; pushes the burden to UX and user diligence.

---

## 4. Assessment

The honest framing: **the oracle-free migration solved "no price feed
can stall the protocol" but created "no mechanism can prove a live LP
is insolvent."** Ajna solves it by making the price quote itself a
bonded, capital-backed market object. Liquity/Maker never had the
problem because their trigger is objective. UMA solves the general
"subjective on-chain fact" version via bonded assertion + escalation.

WrapSynth's current design sits in an awkward middle: it has Ajna's
*settlement* machinery (bonded kick, Dutch auction, wrongful-kick
compensation) but not Ajna's *trigger* (a market-validated quote with
skin in the game) — so the kick degraded into a liveness ping that any
online actor can answer for free.

**Recommended direction (superseded — see §5):** the earlier read was
that B or C was the real fix. On reflection, both reintroduce a
manipulation surface to answer a question the auction already answers:
Ajna's bucket quotes can be moved by a well-capitalized lender, and UMA
disputes are a token-vote Schelling game that has been manipulated in
practice. The Dutch auction's clearing price — real wsXMR burned for
real collateral — is the most manipulation-resistant signal in the
system. The trigger doesn't need to *prove* insolvency; it only needs
to be cheap to attempt and expensive to dodge.

---

## 5. Phase 2 proposal — keep the auction as the trigger, fix dodge economics

**Core idea:** insolvency is never proven upfront. A kick is a cheap
option to *test* the vault; the auction is the test. The LP's only
escape is recapitalization (deposit/repay at its own threshold) or
repayDebt-in-full — and surviving kicks must get progressively
expensive so "dodge forever" is a losing strategy.

### 5.1 What Phase 1 already did

`depositCollateral`/`repayDebt` during GRACE now cancel only if the
vault is covered at its declared threshold afterwards. Dust-cancel is
dead. This is necessary but not sufficient: an LP whose threshold is
stale-*low* (declared honestly at mint time, invalidated by an XMR
pump) still passes its own coverage check while being market-insolvent.

### 5.2 The remaining hole, precisely

The damage vector isn't just avoiding liquidation — it's **continued
issuance against a stale quote**. An undercollateralized vault keeps
minting wsXMR (bounded by `threshold × collateral`, which the LP can
inflate by depositing more of the same collateral) and keeps collecting
mint fees, while its real collateral/debt ratio is broken. Kick-dodging
is what lets this continue indefinitely.

### 5.3 Proposed mechanism: kick-fatigue quote decay

Track per-vault `kickCancelCount` (appended storage field — layout is
append-only safe). Each kick the LP cancels **by acting during GRACE**
(i.e. coverage-restoring deposit/repay, not auction outcomes) applies
one or both of:

- **Quote tightening:** `thresholdSharesPerWsxmr` is raised by a step
  (e.g. `+KICK_DECAY_BPS` of its current value, or a fixed additive
  bump). Higher threshold = less mint headroom = slower bleed of new
  unbacked issuance. Bounded below by `minThreshold`; the LP can always
  re-lower it via `setThreshold`, but each re-lowering while kicks are
  fresh re-arms the next cancel's decay — the LP is ratcheting against
  itself.
- **Optional dodge fee:** a small slash (e.g. 10–50 bps of
  `collateralShares`) to the kicker or burned, on top of returning the
  bond. Makes each survived kick cost real money; sized well below the
  kicker's bond so wrongful-kick victims aren't bankrupted by honest
  mistakes (KICK_SANE still compensates via the bond on justified
  clears).

LP's honest outs remain untouched: `repayDebt`-in-full during grace,
open-delay, or auction always cancels clean (it's a real cure, costs
real wsXMR). Auction-settled kicks don't touch the counter — decay
only punishes *dodging*, not being liquidated.

### 5.4 Why this converges

Per kick cycle (~6h cooldown + ~1h grace ≈ 7h minimum):

- Solvent LP: cancels with a small deposit as today; pays decay once.
  Its threshold was honest, so tightening it costs little real capacity.
  Occasional wrongful kicks are compensated by KICK_SANE bond → LP.
- Insolvent LP: must keep meeting its *own* threshold to cancel — but
  each cancel raises that threshold, shrinking how much new wsXMR it can
  issue. Within a handful of cycles its mint capacity approaches zero;
  it can still dodge auctions (depositing collateral it doesn't
  economically have is the binding constraint — it must source real
  collateral each time), while every cycle bleeds collateral to fees and
  gives keepers repeated shots at a market test it might fail.
- Dead LP: unchanged — auction proceeds as today.

The economics invert: **the better the LP is at dodging, the faster its
own quote strangles it.** That is the property the dust-cancel was
missing.

### 5.5 Parameters to tune

| Parameter | Starting point | Notes |
|---|---|---|
| `KICK_DECAY_BPS` | ~500–1000 bps of threshold per cancelled kick | Aggressive enough to matter in ~5 cycles, gentle enough that honest LPs shrug |
| Decay floor | `minThreshold` | Prevents decay pushing quote *below* the deployment floor |
| Dodge fee | 0–25 bps of collateralShares, or zero v1 | Start with quote decay only; add fee if dodging persists |
| Counter scope | per-vault, persists for vault lifetime | Consider decay on reauction too |

### 5.6 Edge cases

- **Vault with `pendingDebt` but zero `normalizedDebt`:** can't be
  kicked today (`InsufficientDebt`), so decay only ever applies to
  debt-carrying vaults. Fine.
- **LP cancels via `repayDebt`-in-full:** clean cancel, no decay —
  repaying debt is a real cure and should be encouraged.
- **LP ignores grace, gets auctioned:** no decay applied; auction
  outcome governs. Wrongful-kick protection unchanged.
- **Frozen → reauction → LP revives and cancels:** counts as a cancel;
  decay applies. Prevents freeze/unfreeze cycling as a dodge.
- **`setThreshold` re-lowering:** allowed between kicks; decay only
  applies on the *next* cancel. The LP can yo-yo its quote, but each
  yo-yo requires a kick cycle (~7h) and each cancel still costs it.

### 5.7 What this does NOT fix

- A *rich* insolvent LP can still buy time indefinitely by posting real
  collateral each cycle — but that's true of every bonded system; the
  collateral is the bond and it's being consumed.
- Market-insolvency that never triggers a kick (no keeper watching)
  remains a liveness assumption — same as today, mitigated by the
  seeded keeper (§3.6 of the spec).
- The Solana port needs the same change (`solana/` mirrors this
  lifecycle).

### 5.8 Open questions

- Decay on threshold vs. flat dodge fee vs. both? (Recommendation:
  threshold decay v1 — it attacks the issuance vector directly and is
  self-limiting; fee adds a second punishment axis that may be
  redundant.)
- Should decay apply per-cancel or per-kick-attempt (including kicks
  that reach auction)? Per-cancel only — punishing auctioned vaults
  twice is unfair.
- Interaction with `backstopVault`: should a backstopped vault's debt
  assumption reset the decay counter? (Probably yes — new LP, clean
  slate.)
- Does the Solana port need the same treatment? (`solana/` mirrors this
  kick/auction lifecycle — likely yes.)

---

## 6. Chosen direction — Option 2: market-metric collateralization

Decision: collateralization is enforced by the **market**, not the
contract. The contract keeps threshold-relative accounting (issuance
bounds, par settlement, kick lifecycle); real collateralization is a
live metric computed from display-only prices and enforced by user
choice + keeper kicks. This is the honest version of the current
design — it stops pretending the threshold measures solvency.

The irreducible constraint that forces this: ERC-20 collateral vs XMR
debt always needs a price, and the only oracle-free places for it are
the LP's quote (self-graded) or the market (users/keepers). Option 2
puts it in the market.

### 6.1 Audit — what exists vs. what's missing

**Auction mechanism: mostly nailed.** Lifecycle, settlement, wrongful-
kick compensation, freeze/reauction/backstop are tested (19 lifecycle
tests, 228 total Base suite). Phase 1 coverage-gate shipped. Remaining:

- **LP server autocancel is stale** (`lp-server-js/kickWatcher.js`):
  cancels own-vault kicks with `repayDebt(1)` or a 10k-unit dust
  deposit. Post-Phase-1 these only cancel if the vault is covered at
  its threshold — for under-covered vaults the tx succeeds but the kick
  survives, and the LP believes it cancelled. Fix: compute coverage
  before acting, size the deposit/repay to restore it, verify
  `auctionState` afterwards.
- **No keeper kicks *other* vaults.** The watcher only monitors kicks
  on the LP's own vault + seeded bidding (`SEEDED_BIDDER`). Option 2's
  enforcement layer doesn't exist yet — nothing computes market CR and
  initiates kicks.
- **Dodge economics** (§5) spec'd, not implemented.

**Vault setup / ratio enforcement: deliberately absent on-chain —
acceptable under Option 2, but the frontend misleads.** `createVault`
needs no collateral, `minThreshold` deployed as `1e15` (dust on equity
chains), `maxMintWsxmr` uncapped by default. Fine *if* the market layer
below is real — but:

- **The vault-card "CR" is fake.** `frontend/js/ui.js` shows
  `collateral / (debt × threshold)` labeled "CR" — coverage relative to
  the LP's *own quote*. A market-insolvent vault can display "200% CR".
  This is the most dangerous UI element in the system: it looks like a
  collateralization ratio and isn't one.
- `protocolStats.js` computes a global USD CR from display prices —
  exists but aggregate-only, not per-vault.

### 6.2 Work items

**W1 — Per-vault market CR (frontend, no contract changes). ✅ DONE**
`marketCR = (free + deployedCollateral) × collUSD / totalDebt × xmrUSD`,
computed in `loadVaults` (`frontend/js/main.js`). Backing mirrors
`_coverageOk` (free collateral + deployed co-LP leg); obligations include
pending debt and in-flight burns. `null` when prices/debt unavailable.

**W2 — Honest labeling + mint-time disclosure. ✅ DONE**
- Vault cards: big number relabeled "threshold coverage", with a
  `market CR` line underneath (`ui.js` `populateVaults`).
- Vault picker rows + selected display: show market `CR` when prices
  are available, `TC` (threshold coverage) otherwise, with tooltips
  distinguishing the two.
- LP detail cards (`mint-lp-cr`/`burn-lp-cr`): `thr% · mkt%`.
- `handleStartMint`: when the effective vault's market CR < 110%, a
  `showConfirmModal` warning requires explicit acknowledgment before
  the mint flow starts. Client-side friction, not consensus.

**W3 — Price-aware keeper ✅ DONE (`lp-server-js/crKeeper.js`)**
Scans every vault each poll (`getVaultCount`/`getVaultAtIndex`), computes
market CR as `(free + deployedCollateral) × collUSD / (debt + pendingDebt)
× xmrUSD` at display prices (Yahoo → CoinGecko, 45s cache, per-chain
collateral proxies mirroring `prices.js`/pegBots), and kicks when
`marketCR < CR_FLOOR_PCT` (default **100** — only genuinely underwater,
never merely thin, since wrongful kicks cost the keeper its bond).

Safety posture:
- **Shadow mode by default** — `CR_KICK_ENABLED=true` required to send
  real `kick()` txs; otherwise it logs `[SHADOW] would kick`.
- Skips inactive/frozen vaults, active kicks, kick cooldown
  (`vaultLastKickResolved` + `KICK_COOLDOWN_BLOCKS`, L1-block-domain
  aware), zero debt, the keeper's own vault, and insufficient bond
  balance (pre-checks the 2%-of-collateral/`kickBondMin` bond in raw
  units via `collateralScale`/`decimals()`).
- Rate-limited: `CR_MAX_KICKS_PER_POLL` (default 3), lowest-CR first.
- Wired per-chain in `server.js` alongside `kickWatcher`; new ABI
  entries: `getVaultCount`, `getVaultAtIndex`, `vaultLastKickResolved`,
  `vaultFrozen`, `kickBondMin`, `KICK_COOLDOWN_BLOCKS`.

Known v1 simplification: in-flight burn requests are not enumerated —
`pendingDebt` covers committed obligations; transient REQUESTED/PROPOSED
burns are omitted, which slightly *overstates* CR. The 100% floor leaves
margin for this; revisit if wrongful-kick economics warrant it.

**W4 — LP onboarding hint. ⏸ N/A for now** — no threshold-setting UI
exists in this frontend (`lpPanel.setThreshold` is unwired), so there is
no natural place to show the implied market CR. Revisit if/when an LP
threshold editor ships.

**W5 — Fix `kickWatcher.cancelOwnKick` ✅ DONE** — now mirrors
`_coverageOk`: reads vault + `globalDebtIndex`, computes threshold
coverage, takes the cheap path (`repayDebt(1)`/dust deposit) only when
already covered, otherwise sizes a collateral top-up (shortfall +0.5%
buffer, normalized→raw via `collateralScale`/`decimals()`) or a wsXMR
repay that restores coverage, then verifies `auctionState` cleared.
`globalDebtIndex`/`collateralScale` added to `server.js` HUB_ABI.

### 6.3 What Option 2 does NOT give you

- **No on-chain solvency guarantee.** Market CR is display-only; a
  user can mint against a market-insolvent vault if they ignore the
  warning. Mitigation is UX friction (W2) + keeper speed (W3), not
  enforcement.
- **Price-source risk moves to keepers/UI.** Yahoo/CoinGecko are
  display-grade feeds — fine for a warning label, not for a liquidation
  trigger with money at stake. Keeper kick decisions inherit this;
  a manipulated/stale display price causes wrongful kicks (bond → LP
  compensates, but it's a real cost). Keepers should use multiple
  sources and a conservative floor.
- **Thin-liquidity edge:** if no keeper is running, insolvent vaults
  just sit there until users notice — same liveness assumption as
  today's design, made explicit.

### 6.4 Remaining on-chain work (independent of Option 2)

- Phase 2 decay (§5) — makes kick-dodging expensive; still worth it.
- Real per-chain `MIN_THRESHOLD` at next deploy — `1e15` is dust on
  equity chains; immutable, so it requires redeploy to fix.
- Solana port parity for all of the above.
