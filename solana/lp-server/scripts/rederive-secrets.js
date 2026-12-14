#!/usr/bin/env node
// rederive-secrets.js — audit deterministic LP secret recovery.
//
// Scans currently open mint/burn requests for this LP vault, re-derives every
// LP secret from LP_SECRET_SEED + program id + request PDA, and diffs the result
// against the JSON ledgers without printing secret material. Exit nonzero when
// any open request is missing or mismatched.

import { WrapSynthClient } from '../../client/client.js';
import { cfg } from '../src/config.js';
import { JsonStore } from '../src/store.js';
import {
  deriveLpSecret,
  loadLpSecretSeed,
  MINT_SECRET_DOMAIN,
  BURN_SECRET_DOMAIN,
} from '../src/deterministicSecrets.js';

const hex = (arr) => Buffer.from(arr).toString('hex');

function diffKind({ store, id, pda, seed, domain, programId }) {
  const expected = deriveLpSecret({ seed, domain, programId, requestPda: pda });
  const entry = store.get(id);
  if (!entry?.lpSecret) return { status: 'missing', id, pda };
  const actual = Buffer.from(entry.lpSecret.replace(/^0x/, ''), 'hex');
  return {
    status: expected.equals(actual) ? 'match' : 'mismatch',
    id,
    pda,
    derivation: entry.secretDerivation || 'unrecorded',
  };
}

async function main() {
  const seed = loadLpSecretSeed();
  if (!seed) throw new Error('LP_SECRET_SEED or LP_SECRET_SEED_FILE is required');
  const client = WrapSynthClient.fromDevnet(cfg.lpKeypairPath, cfg.devnetConfigPath);
  const vault = client.vaultPda(client.payer.publicKey);
  const mintStore = new JsonStore(cfg.secretsFile);
  const burnStore = new JsonStore(cfg.burnSecretsFile);

  const mintStatuses = new Set(['pending', 'keyProvided', 'ready', 'secretRevealed']);
  const burnStatuses = new Set(['requested', 'proposed', 'committed']);
  const [mints, burns] = await Promise.all([
    client.fetchRetry(() => client.scanMintRequests(vault, mintStatuses)),
    client.fetchRetry(() => client.scanBurnRequests(vault, burnStatuses)),
  ]);

  const rows = [];
  for (const { pubkey, request } of mints) {
    rows.push({
      kind: 'mint',
      ...diffKind({
        store: mintStore,
        id: hex(request.requestId),
        pda: pubkey,
        seed,
        domain: MINT_SECRET_DOMAIN,
        programId: client.programId,
      }),
    });
  }
  for (const { pubkey, request } of burns) {
    rows.push({
      kind: 'burn',
      ...diffKind({
        store: burnStore,
        id: hex(request.requestId),
        pda: pubkey,
        seed,
        domain: BURN_SECRET_DOMAIN,
        programId: client.programId,
      }),
    });
  }

  const counts = { match: 0, missing: 0, mismatch: 0 };
  for (const row of rows) {
    counts[row.status] += 1;
    console.log(`${row.status.padEnd(8)} ${row.kind} ${row.id.slice(0, 12)}… pda=${row.pda.toBase58()}${row.derivation ? ` storeDerivation=${row.derivation}` : ''}`);
  }
  console.log(`rederive audit: ${counts.match} match, ${counts.missing} missing, ${counts.mismatch} mismatch across ${rows.length} open request(s)`);
  if (counts.missing || counts.mismatch) process.exitCode = 1;
}

main().catch((e) => {
  console.error('rederive-secrets failed:', e.message ?? e);
  process.exit(1);
});
