/**
 * Browser/Node-shared historical transaction-calldata secret recovery for
 * vanished MintRequest / BurnRequest PDAs.
 *
 * All three user-secret-revealing instructions take a single `[u8; 32]`
 * argument immediately following the 8-byte Anchor discriminator:
 *   - reveal_secret(secret: [u8; 32])
 *   - claim_slashed_collateral(user_secret: [u8; 32])
 *   - resolve_declined_proposal(user_secret: [u8; 32])
 * Mint-side LP recovery additionally scans:
 *   - claim_griefing_deposit(lp_secret: [u8; 32])
 *   - abandon_key_provided_mint(lp_secret: [u8; 32])
 */
import { sha256 } from '@noble/hashes/sha256.js';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';

const ZERO32 = new Uint8Array(32);

export function anchorDiscriminator(ixName) {
  return Uint8Array.from(sha256(new TextEncoder().encode(`global:${ixName}`))).slice(0, 8);
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function decodeIxData(raw) {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw)) return Uint8Array.from(raw);
  if (typeof raw === 'string') {
    try { return bs58.decode(raw); } catch { return null; }
  }
  return null;
}

export function extractSecretFromTx(tx, programIdStr, discriminators) {
  if (!tx || tx.meta?.err) return null;
  const msg = tx.transaction?.message;
  if (!msg) return null;

  const keys = [];
  if (typeof msg.getAccountKeys === 'function') {
    const resolved = msg.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses });
    for (let i = 0; i < resolved.length; i++) keys.push(resolved.get(i)?.toBase58?.() ?? '');
  } else {
    const baseKeys = msg.staticAccountKeys || msg.accountKeys || [];
    for (const k of baseKeys) keys.push(typeof k === 'string' ? k : k.toBase58());
    for (const k of tx.meta?.loadedAddresses?.writable || []) keys.push(typeof k === 'string' ? k : k.toBase58());
    for (const k of tx.meta?.loadedAddresses?.readonly || []) keys.push(typeof k === 'string' ? k : k.toBase58());
  }

  const allIxs = [
    ...(msg.compiledInstructions || msg.instructions || []),
    ...((tx.meta?.innerInstructions || []).flatMap((group) => group.instructions || [])),
  ];

  for (const ix of allIxs) {
    const progIdx = ix.programIdIndex;
    if (progIdx === undefined || keys[progIdx] !== programIdStr) continue;
    const data = decodeIxData(ix.data);
    if (!data || data.length < 40) continue;
    const disc = data.slice(0, 8);
    if (!discriminators.some((d) => bytesEqual(disc, d))) continue;
    const secret = Uint8Array.from(data.slice(8, 40));
    if (secret.length === 32 && !bytesEqual(secret, ZERO32)) {
      return secret;
    }
  }
  return null;
}

export async function recoverSecretFromTxHistory({
  connection,
  programId,
  pda,
  instructionNames,
  limit = 25,
}) {
  const pdaKey = typeof pda === 'string' ? new PublicKey(pda) : pda;
  const programIdStr = typeof programId === 'string' ? programId : programId.toBase58();
  const discriminators = instructionNames.map(anchorDiscriminator);

  const sigs = await connection.getSignaturesForAddress(pdaKey, { limit }, 'confirmed');
  for (const info of sigs) {
    if (info.err) continue;
    const tx = await connection.getTransaction(info.signature, {
      maxSupportedTransactionVersion: 0,
      commitment: 'confirmed',
    });
    const secret = extractSecretFromTx(tx, programIdStr, discriminators);
    if (secret) {
      return { secret, signature: info.signature };
    }
  }
  return null;
}
