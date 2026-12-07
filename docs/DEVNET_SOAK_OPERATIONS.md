# Hardened Solana devnet soak operations

This runbook tracks the week-long devnet operational test for the Tier-0-hardened
`wrapsynth_vault_manager` deployment.

## Deployment under test

- Program: `38jbcSgBENeQ9xV2oqVVPYue6wdgpTBprAhJ3oUjpczZ`
- Deployed binary SHA256: `3a6ed4ca17c84e007be3b841b4852d7927e49dcfcb0ec97b4493f1c59214a1f5`
- Upgrade transaction: `5q3KFju2esa6xkkenSRaQuxBMPq9MKZWCYQMbs5yprFfMpHfb1bhQVDgnSKbXQkmpUkFDAFerdcSVWCbdec9ThpG`
- Global state: `A3zPwF85kEXrmwCGteF988i2vhh1xvfvvM5GyCbMdSsm`
- wsXMR mint: `9uEWNvGjcj8ScdTkwtojXunLbFS2mXQuH2zYXPFreeQi`
- Collateral mint: `AzbtcKwopNvTiSEzLtQ4HaHCoq8dW8oBQTb1vWsTxVNm`
- Market pool: `96PXPSwFDuPH7qeHSEsopQfAugfkK2HdvtT4TSiEPYfx`
- Canonical live/VPS LP vault: `BzhNG6MFgoDdEs7XezVVugruvhKSaze9MuNNChZ2yQGu`

## VPS services

VPS host: `root@76.13.98.87` (the older `86.38.205.119` address is stale).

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

The monitor writes `/root/solana-lp-live/devnet-soak.jsonl` on the VPS. Useful commands:

```bash
tail -5 /root/solana-lp-live/devnet-soak.jsonl
pm2 logs devnet-soak-monitor --lines 30 --nostream
pm2 logs solana-liquidator-devnet --lines 40 --nostream
pm2 logs solana-lp-devnet --lines 80 --nostream
pm2 logs peg-solana-devnet --lines 40 --nostream
cat /root/solana-rehearsal/devnet/rehearsal-state-tier0.json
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

- `/root/solana-rehearsal/devnet/rehearsal-state-tier0.json`
- `/root/solana-rehearsal/devnet/devnet-rehearsal-evidence-tier0.json`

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
