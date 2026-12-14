// deterministicSecrets.js — recovery-oriented LP secret derivation.
//
// The Ed25519 wire secret is the 32-byte little-endian encoding of
//   reduce_mod_L(HMAC-SHA512(seed, domain || programId || requestPda))
// where the HMAC digest itself is interpreted as a little-endian integer.
// Keeping the JSON ledger as a cache (rather than the only copy) means a host
// disk loss does not turn already-paid XMR into both a slash and an unrecoverable
// deposit. The seed itself must be backed up offline.

import fs from 'fs';
import crypto from 'crypto';
import { PublicKey } from '@solana/web3.js';
import { ED25519_L } from '../../client/secrets.js';

export const MINT_SECRET_DOMAIN = 'wsxmr-mint-v1';
export const BURN_SECRET_DOMAIN = 'wsxmr-burn-v1';
export const SECRET_DERIVATION = 'deterministic-v1';

function keyBytes(v, name) {
  if (v instanceof PublicKey) return v.toBytes();
  if (typeof v === 'string') return new PublicKey(v).toBytes();
  if (v?.toBytes) return v.toBytes();
  throw new Error(`${name} must be a PublicKey or base58 string`);
}

export function loadLpSecretSeed(env = process.env) {
  let raw = env.LP_SECRET_SEED || null;
  if (!raw && env.LP_SECRET_SEED_FILE) {
    try { raw = fs.readFileSync(env.LP_SECRET_SEED_FILE, 'utf8').trim(); } catch (e) {
      throw new Error(`LP_SECRET_SEED_FILE is configured but unreadable: ${e.message}`);
    }
    if (!raw) throw new Error('LP_SECRET_SEED_FILE is configured but empty');
  }
  if (!raw) return null;
  const seed = /^[0-9a-fA-F]{64}$/.test(raw)
    ? Buffer.from(raw, 'hex')
    : Buffer.from(raw, 'utf8');
  if (seed.length < 32) {
    throw new Error('LP_SECRET_SEED must be 32+ bytes of entropy (preferably 64 lowercase/uppercase hex chars)');
  }
  return seed;
}

function leBigInt(bytes) {
  let x = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) x = (x << 8n) + BigInt(bytes[i]);
  return x;
}

export function leBigIntExact(secret) {
  return leBigInt(Buffer.from(secret));
}

function le32(x) {
  const out = Buffer.alloc(32);
  let v = x;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function deriveLpSecret({ seed, domain, programId, requestPda }) {
  if (!seed || !seed.length) throw new Error('LP secret seed unavailable');
  if (!domain) throw new Error('secret domain unavailable');
  const h = crypto.createHmac('sha512', seed);
  h.update(Buffer.from(domain, 'utf8'));
  h.update(Buffer.from(keyBytes(programId, 'programId')));
  h.update(Buffer.from(keyBytes(requestPda, 'requestPda')));
  const reduced = leBigInt(h.digest()) % ED25519_L;
  return le32(reduced);
}

export function deriveMintLpSecret(args) {
  return deriveLpSecret({ ...args, domain: MINT_SECRET_DOMAIN });
}

export function deriveBurnLpSecret(args) {
  return deriveLpSecret({ ...args, domain: BURN_SECRET_DOMAIN });
}

export function secretHex(buf) {
  return '0x' + Buffer.from(buf).toString('hex');
}

export function validateDeterministicStore({ seed, data, domain, programId }) {
  const mismatches = [];
  if (!seed) return mismatches;
  for (const [id, entry] of Object.entries(data || {})) {
    if (entry?.secretDerivation !== SECRET_DERIVATION || !entry?.pda || !entry?.lpSecret) continue;
    const expected = deriveLpSecret({ seed, domain, programId, requestPda: entry.pda });
    const actual = Buffer.from(entry.lpSecret.replace(/^0x/, ''), 'hex');
    if (!expected.equals(actual)) mismatches.push(id);
  }
  return mismatches;
}
