/**
 * Historical transaction-calldata secret recovery for vanished MintRequest /
 * BurnRequest PDAs (defense in depth alongside the on-chain 7-day close grace).
 *
 * All three secret-revealing instructions take a single `[u8; 32]` argument
 * immediately following the 8-byte Anchor discriminator:
 *   - reveal_secret(secret: [u8; 32])
 *   - claim_slashed_collateral(user_secret: [u8; 32])
 *   - resolve_declined_proposal(user_secret: [u8; 32])
 */
import crypto from 'crypto';
import anchor from '@coral-xyz/anchor';
import { PublicKey } from '@solana/web3.js';

const ZERO32 = Buffer.alloc(32);

export function anchorDiscriminator(ixName) {
  return crypto
    .createHash('sha256')
    .update(`global:${ixName}`)
    .digest()
    .subarray(0, 8);
}

function decodeIxData(raw) {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (typeof raw === 'string') {
    try {
      return Buffer.from(anchor.utils.bytes.bs58.decode(raw));
    } catch {
      return null;
    }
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
    const disc = data.subarray(0, 8);
    if (!discriminators.some((d) => disc.equals(d))) continue;
    const secret = Buffer.from(data.subarray(8, 40));
    if (secret.length === 32 && !secret.equals(ZERO32)) {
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
