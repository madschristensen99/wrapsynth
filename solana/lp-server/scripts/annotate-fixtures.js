// annotate-fixtures.js — one-time soak-baseline reset.
// Marks every existing mint/burn ledger entry as fixtureAcknowledged, AND
// writes explicit tombstone entries for on-chain terminal requests that have
// no ledger entry at all (script-driven fixture ops the daemon never tracked)
// — without those, payout reconciliation re-alerts on every restart and masks
// genuine soak incidents. Entries created AFTER this baseline are unaffected.
// Idempotent. Run with the lp-server .env loaded, service stopped.
import { JsonStore } from '../src/store.js';
import { WrapSynthClient, accounts } from '../../client/client.js';

const keypairFile = process.env.LP_KEYPAIR || `${process.env.HOME}/.config/solana/id.json`;
const c = WrapSynthClient.fromDevnet(keypairFile, process.env.DEVNET_CONFIG);
const vault = process.env.LP_VAULT ? process.env.LP_VAULT : null;

const stores = [
  ['mint', process.env.LP_SECRETS_FILE || 'lp-secrets.json'],
  ['burn', process.env.LP_BURN_SECRETS_FILE || 'lp-burn-secrets.json'],
];
for (const [label, path] of stores) {
  const store = new JsonStore(path);
  let n = 0;
  for (const [key, entry] of Object.entries(store.data || {})) {
    if (entry && typeof entry === 'object' && !entry.fixtureAcknowledged) {
      store.set(key, { fixtureAcknowledged: true, fixtureNote: 'pre-soak fixture baseline' });
      n++;
    }
  }
  console.log(`[${label}] annotated ${n} existing entries in ${path}`);

  // Tombstone pass: terminal on-chain requests with no ledger entry.
  const acct = label === 'mint' ? 'mintRequest' : 'burnRequest';
  const rows = await c.program.account[acct].all().catch((e) => {
    console.log(`[${label}] chain scan failed (${e.message}) — existing entries annotated, tombstones skipped`);
    return [];
  });
  const TERMINAL = label === 'mint'
    ? new Set(['completed', 'cancelled', 'keyCancelled'])
    : new Set(['completed', 'slashed', 'cancelled']);
  let t = 0;
  for (const r of rows) {
    const status = accounts.statusName(r.account.status);
    if (!TERMINAL.has(status)) continue;
    if (vault && r.account.lpVault?.toBase58?.() !== vault) continue;
    const key = r.publicKey.toBase58();
    const entry = store.get(key);
    if (!entry || Object.keys(entry).length === 0) {
      store.set(key, { fixtureAcknowledged: true, fixtureNote: 'pre-soak on-chain terminal tombstone', lastKnownStatus: status });
      t++;
    } else if (!entry.fixtureAcknowledged) {
      store.set(key, { fixtureAcknowledged: true, fixtureNote: 'pre-soak fixture baseline' });
      t++;
    }
  }
  console.log(`[${label}] wrote ${t} terminal-request tombstones`);
}
