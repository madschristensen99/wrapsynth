# VPS & Old-Stack Recovery Notes

Snapshot taken 2026-11-11, after the first oracle-free Base migration. This doc exists so the
**old oracle-based deployments** (Base / BNB / Robinhood) can be revived if needed —
they still hold real funds.

> **Currency warning:** references below to the "new oracle-free stack" mean the
> 2026-11-11 pre-endogenous deployments. They are now themselves old relative to
> the hardened endogenous-CDP working tree and pending fresh redeployments.
> Treat all addresses, pm2 state, collateral assets (especially cbBTC-era Base),
> and operational notes as point-in-time recovery information, not current
> production deployment documentation.


## 2026-12-01 Base alpha → beta migration state

This note supersedes the older “new oracle-free stack” references below for active Base operations.

### Active beta deployment (current VPS target)

This is the 2026-12-01 simplified-canonical-liquidity beta redeployment:

- wsXMR `0xB00f46594DC9897fFA83784a7F92519BED945991`
- wsXmrHub `0x85f333e807aE2af45fC3BDa794a64fc64ca0aE73`
- LiquidityRouter `0xc42864f79fbAe04B291bB2E2153c3B6Ba2A15578`
- wsXMR/USDC pool `0xd8e37d6b1e0E252A958B37aC3fa5534E06Ca5F43`
- BurnFacet `0x54650Fba403b1fe8b45D7bd837E93d1999C1B768`
- Collateral: native Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`
- Deployment is still beta/admin-upgradable (`SKIP_FINAL_LOCK=true`). Do not describe it as finalized or permissionless production infrastructure.

The active VPS daemon `$OPS_HOME/wrapsynth-lp-of/` reads `$OPS_HOME/frontend/deployment.base.json` pointing to this beta deployment. Base mint/burn secrets are separated into `lp-secrets-base-beta.json` and `lp-burn-secrets-base-beta.json` so beta operation does not scan alpha closeout state. `peg-base-usdc` tracks the beta USDC pool; the older `peg-base` cbBTC bot must remain stopped.

The immediately previous beta-v1 deployment is legacy, not active:

- wsXMR `0xb00FEe4c1E8aa3250479d88bFc2d33a4C550E9D9`
- wsXmrHub `0x2498a91236172b5BF21F13DD03BA05EB6E71e24D`
- local backup: `ethereum/deployments/base-beta-v1-deployment.json`

Residual beta-v1 supply/backing must not be impaired while external holders remain.

### Closed alpha deployment (do not serve as active)

- alpha wsXMR `0xb00FC49Ce82c5972B2e14AB5D1aa15d9cb2f6499`
- alpha hub `0xD548A16D3FE28D5Ed4776779DAAc6eBebEf5F5Dd`
- alpha manifest backup on VPS: `$OPS_HOME/frontend/deployment.base.alpha-closeout.json`
- local manifest: `ethereum/deployments/base-alpha-deployment.json`

Alpha closeout already executed:

- bootstrap minting paused with `setBootstrapDebtCaps(0,0)` tx `0x9b1534d490001dbca5b738a9b97c08401799df776549fa663c916ed120f9dc04`
- co-LP positions `6710694`, `6713955`, and `6713879` were unwound
- deployer/operator alpha wsXMR balance is zero
- operator burn of `0.03459102` alpha wsXMR completed; real XMR burn tx `f57e865c21bb2e5f445811f2ea557d3fb0f72e0145bf4b7b78377c768504d5c4`
- burn-shared XMR recovery swept `0.03456044` XMR back to the LP wallet in tx `116e553697d950ad29ea4164e82129be14a0a7f67dc0d86f33fbca15d5ff0472`
- excess alpha collateral withdrawal tx `0x24382efb1e38d9805ccd6a39df0d1a4fbd9266f9babdbaf0f828eff9d389fc8b`

Residual alpha supply is `0.00783334` wsXMR and cannot be force-burned by the operator:

- `0.004975` wsXMR in external wallet `0xDFdC570ec0586D5c00735a2277c21Dcc254B3917`
- `0.00285519` wsXMR in the alpha hub, mostly external pending returns (`0.00260519`)
- `0.00000315` wsXMR dust in the alpha pool

Approximately `8.148022` USDC-equivalent collateral remains in the alpha vault as static-floor backing for that residual. Do not withdraw it unless the residual supply is burned or the owner explicitly accepts impairing redemption backing. The LP Monero wallet must also retain enough XMR inventory for the residual alpha backing in addition to beta inventory.

## VPS access

- Host, login, provider, and resource details are intentionally omitted from the public repo; use the private ops note.
- Auth: key-based SSH only; exact key/host details live in the private ops note.
- NOTE: the older VPS address referenced by legacy deploy scripts is stale — do not use it.
- Historical host identifiers remain in git history and must be treated as exposed.

## What's running now (new oracle-free stack)

pm2 (saved in `$OPS_HOME/.pm2/dump.pm2`):

| process | dir | port | purpose |
|---|---|---|---|
| `wrapsynth-lp` | `$OPS_HOME/wrapsynth-lp-of/` | headless | LP daemon, **Base beta only** |
| `peg-base-usdc` | `$OPS_HOME/wrapsynth-lp-of/` | — | wsXMR/USDC beta pool tracker |
| `peg-base` | `$OPS_HOME/wrapsynth-lp-of/` | — | stopped; old cbBTC deployment only |
| `peg-bnb` | `$OPS_HOME/wrapsynth-lp-of/` | — | stopped; old BNB deployment only |
| `xmr-wallet-rpc` | `$OPS_HOME/wrapsynth-lp/monero-wallets` | 18082 | main Monero wallet RPC |

- New code: `$OPS_HOME/wrapsynth-lp-of/` (synced from `lp-server-js/` in this repo)
- Active manifest: `$OPS_HOME/frontend/deployment.base.json` (Base beta)
- Alpha closeout manifest backup: `$OPS_HOME/frontend/deployment.base.alpha-closeout.json`
- Deposit-scan wallet-rpc auto-spawns on :18083 from `DEPOSIT_WALLET_DIR`.

## Old stack — preserved, NOT deleted

Everything old lives untouched at **`$OPS_HOME/wrapsynth-lp/`** (55 files): old
oracle-based `server.js`, `oracleUpdate.js`, `pushBaseOracle.js`, `pegBot*.js`,
`.env` (has `REDSTONE_GATEWAY_URL`; `REDSTONE_API_KEY` is EMPTY), all
`lp-secrets-*.json` / `lp-burn-secrets-*.json`, and the Monero wallets:

- `$OPS_HOME/wrapsynth-lp/monero-wallets/` — main `lp-wallet` (+ keys)
- `$OPS_HOME/wrapsynth-lp/monero-wallets-deposit/` — per-mint view-only wallets
- `$OPS_HOME/wrapsynth-lp/monero-wallets-recover/` — recovery wallets

Old manifests: `$OPS_HOME/frontend/deployment.base.OLD.json`,
`$OPS_HOME/frontend/deployment.bnb.OLD.json` (renamed when the new BNB deployment
took over the canonical filename), and `$OPS_HOME/frontend/deployment.robinhood.json`.

### Old deployment addresses (all share deployer `0x492c0b9F298cC49FE2644a2EBc6eA8dF848c72FB`)

**Base (oracle-based, wsXMR `0x9E50…`, hub `0xF22f…`)** — full manifest in
`$OPS_HOME/frontend/deployment.base.OLD.json`. Vault collateral is `stataCbBTC`
`0x64f05A6c0E19Fe7Ae76Ca88740D63EA069A5CA28`; pool `0xEac2…A3FEc`.

**BNB (chain 56, OLD oracle deployment)** — manifest `$OPS_HOME/frontend/deployment.bnb.OLD.json`:
hub `0x15bb9ba8236De055090a262F45a7e213F6040320`, wsXMR `0x9B8d1851bCc06ac265c1c1ACaBD0F71E69DD312c`,
collateral `stataQQQB` `0xd821A7D919e007b6b39925f672f1219dB4865Fba`,
pool `0x9711698489150C9Fbc377C7d5aBC735D6198A845`, QQQB `0x205812CdBed920aFf76C6580abD681a46D11efc7`.

**Robinhood (chain 4663)** — manifest `$OPS_HOME/frontend/deployment.robinhood.json`:
same hub/wsXMR/facet addresses as BNB (deterministic deploy),
collateral `stataSPY` `0xd821A7D919e007b6b39925f672f1219dB4865Fba`,
SPY `0x117cc2133c37B721F49dE2A7a74833232B3B4C0C`, pool `0xf631c5DC155d7e635c259318117952B3fD9C9d85`.

### Old-vault state snapshot (2026-11-11, deployer vault `0x492c…72FB`)

| chain | collateralShares (stata, 18dec) | normalizedDebt | wsXMR supply | pool liquidity |
|---|---|---|---|---|
| base | 0.00123621 stataCbBTC | ~0.00000000001 | 0.09789891 | 4,174,726 |
| bnb | 0.24719276 stataQQQB | ~0.00000000001 | 0.09856939 | 7,240,877,403,563 |
| robinhood | 0.06820064 stataSPY | ~0.000000000005 | 0.0476 | 2,151,529,820,904 |

Collateral tokens are **stataTokens** (yield-bearing) — redeem via the stata
wrapper before/alongside withdrawal. wsXMR supplies are small; most "value" is
the pool liquidity + vault collateral.

## Reviving the old stack

1. `cd $OPS_HOME/wrapsynth-lp`
2. Restore the manifest it should serve: copy `$OPS_HOME/frontend/deployment.base.OLD.json`
   over `$OPS_HOME/frontend/deployment.base.json` **only if** you also stop the new
   server (it reads the same file). For bnb/robinhood the manifests are still in place.
3. Port conflict: old and new servers both want `:3001`. Either stop the new one
   (`pm2 stop wrapsynth-lp peg-base`) or set a different `PORT` in the old `.env`.
4. `pm2 start server.js --name wrapsynth-lp-old` and the `pegBot*.js` files as needed.
5. Old `.env.bak` exists if the current `.env` was modified.

## Freeing funds from old deployments (RedStone path)

The old protocol is oracle-driven: vault health/liquidations read prices pushed
by the LP via `oracleUpdate.js` / `pushBaseOracle.js` through the RedStone gateway.

- `REDSTONE_GATEWAY_URL` is already set in `$OPS_HOME/wrapsynth-lp/.env`.
- `REDSTONE_API_KEY` is **EMPTY** — obtain a RedStone API key, add it to that `.env`,
  restart the old oracle updater, then:
  - users can `requestBurn` wsXMR → LP sends XMR → `finalizeBurn` releases collateral;
  - LP can `withdrawCollateral` once vault is solvent per the pushed prices;
  - co-LP positions unwind via `unwindCoLP`.
- Monero side for burns uses the preserved `lp-wallet` — its secrets
  (`lp-secrets-*.json`, `lp-burn-secrets-*.json`) are needed to recognize/settle
  in-flight requests; do not delete them.

## New (oracle-free) Base deployment — for reference

- wsXMR `0x42caa1aA5B21250E4260431E90D07b12B2e2e592`
- wsXmrHub `0x69cCB294c050dE270c61057051e53c70FfdBBBf7`
- LiquidityRouter `0xc509F558122b57a1F65BC1cD52b64044f34c3326`
- Pool `0x61dC3Bb99f76E069451Ec115da681aCc47611d6b` (cbBTC/wsXMR, fee 500)
- All verified on BaseScan. Deployer powers permanently locked.
- Vault `0x492c…72FB` holds ~0.002 cbBTC collateral ( topped up 2026-11-11 ),
  threshold `0.00585` normalized per 1e8 wsXMR, live co-LP position tokenId 6540730.

## New (oracle-free) BNB deployment — for reference

Deployed 2026-11-11 via `DeployBnb.s.sol` (deployer powers locked). Collateral is
**raw QQQB** (no stata wrapper). Pool is PancakeSwap V3 wsXMR/QQQB, fee 500.

- wsXMR `0x71FeC2287DaAB5bf6d6bF76Ed817067E201Fb894`
- wsXmrHub `0xb85220dd012dbF07CDedc0F451C5F24701bCb814`
- LiquidityRouter `0x7889Ff9C15e05c01Ce7c7D2e0D928D6bDBD1bF12`
- Pool `0xb194431E130faF842d8f530316a9D1653091e4d4`
- QQQB `0x205812CdBed920aFf76C6580abD681a46D11efc7` (same token as old stack)
- Vault `0x492c…72FB` holds ~0.1 QQQB collateral; live co-LP position tokenId 7787471.
- `pegBot.bnb.js` is gitignored like `pegBot.base.js` — VPS copy lives at
  `$OPS_HOME/wrapsynth-lp-of/pegBot.bnb.js`; repo copy exists locally but is ignored.

## Robinhood status

Ditch from ACTIVE operations (2026-11-11): removed from `CHAINS` in
`frontend/js/config.js` and from VPS `chains.json`. The old deployment still
holds funds (see snapshot above) — manifest preserved at
`$OPS_HOME/frontend/deployment.robinhood.json`. To revive for recovery only, see
"Reviving the old stack"; do NOT re-add to `CHAINS`/`chains.json` unless the
oracle-based stack is intentionally restored.
