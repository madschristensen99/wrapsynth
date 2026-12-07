# Project verification notes

## Solana frontend bundle

Browser RPC policy: normal Solana reads/writes use the public Tatum devnet gateway (`https://solana-devnet.gateway.tatum.io`); filtered `getProgramAccounts` scans are routed to OnFinality (`https://solana-devnet.api.onfinality.io/public`) because free Tatum does not expose GPA. Do not point the browser back at `https://api.devnet.solana.com` for normal operation — shared public-devnet 429s break mint/burn submission. The fallback endpoints are hardcoded in `solana/frontend/browserClient.js`; `solana/frontend/devnet-config.json` is deployment-generated and gitignored.

After changing `frontend/js/solana/solanaApp.js`, `solana/client/*`, or `solana/frontend/browserClient.js`, rebuild the browser bundle:

```bash
cd solana && npx esbuild frontend/mainapp-sdk.js --bundle --format=esm --inject:frontend/buffer-shim.js --outfile=../frontend/js/solana/sdk.js
```

## Solana program checks

```bash
cd solana/anchor-program
cargo check --manifest-path programs/wrapsynth-vault-manager/Cargo.toml
anchor build
```

## General JS validation
Run `node --check` on modified JavaScript files. `solana/lp-server` has no dedicated test script.

## LP devnet processes
The local devnet LP wrappers are `/tmp/start-lp.sh` (main) and `/tmp/start-lp2.sh` (smoke). Logs are `solana/lp-server/lp-server.log` and `solana/lp-server/lp-server-smoke.log`. Before starting them, check `pgrep -fa "node server.js"`; duplicate daemons for the same vault can race or double-submit crank transactions. Do not delete or overwrite `lp-secrets*.json`; those files are the crash-recovery ledger and contain secret key material.

## Solana lifecycle integration tests
`anchor test --skip-build` against the production binary is the wrong lifecycle test invocation: production timeouts are hours, while the suite expects the `test-lifecycle` build. Use:

```bash
cd solana/anchor-program
cargo build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml --features test-lifecycle
bash scripts/start-validator.sh
npx tsc -p tsconfig.test.json
ANCHOR_PROVIDER_URL=http://localhost:8899 ANCHOR_WALLET=~/.config/solana/id.json \
  npx mocha -t 1000000 dist-test/tests/vault_manager.js
anchor build  # REQUIRED afterward: restore the production target/deploy binary
```

## Solana peg/arbitrage keeper
`solana/lp-server/scripts/pegBot.js` is the endogenous-market arbitrage keeper. It is dry-run by default; use `PEG_DRY_RUN=0` only for intentionally funded live operation. From `solana/`, run `npm run peg`.
On the devnet VPS the live keeper service is pm2 `peg-solana-devnet`, started by `/root/solana-lp-live/start-peg-solana.sh`; inspect with `pm2 logs peg-solana-devnet`. It uses the Solana LP keypair and requires both collateral and wsXMR inventory.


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
The week-long devnet soak runbook is `docs/DEVNET_SOAK_OPERATIONS.md`. VPS pm2 services are `solana-lp-devnet`, `peg-solana-devnet`, `solana-liquidator-devnet`, `devnet-soak-monitor`, and `solana-devnet-rehearsal-tier0`; monitor JSONL is `/root/solana-lp-live/devnet-soak.jsonl` on `root@76.13.98.87`.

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
- `solana/anchor-program/scripts/mainnet-setup.js` — one-time mainnet provisioning: verifies native USDC, runs `initialize` (pre-funds the sol_escrow rent floor), `initialize_market`, bootstrap caps; writes `mainnet/mainnet-config.json`. Requires explicit env for all security parameters (no silent defaults).
- `solana/anchor-program/scripts/sync-frontend-config.js [devnet|mainnet]` — copies the cluster config into the browser bundle inputs, writes `frontend/deployment.solana.json` with enrichment fields, preserves operator-tuned rpc/gpaRpc, and rebuilds the sdk bundle.
- `set_market_floors` is the authority-gated ratchet for oracle security floors (min_liquidity/min_depth_value) — floors can only ever be raised, never lowered, so the multisig cannot weaken oracle security.
- The liquidator (`lp-server/scripts/liquidator.js`) permissionlessly unwinds co-LP positions, resolves in-flight burns, and opens auctions during OPEN_DELAY/ACTIVE — kicked vaults cannot stall waiting for a counterparty.
- `lp-server/scripts/arbiter.js` is a deprecated shim delegating to `pegBot.js` (the canonical arb defender). Runbook references to "arbiter" mean the peg keeper.
- The LP server refuses to start against a mainnet-beta cluster config when `SKIP_DEPOSIT_VERIFICATION` is set or Monero wallet-rpc/lp-address env is missing.
