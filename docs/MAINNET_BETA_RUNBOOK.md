# wsXMR Solana mainnet launch — deployment + operations runbook

Status: DRAFT — gates below must be checked off before execution.
Owner decision record (revised 2026-12-18): **permanent production deployment,
deployed once**. No capped-beta-then-relaunch sequence and no migration. The
owner operates the first LP vault; additional independent LPs are admitted
through the governance allowlist and the protocol grows organically. Users are
public from day one. Conservative initial debt caps and the oracle-inactive
bootstrap phase are launch-stage safety controls, not a separate beta product —
caps can be raised through the timelocked governance path as capital and
participation grow. Final launch still requires one independent review of the
frozen commit. Product intent and external-liquidity requirements are defined
in `docs/PRODUCT_REQUIREMENTS.md` and are mandatory launch-gate inputs. Caps +
arb defense are not a substitute for that review.

## 0. Launch gates (all required)

Run `npm --prefix solana run mainnet:readiness` from the repository root.
For a JSON snapshot of the commit, LP tree, binary, IDL, frontend hashes and
gate results use `npm --prefix solana run --silent mainnet:readiness -- --json`.
This is an offline preflight, not authorization to launch. NO-GO exits 1.
External gates remain UNVERIFIED until dedicated evidence checks exist; the
command does not contact the cluster, validate signatures or infer approval.
The tracked drill evidence file alone is excluded from the freeze dirty check.

For an approved devnet rehearsal use the explicit modes of
`solana/anchor-program/scripts/devnet-adversarial-drills.js` in this order:

1. `burn-spam` first proves a below-minimum burn fails with
   `BelowMinimumBurn`, then submits as many minimum-size requests as drill
   inventory and free burn slots allow (never more than the 50-slot cap).
   Minimum size is the largest of 0.01 wsXMR, the vault minimum, and vault
   debt ÷ 50. Run one writer at a time against an unserved drill vault
   (`DRILL_VAULT_KEY`); a served LP will validly propose the burns and make
   the abort drill impossible. `burn-spam --resume` uses the same count and
   candidate. If an uncertain request cannot be resolved from its finalized
   PDA, stop and reconcile it manually; do not retry with a fresh request ID.
2. `check-backlog` reads finalized accounts and, once every request is 24h past
   its deadline, clears them with `abort_burn` from a non-requester wallet.
   Burns do not naturally expire: PASS requires every submitted request to be
   cancelled/completed after that permissionless cleanup.
3. `early-confirm` submits a separate burn after clearance. Only InvalidStatus
   followed by a completed normal burn qualifies. This is not a real XMR test.
   The `all` shortcut does not wait for clearance or prove post-backlog recovery.

Archive evidence before a new run. The script replaces the latest result for
each drill, not the entire evidence file. Only burn-spam supports resume.

- [ ] Fresh one-week devnet soak and rehearsal complete on the **same frozen
      mainnet-ID binary bytes** that will be deployed to mainnet. Because the
      mainnet `declare_id!` changes the hash, pre-freeze devnet deployments do
      not count: freeze the mainnet ID first, deploy those exact bytes to
      devnet under the mainnet program ID, verify `solana program dump` sha256,
      then run timeout cancel + kick→auction→bid settle at production timing,
      with evidence in `devnet/devnet-rehearsal-evidence.json`.
      The soak must include adversarial drills for early `confirm_monero_lock`
      on every burn, minimum-size burn-slot spam plus third-party cleanup,
      LP restart with a wrong store key
      (must fail closed), static-mode kick → `redeem_par`, late mint reveal
      behavior, and a keeper with zero wsXMR sourcing a winning auction bid
      from Raydium.
- [ ] Stagenet XMR rehearsal: full mint + burn with real stagenet XMR through
      the LP server with SKIP_DEPOSIT_VERIFICATION **off**
- [ ] Small real-XMR runbook test (~$20) on mainnet-XMR side before opening
- [ ] Peg/arbitrage bot live with funded inventory on every enabled venue
      BEFORE public liquidity opens (it is the oracle security model — see
      invariant spec §V)
- [ ] External liquidity gate: Raydium CPMM wsXMR/WSOL pool created and seeded,
      pool metadata present in the signed mainnet manifest `externalPools`,
      test swaps succeed in both directions, Jupiter routing is confirmed on
      mainnet, and liquidator external wsXMR sourcing has passed a rehearsal.
      PumpSwap may be enabled only as a secondary distribution venue and never
      as a price source.
- [ ] Upgrade authority transferred to multisig same day as deployment
- [ ] Keeper (cranks + liquidator) running on independent infrastructure
- [ ] `DEPOSIT_MIN_CONFIRMATIONS` ≥ 20 enforced by the mainnet LP startup gate
- [ ] `LP_SECRET_SEED` generated with 32+ bytes of entropy, backed up offline in
      two independent locations, and a restore drill completed with
      `solana/lp-server/scripts/rederive-secrets.js`
- [ ] Frontend pointed at mainnet manifest with the risk-disclosure copy of §7
- [ ] Incident-response criteria written down and agreed (see §6)
- [ ] H1/H2 remediation regression-tested on the frozen commit
- [ ] Independent review of the exact frozen commit completed

## 1. Deployment parameters (with justification)

| Parameter | Value | Justification |
|---|---|---|
| Collateral | native Wrapped SOL (9 dec) `So11111111111111111111111111111111111111112` | as implemented in constants.rs/mainnet-setup.js — NOT USDC; the script refuses any mint that is not 9-decimal canonical WSOL with no freeze authority |
| wsXMR mint | Token-2022, 8 decimals, program-owned authority | as devnet |
| TWAP windows | 7200 / 21600 / 86400 s | production values already on devnet |
| min_liquidity | sized to pool depth target (TBD §2) | activation floor |
| min_depth_value | TBD §2 | manipulation cost scaling |
| MIN_THRESHOLD_COLLATERAL | **recompile for mainnet — see below** | static floor |
| ENDOGENOUS ratios | 150% mint / 120% liquidation | unchanged |
| Vault caps | per-vault max_mint + authority-configured global/per-vault bootstrap debt caps | THE security bound while oracle inactive |
| Interactive timeouts | mint/burn `86400` seconds | LP downtime must not become a same-day par-slash exploit |
| Burn minimum | max(`0.01` wsXMR, vault minimum, vault debt ÷ 50) | dust cannot occupy all 50 interactive burn slots; holders below the per-vault share can use a DEX or a smaller vault |

**Static floor decision (R4) — DECIDED 2026-12-15**: compile-time floor is
**15 SOL/wsXMR** (MIN_THRESHOLD_COLLATERAL = 15_000_000_000 lamports per 1e8
wsXMR — NOT 630 USDC; earlier drafts predate the WSOL migration). Rule: floor
must be ≥ 1.5 × the 30-day HIGH XMR/SOL ratio at deploy time. Measured
2026-12-15: true 30d-high ratio 7.348 (Kraken OHLC) → rule minimum 11.02;
12 SOL passed with only ~9% slack while the economic stress suite showed the
moderate combined SOL -45%/XMR +30% shock pushing minimum economic coverage
to 0.958 at floor 12 versus 1.164 (fully covered) at floor 15
(docs/ECONOMIC_STRESS_RESULTS.md §5). The owner chose the conservative 15 SOL
(~2.04× the 30d high) at a cost of ~3 SOL additional idle capital per wsXMR
of supply capacity. Recheck the ratio at deploy time: if the 30d-high exceeds
10, recompile higher and re-freeze. The December 18 capital review measured a
rolling 30-day high of 7.680 (rule minimum 11.52) — floor 15 still passes with
~1.95× slack (docs/ECONOMIC_STRESS_RESULTS.md). Additionally consider requiring
endogenous-active for minting on mainnet (small program change — evaluate
after rehearsal).

## 2. Initial debt caps (the launch-stage security model)

**2026-12-18 feasibility hold:** do not adopt the simulator's 5/1 wsXMR caps
as deployment settings. Under the current execution limits, circulating supply
cannot support sourcing a full 1 wsXMR bid from zero inventory. See the
[capital review](ECONOMIC_STRESS_RESULTS.md#december-18-capital-review).
Approval requires a funded allocation across actual issuing vaults, internal
and external liquidity, peg inventories, bidder inventory and user float.

From manipulation-cost analysis: attack profit ≈ 35–80% of vault debt value;
defense = arb-imposed hold cost ≈ 5–20× pool depth at 2–10min arb latency.

- Total wsXMR supply cap at launch: **low four figures USD equivalent**
  (whatever the owner can cover personally — this is the write-off budget).
  Raise it only through the timelocked governance path as collateral and
  independent participation justify it.
- Per-vault `max_mint_wsxmr`: ≤ 20% of supply cap.
- Internal pool depth target: ≥ 2× largest vault backing. Deeper is safer but
  ties up LP capital; the arb latency matters more than raw depth.
- External-liquidity capital is additive to vault backing: budget the Raydium
  CPMM seed plus peg-bot inventory separately for each enabled venue. Do not
  count the same WSOL/wsXMR simultaneously as vault backing, Raydium seed, and
  peg inventory.
- Peg/arbitrage inventory: ≥ 50% of internal pool depth in each token, plus a
  documented per-external-venue inventory budget, replenished.
- The owner is the first and initially only LP. Users are public. Additional
  independent LPs are admitted one at a time through the governance allowlist;
  disabling the allowlist entirely for permissionless vault creation is a
  separate timelocked governance decision that requires the P1 operator/owner
  key split (§7 item 8) or an equivalent reviewed control first.

### Raydium keeper rehearsal

The external keeper modes are separate processes, not replacements for the
internal peg keeper or ordinary kick/open/resolve worker. Use a dedicated
wallet and journal for each. Pre-create both associated token accounts:
canonical WSOL (funded, already wrapped) and Token-2022 wsXMR (may have zero
balance for an auction). Reserve native SOL separately for fees. No concurrent
wallet users, unwraps or deposits during execution: the bid's ending-balance
guard assumes the starting WSOL balance observed at quote time.

The cluster config selected by `DEVNET_CONFIG` must set `cluster` to `devnet`
or `mainnet-beta` and have a primary `raydium-cpmm` entry in `externalPools`
with `programId`, `poolId` and `ammConfig`. Optional A/B fields follow
Raydium's token 0/1 order. Only metadata-only wsXMR and pools with creator
fees disabled are supported. The client checks the genesis hash, cluster
program, mint authorities, vaults, pool status and fee-adjusted balances.
Raydium is never a protocol oracle input.

Simulation examples from `solana/` (set `BID_KEYPAIR` and `PEG_BOT_KEYPAIR`
to the respective wallet paths first):

```bash
BID_RAYDIUM=simulate npm run liquidate
PEG_VENUE=raydium-cpmm PEG_DRY_RUN=1 npm run peg
```

The sourcing worker only evaluates already-open active auctions with an
inventory shortfall. The ordinary liquidator still handles inventory-funded
bids. Omitting `BID_RAYDIUM` selects the ordinary **acting** liquidator, not
simulation. Inspect logs for `SIMULATED`; an idle scan is not a successful
rehearsal. The sourcing transaction combines exact-output acquisition, bid
and a classic SPL Token checked transfer to self that checks available WSOL
before the no-op. Verify this guard with both passing and failing simulations
on the target cluster before live use. There is no separate purchase fallback.

Live sourcing requires `BID_RAYDIUM=live`; external peg trading requires
`PEG_VENUE=raydium-cpmm` and `PEG_DRY_RUN=0`. Do not enable either before
operator approval. Both require positive `RAYDIUM_MAX_TRADE_LAMPORTS`,
`RAYDIUM_DAILY_LAMPORTS` (rolling 24-hour gross input notional in lamports,
not realized P&L) and `RAYDIUM_JOURNAL` (absolute path to a private,
pre-existing append-only JSONL file, initially empty). Simulation defaults
to 0.1 SOL per trade. Defaults: `RAYDIUM_SLIPPAGE_BPS=25`,
`RAYDIUM_MAX_IMPACT_BPS=150` including fees and slippage,
`RAYDIUM_FEE_LAMPORTS=20000`, `RAYDIUM_MARGIN_BPS=10` for peg trades and
`BID_MIN_PROFIT_BPS=100` for auctions. No fixed references or loss overrides
in live external modes. Quotes expire after 10 seconds; cooldown is 60 seconds.

The journal reserves each signed transaction before broadcast. Unknown or
failed prior signatures, or a crash leaving a `.lock`, require reconciliation:
stop the worker, verify finalized transaction history, wallet deltas and
auction state independently, and preserve the journal and original budget.
Never clear the journal or retry a purchase to resolve uncertainty. Record
the winning signature, starting inventory, swap cost, payout, fees and
remaining debt as independent launch evidence. Local tests do not qualify.

## 2b. Bootstrap validation record (2026-12-18, Phase 3B)

Verified against the frozen-candidate source before launch — these are facts
about the existing program, not new requirements:

1. **Later LP admission needs no redeployment.** `create_vault` is open to any
   key while the governance allowlist is disabled; while it remains enabled,
   admitting an additional independent LP is a single `set_vault_allowlist`
   governance transaction. The owner operating one vault at launch does not
   constrain the protocol's growth.
2. **Oracle activation is impossible with a truly single vault by design**
   (COLP_VAULT_SHARE_CAP_BPS caps one vault at 90% of min_liquidity shares, and
   LP self-opened positions earn zero external credit). This is intentional:
   static mode is the correct launch mode, and activation happens only once
   genuine independent participation exists. It is not a launch gate.
3. **Full interactive exit is the real backing constraint, not minting.**
   `request_burn` locks 1.3× par plus the reward in idle collateral per burn.
   At a 0.5% burn reward, servicing a simultaneous full burn of 1 wsXMR needs
   ~19.575 idle SOL — an 18 SOL/wsXMR vault cannot service it. Size vault idle
   collateral for the burn lock, or accept queued redemptions (§7 item 4b).
   `economic-health` now reports `burn.maxInteractive` per vault and alerts
   `full_interactive_exit_unavailable`.
4. **Public minting is an explicit operator decision.** The LP daemon serves
   only whitelisted minters by default; mainnet startup now refuses to run
   without `LP_KEY_UNWHITELISTED_MINTS` explicitly set, so the launch cannot
   accidentally serve nobody — or everybody.
5. **Frontend vault discovery now follows `vaultCount`.** A manifest that
   lists only the first vault previously hid later vaults from users; the
   frontend cross-checks the on-chain count and scans when it grows.

## 3. Deployment sequence (single session, ~2h)

1. **Set the mainnet program id first**: generate/grind the mainnet deploy
   keypair, put its pubkey in `declare_id!` (`programs/wrapsynth-vault-manager/src/lib.rs`)
   AND in `Anchor.toml` `[programs.mainnet]`, commit both, THEN build the production
   sBPFv3 artifact with the pinned Agave toolchain (`PATH="$HOME/agave-4.4.2/solana-release/bin:$PATH" cargo-build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml --arch v3`
   from `solana/anchor-program`, after touching `src/lib.rs` to defeat arch-insensitive caching) — record sha256 of `target/deploy/wrapsynth_vault_manager.so`,
   the commit hash, and tag the commit. The program id is compiled into every
   PDA seed derivation, so changing `declare_id!` after building silently
   invalidates the recorded hash. Never reuse any devnet id (`DtHeijz…`, closed `DanLma…`, closed `6kZK…`, or current devnet
   `5UmY…`; their deploy keypairs are not mainnet-custodied) or the retired
   `38jbc…` id.
2. Deploy program with vanity keypair if grind succeeded (`monero…` prefix),
   else fresh keypair. Verify dump == build byte-exact. Note the byte-exact
   check is only meaningful because `Cargo.lock` and `package-lock.json` are
   committed — reproduce the build from the tagged commit on a clean checkout.
3. Run `scripts/mainnet-setup.js` — it verifies canonical WSOL on-chain, runs
   `initialize` (which also pre-funds the sol_escrow rent floor — required, see
   note below), runs `initialize_market` with production windows/floors, sets
   the bootstrap debt caps, and writes `mainnet/mainnet-config.json`. Vault creation is allowlist-gated: before an LP provisions its vault, the authority must create that LP's `vault_allowlist` entry (`set_vault_allowlist`). Required
   env: `MAINNET_URL`, `MAINNET_PROGRAM_ID`, `EXPECTED_PROGRAM_SHA256` (the
   frozen production artifact hash recorded in step 1), `MIN_LIQUIDITY_SHARES`,
   `MIN_DEPTH_COLLATERAL_RAW`, `BOOTSTRAP_GLOBAL_CAP_RAW`,
   `BOOTSTRAP_VAULT_CAP_RAW` (no silent defaults for real money). The setup
   script verifies both the deployed ProgramData bytes and the compile-time
   production build profile before initializing state, so a stale test-lifecycle
   `target/deploy` artifact cannot be promoted. Set `BETA_VAULT_LPS` to the comma-separated
   initial LP allowlist; otherwise create those entries before any LP provisioning.
4. Run `node scripts/sync-frontend-config.js mainnet` — copies the config into
   the browser bundle inputs, writes `frontend/deployment.solana.json`, and
   rebuilds `frontend/js/solana/sdk.js`. The frontend renders mainnet-beta
   banners/labels/explorer links automatically from the manifest cluster.
   Before any user-facing traffic: verify `https://wrapsynth.com/wsxmr-metadata.json`
   serves the Token-2022 metadata JSON — the on-chain mint metadata URI points
   there and wallets/explorers fetch it to render name/symbol/icon.
5. Create and seed the Raydium CPMM wsXMR/WSOL pool with the dedicated liquidity
   wallet (never the LP vault key or peg-bot key), using the externally
   cross-checked reference price. Write all resulting pool accounts into
   `externalPools`, rerun the config sync, and verify buy/sell swaps plus
   Jupiter routing. If `ENABLE_PUMPSWAP=1`, repeat separately for the flagged
   PumpSwap distribution pool; do not use PumpSwap as a price input.
6. **Transfer upgrade authority to a time-locked Squads multisig** — same day,
   plus two-step `transfer_authority` + `accept_authority` for
   `GlobalState.authority` (controls bootstrap caps and the
   ratchet-only `set_market_floors` oracle floor governance — floors can only be
   raised, never lowered). Do not use a bare 2-of-3 for the upgrade authority:
   configure the multisig transaction time lock so the 48h notice policy below
   is enforced on-chain rather than being only a social promise.
7. Seed initial pool liquidity. LP bootstrap co-LP alone is **not sufficient**:
   LP self-opened positions receive zero external-oracle credit. NOTE (M5,
   single-vault decision): `commit_liquidity` caps one vault at 90% of
   min_liquidity shares (COLP_VAULT_SHARE_CAP_BPS), so a truly single-vault
   deployment can never activate the endogenous oracle — but a second
   independent vault only needs to supply the remaining ~10% of shares, and
   user-requested positions count 50% risk-weighted external credit toward the
   separate 5%-of-shares external-credit requirement. The deployment
   therefore runs ORACLE-INACTIVE BY DESIGN until genuine external co-LP
   liquidity exists AND the authority explicitly calls `set_oracle_enabled(true)`:
   minting is bounded by the debt caps in both oracle modes and declared
   vault thresholds only, static-mode kicks value deployed co-LP collateral at a
   fixed conservative 70% face haircut rather than a manipulable market print, and step 7's
   "hold above floors" goal applies once independent participation exists. Do not
   treat oracle activation as a launch gate — public minting in static mode is intentional. Seed enough
   user-requested/external co-LP liquidity that risk-weighted external credit is
   at least 5% of shares (in practice user-requested positions must represent at
   least 10% of current shares), then keep the pool continuously above the
   liquidity/depth floors for the full longest TWAP window. Activation is
   time-weighted and is not immediate. Before any `set_oracle_enabled(true)`
   call, note that risk-bucket accrual no longer consumes raw spot directly:
   the oracle input reference is clamped to 1bp/s toward spot, so cheap
   seconds-long arithmetic-TWAP spikes do not activate liquidations or mints.
8. Start the peg keeper (`PEG_DRY_RUN=0 node scripts/pegBot.js` — the canonical
   arbitrage defender; `arbiter.js` is a deprecated shim delegating to it),
   cranks, liquidator — verify heartbeats before users. The liquidator now
   permissionlessly unwinds co-LP positions, resolves in-flight burns, and
   opens auctions during OPEN_DELAY, so kicked vaults cannot stall.
9. LP server: point `DEVNET_CONFIG` at `mainnet/mainnet-config.json` with
   `MONERO_NETWORK=mainnet` and both wallet-rpc instances. The startup gate
   refuses to run mainnet with `SKIP_DEPOSIT_VERIFICATION`, missing
   `MONERO_WALLET_RPC_URL`, missing `LP_MONERO_ADDRESS`, missing hot-store
   encryption, missing `LP_SECRET_SEED`, or fewer than 20 deposit confirmations.
   `LP_SECRET_SEED` is the only root of deterministic mint/burn LP-secret
   recovery: store the 64-hex-char seed (or an equivalent 32+ byte secret) in
   offline backup, never in the repo or on the same host only. The JSON ledgers
   remain encrypted crash-recovery caches; after restoring the seed on a new
   host, run `node lp-server/scripts/rederive-secrets.js` from `solana/` to diff
   rederived secrets against the ledgers before serving requests.
10. First tortoise mint: owner executes one full lifecycle with tiny value.
11. Open to the public with the initial caps. Third-party `request_co_lp` may remain disabled by policy, but the H2 spot/TWAP + same-slot fulfillment defenses are now part of the required frozen program build rather than optional frontend behavior.

**sol_escrow rent note**: `initialize` permanently pre-funds the zero-data SOL
griefing escrow to rent exemption. Without the floor, partial withdrawal
remainders could leave the escrow in the non-rent-exempt (0, 890880) lamport
range and every griefing-deposit transfer would revert with
InsufficientFundsForRent. The floor is never spent because withdrawal payouts
are always exactly the user-credited amounts.

## 4. Governance

- Upgrade authority: time-locked Squads multisig (min 2-of-3). Keys: owner's
  two hardware or hot+cold split + a third trusted party or institution. The
  multisig transaction time lock must be at least 48h for ALL program upgrades,
  including exploit-response upgrades; there is no emergency upgrade path inside
  the lock. The protocol deliberately has NO pause or kill-switch mechanism:
  no key — not the authority, not any operator — can halt mints, swaps, co-LP,
  burns, or withdrawals. This is a deliberate design decision (no admin freeze
  power over user funds) and it means a live bug cannot be stopped on-chain for
  the full 48h upgrade timelock. Emergency response inside those 48h is limited
  to operator shutdown (LP server/keepers), reconciliation, user notification,
  and holder exit. Do not represent the timelock as
  bypassable: either a transaction waits 48h or it is not a program upgrade.
  Any emergency upgrade additionally requires a separately documented exploit
  response and immediate public disclosure. Holder exit when the burn path is
  live uses the interactive burn flow; kicked or frozen vaults use atomic
  `redeem_par` — a single transaction that burns wsXMR, pays the lesser of par
  and pro-rata backing and reduces debt with nothing left in flight (N1/N2/C1/H1).
- `reconcile_global_debt` requires exactly `vault_count` unique canonical vault
  PDAs, so partial reconciliation cannot lower `global_total_debt` or loosen the
  bootstrap caps. The transaction-size/account-load limit still makes very large
  vault counts a scaling risk; the allowlist bounds growth while it remains enabled (L4/L5).

## 5. Operations (always-on)

Ops-sec note: older public docs and git history contained VPS host IPs,
root-login paths, provider/account details, and frontend SFTP identifiers. Those
values must be treated as exposed even though current docs omit them. The
mainnet LP must therefore run on a fresh host that has never been referenced
publicly, with new SSH keys and new service paths recorded only in the private
ops note. Frontend deploys publish `SHA256SUMS`; operators and users should
verify the deployed static bundle hashes as documented in `docs/FTP_ACCESS.md`.

| Process | Machine | Cadence |
|---|---|---|
| pegBot (PEG_DRY_RUN=0) | this machine initially, VPS later | 15s loop |
| cranks | same | 15s tick |
| liquidator | same | 60s scan |
| LP server (mint/burn pipelines) | same | event loop |
| monerod (mainnet, local) | this machine | always |
| rehearsal-style watchdog on own vaults | daily report | — |

## 5b. Launch conditions for the AMM-priced burn exit

`settle_declined_at_market` is only as strong as the program-owned pool. Its
price input is the lowest fully usable 2h/6h/24h average of that pool, never
spot or an external oracle. Arbitrage is what prevents a sustained manipulated
print from becoming the settlement price; if a hostile LP holds the price down,
the user's fallback is the wsXMR refund.

Before public burns open on mainnet:

1. The program-owned pool has been live with continuous usable liquidity for at
   least 24 hours. Without a full long-window history the collateral exit is
   unavailable (`MarketNotActive`) and only the wsXMR/par paths remain.
2. The peg keeper is already running and funded before burns open, not merely
   before oracle activation.
3. `min_liquidity` is sized high enough for a meaningful pool. One vault can
   hold at most 90% of it (`COLP_VAULT_SHARE_CAP_BPS`), so with a single LP an
   excessively low value caps pool size. For a SOL side of `S` lamports at
   about 7.35 SOL/wsXMR, use at least `S / 7.7`; for example, a 50 SOL side
   needs roughly 6,500,000,000 shares. The previous devnet-scale value
   80,000,000 is far too thin for mainnet.

Accepted limit: a holder with less than 1/50 of a vault's debt cannot burn
directly against that vault. They can sell on a DEX or burn against a smaller
vault.

## 6. Incident-response criteria — pre-committed

The protocol has no on-chain pause or kill switch (deliberate design decision —
no admin freeze power). Incident response is therefore entirely off-chain and
advisory: stop the LP server and keepers, publish a user warning, and coordinate
holder exit. Write down and agree the escalation contacts and the exact
announcement channels before launch. Treat ANY of the following as a
stop-operators-and-notify-users incident:
- peg keeper inventory exhausted twice in 24h (defense failing) — the keeper
  self-reports inventory depletion vs pool reserves every trade;
- any liquidation settles at a loss vs par;
- any unexplained discrepancy in collateral conservation reconciliation
  (cranks report);
- external-pool depeg beyond the pre-agreed incident threshold (initially 3% for
  more than 15 minutes) that the funded peg bot cannot correct;
- an upgrade/pause/fee-or-account-layout change on Raydium, PumpSwap, or
  Jupiter infrastructure that breaks quoting/execution — the affected bot path
  must pause itself and alert rather than falling back to unverified calldata;
- the XMR/SOL ratio moves > 40% in 24h in either direction (parameters
  stale) — collateral is WSOL, so a SOL crash squeezes vault coverage just
  as much as an XMR rally; evaluate both assets, not XMR/USD alone;
- any Solana mainnet instability event affecting liquidation timing.

When the XMR/SOL ratio approaches the 15 SOL/wsXMR par floor, floor-priced
vaults become underbacked in market terms while staying unkickable. There is
no automated on-chain response to this regime; the mitigation is the debt
caps bounding total exposure plus public warning so holders can burn/redeem
and exit before backing erodes further.

## 7. Known accepted risks (no audit — disclosed to users)

1. Unaudited ~1.3MB program — total loss of collateral/XMR possible.
2. R1: liquidation lag during sustained XMR pumps (min-window design).
3. R2 residual: deployed co-LP collateral is now haircut to 70% before it counts
   as backing. That is intentionally conservative treatment, not exact
   position valuation; severe gaps beyond the haircut can still impair recovery.
4. Oracle activation now requires both risk-weighted external liquidity AND
   the authority-held `oracle_enabled` flag; keep it false until genuine external
   credit exists, but minority external credit is only a floor, not proof of
   independent market support. Circular liquidity can still dominate the pool.
4b. Redemption capacity floor (post-audit R3 decision): burn payouts are 100%
   of par but only idle (non-co-LP) collateral can back burns.
   MIN_IDLE_REDEMPTION_BPS is raised to 40% at launch, so even a
   maximally-deployed vault can service concurrent burns for ~30% of its debt.
   An uncooperative LP can still sit at that floor — larger redemptions must
   queue while the LP recalls co-LP liquidity. Letting a burn force a co-LP
   unwind was rejected for launch (user-shared positions; too invasive) and is
   later work.
5. Monero bridge operational security is process, not code.
6. Whole-debt auctions only — large vaults may fail to clear.
7. M5 economics (mandatory user disclosure): with the oracle disabled, every
   vault is judged only against its own declared par floor of 15 SOL/wsXMR —
   roughly 2.4x a typical XMR market price (2.04x the 30-day high of 7.35 SOL at
   writing, more whenever XMR trades lower). If XMR/SOL rises toward 15, floor
   vaults stay unkickable while their backing falls below the debt's market
   value; solvency in that regime rests entirely on off-chain incident response
   and holder exit — the protocol has no pause or kill switch, so nobody can
   freeze in-flight mints or force a stop. Users must understand:
   (a) every LP failure path pays holders the SOL par floor, not market value;
   (b) the debt caps bound total exposure, not individual loss; (c) in an
   incident the only protections are the caps, the auction/liquidation machinery
   itself, and their own decision to burn/redeem and exit.
7b. Terminal mint and burn request accounts are permanent protocol nullifiers:
   they cannot be closed or reinitialized, preserving replay protection and
   revealed-secret recovery evidence at the cost of scan growth. Abandoned-
   proposal wsXMR claims remain open for 30 days after the confirmation
   deadline; after that permissionless expiry extinguishes the corresponding
   debt and the unclaimed wsXMR cannot be restored, so the deadline must be
   shown wherever recovery is offered.
8. P1 deferred for launch: the vault owner key and the LP hot
   operator key are not yet separate on-chain roles. The LP host therefore still
   controls withdrawals and vault-term changes for its own vault. This is
   accepted only while global/per-vault caps remain at their initial levels, the LP
   allowlist remains enabled, and secrets stay encrypted at rest; raising caps
   or opening vault creation permissionlessly requires the operator/owner split or an explicit
   replacement control reviewed before that governance action.
Users must be told explicitly: only deposit what you can lose entirely.
