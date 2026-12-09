// arbiter.js — DEPRECATED compatibility shim.
//
// The pool-vs-external arbitrage defender has been consolidated into
// scripts/pegBot.js, which is the keeper actually operated on the devnet VPS
// (pm2 service peg-solana-devnet) and the canonical mainnet-beta defender:
// it carries the Kraken-primary reference feed, compute-budgeted swaps,
// balance-aware sizing, and inventory-depletion alerts.
//
// This shim remains so older runbooks/operators invoking `arbiter.js` land in
// the right place. Argument mapping:
//   --act        → PEG_DRY_RUN=0 (live trading)
//   --loop N     → PEG_INTERVAL_MS=N*1000 (the peg bot loops natively)
//
// Env: everything scripts/pegBot.js accepts (PEG_DRIFT_BPS, PEG_MAX_TRADE_PCT,
// PEG_SLIPPAGE_BPS, PEG_MIN_INVENTORY_PCT, PEG_REFERENCE_XMR_USD, ...).

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = { ...process.env };

if (process.argv.includes('--act')) env.PEG_DRY_RUN = '0';
const loopIdx = process.argv.indexOf('--loop');
if (loopIdx !== -1 && process.argv[loopIdx + 1]) {
  env.PEG_INTERVAL_MS = String(Number(process.argv[loopIdx + 1]) * 1000);
}

console.log('[arbiter] deprecated — delegating to scripts/pegBot.js'
  + (env.PEG_DRY_RUN === '0' ? ' (LIVE)' : ' (dry-run; pass --act or PEG_DRY_RUN=0 to trade)'));

const child = spawn(process.execPath, [path.join(here, 'pegBot.js')], {
  env,
  stdio: 'inherit',
});
child.on('exit', (code) => process.exit(code ?? 1));
