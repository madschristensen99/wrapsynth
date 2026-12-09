// wsol.js — transparent Wrapped SOL (NATIVE_MINT) helpers shared by Node
// clients, LP scripts, and the browser SDK bundle.
//
// When collateralMint is canonical WSOL (So11111111111111111111111111111111111111112),
// callers can wrap only the native SOL deficit into the user's WSOL ATA before
// a deposit/swap/kick and close the WSOL ATA after a withdraw/unwind/bid/swap-out
// so the user pays and receives native SOL in a single atomic transaction.

import { PublicKey, SystemProgram } from '@solana/web3.js';
import {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  createCloseAccountInstruction,
} from '@solana/spl-token';

export { NATIVE_MINT };

export function isNativeWsol(mint) {
  if (!mint) return false;
  try {
    const pk = mint instanceof PublicKey ? mint : new PublicKey(mint);
    return pk.equals(NATIVE_MINT);
  } catch {
    return false;
  }
}

export function wsolAtaOf(owner) {
  return getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID);
}

/**
 * Instructions to ensure `owner`'s WSOL ATA exists and holds at least
 * `amountLamports` by transferring only the deficit from native SOL and calling
 * `SyncNative`. Returns `[]` if `mint` is not `NATIVE_MINT`.
 */
export function wrapSolInstructions(owner, amountLamports, mint = NATIVE_MINT, existingWsolBalance = 0n) {
  if (!isNativeWsol(mint)) return [];
  const need = BigInt(amountLamports);
  const have = BigInt(existingWsolBalance);
  const ata = wsolAtaOf(owner);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(
      owner,
      ata,
      owner,
      NATIVE_MINT,
      TOKEN_PROGRAM_ID
    ),
  ];
  const deficit = need > have ? need - have : 0n;
  if (deficit > 0n) {
    ixs.push(
      SystemProgram.transfer({
        fromPubkey: owner,
        toPubkey: ata,
        lamports: deficit,
      }),
      createSyncNativeInstruction(ata, TOKEN_PROGRAM_ID)
    );
  }
  return ixs;
}

/**
 * Post-instructions to unwrap `owner`'s WSOL ATA back into native SOL (including
 * reclaiming ATA rent) in the same transaction. Returns `[]` if `mint` is not
 * `NATIVE_MINT`.
 */
export function unwrapSolInstructions(owner, mint = NATIVE_MINT) {
  if (!isNativeWsol(mint)) return [];
  const ata = wsolAtaOf(owner);
  return [createCloseAccountInstruction(ata, owner, owner, [], TOKEN_PROGRAM_ID)];
}

/**
 * Pre-instruction ensuring `owner`'s collateral ATA exists (idempotent, no-op
 * when already present). Useful before withdrawals/unwinds when using WSOL so
 * a single transaction can create the ATA, receive WSOL, and immediately close
 * it back to native SOL.
 */
export function ensureCollateralAtaInstruction(payer, owner, mint) {
  const ata = getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
  return createAssociatedTokenAccountIdempotentInstruction(
    payer,
    ata,
    owner,
    mint,
    TOKEN_PROGRAM_ID
  );
}
