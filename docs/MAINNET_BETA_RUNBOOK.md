# wsXMR Solana mainnet beta — deployment + operations runbook

Status: DRAFT — gates below must be checked off before execution.
Owner decision record: no external audit; caps + arb defense are the security model.

## 0. Launch gates (all required)

- [ ] Devnet rehearsal complete: timeout cancel + kick→auction→bid settle at
      production timing, evidence in `devnet/devnet-rehearsal-evidence.json`
      (RUNNING — ETA hours from 2026-11-30)
- [ ] Stagenet XMR rehearsal: full mint + burn with real stagenet XMR through
      the LP server with SKIP_DEPOSIT_VERIFICATION **off**
- [ ] Small real-XMR runbook test (~$20) on mainnet-XMR side before opening
- [ ] Arbiter bot live with funded inventory BEFORE the pool has any liquidity
      (it is the oracle security model — see invariant spec §V)
- [ ] Upgrade authority transferred to multisig same day as deployment
- [ ] Keeper (cranks + liquidator) running on independent infrastructure
- [ ] Frontend pointed at mainnet manifest with beta-warning copy
- [ ] Kill-switch criteria written down and agreed (see §6)

## 1. Deployment parameters (with justification)

| Parameter | Value | Justification |
|---|---|---|
| Collateral | native USDC (6 dec) `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | exact decimals already engineered; no wrapper risk |
| wsXMR mint | Token-2022, 8 decimals, program-owned authority | as devnet |
| TWAP windows | 7200 / 21600 / 86400 s | production values already on devnet |
| min_liquidity | sized to pool depth target (TBD §2) | activation floor |
| min_depth_value | TBD §2 | manipulation cost scaling |
| MIN_THRESHOLD_COLLATERAL | **recompile for mainnet — see below** | static floor |
| ENDOGENOUS ratios | 150% mint / 120% liquidation | unchanged |
| Vault caps | per-vault max_mint + authority-configured global/per-vault bootstrap debt caps | THE security bound while oracle inactive |

**Static floor decision (R4)**: compile-time floor 630 USDC/wsXMR embeds a
$420 XMR reference at 150%. Rule: floor must be ≥ 1.5 × the 30-day HIGH XMR
price at deploy time, rounded up. If XMR 30d-high is $420 → floor 630 stands;
if higher, recompile. Additionally consider requiring endogenous-active for
minting on mainnet (small program change — evaluate after rehearsal).

## 2. Beta caps (the actual security model)

From manipulation-cost analysis: attack profit ≈ 35–80% of vault debt value;
defense = arb-imposed hold cost ≈ 5–20× pool depth at 2–10min arb latency.

- Total wsXMR supply cap for beta: **low four figures USD equivalent**
  (whatever the owner can cover personally — this is the write-off budget).
- Per-vault `max_mint_wsxmr`: ≤ 20% of supply cap.
- Pool depth target: ≥ 2× largest vault backing. Deeper is safer but ties up
  LP capital; the arb latency matters more than raw depth.
- Arbiter inventory: ≥ 50% of pool depth in each token, replenished.
- One LP only at beta (the owner); curated users only.

## 3. Deployment sequence (single session, ~2h)

1. `cargo build-sbf` production — record sha256, commit hash, tag the commit.
2. Deploy program with vanity keypair if grind succeeded (`monero…` prefix),
   else fresh keypair. Verify dump == build byte-exact.
3. Create wsXMR mint (Token-2022), wire authority to program PDA.
4. `initialize` global state with real USDC as collateral mint.
5. `initialize_market` with production windows/floors.
6. Write + publish deployment manifest (same schema as devnet).
7. **Transfer upgrade authority to multisig** (Squads) — same day.
8. Seed initial pool liquidity. LP bootstrap co-LP alone is **not sufficient**:
   LP self-opened positions receive zero external-oracle credit. Seed enough
   user-requested/external co-LP liquidity that risk-weighted external credit is
   at least 5% of shares (in practice user-requested positions must represent at
   least 10% of current shares), then keep the pool continuously above the
   liquidity/depth floors for the full longest TWAP window. Activation is
   time-weighted and is not immediate.
9. Start arbiter (--act), cranks, liquidator — verify heartbeats before users.
10. First tortoise mint: owner executes one full lifecycle with tiny value.
11. Open to curated beta users with caps.

## 4. Governance

- Upgrade authority: Squads multisig (min 2-of-3). Keys: owner's two hardware
  or hot+cold split + a third trusted party or institution. Decision needed
  before deployment since transfer happens same-day.
- Document upgrade policy: no upgrade without 48h public notice unless active
  exploit; users can exit within notice window (burn is always available).

## 5. Operations (always-on)

| Process | Machine | Cadence |
|---|---|---|
| arbiter --act | this machine initially, VPS later | 30s loop |
| cranks | same | 15s tick |
| liquidator | same | 60s scan |
| LP server (mint/burn pipelines) | same | event loop |
| monerod (mainnet, local) | this machine | always |
| rehearsal-style watchdog on own vaults | daily report | — |

## 6. Kill-switch criteria — pre-committed

Halt new mints (deactivate vaults) and notify users to burn+exit if ANY:
- arbiter inventory exhausted twice in 24h (defense failing);
- any liquidation settles at a loss vs par;
- any unexplained discrepancy in collateral conservation reconciliation
  (cranks report);
- XMR price moves > 40% in 24h (parameters stale);
- any Solana mainnet instability event affecting liquidation timing.

## 7. Known accepted risks (no audit — disclosed to beta users)

1. Unaudited ~1.3MB program — total loss of collateral/XMR possible.
2. R1: liquidation lag during sustained XMR pumps (min-window design).
3. R2 residual: deployed co-LP collateral is now haircut to 70% before it counts
   as backing. That is intentionally conservative beta treatment, not exact
   position valuation; severe gaps beyond the haircut can still impair recovery.
4. R3 residual: oracle activation now requires risk-weighted external liquidity
   credit, but minority external credit is only a beta floor, not proof of
   independent market support. Circular liquidity can still dominate the pool.
5. Monero bridge operational security is process, not code.
6. Whole-debt auctions only — large vaults may fail to clear.
Users must be told explicitly: only deposit what you can lose entirely.
