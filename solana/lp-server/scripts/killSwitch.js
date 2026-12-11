// killSwitch.js — M1: automated mint kill switch for the beta.
//
// The beta runs oracle-inactive by design, so nothing on-chain reacts to the
// XMR/SOL market price. If XMR/SOL rises toward the compiled collateral floor
// (MIN_THRESHOLD_COLLATERAL, 12 SOL per wsXMR), vaults collateralized at the
// floor drift toward insolvency with no endogenous kick possible. The runbook
// §6 kill switch was manual; this daemon automates the one action that bounds
// the damage: pausing NEW mints when the protocol market's own spot price
// crosses a configured danger ratio. Burns/unwinds/withdrawals/liquidations
// stay live — set_mint_paused never traps exits.
//
//   node scripts/killSwitch.js             # single check
//   node scripts/killSwitch.js --loop 300  # every 5 minutes
//
// Env:
//   KILL_SWITCH_SPOT_RAW   danger threshold in collateral base units per 1 wsXMR
//                          (default 10e9 = 10 SOL per wsXMR, inside the 12 floor).
//                          Judged on the EXTERNAL XMR/SOL market reference
//                          (Kraken/Yahoo/CoinGecko failover), not the protocol's
//                          own pool — the pool is the price most likely to lag
//                          in a depeg. Pool spot is logged only for comparison;
//                          there is deliberately no pool fallback. If external
//                          sources are unavailable/divergent the switch pages
//                          and pauses new mints fail-closed.
//   KILL_SWITCH_HYSTERESIS_BPS  resume warning threshold below danger (default 500)
//   WATCH_ONLY=1           report only, never pause (default for dry runs: act)
//
// NOTE: run this with the dedicated GlobalState.pauser key. The pauser can
// pause but cannot unpause or manage caps/oracle/allowlist, so the authority
// does not need to remain hot on the keeper machine. The authority key still
// works as a backward-compatible emergency fallback.
import { WrapSynthClient } from '../../client/client.js';
import { accruePoolLocal, spotPriceRaw } from '../../client/marketMath.js';
import { referenceXmrSol } from '../../client/referencePrice.js';
import { Alerter } from '../src/alerts.js';

const DANGER_SPOT_RAW = BigInt(process.env.KILL_SWITCH_SPOT_RAW || '10000000000');
const WATCH_ONLY = process.env.WATCH_ONLY === '1';
const LOOP_S = process.argv.includes('--loop')
  ? Number(process.argv[process.argv.indexOf('--loop') + 1] || 300)
  : null;

const c = WrapSynthClient.fromDevnet(
  process.env.LP_KEYPAIR || process.env.HOME + '/.config/solana/id.json'
);
const alerter = new Alerter({
  webhookUrl: process.env.ALERT_WEBHOOK_URL || null,
  repeatMs: Number(process.env.ALERT_REPEAT_MS || 5 * 60 * 1000),
});

async function pauseMints(global, reason) {
  const signer = c.payer.publicKey.toBase58();
  const isAuthority = signer === global.authority.toBase58();
  const isPauser = signer === global.pauser.toBase58();
  if (!isAuthority && !isPauser) {
    console.error(`[kill-switch] ${reason} but payer is neither GlobalState.pauser nor authority — cannot pause. Page the owner NOW.`);
    return;
  }
  if (isAuthority && !isPauser) {
    console.warn('[kill-switch] WARNING: using authority fallback; configure and use the least-privileged pauser key instead');
  }
  console.warn(`[kill-switch] ${reason} — pausing new mints`);
  await c.rpcIx(
    c.program.methods.setMintPaused(true).accounts({
      authority: c.payer.publicKey,
      globalState: c.globalState,
    }),
    []
  );
  console.warn('[kill-switch] mint_paused=1 confirmed on-chain. Investigate before unpausing.');
}

async function checkOnce() {
  const [poolRaw, global] = await Promise.all([
    c.program.account.marketPool.fetch(c.marketPool),
    c.program.account.globalState.fetch(c.globalState),
  ]);
  const now = Math.floor(Date.now() / 1000);
  const accrued = accruePoolLocal(poolRaw, now);
  const poolSpot = spotPriceRaw(accrued);
  const paused = Number(global.mintPaused) !== 0;
  // External XMR/SOL reference is the primary trigger (1 wsXMR is backed 1:1
  // against 1 XMR, so the ratio is directly comparable to collateral/wsXMR).
  const ext = await referenceXmrSol().catch(() => null);
  if (!ext || !(ext.ratio > 0)) {
    const msg = 'CRITICAL: no cross-checked external XMR/SOL price is available; pool spot is not a safe fallback';
    await alerter.alert('reference-price-unavailable', msg, { poolSpot: poolSpot.toString() });
    console.error(`[kill-switch] ${msg}; poolSpot=${(Number(poolSpot) / 1e9).toFixed(3)} paused=${paused}`);
    if (!paused && !WATCH_ONLY) await pauseMints(global, 'external price unavailable/divergent');
    return;
  }
  const spot = BigInt(Math.round(ext.ratio * 1e9));
  const spotKind = `external(${ext.src})`;
  const danger = spot >= DANGER_SPOT_RAW;
  const solPerWsxmr = (Number(spot) / 1e9).toFixed(3);
  console.log(
    `[kill-switch] ${spotKind}=${solPerWsxmr} collateral/wsXMR danger>=${(Number(DANGER_SPOT_RAW) / 1e9).toFixed(3)} ` +
    `poolSpot=${(Number(poolSpot) / 1e9).toFixed(3)} paused=${paused} reserves=${accrued.wsxmrReserve.toString()}/${accrued.collateralReserve.toString()}`
  );
  if (!danger || paused || WATCH_ONLY) return;
  await pauseMints(global, 'external spot crossed danger threshold');
}

async function main() {
  if (LOOP_S == null) {
    await checkOnce();
    return;
  }
  for (;;) {
    await checkOnce().catch((e) => console.error('[kill-switch] check failed:', e.message));
    await new Promise((r) => setTimeout(r, LOOP_S * 1000));
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
