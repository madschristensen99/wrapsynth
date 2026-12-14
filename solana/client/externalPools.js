// externalPools.js — cluster-config schema for public trading venues.
// These venues are product liquidity, not oracle inputs. Keep validation
// strict enough that a typo cannot silently disable a launch gate.

import { PublicKey } from '@solana/web3.js';

export const EXTERNAL_POOL_VENUES = Object.freeze(['raydium-cpmm', 'pumpswap']);
export const EXTERNAL_POOL_ROLES = Object.freeze(['primary', 'secondary']);
const OPTIONAL_PUBKEY_FIELDS = [
  'ammConfig', 'lpMint', 'vaultA', 'vaultB', 'observation', 'mintA', 'mintB',
  'poolCoinTokenAccount', 'poolPcTokenAccount', 'lpMintAta', 'authority',
];

function assertPubkey(value, label) {
  try { new PublicKey(value); } catch {
    throw new Error(`externalPools entry ${label} is not a valid Solana public key`);
  }
}

export function validateExternalPools(input) {
  if (input == null) return [];
  if (!Array.isArray(input)) throw new Error('externalPools must be an array');
  let primary = 0;
  return input.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`externalPools[${i}] must be an object`);
    }
    if (!EXTERNAL_POOL_VENUES.includes(entry.venue)) {
      throw new Error(`externalPools[${i}] has unknown venue ${JSON.stringify(entry.venue)}`);
    }
    const role = entry.role || 'secondary';
    if (!EXTERNAL_POOL_ROLES.includes(role)) {
      throw new Error(`externalPools[${i}] has unknown role ${JSON.stringify(entry.role)}`);
    }
    if (role === 'primary') primary += 1;
    for (const field of ['programId', 'poolId']) {
      if (!entry[field]) throw new Error(`externalPools[${i}] missing ${field}`);
      assertPubkey(entry[field], `[${i}].${field}`);
    }
    for (const field of OPTIONAL_PUBKEY_FIELDS) {
      if (entry[field] != null) assertPubkey(entry[field], `[${i}].${field}`);
    }
    return { ...entry, role };
  }).map((entry) => {
    if (primary > 1) throw new Error('externalPools must not contain more than one primary venue');
    return entry;
  });
}

export function externalPoolsRoundTrip(rawConfig) {
  const pools = validateExternalPools(rawConfig?.externalPools);
  return JSON.parse(JSON.stringify({ ...rawConfig, externalPools: pools }));
}
