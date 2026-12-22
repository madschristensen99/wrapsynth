# Project verification notes

## Solana frontend bundle

Browser RPC policy: normal Solana reads/writes use failover between the official devnet RPC (`https://api.devnet.solana.com`) and OnFinality (`https://solana-devnet.api.onfinality.io/public`). Tatum unauthenticated devnet is deliberately excluded because ordinary methods such as `getBalance` are paid-plan-only there. Filtered `getProgramAccounts` scans use the GPA-capable public providers. The failover endpoints are hardcoded in `solana/frontend/browserClient.js`; `solana/frontend/devnet-config.json` is deployment-generated and gitignored.

After changing `solana/client/*`, `solana/frontend/browserClient.js`, or `solana/frontend/idl.json`, rebuild the browser bundle (`frontend/js/solana/solanaApp.js` is loaded directly and is not itself part of that bundle):

```bash
cd solana && npx esbuild frontend/mainapp-sdk.js --bundle --format=esm --inject:frontend/buffer-shim.js --outfile=../frontend/js/solana/sdk.js
```

When the sdk bundle content changes, bump every `sdk.js?v=N` import cache token together (currently in `frontend/js/solana/solanaApp.js`, `frontend/js/landing.js`, and `frontend/js/account.js`); browsers treat different query strings as distinct module instances.

## Solana program checks

```bash
cd solana/anchor-program
cargo check --manifest-path programs/wrapsynth-vault-manager/Cargo.toml
anchor build
```

## General JS validation
Run `node --check` on modified JavaScript files. `solana/lp-server` has no dedicated test script. Frontend security regression checks: `cd frontend && node test-serve-security.mjs && node test-secret-store.mjs`.

## LP devnet processes
The local devnet LP wrappers are `/tmp/start-lp.sh` (main) and `/tmp/start-lp2.sh` (smoke). Logs are `solana/lp-server/lp-server.log` and `solana/lp-server/lp-server-smoke.log`. Before starting them, check `pgrep -fa "node server.js"`; duplicate daemons for the same vault can race or double-submit crank transactions. Do not delete or overwrite `lp-secrets*.json`; those files are the crash-recovery ledger and contain secret key material.

## Solana lifecycle integration tests
`anchor test --skip-build` against the production binary is the wrong lifecycle test invocation: production timeouts are hours, while the suite expects the `test-lifecycle` build. Use:

```bash
cd solana/anchor-program
PATH="$HOME/agave-4.4.2/solana-release/bin:$PATH" cargo-build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml --features test-lifecycle --arch v3
bash scripts/start-validator.sh
npx tsc -p tsconfig.test.json
ANCHOR_PROVIDER_URL=http://localhost:8899 ANCHOR_WALLET=~/.config/solana/id.json \
  npx mocha -t 1000000 dist-test/tests/vault_manager.js
anchor build  # REQUIRED afterward: restore the production target/deploy binary (with Agave 4.4.2 cargo-build-sbf on PATH)
```

## Solana peg/arbitrage keeper
`solana/lp-server/scripts/pegBot.js` is the endogenous-market arbitrage keeper. It is dry-run by default; use `PEG_DRY_RUN=0` only for intentionally funded live operation. From `solana/`, run `npm run peg`.
On the devnet VPS the live keeper service is pm2 `peg-solana-devnet`, started by the private-ops-documented start script on the deployment host; inspect with `pm2 logs peg-solana-devnet`. It uses the Solana LP keypair and requires both collateral and wsXMR inventory.


## Devnet bootstrap debt caps
After any program upgrade that resets or replaces the market account, configure bootstrap caps before enabling minting. Current devnet values are global `2500000000` raw wsXMR units (25 wsXMR) and per-vault `500000000` raw units (5 wsXMR). Zero disables static-fallback minting. The devnet cap-setting transaction is recorded in `solana/anchor-program/devnet/devnet-config.json`.

## Solana devnet oracle bootstrap notes
- LP self-opened co-LP positions receive zero external-oracle credit. User-requested positions receive 50% credit; activation requires external credit ≥5% of current shares.
- Adding liquidity does not activate the oracle immediately: empty/low-liquidity history counts in the time-weighted windows. The pool must stay above liquidity/depth floors for the full longest configured window (currently 24h on devnet).
- Restart LP daemons after changing `solana/client/*` or `solana/lp-server/*`; running Node processes keep stale modules in memory.
- Account discriminators must use the exact Rust type capitalization: `CoLPRequest` and `CoLPPosition` (not `CoLpRequest`/`CoLpPosition`).


## Devnet LP fee configuration
The canonical devnet smoke LP vault is expected to run with nonzero LP market metrics: `mintFeeBps=100` (1%) and `burnRewardBps=50` (0.5%). `solana/lp-server/scripts/lp-e2e.js` corrects and asserts this config; `solana/anchor-program/scripts/devnet-smoke.js` also fails if the smoke vault drifts. Treat zero fees on that vault as configuration drift, not as a valid test baseline.

## Hardened devnet soak operations
The week-long devnet soak runbook is `docs/DEVNET_SOAK_OPERATIONS.md`. VPS pm2 services are `solana-lp-devnet`, `peg-solana-devnet`, `solana-liquidator-devnet`, `devnet-soak-monitor`, and `solana-devnet-rehearsal-tier0`; monitor JSONL is the private-ops-documented monitor JSONL path on the deployment host.

Run the deterministic control-plane smoke with:

```bash
cd solana/anchor-program
export DEVNET_URL=$(python3 - <<'PY'
import json
print(json.load(open('devnet/devnet-config.json'))['rpc'])
PY
)
node scripts/devnet-smoke.js
```

The smoke uses the dedicated unserved control LP `devnet/smoke-control-lp.json`; do not point its manual mint/burn handshakes at the canonical VPS-served vault or the daemon will race them. Do not run it during the liquidation rehearsal pump/hold because it may use a small market-aligning swap before co-LP fulfillment.

## Mainnet-beta deployment tooling (added 2026-12-07)
- `solana/anchor-program/scripts/mainnet-setup.js` — one-time mainnet provisioning: verifies canonical WSOL (NATIVE_MINT, 9 decimals, no freeze authority), runs `initialize` (pre-funds the sol_escrow rent floor), `initialize_market`, bootstrap caps; writes `mainnet/mainnet-config.json`. Requires explicit env for all security parameters (no silent defaults).
- `solana/anchor-program/scripts/sync-frontend-config.js [devnet|mainnet]` — copies the cluster config into the browser bundle inputs, writes `frontend/deployment.solana.json` with enrichment fields, preserves operator-tuned rpc/gpaRpc, and rebuilds the sdk bundle.
- `set_market_floors` is the authority-gated ratchet for oracle security floors (min_liquidity/min_depth_value) — floors can only ever be raised, never lowered, so the multisig cannot weaken oracle security.
- The liquidator (`lp-server/scripts/liquidator.js`) permissionlessly unwinds co-LP positions, resolves in-flight burns, and opens auctions during OPEN_DELAY/ACTIVE — kicked vaults cannot stall waiting for a counterparty.
- `lp-server/scripts/arbiter.js` is a deprecated shim delegating to `pegBot.js` (the canonical arb defender). Runbook references to "arbiter" mean the peg keeper.
- The LP server refuses to start against a mainnet-beta cluster config when `SKIP_DEPOSIT_VERIFICATION` is set or Monero wallet-rpc/lp-address env is missing.

## sBPF deployment facts (learned 2026-12-08)
- Devnet now REJECTS new sBPFv0/v1/v2 program deployments chain-side ("Detected sbpf_version required by the executable which are not enabled") — only sBPFv3 deploys. Already-deployed v3 programs keep executing.
- solana-cli 2.2.7 cannot deploy v3: it client-side rejects v3 ELFs instantly, and cargo-build-sbf 2.2.7 v3 output fails CLI 4.x pre-flight ("invalid file header"). Build AND deploy with the newer toolchain.
- Agave 4.4.2 is installed at `~/agave-4.4.2/solana-release/bin/` and is required for sBPFv3 test/devnet artifacts. `scripts/start-validator.sh` prefers the Agave test-validator when present and uses gossip/dynamic ports 18000/18001-18100 because the frontend dev server occupies port 8000. Deploy with:
  `PATH="$HOME/agave-4.4.2/solana-release/bin:$PATH" cargo-build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml --arch v3` then `~/agave-4.4.2/solana-release/bin/solana program deploy ...`
- cargo-build-sbf caching ignores `--arch`: touch the crate lib.rs before rebuilding for a different arch or you get a stale artifact.
- Deploy peak funding is ~2x program rent: the buffer locks ~3.3 SOL during the write and finalization fronts program-data rent again before the buffer lamports are reclaimed. Keep ~7+ SOL in the deployer for a 1.3MB binary.
- `solana program show --buffers` lists stranded buffers; recover with `solana program close <buffer>`.
- The devnet RPC faucet is shut down cluster-wide: `requestAirdrop` returns 410 "The RPC faucet is closed on this cluster". `solana airdrop` can never succeed on devnet anymore — use the web faucet (faucet.solana.com, ~5 SOL/day per IP) or transfer from existing funded accounts.
- `solana/anchor-program/scripts/devnet-seed.js` is the minimal first-seed for a FRESH deployment: it mints wsXMR (LP self-mint handshake), direct-opens the first pool position (required — `fulfill_co_lp` rejects an empty pool), then opens the large user-requested position that carries depth floor + external oracle credit. Run it before `devnet-oracle-bootstrap.js`. Default sizing needs ~8 SOL in the admin wallet (12 SOL/wsXMR backing floor dominates).

## Post-audit layout changes (Dec 2026 security remediation)
- `initialize` now requires the canonical `programData` account (PDA derived from the program id under BPFLoaderUpgradeab1e11111111111111111111111) and enforces signer == upgrade authority in production builds. Genesis-loaded localnet validators (`--bpf-program`) have no ProgramData account, so the lifecycle test build (`--features test-lifecycle`) bypasses the check — tests ONLY pass against the test-lifecycle binary.
- BurnRequest grew `user_secret` + `auction_slash_claim`, Vault grew `pending_burn_debt`, MarketPool grew `last_swap_slot` — devnet/mainnet state created before this change is layout-incompatible and requires a fresh deployment, not an upgrade.
- `target/deploy/wrapsynth_vault_manager.so` caching note still applies: touch `programs/wrapsynth-vault-manager/src/lib.rs` before any deploy rebuild to avoid a stale artifact.

## Post-audit round-2 layout changes (Dec 2026 re-review remediation)
- `request_burn` is closed while a vault is kicked or frozen. Holder exit during liquidation is atomic `redeem_par(wsxmr_amount)`: burns wsXMR, pays par collateral direct to the redeemer's collateral ATA and reduces debt in one transaction. When the auction has opened it shrinks `offered_collateral` 1:1 with the payout — the auction account is a required input whenever `kick_active`.
- Kick bond refunds are unconditional on every cure outcome: `kick`/`reauction` create the kicker's PendingReturns PDA at kick time, and grace cures (deposit_collateral/repay_debt) plus zero-debt resolutions (bid/resolve_kick) MUST pass `kicker_pending_returns` + `program_collateral_pool` — cure transactions fail without them. Only the freeze/inconclusive-auction paths still forfeit the bond to vault equity. Client callers that pass `auction: null` never cure and may pass nulls.
- `bid` and `resolve_kick` now require `kickerPendingReturns` and `programCollateralPool` (non-optional, seed-validated against `auction.kicker`).

## Localnet lifecycle suite program-id notes (learned 2026-12-09, updated 2026-12-10)
The current devnet/deploy keypair `target/deploy/wrapsynth_vault_manager-keypair.json` is `5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN`, matching `declare_id!`; references to 2vCL/6kZK elsewhere are historical. The older `8jHUsfb8...` test-id patch is not needed while this keypair remains current. The intermediate `DanLmaHtXQrhYPS9bCqiTxXbyPcPuTfQK3aDGFmGXt7d` deployment is closed and cannot be reused. If a future deployment changes the production id without committing its keypair, the same workaround returns: patch `declare_id!` plus the IDL/types `address` fields to the local test keypair, build test-lifecycle, run tests, then revert all three and rebuild production. Genesis-loaded programs record upgrade authority `11111111...` (default) in ProgramData variant 3 — the initialize gate's test-lifecycle escape hatch covers this. `pkill -x solana-test-validator` does not match (15-char comm truncation) — use `pkill -x solana-test-val`. Start the validator and mocha with `(setsid ... &)` or they die with the spawning shell; never pipe mocha through `tail` (silent death) — redirect to a logfile instead. IMPORTANT: regenerate the IDL with `anchor build` after layout/instruction changes before `cargo build-sbf --features test-lifecycle`; cargo alone does not refresh the IDL. Suite status as of 2026-12-09 (round-2 binary): 8/13 passing; the 5 remaining failures are the SAME pre-existing oracle-bootstrap cascade documented below (co-LP concentration-cap test design, Tier-0, chain-time flake, endogenous activation, auction 0x17a9) — none are caused by the remediation. Verified green: H1/M2 and H3/H2 regressions, and the N1/N2 portions of the new static-path liquidation test (kick → request_burn rejects KickActive → redeem_par pays exact par collateral and reduces debt atomically with nothing in flight). The M5 cure-refund assertions are written but their final green run is pending (a test-funding fix was applied after the last run: mint extra collateral to the LP before the large cure deposit). Suite status as of 2026-12-09 was: 6/11 passing; known remaining failures: co-LP bootstrap test predates the 90%-of-min_liquidity concentration cap (needs a second vault for activation by design), Tier-0 assertion, one expectReject, one auction error 0x17a9, plus burn/griefing test timing now unblocked by shortened test-lifecycle MINT_READY_EXTENSION (90s) and BURN_COMMIT_TIMEOUT (120s).

## Post-audit remediation notes (Dec 2026, second pass)
- When scripting validator setup NEVER write `pkill -f solana-test-validator` in the same shell command that later starts one: pkill -f matches the shell's own cmdline (which contains the plaintext) and kills the whole session. Use `pkill -x solana-test-val` (15-char comm-truncated name) instead.
- Background validator survival: start with `setsid solana-test-validator ... < /dev/null > log 2>&1 &` inside the SAME long-lived shell that later runs mocha; do not chain `cd && ... &` — `&` binds the whole chain, so mocha then runs in the original cwd.
- The IDL `address` field must match the localnet deploy keypair for tests: after patching declare_id to 8jHUsfb8… also sed target/idl/wrapsynth_vault_manager.json AND types/wrapsynth_vault_manager.ts. Revert all three before the production anchor build.
- Optional on-chain accounts (Option<AccountInfo>, e.g. kicker_collateral_ata) must be passed explicitly as `null` by anchor-ts callers — omitting the key errors with "Account `x` not provided".
- Post-M3/L2 unwind semantics: the vault's wsXMR share is burned against vault debt only up to the outstanding obligation; any debtless excess is returned to the LP. UnwindCoLP has an OPTIONAL `lp_wsxmr_ata` account — pass `null` for direct LP positions (user ATA is already LP-owned), pass the LP's wsXMR ATA for external-user positions. The constraint `lp_wsxmr_ata.owner == vault.lp_address` is enforced when supplied.
- Mint/burn user slippage bounds: initiate_mint(xmr_amount, commitment, pubkey, request_id, max_fee_bps, max_griefing_deposit) and request_burn(..., min_burn_reward_bps). Scripts pass generous bounds (1000bps/u64max/0); the frontend passes the vault's current configured values.


## Dec 2026 mainnet-readiness remediation (post C1/H1/H2/H3 audit)
- `GlobalState`/`MarketPool` layouts changed again: pending authority, pauser, oracle-enable flag, bootstrap-cap timelock fields, and per-LP vault allowlist entries. Pre-remediation devnet/mainnet accounts are layout-incompatible; use a fresh deployment/reinitialization, not an upgrade-in-place.
- `redeem_par` is intentionally pro-rata capped: `min(par, amount * redeemable_collateral / actual_debt)`. Do not "fix" tests by expecting full threshold-par payouts on underbacked vaults.
- `request_burn_from_router`/`set_liquidity_router` no longer exist. Client request IDs are client-chosen nonzero unique IDs; `nextRequestNonce` generates a local random nonce and does NOT read the legacy global nonce.
- Bootstrap caps bind in both oracle modes. First cap configuration while debt/pending debt and existing caps are zero applies immediately; later increases require two identical calls separated by `BOOTSTRAP_CAP_TIMELOCK_SECONDS` (5s test-lifecycle, 24h production).
- Oracle activation requires `set_oracle_enabled(true)` in addition to market floors. Vault creation requires a `vault_allowlist` entry while the beta allowlist is enabled; pass `vaultAllowlistEntry` in `createVault` accounts (or `null` when testing rejection).
- `transfer_authority` is now propose-only and must be completed by `accept_authority` from the pending key. `pauser` can pause but not unpause.
- LP/keeper transaction plumbing adds compute-unit price by default (`PRIORITY_FEE_MICROLAMPORTS`, default 1000). Set it to 0 to disable. The LP server keys mints only for on-chain whitelisted minters unless `LP_KEY_UNWHITELISTED_MINTS=1` or `LP_MINTER_ALLOWLIST` is set.

## Solana suite status after round-3 remediation (2026-12-09)
- 14/17 passing on localnet test-lifecycle. GREEN: all round-3 regressions — C1 atomic burn+kick+redeem PoC, N1/M5/M6 grace-gate/cure-refund, burn slash/decline/force-settle recovery, L1 debt-free unwind, Tier-0 substitution, H1/M2 + H3/H2, bootstrap caps, mint pause governance.
- CRITICAL IDL lesson: several cascading test failures (Tier-0, burn recovery wsxmr_mint wrong-program) were caused by a STALE target/idl — anchor-ts serializes accounts in IDL order, so after any account-struct change the IDL MUST be regenerated with `anchor build` BEFORE running the suite (cargo build-sbf alone does not regenerate it). Correct test sequence: patch declare_id → `anchor build` (fresh IDL+types) → `cargo build-sbf --features test-lifecycle` (overwrite .so with test timing) → run mocha.
- Remaining 3 failures are the PRE-EXISTING endogenous-oracle test-design cluster (oracle activation "expected rejection", resolve/auction tests failing kick with 0x17a9 VaultHealthyEndogenous because endogenous activation never engages in the suite). Same root cause, documented before this round; NOT caused by the remediation. Fixing them is required before mainnet (audit checklist) but is a test-economics rewrite, not a program fix.
- L4 landed: enabling the endogenous oracle and disabling the vault allowlist are now two-step timelocked (`SECURITY_FLAG_TIMELOCK_SECONDS`, 5s test / 24h prod). The protective directions (oracle disable, allowlist enable) stay immediate. New fields: `MarketPool.oracle_enable_after`, `GlobalState.allowlist_disable_after` — fresh deployment required.
- solana/frontend/idl.json is a MANUAL copy of the production target IDL — sync it after every production build and rebuild sdk.js (browserClient bundles idl.json).

## Dec 2026 round-3 mainnet-readiness remediation (C1/H1/M1-M4 audit)
- Mint/burn/co-LP REQUEST PDAs are now keyed by user: seeds `[seed, user_pubkey, request_id]`. Client helpers take `(id, user, programId)`. LP-server scan paths are unaffected (filter by vault, use account pubkey). Never derive request PDAs without the user key.
- Kick/cure obligations include the full actual debt represented by in-flight burns; the exact collateral reserved for those burns is added back to backing. The liquidator must mirror exactly: `obligations = actualDebt` and `backing = freeCollateral + min(burnLockedCollateral, lockedCollateral) + riskAdjustedDeployed`, not the stale `debt - pendingBurnDebt` form.
- `redeem_par` requires `auction.auction_opened` (error `RedemptionNotOpen`) and caps amount at `actual_debt - pending_burn_debt`.
- `request_burn` requires `user_view_key == user_public_key` (Solana convention: spend key IS the view key). `_sweepBurnShared` uses the revealed spend secret directly as the private view key — do NOT apply the EVM keccak-derived-view-key convention. LP server refuses non-conforming legacy burns before sending XMR.
- `resolve_burn_for_auction` refuses to slash a Committed burn before its own `deadline + BURN_FINALIZE_GRACE` unless the LP already revealed.
- Parked/expired mint bonds slash to the USER even after liquidation nonce bump (they were never part of the liquidation offer).
- `CancelMint` no longer has an `lp_returns` account.
- `bid` always refunds the kick bond (kicks are coverage-gated, so low clearing fractions are beta-floor artifacts, not wrongful kicks); inconclusive resolve_kick still forfeits to vault equity.
- `WrapSynthClient` constructor throws if `program.programId != cfg.programId` (stale IDL guard, L6); mainnet-setup asserts `idl.address == PROGRAM_ID`. NOTE: this means the Node client CANNOT be used against the patched test-id IDL — expected, fail-fast is the point.

## Endogenous-oracle test economics (learned 2026-12-10, suite now 17/17-capable)
- The endogenous oracle DEACTIVATES mid-suite whenever `total_shares` falls below `MarketPool.min_liquidity` — `endogenous_risk` caps harmonic liquidity at current shares. Liquidation unwinds remove shares, so any test that kicks AFTER an unwind must keep post-unwind shares above the floor. The suite's market uses a 20m floor (per-vault concentration cap 18m preserves the multi-vault activation invariant); vault3's unwind drops shares 37.3m→28m and the oracle survives.
- Symptoms of oracle deactivation are misleading: `VaultHealthyEndogenous` at kick even when the TWAP pump fully converged and backing math is objectively underwater — the kick silently falls back to the vault's static 12 SOL floor threshold. Diagnose by fetching `totalShares`/`externalColpCredit` at kick time, not the TWAP buckets.
- unwind_co_lp uses VALUE-SPLIT-at-TWAP economics (post-d426c6e anti-sandwich design), not asset-leg ownership: each party supplied half the position value and receives half at exit; input-token fees split in kind 50/50 with odd units favoring the user. The vault's wsXMR share burns only up to outstanding debt; excess goes to the LP.
- Keeper kick bonds are 2% of `total_backing_nominal`. Cure/zero-debt resolutions refund through the kicker's PendingReturns PDA, while `bid` pays the bond directly back to the kicker collateral ATA; inconclusive freezes forfeit the bond to vault equity. The static-path cure overdeposits vault1 to ~40k backing, making the endogenous-test kick bond ~800 collateral — keeper needs ~5000 initial funding.
- `pkill -f` self-match footgun applies to ANY pattern appearing in the invoking shell's own cmdline (e.g. a script filename in the same command line) — the shell kills itself mid-command.

## Dec 2026 F1-F9 remediation devnet deployment (historical; superseded)
- That round's devnet program id was `DanLmaHtXQrhYPS9bCqiTxXbyPcPuTfQK3aDGFmGXt7d` (now closed); its deploy keypair was `solana/anchor-program/target/deploy/wrapsynth_vault_manager-keypair.json`. The current deployment is documented in the later H1/M1-M4/L1-L4 section below.
- Local lifecycle tests must load the `test-lifecycle` binary with the Agave 4.4.2 validator: solana-test-validator 2.2.7 does not load sBPFv3 ELF programs (`Program is not deployed`). If UDP port 8000 is occupied, pass non-default ports, e.g. `--gossip-port 18000 --dynamic-port-range 18000-18100 --faucet-port 19900`.
- 2026-12-10 verification on the remediation build: Rust host tests 25/25; local lifecycle suite 17/17 in 10m; production rebuild hash and dumped on-chain devnet binary hash both `4bcb9d07115306bbfede7e83308f173b550a799687b7eb4734d30a4d01497dff` (test-lifecycle hash `3aee87985b7caea9d326810596a7b49f52c0f9b00865087b5a93f592f2738c4f`). Restore production with `PATH="$HOME/agave-4.4.2/solana-release/bin:$PATH" cargo-build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml --arch v3` after touching `src/lib.rs`.
- The canonical `devnet-smoke.js` control-vault script wraps ~27 SOL of native SOL into WSOL and cannot run on the current lightly funded post-faucet devnet wallets; the smaller `lp-e2e.js`/micro-seed path is the available smoke evidence until the deployer is funded.

## Dec 2026 mainnet-readiness audit remediation verification (H1/H2 committed-payout/co-LP pass)
- Local lifecycle suite on the remediated test-lifecycle binary: **17/17 passing** (mocha log `/tmp/vault-manager-lifecycle3.log`). The suite needed two test-economics updates for intentional new gates: strict user co-LP fulfillment waits ~17s so the local 15s short window has continuous two-sided history, and the L4 backstop test must overcapitalize vault4 because coverage is now evaluated at the active post-pump endogenous threshold.
- The production oracle-input clamp is **1bp/s**. The `test-lifecycle` build deliberately uses 10,000bp/s so 15/20/25-second local windows can converge after the pump; do not treat that as production behavior. Production/test separation is compile-time `BUILD_PROFILE` (1 production, 2 test). Verified end-to-end with `buildProfile().view()`: local production binary returned 1 and the lifecycle binary returned 2.
- Production sBPFv3 artifact rebuilt twice with Agave 4.4.2 and byte-identical both times. sha256: `eb7784bd1af2b898a5b3ca982bdcf0f79b3495a9041a5f17362d723badf38c51` (`target/deploy/wrapsynth_vault_manager.so`). `declare_id!`, IDL address, and types address at that time were all `DanLmaHtXQrhYPS9bCqiTxXbyPcPuTfQK3aDGFmGXt7d` (historical; the current id is `2vCLnjBEyb95nDLQLrRpy5Sx2MbyzxZepMoDf5mkefCP`).
- Keeper mirrors must use shared `kickBacking` from `solana/client/marketMath.js`: oracle-disabled static mode values deployed co-LP at fixed 70% face haircut; oracle-active mode uses conservative TWAP. Do not reintroduce unconditional `deployedBackingTwap` in liquidator/kick-defense kick logic.

## Dec 2026 mainnet-readiness fix deployment (H1/M1-M4/L1-L4; historical, superseded by later audit remediation)
- Then-current remediated devnet program id: `2vCLnjBEyb95nDLQLrRpy5Sx2MbyzxZepMoDf5mkefCP`; production sBPFv3 sha256 `c87ebf734e25066bda95092a6f29c322a327b1db727dfbd218f5a9ddd73de7d9` (1,699,672 bytes). ProgramData `4R2sgwbxTE9YahvAk8JxqrhPmzHFHVv5pWJjhjYSanRc`; deployed-byte hash verified equal to local artifact on 2026-12-11. The post-audit pause/recovery/account-closing remediation in this tree is NEWER than that artifact and is not deployed; do not treat c87ebf as the current source hash.
- The prior program id `DanLmaHtXQrhYPS9bCqiTxXbyPcPuTfQK3aDGFmGXt7d` was closed to recover rent and cannot be redeployed; Solana requires a new program id after `program close`.
- Committed generated artifacts: `solana/anchor-program/idl/wrapsynth_vault_manager.json`, `solana/anchor-program/types/wrapsynth_vault_manager.ts`, `solana/frontend/idl.json`, and `frontend/js/solana/sdk.js`. Rebuild browser artifacts with `node scripts/sync-frontend-config.js devnet` after deployment/config changes.
- Fresh-deployment smoke evidence 2026-12-11: `lp-e2e` minted 0.099 wsXMR net to the user, LP fee 0.001 wsXMR, burned 0.05 wsXMR through the live LP server, and verified the 0.003 SOL burn reward. Live local daemons: LP server, dedicated peg keeper key.


## Dec 2026 audit remediation verification (pause/recovery/account-closing pass)
- Local lifecycle suite on the sBPFv3 test-lifecycle binary built and served by Agave 4.4.2: **18/18 passing** in 11m (`/tmp/wrapsynth-lifecycle-v3.log` during the run). Rust host tests **31/31**; LP-server mjs tests **5/5**; `scripts/check-generated-artifacts.sh` passes.
- Current production sBPFv3 artifact after the pause-removal pass: sha256 `f40844640399ade4f504e4963266542ce6cc0132e836f926b94484f7c2e73cee`, 1,721,312 bytes (`target/deploy/wrapsynth_vault_manager.so`); lifecycle suite re-verified 18/18 on the no-pause test-lifecycle binary (11m), host tests 30/30 (the pause-bitmask unit test was removed), LP tests 5/5, artifact check green. The pre-removal artifact was sha256 `006cd903b6cca162eae94e7238ebb2fe9be9c33a0fc868033051607eb383cb40`. This artifact is **not deployed anywhere**; the recorded devnet c87ebf and earlier hashes are historical. This pass does not change account sizes, but it does change instruction surface/runtime semantics, so the existing deployment and soak are not evidence for it; use a fresh deployment or a deliberate upgrade only after review.
- UPDATE (owner decision, same day): the pause/kill-switch system was REMOVED entirely at the owner's direction — no `pauser` role, no `mint_paused`/`pause_flags` state, no `set_pauser`/`set_mint_paused`/`set_pause_flags` instructions, no pause checks on any path, and `killSwitch.js`/`setPauseFlags.js` are deleted. Rationale: no admin freeze power over user funds. Accepted consequence: nothing on-chain can be halted inside the 48h upgrade timelock; incident response is operator shutdown + user notification + holder exit only. This reopens audit blocker 5 as an explicitly accepted risk. `GlobalState` shrank (pauser/mint_paused dropped, LEN 248) — layout-incompatible with all prior deployments, fresh deployment required.
- `solana/anchor-program/scripts/check-generated-artifacts.sh` now puts Agave 4.4.2 first on PATH when available. Do not validate these artifacts with the default 2.2.7 build tools.

## Dec 2026 F1-F4 remediation devnet deployment (historical; superseded by 5UmY redeployment below)
- Historical 6kZK deployment: program id `6kZK5ERhJci55hatQKiD1QEYFBHeBGKXsJDBXy37JHEr`, production sBPFv3 sha256 `1c418584e664b2d520de9e8c7012b2e20940420a81f947d3aff1435c094e3307`, ProgramData `4TwrizqaB2zwPCp2BwQH3D6ju3Ts9GsMqvxWzpGQfXoc`. This deployment was closed during the 5UmY redeployment recorded below.
- Verification before deploy: cargo test 30/30; localnet lifecycle mocha 19/19 including the new F1/F2 abandoned-burn/secret-close regression; lp-server tests 6/6; check-generated-artifacts clean.
- Deployment state: protocol initialized, bootstrap caps 25/5 wsXMR, pool seeded in STATIC bootstrap mode (oracle inactive): collateral reserve ~1.88 SOL, wsXMR reserve ~0.29, depth ~3.77 SOL-value — deliberately below the 5 SOL depth floor (budget-constrained). LP serving vault `Cit9EN7KuDbjQ7u7mc3Md1xDRiwDdWLdKD6okAPv6CnH` (VPS LP `8bs3PZqoaKi4c3Eq6rosgxC3uCQwHxKnqy7w24MdsS6`, 2 SOL backing, mint cap ~0.16 wsXMR at the 12 SOL floor). Peg keeper `9ji83y6krGQNX7hqhNKeWS7QwVmxGKfw19NuKBwdxngg` is LIVE with small inventory and executing swaps.
- **Fresh-pool co-LP gate (learned 2026-12-14)**: user request/fulfill co-LP entries are rejected until the pool is older than the short TWAP window (2h devnet) — `require_colp_spot_twap_band` fails closed for third-party entries on immature history; LP direct opens use the lax gate. On a fresh deployment, seed with direct opens (devnet-seed.js does this now) and only add oracle-credit-carrying user positions after the pool is short-window-mature; full oracle activation still needs the 24h longest window plus the depth floor.
- **Co-LP position PDA nonce (M4)**: `position_nonce = u64::from_le_bytes(request_id[0..8])` for request/fulfill positions — NOT the client-chosen random nonce that only feeds the request-id hash. Direct opens use the LP-chosen nonce. devnet-seed.js and devnet-oracle-bootstrap.js were fixed for this.
- **Capped-beta vault creation requires the authority allowlist**: `setVaultAllowlist(lp, true)` (devnet-lib `ensureVaultAllowlist`) must run before provision-vault.js or createVault fails with `vault_allowlist_entry AccountNotInitialized`.
- Peg bot requires `PEG_BOT_KEYPAIR` (refuses LP-key reuse); on the VPS it is the private-ops-documented peg keypair path, set in lp-server/.env.
- VPS pm2 state from that era is historical. Those services have not yet been migrated to the 5UmY deployment; treat them as stale until explicitly reprovisioned.
- Frontend detail from that era is historical; current `deployment.solana.json` + `sdk.js?v=18` point at 5UmY. lp-e2e/smoke scripts that wrap ~27 SOL cannot run on current funding (~0.6 SOL ops reserve); use faucet.solana.com drip to recapitalize.

## Solana pre-mainnet off-chain hardening (learned 2026-12-14)
- LP deposit confirmation floor is 20 (`DEPOSIT_MIN_CONFIRMATIONS`, mainnet startup gate refuses lower values). Frontend `MONERO_CONFIG.confirmations` must stay in sync.
- Ready mint cancellation has an additional LP-side grace (`READY_CANCEL_GRACE_SECONDS`, default 900) so an in-flight user reveal is not turned into a failed public-calldata reveal exactly at timeout. Browser secret-bearing sends use preflight on rebroadcast and stop rebroadcasting at `deadline - 600s`.
- `LP_SECRET_SEED`/`LP_SECRET_SEED_FILE` drives deterministic mint/burn LP secrets: `reduce_mod_L(HMAC-SHA512(seed, domain || programId || requestPda))`, domains `wsxmr-mint-v1` and `wsxmr-burn-v1`. Mainnet LP startup refuses missing seed. `node lp-server/scripts/rederive-secrets.js` (from `solana/`) audits open requests without printing secrets. JSON secret ledgers remain encrypted caches; `JsonStore.flush()` fsyncs file and directory.
- `solana/client/externalPools.js` validates the cluster `externalPools` schema (`raydium-cpmm`, `pumpswap`). Empty arrays mean pre-launch/no venue yet; unknown venues fail closed. `sync-frontend-config.js` copies the array through the manifest by object spread.
- `npm run test:lp` is the LP unit suite. It uses a file glob (`node --test lp-server/test/*.test.mjs`) because Node 23.7 in this environment does not treat the bare directory form as a test-runner glob.
- The production sBPF hash for the pre-freeze devnet-id binary is recorded in `solana/anchor-program/PRODUCTION_SHA256`. Any future `declare_id!` freeze invalidates it and requires a new frozen tag/hash.
- Public operational docs intentionally omit VPS/FTP host details; those live only in the owner's private ops note. Treat anything in git history as exposed for mainnet host selection.


## Devnet redeployment 2026-12-14 (current)
- Current devnet program id: `5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN`; deployed sBPFv3 sha256 `ebb58bf6e5e3781d6c554539794cf960357ca7932047f4f2c01aae4a58eda444`, verified byte-identical against `solana program dump` on devnet. The prior 6kZK program was closed after withdrawing the 2 SOL free smoke-vault backing; 4.439498275 SOL program rent was reclaimed. The old pool's residual market liquidity was not recoverable before close and must be treated as burned devnet test funds.
- Fresh deployment state: initialized with canonical WSOL, bootstrap caps 25/5 wsXMR, seed vault `6xz8azMbZ42TFuZcP6BcykkS6CW9nqN8zB7nYemGnG4F`; deliberately small liquidity seed due funding: 0.005 wsXMR / 0.0325 SOL pool reserves, oracle inactive and floors intentionally unmet. Use `SEED_REQUIRE_FLOORS=0` for this deliberately small static-mode seed; default sizing/floor assertions apply only when funded for the full oracle-bootstrap configuration.
- Browser manifest/sdk were regenerated with `sync-frontend-config.js devnet`; sdk cache token is v=18.
- Post-redeploy validation: Rust host tests 31/31; LP-server node tests 19/19; `git diff --check` clean. Full lifecycle rehearsal has not yet been rerun on 5UmY.


## Devnet service migration and hosted frontend (2026-12-14)
- VPS pm2 services were migrated to program `5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN` by syncing `solana/client`, `solana/lp-server`, the committed IDL, and `devnet-config.json` into the private live path. The live LP key is now seed/devnet LP `9nmVNZLvcnd4CRsDAAwfVHXTxLriQQQwAUwrrbRPWCPG`, whose vault is `6xz8azMbZ42TFuZcP6BcykkS6CW9nqN8zB7nYemGnG4F`. The pre-migration remote code/key/config backup is under the host's private `backups/pre-5umy-*` directory.
- Live-service smoke evidence: LP startup logs show the correct LP/vault/program; liquidator scans exactly one vault (`6xz8…`); soak monitor reports `oracle=inactive`, one vault, and no open requests; peg keeper executed correcting swaps `4W2ahTbyvdAWsmivvHtbq7gJUzkc8GoaKiDHofyv1eyit7dwJGHAWinK9DQ8rSV9Ungh6sSU7Nt8eRpCd2RmLSRW`, `43yqFFSMFqY82aMjG1wN13jFU9ZfpxHkk7croi4fedJchtwGKpqfzea2RmPumwGA7HbyKYSbCk1VuC2FkCmgburY`, and `wVHa8HAayUGGzgvnVh49GvA473Qzw5b5mtStXR9swiRxp8q7CnLTtsio2D9uYfeGE4Pgn1nkYpBGaG6FjDgaA1r`. The seed LP was topped up 0.15 SOL (`5gADw2TeT4V2BncnXtKjNbM4kDha7Qh5TW6WkwJ66viZtPjKNdNFJtsYt1zkEZG7nT7yLphGcMKc9SUhpBX5Jqot`) and the peg keeper received 0.02 wsXMR (`45wbk9DJhauAhHYwApTom4b46fFqcBQeFZUfs9j9pMZuPZfMkkCsrK7ZvyygC4NhGnFHBRkWSjdqKcUW9ZULhpK5`).
- VPS LP secret ledgers were migrated to encrypted-at-rest `wrapsynth-lp-store-v1`; `LP_STORE_KEY_FILE` and `LP_SECRET_SEED_FILE` are configured locally on the host. Do not print or copy those files into the repo/logs.
- Hosted frontend deployment now uses explicit TLS FTP (`PROTO=ftpes`) because the hosting provider's SFTP port is unavailable. TLS is forced, data protection is enabled, and chain verification remains enabled; hostname checking is disabled only because the provider presents its valid infrastructure wildcard certificate rather than the per-site FTP alias. Passwords must never be placed in the lftp command line/URL; `deploy.sh` uses `LFTP_PASSWORD` + `open --env-password`. After migration the VPS Solana `DEVNET_URL` is the keyless OnFinality public endpoint and server startup logs only the RPC origin, never the full query/path (provider API keys in URLs must be treated as secrets).
- `https://wrapsynth.com/deployment.solana.json` was verified serving program `5UmY…` and vault `6xz8…`; `https://wrapsynth.com/SHA256SUMS` exists with 73 file hashes. The mirror deploy removed legacy stale remote files as intended by `--delete`.

## Independent financial reconciliation (added 2026-12-14)
`solana/lp-server/scripts/reconcile.js` is a read-only independent reconciliation pass over live chain state — it does NOT reuse LP-daemon bookkeeping. Run with `cd solana/lp-server && node scripts/reconcile.js` (add `--json` for machine output, `RECONCILE_OUT=path.jsonl` to append a report row). Exit codes: 0 healthy, 1 hard invariant violation, 2 scan incomplete/inconclusive. Hard checks: sum of per-vault actual debt == global_total_debt (B2), supply >= total debt (B3; float over debt is split into accounted global_bad_debt vs debtless/unexplained), per-vault escrow token balance == collateral_amount with locked ordering (A2), market vault token balances == reserves exactly (A1 — swap fees are INCLUDED in the reserve: collateral_reserve += amount_in in full, so fees_unclaimed is a sub-allocation inside the reserve, not additive on top), fees_unclaimed <= reserve, PendingReturns sums == global pending counters, program collateral pool backs queued withdrawals. First live devnet run reconciled exactly with zero discrepancies. Correctly classifying a reserve+fees mismatch required reading the swap instruction — do not assume fee ledgers are additive without checking the reserve update path.

## User recovery CLI (added 2026-12-15)
`solana/recovery-cli/recover.js` is the standalone backend-independent user recovery client: `inspect <owner|keypair>` scans all mint/burn/co-LP state plus pending returns and wsXMR balance with per-item available recovery actions; `export` writes self-contained recovery JSON (request ids, PDAs, deadlines, on-chain revealed secrets); `withdraw <keypair>` claims pending SOL+collateral returns; `settle <keypair> [--take-collateral] [--burn-secret-file path]` executes every currently due mint/burn exit. Request accounts are permanent protocol nullifiers and cannot be closed, but the export remains the offline pre-reveal secret record. The localnet recovery drill (`solana/anchor-program/scripts/localnet-recovery-drill.js`) exercised the dead-LP `reclaimParkedDeposit` and `sweepUnclaimedExpiredMint` settle paths plus withdrawal end-to-end. Terminal-status enums differ from naive guesses: mint terminal = completed/cancelled (keyCancelled and expiredReady are NON-terminal recovery states); burn terminal is likewise claim-aware — slashed/cancelled can still carry slash or abandoned-burn recovery rights. `solana/economic-stress/` already exists — do not rebuild it from external advice docs.

## wsXMR Token-2022 metadata (added 2026-12-15)
- `initialize` creates exactly the `MetadataPointer` and `TokenMetadata` extensions; both are on Raydium CPMM's Token-2022 extension allow-list. Do not add other mint extensions without re-checking that list.
- Token-2022 metadata initialization must allocate the mint at the MetadataPointer-only length but fund rent for the final length including `TokenMetadata::tlv_size_of()`; the token-metadata CPI reallocates the mint. Drop the zero-copy `GlobalState` RefMut before the metadata CPI or initialize fails with `AccountBorrowFailed`.
- Canonical off-chain metadata is `frontend/wsxmr-metadata.json`, served as `https://wrapsynth.com/wsxmr-metadata.json`; the FTP mirror deploys the repository `frontend/` contents at the web root, not under `/frontend/`.

## Floor decision 2026-12-15 (MIN_THRESHOLD_COLLATERAL 12 → 15 SOL/wsXMR)
- Owner chose the conservative floor using the economic stress evidence: moderate combined shock coverage 0.958 at floor 12 vs 1.164 at 15; 15 is 2.04x the measured 30d-high XMR/SOL ratio 7.348 (rule minimum 11.02). Compile-time constant in constants.rs; all floor-calibrated host tests, lifecycle-test constants (tests/vault_manager.ts MIN_THRESHOLD), devnet scripts (provision-vault, devnet-seed, devnet-micro-seed, devnet-oracle-bootstrap, devnet-smoke, devnet-full-rehearsal), the economic-stress mirror (oracle.ts/config.ts + production configs), frontend risk banner copy, runbook and invariants spec were updated in the same pass.
- CORRECTION to the contamination theory briefly recorded here: the hash instability on 2026-12-15 was NOT cargo-build-sbf cache contamination — the program source was being edited concurrently (token-2022 metadata feature landed in initialize.rs/Cargo.toml mid-verification). Consecutive builds of identical source reproduce byte-identically even interleaved with host cargo test. Process lesson stands in weaker form: before recording any hash or starting a lifecycle run, check `git status` for concurrent edits and verify the source tree is stable. The live devnet 5UmY deployment still runs the floor-12 binary ebb58bf6 — it is now STALE relative to source and is only a plumbing smoke fixture, not evidence. No redeploy until the frozen mainnet-id binary exists.
- Test recalibration note: economic-stress test "static beta distinguishes..." now uses the severe shock (0.75/1.5) because the moderate shock correctly no longer creates undercoverage at floor 15 — that inversion is the decision evidence, not a test bug.

## Validator/build hygiene (learned 2026-12-15, cost three broken suite runs)
- ALWAYS gate lifecycle runs on `buildProfile().view()` against the running validator (2 = test-lifecycle, 1 = production) BEFORE mocha. cargo-build-sbf artifact hashes can differ across builds of identical source when host-side cargo test/build state is interleaved — a production build right after `cargo test` produced a hash that later clean rebuilds did not reproduce. Touch lib.rs AND verify `buildProfile` on the validator AND require two consecutive agreeing builds before recording any hash; the freeze must use a clean checkout regardless.
- The suite requires a fresh ledger: rerunning mocha against a validator that already served a run fails initialize with "already in use". When restarting, verify the old process is actually dead and port 8899 is free before starting the new one (pkill + poll loop, not pkill + fixed sleep).
- "fetch failed" cascades mid-suite mean the validator stopped serving — check `getSlot` progression before believing assertion-less failure batches.
- economic-stress dist/ is tsc build output and gitignored; after editing src/tests mirror files, npm test rebuilds via its own pipeline.

## Mainnet freeze 2026-12-15 (solana-mainnet-freeze-2026-12-15)
- Frozen mainnet program id: `monerozbuBBb9c5dQMQUmtSMBGzPuFPgErGwwVA5vNc` (vanity grind; keypair in ~/mainnet-keypair-grind/ AND target/deploy/ — both gitignored, never commit; offline backup still pending).
- SUPERSEDED frozen production artifact sha256: `46513c5b3d0bded5695e0ff45b736f1cb3120e01aa4734b6b59ebcece7a5b5cc` (pre-Fourfold-remediation; contained the close-path secret-reuse critical). POST-REMEDIATION candidate artifact sha256: `601d85b63ac908907909aa5b839d129422dc720e3bfc26a11a61f24abce271b9` — reproduced byte-exact across two independent anchor builds on 2026-12-16, verified 19/19 lifecycle + 31/31 host tests. NOT yet frozen: requires the re-freeze tag, targeted re-review of the delta, and devnet redeployment before it becomes the soak baseline.
- declare_id!/Anchor.toml/IDL/types all carry the vanity id. The LIVE devnet program is still the old 5UmY deployment (floor-12, pre-metadata) — an obsolete plumbing fixture. The gate-0 soak must deploy the frozen bytes to devnet under the vanity id; only then does devnet evidence count. Frontend/solana deployment configs still point at 5UmY deliberately — do NOT sync them to the vanity id until the frozen-bytes devnet deployment exists.
- Lifecycle evidence: 19/19 on the pre-freeze binary (identical logic; only declare_id/Anchor.toml changed at freeze). Any program-source change from here invalidates the freeze — re-tag and re-record.

## Frozen-bytes devnet deployment 2026-12-15 (gate-0 soak target)
- Frozen binary DEPLOYED to devnet under the mainnet vanity id `monerozbuBBb9c5dQMQUmtSMBGzPuFPgErGwwVA5vNc`, tx 56uRKruMA7mjQqn114oSvbqJ2YqZYxHM32E8KHbG15zfLGkMsoQTLxWCpkRKn8CpmBcrhdXyRreumKvuSyNFZWBu. On-chain dump verified BYTE-EXACT vs PRODUCTION_SHA256 (46513c5b…). Program initialized via devnet-setup.js (WRAPSYNTH_PROGRAM_ID env override); devnet/devnet-config.json now points at the vanity deployment. Upgrade authority is currently ~/.config/solana/id.json (devnet-only acceptable; mainnet must transfer to Squads same-day).
- The old 5UmY devnet program was CLOSED (4.44 SOL rent reclaimed to fund the deploy). Its frontend/services are now dead: VPS pm2 services (solana-lp-devnet, peg-solana-devnet, solana-liquidator-devnet, devnet-soak-monitor) error against a closed program and MUST be migrated to the vanity id; frontend deployment configs still reference 5UmY and need sync-frontend-config.js after seeding. Retired 5UmY config backed up at /tmp/devnet-config.5UmY-retired.json.
- NOT YET DONE (next session, in order): (1) devnet-seed.js against the vanity program — needs ~8 SOL, deployer has ~2.4, hit faucet.solana.com first; (2) provision LP vault + sync frontend configs + redeploy site; (3) migrate VPS pm2 services to the vanity id; (4) write + run the gate-0 adversarial drill harness (still missing: 50-burn slot spam, early confirm_monero_lock per burn, wrong-store-key LP restart, static-mode kick→redeem_par, late mint reveal, zero-inventory keeper external auction sourcing — devnet-full-rehearsal.js covers only mint-timeout abandonment + kick/auction/settle); (5) only THEN does the one-week soak clock legitimately start.

## Seed state as of 2026-12-15 late (PARTIAL — resume here)
- devnet-seed.js partially executed against the vanity program: the seed LP vault WAS created and deposit_collateral of 7.6 SOL CONFIRMED (tx 5sS8FBwa5VU3QMwsZoUsb9aqjnWYfeQHrMWYL8SAYZ39pZtPEnkRP9WXvUDzhHRGHgwTMQuhNBFAkasd3nSw3Lpc). The mint step FAILED with InsufficientCollateral: default SEED_DEPOSIT_LAMPORTS=7600000000 does not cover the floor-15 backing requirement for default 0.55 wsXMR (needs 8.25 SOL). The script defaults were never fully recalibrated for floor 15 — before resuming, either raise SEED_DEPOSIT_LAMPORTS to ~9 SOL or reduce SEED_MINT_WSXMR_RAW so mint*15e9 <= deposit, keeping USER_TRANSFER_WS/DIST sizing coherent (0.42 wsXMR transfer needs mint >= transfer + direct leg).
- Deployer balance after partial seed: ~4.78 SOL. Full default seed needs roughly 4-5 SOL MORE than available — hit faucet.solana.com again (7FvX1WSggPmLNVsoQSWkYabEFHGSzetYJGfbz4vwyowU) before resuming, or seed smaller.
- Rerun with WRAPSYNTH_PROGRAM_ID=monerozbuBBb9c5dQMQUmtSMBGzPuFPgErGwwVA5vNc DEVNET_URL=https://api.devnet.solana.com; the script is not verified idempotent — check whether it reuses the existing vault/deposit or double-creates before running.

## Frozen deployment seeded + services migrated 2026-12-16
- Seed COMPLETE on the vanity program: full key-reveal mint handshake, 0.55 wsXMR minted, 10-position pool at 5.4 SOL depth (seed evidence devnet/devnet-seed-evidence.json — gitignored, local). Seed sizing fixed for floor 15 (deposit default 10 SOL; the bond is 110% of 15x par). rescue-backing.js recycles surplus vault backing to the admin funder. Oracle external credit intentionally absent (static bootstrap mode); oracle-bootstrap user positions can only be added after the short TWAP window matures.
- Frontend synced (cache tokens sdk.js?v=19) and deployed live; reconcile.js against the vanity program: HEALTHY zero violations.
- VPS migration DONE: lp-server/client/scripts/IDL/devnet-config rsynced (state/secrets/env preserved), all four pm2 services restarted. Verified: LP server Monero stack up, peg keeper LIVE on the new pool B8E6Qeo6…, and the VPS LP keypair IS oracle-lp-1.json (the seed vault LP) so no new vault provisioning was needed. KNOWN ISSUE: heavy persistent 429 throttling on the OnFinality public RPC (60-90 retries/min) — scan loops are active but degraded; consider a keyed RPC before judging soak evidence quality.
- Drill harness exists: scripts/devnet-adversarial-drills.js. VALIDATED LIVE: drill early-confirm PASS on the frozen binary (premature confirmMoneroLock rejected, normal burn flow unaffected — evidence devnet/devnet-drill-evidence.json). burn-spam implemented but not yet run (leaves 50 open requests by design — run when the LP daemon backlog behavior is what you want to observe). late-reveal is covered by devnet-full-rehearsal.js mint-timeout phase. Operational drills 4-6 documented inline in the harness file; drill 6 (zero-inventory keeper external sourcing) is BLOCKED on the nonexistent Raydium venue.
- Deployer funding state: admin ~0.3 SOL, seed vault thinly margined (8.37 idle + 0.13 deployed vs 8.25 floor-15 debt backing). Top up the seed vault before stressing it; faucet address 7FvX1WSggPmLNVsoQSWkYabEFHGSzetYJGfbz4vwyowU.

## Fourfold audit remediation (2026-12-16, atomic-settlement-integrity pass)

### On-chain: request accounts are permanent nullifiers
- `close_mint_request`/`close_burn_request` are REMOVED (Critical 1: closed PDAs could be reinitialized with identical seeds, reusing deterministic LP secrets — validated mint-theft chain). Request accounts can never be closed; rent stays locked forever. The requester pays ~0.002 SOL/request, so there is no LP-griefing vector. `SECRET_CLOSE_GRACE_SECONDS` is gone from constants. Regression tests assert the instructions do not exist in the program interface.
- Freeze impact: this change INVALIDATES the `solana-mainnet-freeze-2026-12-15` freeze. Re-freeze, re-review of the delta, and soak restart are required after verification. The deployed devnet vanity binary still HAS the close paths until redeployment.

### LP daemon (Critical 2)
- Mint/burn pipeline stores are keyed by full request PDA (`pda.toBase58()`), not `hex(requestId)` — cross-user request-id collisions can no longer reuse secrets. Legacy hex-keyed ledger entries migrate on load (server.js/JsonStore). Collision alerts and terminal-resurrection refusal added. All lp-server tests pass.
- Startup gate (Medium 5): mainnet LP refuses remote/non-loopback Monero daemon endpoints unless `MONERO_ACCEPT_REMOTE_DAEMON=1` explicitly accepts the trust assumption — deposit verification checks output ownership/amount but not canonical chain inclusion.

### Frontend (H2, M6/M7/M8 + dust/cursor plausibles)
- Burn secret is persisted to localStorage BEFORE `request_burn` broadcast (inside tryRequest, covering the nonce-retry path) — a confirmation-timeout-but-included transaction can no longer strand a live burn without recovery material.
- Scanner: `scanBlocksForPayment` exposes `incomplete` (silent block/tx fetch failures) plus separate spendable/locked candidate lists. The burn verifier never advances its persistent cursor over incomplete ranges, evaluates ALL matches (unlocked dust cannot suppress the time-lock warning; locked dust cannot hide a valid payment), prefers amount-sufficient spendable candidates.
- Time-lock protection is persistent: `timeLockedPayment` survives browser restore, both detection branches persist it, and the manual-confirm button is unconditionally disabled while the flag stands.
- Manual confirmation is target-unambiguous: with multiple concurrent proposed burns it confirms only when exactly one carries payment evidence, otherwise refuses with explicit request ids. Confirmation logs include request id, shared address, txid, verification state.
- H1 policy: burn receipt confirmation is already manual-only (no auto-confirm path exists); remote-node quorum evidence is display-only and labeled as non-consensus — this matches the audit's recommended remediation.
- Recovery export never silently selects: multiple tracked mints/burns export together as a version-2 multi-request bundle.
- Cache tokens bumped: shared modules v=3.98, solanaApp v=4.1, sdk v=20. `solana/frontend/dist/bundle.js` rebuilt without close instructions.

### Remediated binary deployed to devnet (2026-12-16)
- Upgrade-in-place at the vanity id `monerozbuBBb9c5dQMQUmtSMBGzPuFPgErGwwVA5vNc`, tx `4uEqxtG9NZKe3TRwjF8P54aArhzDsfVz92322ii4m5L6HL48vg9bw1r21kYCWjQG8dSqWY2fPBRKwfGpFSkehtmx`. On-chain dump verified byte-exact vs the post-remediation artifact `601d85b63ac908907909aa5b839d129422dc720e3bfc26a11a61f24abce271b9`. All state preserved: vaults, pool, oracle history windows (upgrade, NOT redeploy — closing would have permanently bricked the vanity id on devnet and reset the 24h oracle maturation clock).
- Buffer rent is fully reclaimed after upgrade: net cost was fees only.
- VPS lp-server hardened code deployed; ledger migration ran live (legacy hex-keyed entries rekeyed to PDAs at startup). Reconciler HEALTHY zero-violations post-upgrade. Zero 429s post-restart — the api.devnet.solana.com primary is holding.
- **Soak baseline reset 2026-12-16 ~15:20 UTC**: pre-upgrade fixture entries annotated via `lp-server/scripts/annotate-fixtures.js` (writes `fixtureAcknowledged` tombstones for script-driven terminal requests; idempotent — safe to rerun after any future fixture ops). Any reconciliation CRITICAL after this point is genuine soak evidence.
- Variant sweep results: `fourfold/audits/atomic-settlement-integrity/variant-sweeps/` — Construct A extinct program-wide (zero close constraints anywhere), Construct B last survivor was cranks.js (fixed e0d85a2), H1/H2 no surviving instances. Caveat: these are author self-sweeps — the independent Fourfold `/audit-variant-sweep` agentic runs are still the audit-recommended confirmation.

### Accepted-as-design (documented, not fixed)
- Multi-daemon failover-not-cross-verification (Low plausible): mitigated by the mainnet loopback-daemon startup gate; true cross-verification of multiple independent daemons is defense-in-depth beyond this remediation scope.

### Verification status (all green on the remediated binary, 2026-12-16)
- cargo host tests: 31/31 pass (including cascade close-path regression updates)
- lp-server tests: 10/10 files pass (burn-committed-payout, deterministic-secrets, secret-persistence, secret-recovery, store-encryption, safety-gates et al.)
- lifecycle suite: 19/19 pass (12m runtime) on the test-lifecycle build of the remediated binary — including the new permanence regression tests asserting close_mint_request/close_burn_request do not exist in the program interface
- production artifact restored post-test (mandatory step) and reproducibility-verified byte-exact: 601d85b63ac908907909aa5b839d129422dc720e3bfc26a11a61f24abce271b9

## Adversarial drill state (2026-12-18)
- Drill funding: admin `7FvX1WSggPmLNVsoQSWkYabEFHGSzetYJGfbz4vwyowU` received ~10 devnet SOL from user faucet. `solana/anchor-program/scripts/devnet-drill-inventory.js [amt]` deposits WSOL collateral + self-mints wsXMR inventory to seed LP (oracle-lp-1). Cost: ~150 lamports backing per raw wsXMR unit (15 SOL/wsXMR floor) plus 10%+ margin — exact-deficit deposits FAIL because debt-index accrual + bond+backing both draw at threshold (mint_flow.rs:162).
- Legacy burn-spam FIRED 50/50 at ~20:45 UTC against the pre-exit-fix binary. Those burns use invalid payout keys, which the remediated program now rejects at request time. Burn requests never clear by "natural expiry": expired accounts are permanent until an exit transaction runs. After each 24h burn deadline, clear this legacy backlog with `node scripts/devnet-adversarial-drills.js clear-backlog` (requester-side abort); after the additional 24h requester choice window, `check-backlog` proves third-party abort cleanup.
- While legacy spam is in flight the seed vault hits MaxBurnRequestsReached (cap 50) — early-confirm and any new burns on that vault are BLOCKED until the aborts land. Do not treat this as a drill failure; it is the intended saturation. New burn-spam runs must use an unserved vault (`DRILL_VAULT_KEY=dist-lp-1.json`, after inventory seeding) because valid keys on the served vault are proposed by the daemon instead of remaining unproposed.
- early-confirm needs inventory: drill user funded with 0.02 wsXMR borrowed from smoke-user.json (restore after spam refunds land). DRILL_BURN_RAW default 0.015.
- late-reveal is covered by devnet-full-rehearsal.js mint-timeout abandonment phase — do not run it from the adversarial harness.
- Raydium CPMM + AmmV4 program IDs exist on devnet only as NON-EXECUTABLE placeholder accounts — confirmed 2026-12-18. Zero-inventory auction rehearsal remains blocked; needs either a self-deployed CPMM build or an alternative venue decision.

## Stagenet infrastructure on VPS (2026-12-18)
- VPS root@76.13.98.87: monero CLI v0.18.5.5 at /root/monero-x86_64-linux-gnu-v0.18.5.5/ (sha256 verified against getmonero.org hashes.txt).
- monerod --stagenet running: data /root/stagenet-data (pruned), RPC 127.0.0.1:38081, log /root/stagenet-monerod.log. Started from genesis ~20:44 UTC; sync takes hours.
- User-side stagenet wallet-rpc on 127.0.0.1:38083 (wallet-dir /root/stagenet-wallets, log /root/stagenet-wallet-rpc.log), `rehearsal` wallet created (empty password — stagenet only).
- All pre-existing VPS monero wallet-rpc instances point at MAINNET cakewallet daemon — including the devnet Solana LP deposit scanner on 18087. Stagenet rehearsal must wire the rehearsal LP to 38081/38083 instead.
- Stagenet XMR must be mined (low difficulty) or fauceted after sync — no funds exist yet.

## VPS devnet LP Monero network configuration (learned 2026-12-19)
- The canonical VPS devnet LP is intentionally **Solana devnet + mainnet XMR**. The stagenet migration experiment was reverted; do not point the canonical service at stagenet ports/wallets. Stagenet remains useful only for separate rehearsal drills.
- Monero standard-address prefixes are decimal values: mainnet 18 (0x12), stagenet 24 (0x18), testnet 53 (0x35). Stagenet 36 (0x24) is the SUBADDRESS prefix; using it makes `7…` subaddresses that faucets/wallets reject as primary funding addresses.
- Public stagenet daemon `stagenet.xmr-tw.org:38081` is synchronized; `stagenet.community.rino.io:38081` was far behind. Local VPS stagenet monerod port 38082 is its ZMQ port — do not bind wallet-rpc there.
- monero-wallet-rpc against a remote public daemon can take 60-120s after “Binding on…” before the JSON-RPC server actually answers. The LP auto-start wait must be minutes, not 30s. Wallet regeneration should use a small `MONERO_WALLET_RESTORE_BLOCKS` for a brand-new stagenet float wallet.

## Post-exit-recovery verification pass (2026-12-20)
- The devnet vanity deployment is ALREADY the current binary: `verifyDeployment` in `devnet-adversarial-drills.js` sha256-checks the on-chain ProgramData ELF against `PRODUCTION_SHA256` and the Dec 19 drills passed it — devnet runs `a0e8dd0e…` (the 9fb2182 exit-recovery build). Earlier notes implying a stale devnet deployment were wrong; only AGENTS.md lagged.
- Current-source verification, all green: Rust host tests 32/32 (incl. new ed25519_verify tests); localnet lifecycle suite **23/23 passing** (24m, `/tmp/vault-manager-lifecycle-current.log`, test-lifecycle build, buildProfile=2 verified on the validator before mocha); production artifact restored byte-exact (`a0e8dd0e…`) after the suite.
- `frontend/SHA256SUMS` regenerated after the 9fb2182 solanaApp.js drift (manifest-lint green). This was the Frontend-integrity readiness FAIL.
- Wrong-store-key restart drill re-run at HEAD: PASS, all four cases (evidence now commit-pinned to current HEAD).
- Burn backlog fully cleared: legacy 50-burn spam cleared 50/50 on 2026-12-19 (requester-side); the Dec 19 21-burn spam run was cleared 21/21 on 2026-12-20 via `check-backlog` third-party `abort_burn` (non-requester admin wallet) — `thirdPartyCleanup: true`. `early-confirm` re-run AFTER clearance: PASS (premature confirm rejected, normal burn completed). The Post-backlog-burn recovery sequence is proven on the current binary.
- Checker caveat: `drillStatus` pins drill evidence to the git commit that produced it, so the burn-spam run (fired at fd5882b, binary identical `a0e8dd0e…`) reads STALE by design and Post-backlog-burn reads PENDING. A burn-spam re-run at the final freeze commit is required for a PASS — it carries a 24h+ deadline window before third-party cleanup, so schedule it at freeze time, overlapping the soak week. Do not weaken the checker or edit recorded evidence to avoid this.

## Partial-liquidation auction semantics (2026-12-21)
- `bid` now takes `wsxmr_amount: u64` and may be called repeatedly while ACTIVE. Each tranche clears that slice of auctionable debt (`actual_debt - abandoned_burn_debt`) for `X(t)%` of `offered_collateral * tranche / total_debt` (total includes abandoned). `auction.offered_collateral` shrinks by the tranche's GROSS share per bid; the (1-X) discount stays in vault collateral as equity. Kicker chip pays per tranche; the bond refunds only on the tranche that zeroes circulating debt (`kick_active`/`auction.active` clear then). `resolve_kick`/`reauction`/`backstop` unchanged for the ENDED-with-debt path.
- Client updates shipped with it: `lp-server/scripts/liquidator.js` bids `min(bidDebt, wsXMR inventory)` in inventory mode (SOURCE mode still attempts full debt); `tests/vault_manager.ts` and `scripts/devnet-full-rehearsal.js` pass explicit amounts. `frontend/idl.json` regenerated (bid arg changed — IDL parity required).
- economic-stress model (`solana/economic-stress/src/models/protocol.ts`) still simulates whole-debt bids — update it before trusting auction-liveness numbers again.

## Burn-exit liveness fixes (2026-12-20, post-delta adversarial review)
Adversarial review of the Dec 19 burn-termination delta found two issues, both fixed in the uncommitted-then-committed patch on fix/solana-exits:
- **Stuck-kick liveness (Finding 1)**: a Proposed burn with inactive user AND LP permanently blocked open_auction/resolve_kick/backstop (all require active_burn_count == 0), bricking vault liquidation. Fix: `abandon_proposed_burn` is now permissionless after `deadline + BURN_CHOICE_WINDOW`; its signer account is renamed `lp` → `caller` in the IDL. The user-secret reveal requirement in resolve_declined_proposal still protects an LP that paid XMR, so caller identity carries no economic consequence.
- **Nonce-mismatch lock-release skip (Finding 2)**: abort/resolve_declined/abandon skipped lock release when vault_liquidation_nonce mismatched. Deeper analysis during regression testing showed the mismatch is unreachable for live burns: the nonce bumps only at open_auction/absorb, both of which require active_burn_count == 0. The skip was therefore dead code, but the release is now unconditional as defense-in-depth.
- Regression tests: permissionless third-party abandon unblocks a stuck kick and lets the auction open; abort of a pre-kick burn during grace fully releases locks. Suite: **25/25 passing** on the test-lifecycle build.
- Pre-existing test flake fixed: the abandoned-burn wind-down acceptance test waited deadline+ABANDONED_WINDOW+1 but the on-chain gate adds SECRET_RACE_GRACE (test-lifecycle 2s) — passes only by slack. Wait is now +5.
- New production binary sha256: `ad42565d3a437461667af909a60ccfefadec1936caf6eb76373d2e6d3898a991` (reproducible across rebuilds, Agave 4.4.2 cargo-build-sbf --arch v3), recorded in PRODUCTION_SHA256. This INVALIDATES the devnet deployment baseline and all binary-pinned drill evidence — redeployment + drill reruns are required before any freeze.
- Host tests 34/34, LP-server tests 32/32, manifest lint + frontend security tests green. Browser bundle rebuilt, sdk cache tokens bumped to v=23, frontend idl.json synced.

## Devnet upgrade 2026-12-22 (burn-exit fixes live)
- Upgraded in place at vanity id `monerozbuBBb9c5dQMQUmtSMBGzPuFPgErGwwVA5vNc`; on-chain ELF sha256 verified byte-exact `ad42565d3a437461667af909a60ccfefadec1936caf6eb76373d2e6d3898a991` (matches PRODUCTION_SHA256). No layout changes vs the Dec-19 binary, so vault/market/oracle state survived intact.
- Deploy cost: buffer rent for the 1.78MB binary is exactly 4.6 SOL, reclaimed at finalization; net cost was ~0.02 SOL fees. Deployer `7FvX1WSggPmLNVsoQSWkYabEFHGSzetYJGfbz4vwyowU` (= `~/.config/solana/id.json`, also upgrade authority) left with ~5.8 SOL after all scraped keys were refunded.
- Old program deployments (8avpPRoy/5UmY/DanLmaHt) verified already closed; no stranded buffers anywhere.
- VPS access: `ssh -i ~/.ssh/hetzner_deploy root@76.13.98.87` (Hostinger srv1290621). pm2 services were all dead as of 2026-12-22 (owner killed them); the canonical devnet LP vault is currently UNSERVED — restart `solana-lp-devnet` etc. before any public-facing soak resume.
- Drill cycle in progress at commit `4c1fd0b`: burn-spam fired 19/19 at minimum 1000000 raw (evidence PENDING; burn deadline 2026-12-22T01:15Z, third-party cleanup available 2026-12-23T01:15Z). Wrong-key restart drill PASSED pinned to 4c1fd0b. REMAINING for freeze: clear-backlog -> check-backlog -> early-confirm (must start after spam clearance per the post-backlog gate) -> tag freeze -> commit evidence.
- Drill inventory note: abort cleanup re-mints wsXMR to the drill USER, but burn-spam measures inventory in the drill LP (dist-lp-1). Before re-firing, transfer the user's wsXMR balance back to dist-lp-1 or the drill errors `inventory count 0`.
- Do not commit program source changes until the freeze tag lands: drill evidence pins HEAD commit + binary hash + deployment slot.
