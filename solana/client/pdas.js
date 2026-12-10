// pdas.js — PDA seeds, derivations, and request-ID hashing.
// Request IDs are client-chosen unique identifiers; the chain enforces only
// nonzero uniqueness through PDA init. The hash helpers remain a convenient
// domain-separated way to derive those IDs from user/vault/amount plus a local nonce.

import { PublicKey } from '@solana/web3.js';
import { keccak_256 } from '@noble/hashes/sha3';

export const SEEDS = {
  globalState: Buffer.from('global_state'),
  wsxmrMint: Buffer.from('wsxmr_mint'),
  programCollateral: Buffer.from('program_collateral'),
  vault: Buffer.from('vault'),
  vaultCollateral: Buffer.from('vault_collateral'),
  pendingReturns: Buffer.from('pending_returns'),
  mintRequest: Buffer.from('mint_request'),
  burnRequest: Buffer.from('burn_request'),
  solEscrow: Buffer.from('sol_escrow'),
  coLpPosition: Buffer.from('co_lp_position'),
  coLpPositionMint: Buffer.from('co_lp_position_mint'),
  coLpRequest: Buffer.from('co_lp_request'),
  auction: Buffer.from('auction'),
  auctionBond: Buffer.from('auction_bond'),
  marketPool: Buffer.from('market_pool'),
  marketCollateralVault: Buffer.from('market_collateral_vault'),
  marketWsxmrVault: Buffer.from('market_wsxmr_vault'),
  coLpRequestEscrow: Buffer.from('co_lp_request_escrow'),
  vaultAllowlist: Buffer.from('vault_allowlist'),
};

export const findPda = (seeds, programId) =>
  PublicKey.findProgramAddressSync(seeds, programId)[0];

export const globalStatePda = (pid) => findPda([SEEDS.globalState], pid);
export const wsxmrMintPda = (pid) => findPda([SEEDS.wsxmrMint], pid);
export const collateralEscrowPda = (pid) =>
  findPda([SEEDS.programCollateral], pid);
// Alias retained for call sites that still say "program collateral ata"
export const programCollateralAtaPda = collateralEscrowPda;
export const solEscrowPda = (pid) => findPda([SEEDS.solEscrow], pid);
export const vaultPda = (lp, pid) =>
  findPda([SEEDS.vault, lp.toBuffer()], pid);
export const vaultCollateralEscrowPda = (vault, pid) =>
  findPda([SEEDS.vaultCollateral, vault.toBuffer()], pid);
export const vaultAllowlistPda = (lp, pid) =>
  findPda([SEEDS.vaultAllowlist, lp.toBuffer()], pid);
// Alias retained for call sites that still say "vault collateral ata"
export const vaultCollateralAtaPda = vaultCollateralEscrowPda;
export const pendingReturnsPda = (owner, pid) =>
  findPda([SEEDS.pendingReturns, owner.toBuffer()], pid);
export const mintRequestPda = (requestId, initiator, pid) =>
  findPda([SEEDS.mintRequest, initiator.toBuffer(), Buffer.from(requestId)], pid);
export const burnRequestPda = (requestId, user, pid) =>
  findPda([SEEDS.burnRequest, user.toBuffer(), Buffer.from(requestId)], pid);
export const auctionPda = (vault, pid) =>
  findPda([SEEDS.auction, vault.toBuffer()], pid);
export const auctionBondEscrowPda = (vault, pid) =>
  findPda([SEEDS.auctionBond, vault.toBuffer()], pid);

export function le64(v) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(v));
  return b;
}

export function leI64(v) {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(v));
  return b;
}

/** Mint request ID — keccak(initiator, vault, xmr_amount, commitment, nonce). */
export function mintRequestId(initiator, vault, xmrAmount, commitment, nonce) {
  return Buffer.from(
    keccak_256(
      Buffer.concat([
        initiator.toBuffer(),
        vault.toBuffer(),
        le64(xmrAmount),
        Buffer.from(commitment),
        le64(nonce),
      ])
    )
  );
}

/** Burn request ID — keccak(user, vault, wsxmr_amount, nonce). */
export function burnRequestId(user, vault, wsxmrAmount, nonce) {
  return Buffer.from(
    keccak_256(
      Buffer.concat([
        user.toBuffer(),
        vault.toBuffer(),
        le64(wsxmrAmount),
        le64(nonce),
      ])
    )
  );
}

/** Co-LP request ID — keccak(user, vault, wsxmr_amount, min_collateral, deadline, nonce). */
export function coLpRequestId(user, vault, wsxmrAmount, minCollateralAmount, deadline, nonce) {
  return Buffer.from(
    keccak_256(
      Buffer.concat([
        user.toBuffer(),
        vault.toBuffer(),
        le64(wsxmrAmount),
        le64(minCollateralAmount),
        leI64(deadline),
        le64(nonce),
      ])
    )
  );
}

export const coLpRequestPda = (requestId, user, pid) =>
  findPda([SEEDS.coLpRequest, user.toBuffer(), Buffer.from(requestId)], pid);
export const coLpPositionPda = (vault, user, nonce, pid) =>
  findPda([SEEDS.coLpPosition, vault.toBuffer(), user.toBuffer(), le64(nonce)], pid);

/** Generate a local collision-resistant nonce for a client-chosen request id.
 * Kept async for compatibility with older callers that awaited a chain read.
 */
let localNonceCounter = 0n;
export async function nextRequestNonce(_program, _globalState) {
  localNonceCounter = (localNonceCounter + 1n) & 0xffffn;
  const bytes = new Uint8Array(8);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 8; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let nonce = 0n;
  for (const b of bytes) nonce = (nonce << 8n) | BigInt(b);
  nonce ^= BigInt(Date.now()) ^ localNonceCounter;
  return nonce === 0n ? 1n : nonce;
}


export const marketPoolPda = (pid) => findPda([SEEDS.marketPool], pid);
export const marketCollateralVaultPda = (pid) => findPda([SEEDS.marketCollateralVault], pid);
export const marketWsxmrVaultPda = (pid) => findPda([SEEDS.marketWsxmrVault], pid);
export const coLpRequestEscrowPda = (pid) => findPda([SEEDS.coLpRequestEscrow], pid);
