# Hardened Solana devnet soak operations

This runbook tracks the week-long devnet operational test for the Tier-0-hardened
`wrapsynth_vault_manager` deployment.

## Deployment under test

### December 18 read-only economics

Run `npm --prefix solana run --silent economic:health` from the repository
root. Set `HEALTH_INTERVAL_SECONDS=900` to stream JSONL. No wallet required.
Use `HEALTH_PEG_OWNER` and `HEALTH_BID_OWNER` for distinct public wallet
addresses, not keypair paths. Inventory counts wrapped SOL only; missing
accounts or configuration never imply funded keepers. `DEVNET_URL` must
support filtered account scans. A successful read is not a healthy verdict:
inspect `alerts` and `risk.reasons`. Amounts are raw lamports, 1e-8 wsXMR
units or raw shares. `plan` is a cap-sized estimate at the sampled reference,
not observed balances. `parBuffer` compares kick-eligible backing to par,
not spendable collateral or authorized mint capacity.

At confirmed slot 534512839 on 2026-12-18, 10 vaults had 0.835 wsXMR total
debt and no pending mints, pending burn debt or bad debt. Pool depth was
5.3846 SOL against a 5 SOL floor. Locally accruing the stored pool to bank
time gave 6.5 SOL/wsXMR in all three windows, but governance was disabled
with no enable scheduled and external credit was zero. The stored pool last
updated 2026-12-16 16:15:32 UTC. Flat projected windows are not evidence
of keeper activity. Spot exceeded the sampled independent reference by 283 bps.

At unchanged reserves, a single user position of ~0.04602223 wsXMR matched
by ~0.299144495 SOL would cover the credit shortfall including dilution.
This is a mathematical minimum, not a transaction recommendation. Recheck
vault share room, idle funds, post-deposit health and the market band first.
Governance enablement is separate and timelocked. No active-oracle soak
credit is established by this snapshot. Earlier deployment notes below are historical.

### Soak clock status (WSOL deployment)

- **VPS LP vault `GSHi5i81UgBRVUhtwEgDRHZme2GhSbisNjJie8wHVfzT` provisioned 2026-12-09** with 3 SOL backing, 12 SOL/wsXMR threshold, mint 100bps / burn-reward 50bps (`lp-server/scripts/provision-vault.js` — idempotent, reusable for mainnet). The live daemon can now serve mint/burn requests.
- **Oracle accumulation started 2026-12-09 ~01:45 UTC** — `devnet-seed.js` completed: pool seeded to 2.69 SOL collateral + 0.414 wsXMR at ~6.5 SOL/wsXMR across 10 vaults (1 backing/seed vault `DfhKdUvM7jcW6wpBtqkEXqX28tLRDsLDqGUzNbxJdj3n` carrying the 0.55 wsXMR mint debt + 9 debt-free distribution vaults). Floors at completion: depth 5.38 SOL (>5.0), shares 334M (>80M), external credit 47.6% (>5%). Evidence: `solana/anchor-program/devnet/devnet-seed-evidence.json`.
- TWAP windows are [2h, 6h, 24h]; earliest oracle activation ~2026-12-10 01:45 UTC **if depth stays above the floor the whole time**. The soak week counts from sustained `oracle=active`.
- **Keeper armed 2026-12-09 12:34 UTC** after depth was topped up to ~6.55 SOL (`devnet-depth-topup.js`, vaults dist-lp-10/11) — sqrt(price) scaling means even full correction to market ~5.75 leaves depth ~6.1, safely above the floor. The keeper is correcting the seed overpricing (spot 6.5 → target ~5.73) with live Kraken reference pricing. Its wsXMR inventory (~0.03) is thin — it can only partially correct before running dry; top up inventory in later funding rounds if drift persists. The same sqrt(price) depth caution applies to any future reseed: always add depth buffer before arming inventory.
- The concentration cap (one vault ≤ 90% of activation-floor shares — COLP_VAULT_SHARE_CAP_BPS in constants.rs — ≈ 0.088 wsXMR leg at ratio 6.5) means depth floor liquidity MUST be distributed across ~10 vaults by design — plan collateral accordingly for any reseed.

**Superseded WSOL deployment (2026-12-09 — historical evidence only):** later security remediation changed account layouts and redeployed devnet first to the now-closed `DanLmaHtXQrhYPS9bCqiTxXbyPcPuTfQK3aDGFmGXt7d` and then to `2vCLnjBEyb95nDLQLrRpy5Sx2MbyzxZepMoDf5mkefCP`. The December mainnet-readiness remediation in this tree is newer than that deployment and is not live anywhere, so this soak covers neither the current source nor a future frozen binary. A fresh deployment and freeze+soak are required before mainnet.

**Old WSOL deployment details:**

- Historical program: `DtHeijz8eBf3WfqmRHSTaZ9cMwqwfrzWJpycERnWRHHE` (program data `6MKjxLT7jkMc1Bwe2gdvWiVr5e7qqUYpfUCSWjXEot3r`) — superseded
- Deployed binary SHA256: `0414c2143522968a8b7d60c7af886773da2e913b63f8bc2e0238a7c790ebe9c1` (sBPFv3, ~1,270,208 bytes, built and deployed with Agave/Solana CLI 4.4.2 — the 2.2.7 toolchain cannot produce valid v3 artifacts; see AGENTS.md)
- `MIN_THRESHOLD_COLLATERAL` raised to 12 SOL/wsXMR (1.5× the 30d-high XMR/SOL ratio of ~7.37, plus margin)
- Global state: `3Cm3n8cYTxs8XjMkg5zrDR2UqsmZThXYvPiy9gNzKw7m`
- wsXMR mint: `6DQxpGN3wSt3yDTxWr4xUVoEFZmU77BgsihdhLLdhnPg`
- Collateral mint: `So11111111111111111111111111111111111111112` (canonical WSOL, 9 decimals — no freeze/mint authority)
- Market pool: `JHPqwDCo1HuHSUa9dQ8M1pwpQiye4gW8MdnmYcRtwZG`
- Bootstrap caps: global 25 wsXMR / per-vault 5 wsXMR
- Initialize txs: `3V3NJHaUyYsXqnc67DbhDAWLVEVGJRYkNYZGDhc8LDZoEEJJjNGPCJNhRKhfEsG5ALb8LNXe3sjt4sZvEzwUfttk` (initialize), `5nSNcLhMPQuTtreWu7tYq3vveVbQanoRtofA7GLNxo3fQFP4UFUG7EkJtfbU9m1h942NV3deNAoVvAa9ifbp426R` (market), `2YDQkcXMvLPQ4cFpuGDa5qFcHTiQ25nbx71JVKmcq3KA4fho9FrinmCJXK9M12PAKZWKUUHzGCwiXWew4F1YJXvz` (caps)

**Retired deployment (historical reference only):** program `38jbcSgBENeQ9xV2oqVVPYue6wdgpTBprAhJ3oUjpczZ` (6-decimal test-mint collateral, pre-auction-fix binary sha `3a6ed4ca…`) — CLOSED 2026-12-09, rent reclaimed; it can never be invoked again. Old vault/pool state is inaccessible. Do not use any of its addresses.

**Devnet SOL funding note:** the devnet RPC faucet is shut down chain-wide (`requestAirdrop` returns 410 "faucet is closed"); the web faucet (faucet.solana.com, ~5 SOL/day/IP) is the only source. With WSOL collateral every wsXMR minted needs ≥15 SOL of vault backing at the floor, so seeding is capital-hungry — budget drip-by-drip. `scripts/devnet-seed.js` is the minimal first-seed path for a fresh deployment (mint + direct seed + user position); run it before `devnet-oracle-bootstrap.js`.

## VPS services

VPS host, login, and provider details are intentionally omitted from the public repo; use the private ops note. Historical host identifiers remain in git history and must be treated as exposed.

Solana devnet pm2 services:

```bash
pm2 list | grep -E 'solana-lp-devnet|peg-solana-devnet|solana-liquidator-devnet|devnet-soak-monitor|solana-devnet-rehearsal-tier0'
```

- `solana-lp-devnet` — live LP request processor and cranks for the canonical vault.
- `peg-solana-devnet` — live endogenous-market peg/arbitrage keeper.
- `solana-liquidator-devnet` — permissionless liquidation watcher, looping every 60s.
- `devnet-soak-monitor` — read-only chain monitor, one JSONL row every 15 minutes.
- `solana-devnet-rehearsal-tier0` — long-running production-timing rehearsal against the hardened binary.

Do not restart or stop the unrelated Base/BNB pm2 services.

## Monitor output and daily checks

The monitor writes `$OPS_HOME/solana-lp-live/devnet-soak.jsonl` on the VPS (`OPS_HOME` is defined in the private ops note). Useful commands:

```bash
tail -5 $OPS_HOME/solana-lp-live/devnet-soak.jsonl
pm2 logs devnet-soak-monitor --lines 30 --nostream
pm2 logs solana-liquidator-devnet --lines 40 --nostream
pm2 logs solana-lp-devnet --lines 80 --nostream
pm2 logs peg-solana-devnet --lines 40 --nostream
cat $OPS_HOME/solana-rehearsal/devnet/rehearsal-state-tier0.json
```

Each monitor row includes:

- endogenous oracle active/inactive, spot, short/medium/long TWAPs, harmonic liquidity;
- spot/short-TWAP deviation in bps (the co-LP fulfillment guard is 200 bps);
- pool reserves, shares, external co-LP credit, pending mint debt;
- vault count, kick/freeze count, aggregate pending debt;
- mint/burn/co-LP request counts and open/expired requests;
- alert strings and scan errors.

Daily pass criteria:

1. All five soak services above are `online` (the peg keeper may be intentionally stopped only during the rehearsal pump/hold phase).
2. `oracle=active` in the monitor except during deliberate market manipulation or liquidity-bootstrap edge cases.
3. No unexplained `vault_kick_or_freeze_active` alert.
4. Open requests either make progress or are inside their documented timeout windows.
5. The liquidator scans all vaults without persistent RPC/account-scan failures.
6. The rehearsal state advances through its long-running phases.
7. Burn payout reconciliation reports zero duplicate and zero missing XMR payouts.
8. No `set_mint_ready` occurs for a locked/time-locked/double-spend-seen Monero deposit.
9. Every injected kick drill is either auto-cured inside grace or explicitly documented as a controlled failure injection.

Expected transient alerts:

- `spot_short_twap_deviation_over_colp_guard` can occur during fast real XMR price movement and during the deliberate rehearsal pump. It means third-party co-LP fulfillment is correctly gated until spot/TWAP convergence or an explicit market-aligning swap.
- `expired_open_mint_requests` can appear briefly before the LP crank cancels/sweeps them. Persistent repetition of the same request needs investigation.
- `rpc_or_scan_errors` can occur during public devnet GPA rate limiting. It should not persist for multiple consecutive monitor rows.

## Control-plane smoke test

Run locally from the repo, not inside the live VPS LP vault:

```bash
cd solana/anchor-program
export DEVNET_URL=$(python3 - <<'PY'
import json
print(json.load(open('devnet/devnet-config.json'))['rpc'])
PY
)
node scripts/devnet-smoke.js
```

The smoke test uses a dedicated unserved control LP (`devnet/smoke-control-lp.json`) so the live VPS daemon cannot race the manual mint/burn handshakes. It covers:

- collateral deposit and wrong-signer rejection;
- full mint handshake and exact mint-fee split;
- direct co-LP open/unwind;
- third-party co-LP request, exact mismatch rejection, fulfillment, asset-leg swaps, exact fee distribution, unwind, and cancellation;
- burn settlement, exact burn reward, and pending-return withdrawal;
- cleanup repayment through the canonical wsXMR mint so repeated runs stay within bootstrap debt caps.

When the endogenous oracle is active and real market movement puts spot outside the 2% short-TWAP guard, the smoke test atomically includes a normal market-aligning swap in the same transaction as fulfillment. This is not a bypass: the program still enforces exact proportional collateral and the production spot/TWAP guard against post-swap reserves.

Do not run the smoke test during the rehearsal pump/hold phase; the alignment swap is small, but the rehearsal intentionally requires a manipulated market to persist.

## Production-timing liquidation rehearsal

`solana-devnet-rehearsal-tier0` runs `scripts/devnet-full-rehearsal.js --loop` with `REHEARSAL_RUN_ID=tier0`. Its evidence/state files are:

- `$OPS_HOME/solana-rehearsal/devnet/rehearsal-state-tier0.json`
- `$OPS_HOME/solana-rehearsal/devnet/devnet-rehearsal-evidence-tier0.json`

Expected phases:

1. `setup` / `mint` — creates a fresh rehearsal LP/user/vault, mints 1 wsXMR, and initiates an abandoned mint.
2. `timeout_wait` — waits for the configured 1800-second mint timeout and permissionlessly cancels the abandoned mint.
3. `pump` — pauses `peg-solana-devnet` and performs a large collateral-in swap to create sustained upward manipulation.
4. `hold` — holds the pump and retries kick; the endogenous long-window risk engine decides when the vault is honestly kickable. This can take most of a day by design.
5. `await_open` — waits through production grace/open timing.
6. `bid` / `done` — settles the auction and restarts `peg-solana-devnet`.

This is intentionally slow. Do not weaken production timing constants for devnet.

## Initial known noise at soak start

- One manual smoke mint (`93e6d574`) was raced by the live LP daemon before the smoke test moved to a dedicated control vault. No XMR deposit will arrive. It should expire and be crank-cancelled; use it as a live timeout-path observation rather than manually deleting state.
- The LP crank was updated during setup to reclaim expired key-cancelled parked deposits. It successfully reclaimed legacy mint `ebcdc654` on devnet.

- Restricted public Monero daemons often reject `/get_transaction_pool`. The LP now logs that restriction once and disables mempool probing for that daemon; the throttled daemon block-scan fallback continues. Persistent daemon-scan failures or missed confirmed deposits are actionable; one restricted-mempool notice is not.
