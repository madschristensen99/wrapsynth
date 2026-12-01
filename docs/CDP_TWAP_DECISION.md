> **Historical design note:** this document describes the earlier direct-vs-oracle-co-LP oracle-security split. The current implementation uses one uniform canonical full-range liquidity class with a single circularity haircut; see `ENDOGENOUS_CDP_BNB_BASE.md` for current behavior.

# CDP + TWAP vs. Oracle-Free Thresholds — Decision Doc

> **Status: decision record; direction implemented in hardened form on EVM,
> updated 2026-11-30.** The current EVM working tree implements the
> security-gated endogenous market-risk version of this design: 2h/6h/24h TWAP
> samples gate minting/liquidation, oracle confidence states and bootstrap debt
> caps constrain fallback behavior, and auctions remain the sole
> collateral-execution price mechanism. Base collateral is now **native USDC**,
> not cbBTC.
>
> Important correction to the initial implementation description: the current
> hardened design does **not** count all protocol co-LP as trusted endogenous
> depth. Ordinary pool liquidity and instant-exit/concentrated co-LP receive
> zero oracle-security credit. Only protocol-mediated full-range direct oracle
> liquidity and oracle-eligible full-range co-LP — both with unbonding-delayed
> exit — receive weighted credit;
> co-LP is heavily discounted, capped relative to direct liquidity, and a
> vault's own co-LP is excluded when judging that vault. Activation/security
> requirements also scale with system and vault debt rather than relying only
> on a static liquidity floor. See `ENDOGENOUS_ORACLE_HARDENING_SPEC.md` and
> `ENDOGENOUS_CDP_BNB_BASE.md`.
>
> **Not yet implemented / not production-complete:** live-pool maturation or
> production deployment; production-proven competitive auction liquidity;
> complete Solana parity. EVM partial-debt bids are now implemented for
> objectively triggered `FULL_ACTIVE` endogenous auctions, while fallback
> bonded challenges remain whole-debt. Solana has an experimental endogenous port, but it is simpler
> than the hardened EVM model and its beta runbook/invariant documents must be
> read separately.
>
> **Recommendation in one line (at the time of the decision):** go back to a CDP *shape* — a price
> decides when a vault may mint and when it may be liquidated — but
> keep the Dutch auction to decide the seizure price. Do not let a
> TWAP of our own pool set a seizure price, and do not stay on the
> current design unchanged.

---

## 1. The question in plain terms

Two questions were asked:

1. Is the current oracle-free design sound, and has anyone done it
   before?
2. Would it be better to return to a CDP model, but priced by a TWAP
   instead of an oracle?

**What "CDP" meant in this protocol.** Before commit `8eacf24` the
hub computed each vault's collateral ratio (CR) from a price and
enforced three constants in `wsXmrStorage.sol`:

| Constant | Value | Meaning |
|---|---|---|
| `COLLATERAL_RATIO` | 150 | Minting needs 150% collateral |
| `LIQUIDATION_RATIO` | 120 | Below 120% anyone may `liquidate()` |
| `LIQUIDATION_BONUS` | 110 | Liquidator seizes debt value + 10% |

**What replaced it.** No price is read on-chain. Each LP declares its
own rate, `thresholdSharesPerWsxmr` (collateral per wsXMR). That number
bounds minting and sets settlement terms. Liquidation is `kick` →
grace → `bid` / `resolveKick` in `LiquidationAuctionFacet.sol`: anyone
posts a bond to challenge a vault, the LP can cancel by covering its
own threshold, otherwise a Dutch auction sells the collateral.

**What the old "TWAP" actually was.** Only the *collateral* price
(QQQB/WBNB × WBNB/USDT, `_collateralTwapUsd8dec`). The XMR price always
came from RedStone. XMR does not trade on any EVM DEX, so a TWAP-only
CDP has exactly one possible source for the XMR side: the protocol's
own wsXMR/collateral pool. That pool gives the exact ratio needed
(collateral per wsXMR) in a single read — and it is the pool evaluated
below.

---

## 2. Is the current design sound?

Short version: the parts are real, the assembly leaves minting
unpriced, and no protocol the spec cites supports a self-declared
liquidation trigger.

**2.1 The settlement half has precedent.** A bonded kick followed by a
Dutch auction is how Ajna liquidates, and the descending-price auction
is Maker's clip auction. That half was ported correctly.

**2.2 The trigger half does not.** In Ajna the price a loan is judged
against is set by *lenders* who have deposited money at that price,
and a kicked loan cannot be rescued — Ajna's own summary: "Borrowers
cannot rescue their loans once they've been sent to liquidation"
([Ajna ELI5](https://www.ajna.finance/pdf/Ajna_ELI5.pdf)). Here the
borrower (the LP) declares its own price and can cancel a kick by
covering that self-declared number (`_coverageOk` in `VaultFacet.sol`).
`docs/LIVE_INSOLVENT_LP_GAP.md` already concedes the consequence: an
LP that is online but underwater at market prices cannot be liquidated
on-chain.

**2.3 One citation is wrong.** `ORACLE_FREE_MIGRATION_SPEC.md` §1 and
`AUCTION_LIQUIDATION.md` §2 list Liquity redemptions as oracle-free
price discovery. Liquity redemptions pay out at the Chainlink (fallback
Tellor) ETH/USD price
([Liquity README](https://github.com/liquity/dev/blob/main/README.md),
[Price Oracles in Liquity](https://www.liquity.org/blog/price-oracles-in-liquity)).

**2.4 The literature for this product type is a CDP.** A token backed
by overcollateralized vaults that custody the other chain's coin is
XCLAIM ([paper](https://eprint.iacr.org/2018/643.pdf), the design
behind Interlay's vault-backed BTC). XCLAIM assumes an exchange-rate
oracle and liquidates vaults on it. The instinct that "CDP makes
sense" matches the published work. I found no prior system that issues
a fungible wrapped asset against collateral priced only by the
issuer's own declaration.

**2.5 The real gap is at minting, not liquidation.** An auction can
only discover insolvency afterwards. Nothing prices collateral at the
moment wsXMR is created. wsXMR is fungible: someone buying it on a DEX
cannot choose which vault backs it, so the weakest vault sets the
quality of every token. Ajna does not have this problem because each
lender opts into a specific price and no fungible debt token is
issued.

Concrete instance: `minThreshold` — the only on-chain floor under an
LP's declared rate — defaults to `1e15` in every `Deploy*.s.sol` and
reads `1e15` on both live hubs. On BNB that is 0.001 QQQB per wsXMR,
while the pool prices wsXMR near 0.72 QQQB: a floor roughly 700× below
market. The LP also attests its own XMR deposits (`setMintReady`), so
an LP can mint to itself at that floor. (`LIVE_INSOLVENT_LP_GAP.md`
§6.1 already records the dust floor. The uncommitted inter-LP clearing
work — `issuerVault`, `InterLPClaim` — exists because wsXMR is fungible
across vaults.)

**2.6 "Oracle-free" is partly nominal.** `lp-server-js/crKeeper.js`
decides which vaults to kick from Yahoo and CoinGecko prices. The
price dependency did not go away; it moved off-chain to a less
accountable source, and it now informs challenges rather than
enforcing anything.

**2.7 What the design does get right.** No feed outage can freeze the
protocol, and an online LP covered at its own threshold cannot be
liquidated by price manipulation. Those are real properties; §5 keeps
as much of them as possible.

---

## 3. Option A — classic CDP, own-pool TWAP sets the seizure price

**Mechanism.** Restore the 150/120/110 constants and `liquidate()`.
Read the wsXMR/collateral price from the pool's `observe()` over a
window (30 minutes previously) and use it for mint checks, the
liquidation trigger, *and* the amount of collateral a liquidator
seizes.

**What it gets right.** An objective trigger; a mint-time backing
check; a model everyone already understands; it closes the
live-but-insolvent gap and makes "CR" mean what it says.

**Why it is unsafe on our pool.** Read on-chain 2026-11-28 15:59 UTC
(BNB block 136258614, Base block 63455864):

| | Pool collateral | Pool wsXMR | wsXMR supply | Hub collateral | Vaults | Observation slots |
|---|---|---|---|---|---|---|
| Base | 0.00052975 cbBTC | 0.08498728 | 0.08498729 | 0.00143548 cbBTC | 1 | 64 |
| BNB | 0.0684 QQQB | 0.1098 | 0.1351 | 0.1737 QQQB | 2 | 64 |

These balances were the pre-redeployment cbBTC-era Base pool and the then-current BNB pool. They are kept as a dated structural observation, not as current deployment parameters. The argument below does not
depend on their size; it depends on the structure they reveal.

- **Manipulation costs about the in-range liquidity.** With
  concentrated liquidity, once a range is bought out the price moves
  freely
  ([Chaos Labs](https://chaoslabs.xyz/resources/chaos_uniswap_v3_twap_oracle_manipulation.pdf)).
  Pool collateral is *less than* hub collateral on both chains — the
  oracle is cheaper to move than the collateral it protects.
- **Arbitrage cannot correct an upward push in time.** If wsXMR is
  pushed *down*, anyone can buy it cheap and redeem. If it is pushed
  *up*, correcting it needs new wsXMR, which needs an XMR atomic swap
  (about an hour — `DEFAULT_MINT_TIMEOUT_BLOCKS`), longer than a
  30-minute window. Upward is the direction that liquidates vaults.
- **It is reflexive.** Pool liquidity *is* vault collateral, deployed
  through co-LP. Liquidation unwinds it (`_unwindAllVaultPositions`),
  thinning the oracle exactly when it matters. Liquidators must buy
  wsXMR from the same pool, pushing the price further up. On Base
  ~100% of supply sits in the pool; on BNB 81%.
- **It prices wsXMR, not XMR.** Any depeg becomes wrongful
  liquidations (premium) or over-minting (discount).
- **Worked attack.** Buy the in-range wsXMR; hold the price for the
  window; call `liquidate()` on healthy vaults using the wsXMR just
  bought, seizing collateral at the inflated price plus 10%.
- **This has happened.** Rari Fuse pool 23 lost about $3M in November
  2021 to a Uniswap V3 TWAP on a thin VUSD pool, using the attacker's
  own capital — no flash loan needed
  ([Coinspect write-up](https://www.coinspect.com/learn-evm-attacks/cases/rari-fuse/)).
- **Operational.** 64 observation slots must be grown before a
  30-minute window is reliable on fast chains; if the window is not
  covered, `observe()` reverts, and under a CDP that blocks mints and
  liquidations. Solana has no equivalent pool TWAP.

**Verdict:** do not ship. The flaw is not "TWAP"; it is letting a
cheaply movable number directly transfer collateral.

---

## 4. Option B — keep the current design

**Strengths.** §2.7, plus settlement prices are discovered with real
money, and it is already built and tested.

**Weaknesses at the time of the decision.** Everything in §2.2–2.6, plus:
whole-debt bids only (since improved for objectively triggered endogenous
auctions); a 24-hour auction; a kicker needs a bond and an off-chain price opinion;
users are paid at the LP's own quote when an LP is slashed; and it is
hard to explain — which is the complaint that prompted this doc.

**Needed even if we stay.** A real per-chain `minThreshold` (it is
immutable, so this means a redeploy), and the kick-fatigue decay from
`LIVE_INSOLVENT_LP_GAP.md` §5. Neither fixes §2.5 fully: a static
floor goes stale as prices move.

---

## 5. Option C — TWAP as gate and trigger, auction as price (recommended)

Maker's shape: **the price feed says *when*, the auction says *how
much*.** The feed is our own pool's TWAP.

- **Mint gate.** Required collateral per wsXMR =
  `max(150% × TWAP rate, deploy floor)`. The TWAP can only make
  minting *stricter* than the floor. Push the TWAP down and minting
  falls back to the floor; push it up and minting gets harder, which
  harms nobody's existing position.
- **Liquidation trigger.** A vault below 120% at TWAP is kickable. The
  LP cancels only by restoring 150% at TWAP or repaying debt — not by
  covering a number it chose itself. This closes the
  live-but-insolvent gap.
- **Seizure price.** Unchanged: the existing Dutch auction. A
  manipulated TWAP can *start* an auction but cannot hand anyone
  collateral at a fake price. The LP has the grace and open-delay
  windows to respond, and bidders compete on the real value.
- **Liquidity floor.** If total time-weighted pool depth — including
  trusted co-LP depth under the implemented design — is below the configured
  floor, the TWAP is ignored: minting uses the deploy floor alone and
  liquidation falls back to today's bonded kick. Current active liquidity caps
  the historical samples so withdrawn depth cannot activate the engine through
  stale history. The floor is currently static rather than debt-proportional,
  so it must be chosen conservatively.
- **Belt and braces.** For minting use the stricter of a short and a
  long window; if they diverge sharply, pause mints. Pausing mints
  cannot take anyone's collateral.

**What it removes.** The LP-declared threshold as a solvency line; the
`KICK_SANE_BPS` wrongful-kick classification; the
coverage-at-own-threshold cancel logic. A smaller kick bond stays as
spam protection. The pitch becomes "overcollateralized vaults, 150% to
mint, 120% to liquidate, sold by auction" — a CDP.

**Residual risks, stated plainly.**

- An LP that is *offline* through grace, while an attacker has both
  moved the TWAP and cornered wsXMR supply, can lose its vault cheaply
  at auction. Option B has the same weakness today (anyone may kick).
- Pool depth is structurally circular because much of it is vault collateral
  deployed through co-LP. The implementation counts that depth because co-LP
  is the intended primary market, but users must understand that it is not
  independent manipulation resistance. Liquidation-driven co-LP unwinds can
  still thin the oracle during stress.
- A wsXMR depeg still feeds the trigger (but not the seizure price).
- Solana needs its own TWAP source or runs floor-only.

---

## 6. Side by side

| | A: classic CDP on pool TWAP | B: current | C: TWAP trigger + auction |
|---|---|---|---|
| Backing checked at mint | Yes, but movable | No — self-declared, dust floor | Yes, never weaker than deploy floor |
| Online-but-insolvent LP | Liquidatable | Not liquidatable on-chain | Liquidatable |
| TWAP pushed **up** | Healthy vaults lose collateral at once | n/a | Auction starts; LP can cure; bidders set price |
| TWAP pushed **down** | Over-minting | n/a | Falls back to deploy floor |
| At insufficient pool depth | Exploitable | Works as designed | TWAP inactive; behaves like B with real floor |
| LP must be online | To avoid liquidation by manipulation: cannot | To answer kicks | To answer kicks |
| Easy to explain | Yes | No | Yes |
| Concepts vs. today | Removes most | — | Removes threshold-as-solvency, KICK_SANE, self-coverage cancel; adds TWAP + liquidity floor |
| Needs redeploy | Yes | Yes (real `minThreshold`) | Yes |
| Solana | No pool TWAP | Ported | Floor-only until a source exists |

---

## 7. Recommendation

**Choose C. Do not ship A. Do not stay on B unchanged.**

Order of work, in words:

1. Set a real per-chain `minThreshold` at the next redeploy. Every
   option needs it, and BNB and Base hold almost nothing today, so
   this is the cheap moment.
2. Write an implementation spec for C with the liquidity floor, so the
   TWAP activates itself when depth allows (§9 lists what the spec
   must cover).
3. Keep the bonded kick as the fallback path under the floor.

**What would change this.** A keyless, live XMR/USD feed on a target
chain (§8) would make a conventional oracle CDP available there and
may be preferable to any own-pool TWAP. Deep third-party liquidity in
the wsXMR pool would weaken the case against A but not remove the
reflexivity problem.

---

## 8. Open item: Chainlink XMR/USD

The migration spec says no third-party oracle carries a keyless XMR
feed. Checked 2026-11-28:

| Chain | Chainlink XMR/USD push feed | How checked |
|---|---|---|
| Arbitrum | **Live.** `0x8c76E8cab5ef3B410a318DDb82d83Ed47D7d2701`, 8 decimals, answer 426.82, updated ~4 min before the read; listed heartbeat 1h, deviation 0.5% | `cast call … latestRoundData()` on `arb1.arbitrum.io` |
| BNB | Not listed | Chainlink reference directory `feeds-bsc-mainnet.json` |
| Base | Not listed | `feeds-ethereum-mainnet-base-1.json` |
| Ethereum | Not listed; the old address `0xFA66458Cce7Dd15D8650015c4fce4D278271618F` reverts | `feeds-mainnet.json` + `cast call` |

Push feeds are read on-chain with no API key. Chainlink also lists
XMR/USD on Optimism and Polygon (not read here), and an August 2026
changelog adds XMR/USD to further networks
([changelog](https://dev.chain.link/changelog/added-support-to-data-feeds-3395c);
which networks was not verified).

So the spec's claim is true for the three chains we deploy on and
false in general. This does not change the recommendation for BNB,
Base, or Ethereum. It does mean an Arbitrum or Optimism deployment
could run a conventional oracle CDP today. The trade-off is the
original objection: a third-party feed can be discontinued (the
Ethereum mainnet one apparently was), so any such design needs a
fallback — C's floor-plus-kick path is one.

---

## 9. What an implementation spec for C must cover

- Storage changes (TWAP config, liquidity-floor parameters; what
  happens to `thresholdSharesPerWsxmr`).
- Restoring the TWAP helpers (`_twapQuote18`, `_quoteAtTick` exist at
  `8eacf24^:ethereum/contracts/core/wsXmrStorage.sol`).
- Exact liquidity-floor definition and how depth is measured without
  being manipulable itself.
- Window lengths, divergence rule, and observation-cardinality growth
  in the deploy scripts.
- Which rate par settlement uses (burn locks, key bonds, slashes).
- Kick bond, grace, and auction parameter changes; partial-debt bids.
- LP server (`kickWatcher.js`, `crKeeper.js`) and frontend changes.
- Solana parity.
- Test plan, including manipulation scenarios.
- Redeploy and migration of the live BNB and Base vaults.

## 10. Documentation corrections

The corrections originally owed here have now been applied:

- `ORACLE_FREE_MIGRATION_SPEC.md` and `AUCTION_LIQUIDATION.md` carry
  status/correction banners: Liquity redemptions are not oracle-free
  precedent (Liquity uses Chainlink with Tellor fallback).
- `ORACLE_FREE_MIGRATION_SPEC.md` qualifies the no-keyless-XMR-feed claim
  as chain-specific; §8 above records the live Arbitrum counterexample.
- `README.md`, `lp-server-js/README.md`, and `docs/sequenceDiagrams.md`
  no longer describe the LP threshold as a solvency line; it is a
  self-declared collateral-unit quote/floor.

Keep this section as a correction record. If new stale claims are found,
fix the target document and record the correction here rather than leaving
both versions in circulation.
