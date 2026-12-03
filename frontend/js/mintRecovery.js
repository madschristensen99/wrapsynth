/**
 * Mint Recovery Module — reclaim XMR from an LP-viewable mint deposit.
 *
 * Mint deposits are LP-VIEWABLE:
 *   deposit = ( view = lpSpendPub , spend = userPub + lpSpendPub )
 *   private view key  = LE(lpSecret mod L)
 *   private spend key = LE((userSecret + lpSecret) mod L)
 *
 * Both userSecret and lpSecret are big-endian EVM uint256 scalars verified on-chain
 * against their respective commitments and compressed Ed25519 public keys.
 */

import { combineSpendKeys, toLeHex } from './burnSweep.js?v=3.74';

const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;

/**
 * Derive the expected mint deposit address from the combined keys, so the user can
 * confirm they're about to sweep the right address before broadcasting.
 *
 * @param {string} userSecretHex - User's mint secret (0x hex, big-endian)
 * @param {string} lpSecretHex - LP's revealed secret (0x hex, big-endian)
 * @returns {Promise<string>} Expected Monero deposit address
 */
export async function deriveMintDepositAddress(userSecretHex, lpSecretHex) {
    const ed = await import('https://esm.sh/@noble/ed25519@2.1.0');
    const Point = ed.ExtendedPoint || ed.Point;

    const userSecret = BigInt(userSecretHex) % ED25519_L;
    const lpSecret = BigInt(lpSecretHex) % ED25519_L;
    const combined = (userSecret + lpSecret) % ED25519_L;

    const lpSpendPub = Point.BASE.multiply(lpSecret).toRawBytes();         // view pub
    const combinedSpend = Point.BASE.multiply(combined).toRawBytes();    // spend pub

    const { deriveMoneroAddress } = await import('./moneroCrypto.js?v=3.74');
    return deriveMoneroAddress(combinedSpend, lpSpendPub, true);
}

/**
 * Get the combined keys for manual import into a Monero GUI/CLI wallet.
 * Both keys are reduced mod L and formatted as little-endian 32-byte hex.
 *
 * @param {string} userSecretHex - User's mint secret (0x hex, big-endian)
 * @param {string} lpSecretHex - LP's revealed secret (0x hex, big-endian)
 * @returns {{spendKey: string, viewKey: string}}
 */
export function getMintKeysForImport(userSecretHex, lpSecretHex) {
    const lpReduced = BigInt(lpSecretHex) % ED25519_L;
    return {
        spendKey: combineSpendKeys(userSecretHex, lpSecretHex, false),
        viewKey: toLeHex('0x' + lpReduced.toString(16).padStart(64, '0')),
    };
}
