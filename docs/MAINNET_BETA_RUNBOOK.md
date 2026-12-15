# wsXMR Solana mainnet beta — deployment + operations runbook

Status: DRAFT — gates below must be checked off before execution.
Owner decision record: capped-beta risk envelope accepted; final launch still requires one independent review of the frozen commit. Product intent and external-liquidity requirements are defined in `docs/PRODUCT_REQUIREMENTS.md` and are mandatory launch-gate inputs. Caps + arb defense are not a substitute for that review.

## 0. Launch gates (all required)

- [ ] Fresh one-week devnet soak and rehearsal complete on the **same frozen
      mainnet-ID binary bytes** that will be deployed to mainnet. Because the
      mainnet `declare_id!` changes the hash, pre-freeze devnet deployments do
      not count: freeze the mainnet ID first, deploy those exact bytes to
      devnet under the mainnet program ID, verify `solana program dump` sha256,
      then run timeout cancel + kick→auction→bid settle at production timing,
      with evidence in `devnet/devnet-rehearsal-evidence.json`.
      The soak must include adversarial drills for early `confirm_monero_lock`
      on every burn, 50-burn slot spam, LP restart with a wrong store key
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
- [ ] Frontend pointed at mainnet manifest with beta-warning copy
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
| Burn minimum | `0.1` wsXMR for beta vaults | raises the cost of occupying all 50 interactive burn slots |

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
10, recompile higher and re-freeze. Additionally consider requiring
endogenous-active for minting on mainnet (small program change — evaluate
after rehearsal).

## 2. Beta caps (the actual security model)

From manipulation-cost analysis: attack profit ≈ 35–80% of vault debt value;
defense = arb-imposed hold cost ≈ 5–20× pool depth at 2–10min arb latency.

- Total wsXMR supply cap for beta: **low four figures USD equivalent**
  (whatever the owner can cover personally — this is the write-off budget).
- Per-vault `max_mint_wsxmr`: ≤ 20% of supply cap.
- Internal pool depth target: ≥ 2× largest vault backing. Deeper is safer but
  ties up LP capital; the arb latency matters more than raw depth.
- External-liquidity capital is additive to vault backing: budget the Raydium
  CPMM seed plus peg-bot inventory separately for each enabled venue. Do not
  count the same WSOL/wsXMR simultaneously as vault backing, Raydium seed, and
  peg inventory.
- Peg/arbitrage inventory: ≥ 50% of internal pool depth in each token, plus a
  documented per-external-venue inventory budget, replenished.
- One LP only at beta (the owner); curated users only.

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
   separate 5%-of-shares external-credit requirement. The beta
   therefore runs ORACLE-INACTIVE BY DESIGN until genuine external co-LP
   liquidity exists AND the authority explicitly calls `set_oracle_enabled(true)`:
   minting is bounded by the bootstrap debt caps in both oracle modes and declared
   vault thresholds only, static-mode kicks value deployed co-LP collateral at a
   fixed conservative 70% face haircut rather than a manipulable market print, and step 7's
   "hold above floors" goal applies to the post-beta multi-vault phase. Do not
   treat oracle activation as a beta launch gate. Seed enough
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
11. Open to curated beta users with caps. Third-party `request_co_lp` may remain disabled by policy, but the H2 spot/TWAP + same-slot fulfillment defenses are now part of the required frozen program build rather than optional frontend behavior.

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
  vault counts a scaling risk, but beta's allowlist bounds that count (L4/L5).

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
- external-pool depeg beyond the pre-agreed beta threshold (initially 3% for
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
no automated on-chain response to this regime; the mitigation is the beta debt
caps bounding total exposure plus public warning so holders can burn/redeem
and exit before backing erodes further.

## 7. Known accepted risks (no audit — disclosed to beta users)

1. Unaudited ~1.3MB program — total loss of collateral/XMR possible.
2. R1: liquidation lag during sustained XMR pumps (min-window design).
3. R2 residual: deployed co-LP collateral is now haircut to 70% before it counts
   as backing. That is intentionally conservative beta treatment, not exact
   position valuation; severe gaps beyond the haircut can still impair recovery.
4. Oracle activation now requires both risk-weighted external liquidity AND
   the authority-held `oracle_enabled` flag; keep it false for capped beta
   credit, but minority external credit is only a beta floor, not proof of
   independent market support. Circular liquidity can still dominate the pool.
4b. Redemption capacity floor (post-audit R3 decision): burn payouts are 100%
   of par but only idle (non-co-LP) collateral can back burns.
   MIN_IDLE_REDEMPTION_BPS is raised to 40% for beta, so even a
   maximally-deployed vault can service concurrent burns for ~30% of its debt.
   An uncooperative LP can still sit at that floor — larger redemptions must
   queue while the LP recalls co-LP liquidity. Letting a burn force a co-LP
   unwind was rejected for beta (user-shared positions; too invasive) and is
   post-beta work.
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
   (b) the beta debt caps bound total exposure, not individual loss; (c) in an
   incident the only protections are the caps, the auction/liquidation machinery
   itself, and their own decision to burn/redeem and exit.
7b. Terminal mint and burn request accounts can be closed by their owner after
   completion/cancellation/final slash resolution, returning rent. Closing a
   burn account also discards the on-chain revealed-secret recovery evidence, so
   wallets must export/verify Monero recovery data before offering that action;
   scan growth is bounded but historical evidence is no longer available
   on-chain once users close accounts. Abandoned-proposal wsXMR claims remain
   open for 30 days after the confirmation deadline; after that permissionless
   expiry extinguishes the corresponding debt and the unclaimed wsXMR cannot be
   restored, so the deadline must be shown wherever recovery is offered.
8. P1 deferred for the initial capped beta: the vault owner key and the LP hot
   operator key are not yet separate on-chain roles. The LP host therefore still
   controls withdrawals and vault-term changes for its own vault. This is
   accepted only while global/per-vault caps remain at bootstrap levels, the LP
   allowlist remains enabled, and secrets stay encrypted at rest; raising caps
   or admitting additional LPs requires the operator/owner split or an explicit
   replacement control reviewed before launch.
Users must be told explicitly: only deposit what you can lose entirely.
