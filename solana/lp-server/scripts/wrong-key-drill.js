// wrong-key-drill.js — automated LP restart failure-mode drill.
//
// Proves, against a spawned real server.js process, that:
//   A. a restart with the WRONG LP_STORE_KEY fails closed immediately —
//      the encrypted ledger cannot be authenticated, the process exits
//      non-zero before any scan loop, and nothing is served;
//   B. a restart with the correct key passes store startup;
//   C. a restart with the correct store key but the WRONG LP_SECRET_SEED
//      fails closed on deterministic-secret validation;
//   D. entries written before the restart are intact after a correct restart
//      (crash-recovery continuity).
//
// Isolated: uses a temporary keypair and temporary ledgers in a temp dir.
// Never touches the operator's real lp-secrets*.json ledgers. Read-only on
// chain — the drill kills each spawned server within seconds, long before any
// request could be served, and the temp LP key has no vault.
//
// Usage: node scripts/wrong-key-drill.js
// Evidence: WRONG_KEY_EVIDENCE (default ./wrong-key-drill-evidence.json)

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { Keypair } from '@solana/web3.js';
import { JsonStore } from '../src/store.js';
import {
  MINT_SECRET_DOMAIN, BURN_SECRET_DOMAIN, deriveLpSecret, secretHex,
} from '../src/deterministicSecrets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LP_DIR = path.join(__dirname, '..');
const EVIDENCE_PATH = process.env.WRONG_KEY_EVIDENCE || 'wrong-key-drill-evidence.json';
const STARTUP_WINDOW_MS = Number(process.env.DRILL_STARTUP_WINDOW_MS || 20_000);

const evidence = {
  startedAt: new Date().toISOString(),
  drill: 'wrong-store-key-restart',
  programId: null,
  gitCommit: null,
  tests: {},
  outcome: 'INCOMPLETE',
  failureReason: null,
};
function writeEvidence() {
  evidence.updatedAt = new Date().toISOString();
  fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2));
}
function fail(reason) {
  evidence.outcome = 'FAIL';
  evidence.failureReason = reason;
  writeEvidence();
  console.error('DRILL FAIL:', reason);
  process.exit(1);
}

// ── Isolated fixture ─────────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsxmr-wrongkey-'));
const storeKey = crypto.randomBytes(32).toString('hex');
const wrongStoreKey = crypto.randomBytes(32).toString('hex');
const seed = crypto.randomBytes(32).toString('hex');
const wrongSeed = crypto.randomBytes(32).toString('hex');
const lpKeypairPath = path.join(tmp, 'lp.json');
fs.writeFileSync(lpKeypairPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));

// Program id comes from the same deployment config server.js will load — a
// hardcoded id here once silently invalidated the fixture when the program
// was redeployed under a new vanity key.
const cfgPath = process.env.DEVNET_CONFIG
  || path.join(LP_DIR, '..', 'frontend', 'devnet-config.json');
const programId = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).programId;
if (!programId) fail('no programId in deployment config');
evidence.programId = programId;
try {
  evidence.gitCommit = (await import('child_process')).execFileSync(
    'git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
} catch {}
const fakePda = Keypair.generate().publicKey.toBase58();
const mintFile = path.join(tmp, 'lp-secrets.json');
const burnFile = path.join(tmp, 'lp-burn-secrets.json');

// Build a valid deterministic entry as a well-formed ledger would contain.
process.env.LP_STORE_KEY = storeKey;
const derived = deriveLpSecret({
  seed: Buffer.from(seed, 'hex'), domain: MINT_SECRET_DOMAIN, programId, requestPda: fakePda,
});
// Each ledger is validated against its OWN domain — mint entries in the burn
// ledger must mismatch, so derive per-domain.
const burnDerived = deriveLpSecret({
  seed: Buffer.from(seed, 'hex'), domain: BURN_SECRET_DOMAIN, programId, requestPda: fakePda,
});
for (const [file, secret] of [[mintFile, derived], [burnFile, burnDerived]]) {
  const store = new JsonStore(file);
  store.set(fakePda, {
    pda: fakePda,
    lpSecret: secretHex(secret),
    secretDerivation: 'deterministic-v1',
  });
}
// Sanity: the fixture encrypted files exist and are not plaintext.
const rawLedger = fs.readFileSync(mintFile, 'utf8');
if (!rawLedger.includes('"encrypted": true')) fail('fixture ledger is not encrypted — store format changed?');
if (rawLedger.includes(secretHex(derived).slice(2, 20))) fail('fixture ledger leaks plaintext secret material');

function spawnServer(extraEnv) {
  const env = {
    ...process.env,
    LP_KEYPAIR: lpKeypairPath,
    LP_SECRETS_FILE: mintFile,
    LP_BURN_SECRETS_FILE: burnFile,
    LP_STORE_KEY: extraEnv.storeKey,
    LP_SECRET_SEED: extraEnv.seed,
    // Keep the drill hermetic from any real operator services.
    MONERO_WALLET_RPC_URL: 'http://127.0.0.1:1/json_rpc',
    POLL_MS: '60000',
  };
  delete env.SKIP_DEPOSIT_VERIFICATION;
  delete env.SKIP_BURN_XMR_SEND;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: LP_DIR, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  return { child, output: () => out };
}

async function runCase(name, env) {
  const { child, output } = spawnServer(env);
  const result = await new Promise((resolve) => {
    let exited = null;
    child.on('exit', (code) => { exited = code; });
    setTimeout(() => {
      if (exited === null) {
        child.kill('SIGKILL');
        resolve({ exited: false, code: null });
      } else {
        resolve({ exited: true, code: exited });
      }
    }, STARTUP_WINDOW_MS);
  });
  const text = output();
  const refused = text.includes('REFUSING to start');
  const decryptFailure = text.includes('cannot be authenticated/decrypted') || text.includes('encrypted LP secret ledger');
  const seedMismatch = text.includes('deterministic secret mismatch');
  evidence.tests[name] = {
    exitedWithinWindow: result.exited,
    exitCode: result.code,
    refused,
    decryptFailure,
    seedMismatch,
    outputExcerpt: text.slice(-600),
  };
  writeEvidence();
  return { result, text, refused, decryptFailure, seedMismatch };
}

console.log('[drill] isolated temp dir:', tmp);
console.log('[drill] case A: wrong store key must fail closed');
const a = await runCase('A_wrong_store_key', { storeKey: wrongStoreKey, seed });
if (!a.result.exited || a.result.code === 0) fail('A: server with wrong store key did not exit non-zero — fail-open regression');
if (!a.decryptFailure && !a.refused) fail('A: server exited but without a decryption-failure refusal — unexpected failure mode');

console.log('[drill] case C: correct store key + wrong seed must fail closed');
const cc = await runCase('C_wrong_secret_seed', { storeKey, seed: wrongSeed });
if (!cc.result.exited || cc.result.code === 0) fail('C: server with wrong LP_SECRET_SEED did not exit non-zero — fail-open regression');
if (!cc.seedMismatch) fail('C: refusal did not mention deterministic secret mismatch');

console.log('[drill] case B: correct key + correct seed must pass store startup');
const b = await runCase('B_correct_restart', { storeKey, seed });
if (b.decryptFailure || b.seedMismatch) fail('B: correct-key restart hit a store/seed refusal');
// The process may keep running (scan loops) or exit for unrelated reasons
// (no funded vault, no monero). Either is fine: what must be absent is a
// store-layer refusal, which cases A and C prove are fast and loud.

// Case D: recovery continuity — entries survive restart decryption intact.
const check = new JsonStore(mintFile);
const entry = check.get(fakePda);
if (!entry || entry.lpSecret !== secretHex(derived)) fail('D: ledger entry missing or corrupted after correct-key reopen');
evidence.tests.D_recovery_continuity = { entriesIntact: true, pda: fakePda };
writeEvidence();

evidence.outcome = 'PASS';
evidence.completedAt = new Date().toISOString();
writeEvidence();
console.log('[drill] wrong-key restart drill PASSED');
console.log('  A wrong store key: refused before serving (exit ' + evidence.tests.A_wrong_store_key.exitCode + ')');
console.log('  C wrong seed:      refused before serving (exit ' + evidence.tests.C_wrong_secret_seed.exitCode + ')');
console.log('  B correct restart: no store-layer refusal');
console.log('  D ledger entries intact across restart');
console.log('  evidence:', EVIDENCE_PATH);
