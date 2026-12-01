#!/usr/bin/env node
/**
 * Manual recovery utility: sweep XMR from a cancelled burn's shared Monero
 * address back to the LP main wallet. Requires the LP burn-secret file and a
 * user-side state file containing userSecret/viewSecret. Never prints secrets.
 */
import 'dotenv/config';
import fs from 'fs';
import { sweepBurnShared, getAddresses } from './moneroWallet.js';

const requestId = process.argv[2];
const userStatePath = process.argv[3];
const secretsPath = process.argv[4] || 'lp-burn-secrets-base.json';

if (!requestId || !userStatePath) {
  console.error('usage: node recover-burn-shared.js <requestId> <user-state.json> [lp-burn-secrets-base.json]');
  process.exit(1);
}

const lpSecrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
const userState = JSON.parse(fs.readFileSync(userStatePath, 'utf8'));
const burn = lpSecrets[requestId];
if (!burn?.secret) throw new Error('LP secret not found for request');
if (!userState.userSecret) throw new Error('userSecret missing from user state file');

const lpMainAddress = process.env.MONERO_LP_ADDRESS || (await getAddresses()).primary;
const result = await sweepBurnShared({
  userSecretHex: userState.userSecret,
  userViewSecretHex: userState.viewSecret || null,
  lpSecretHex: burn.secret,
  lpMainAddress,
  restoreHeight: Number(process.env.RESTORE_HEIGHT || 0),
});
console.log(JSON.stringify({ swept: result.swept, txHashes: result.txHashes, amount: result.amount?.toString?.() || '0' }, null, 2));
if (!result.swept) process.exit(2);
