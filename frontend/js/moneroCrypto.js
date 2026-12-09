/**
 * Monero cryptography utilities for Farcaster atomic swaps
 * Implements Ed25519 point addition and Monero address derivation
 */

import { keccak256 as viemKeccak256, hexToBytes as viemHexToBytes } from './vendor/viem.js';

// Using @noble/ed25519 for Ed25519 operations
// This is a lightweight, audited library for Ed25519 cryptography
// Install via: <script type="module"> import from CDN

/**
 * Add two Ed25519 points (P_a + P_b)
 * @param {Uint8Array} pointA - First point (32 bytes)
 * @param {Uint8Array} pointB - Second point (32 bytes)
 * @returns {Uint8Array} - Combined point (32 bytes)
 */
export async function addEd25519Points(pointA, pointB) {
    // Import noble/ed25519 dynamically
    const ed = await import('./vendor/noble-ed25519.js');
    
    // Decompress points from compressed Edwards Y coordinates
    const pA = ed.ExtendedPoint.fromHex(pointA);
    const pB = ed.ExtendedPoint.fromHex(pointB);
    
    // Add the points
    const combined = pA.add(pB);
    
    // Return compressed point
    return combined.toRawBytes();
}

/**
 * Derive Monero address from public spend and view keys
 * @param {Uint8Array} publicSpendKey - 32 bytes
 * @param {Uint8Array} publicViewKey - 32 bytes
 * @param {boolean} mainnet - true for mainnet, false for testnet
 * @returns {string} - Monero address
 */
export function deriveMoneroAddress(publicSpendKey, publicViewKey, mainnet = true) {
    // Monero address format:
    // [network_byte][public_spend_key][public_view_key][checksum]
    
    const networkByte = mainnet ? 0x12 : 0x35; // 18 for mainnet, 53 for testnet
    
    // Concatenate: network byte + spend key + view key
    const data = new Uint8Array(1 + 32 + 32);
    data[0] = networkByte;
    data.set(publicSpendKey, 1);
    data.set(publicViewKey, 33);
    
    // Compute checksum (first 4 bytes of Keccak-256 hash)
    const checksum = keccak256(data).slice(0, 4);
    
    // Concatenate data + checksum
    const addressBytes = new Uint8Array(data.length + checksum.length);
    addressBytes.set(data);
    addressBytes.set(checksum, data.length);
    
    // Encode to base58
    return base58Encode(addressBytes);
}

/**
 * Keccak-256 hash (used by Monero)
 * @param {Uint8Array} data
 * @returns {Uint8Array}
 */
function keccak256(data) {
    const hash = viemKeccak256(data);
    return viemHexToBytes(hash);
}

/**
 * Base58 encoding (Monero variant - block-based)
 * Monero splits data into 8-byte blocks, encodes each block independently,
 * and pads with leading '1's to fixed width per block.
 * @param {Uint8Array} data
 * @returns {string}
 */
function base58Encode(data) {
    const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const BLOCK_SIZE = 8;
    const ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11];

    function encodeBlock(block) {
        let num = 0n;
        for (let i = 0; i < block.length; i++) {
            num = num * 256n + BigInt(block[i]);
        }
        let encoded = '';
        while (num > 0n) {
            const remainder = num % 58n;
            num = num / 58n;
            encoded = ALPHABET[Number(remainder)] + encoded;
        }
        // Pad with leading '1's (represents 0 in base58) to fixed block width
        const targetLen = ENCODED_BLOCK_SIZES[block.length];
        while (encoded.length < targetLen) {
            encoded = '1' + encoded;
        }
        return encoded;
    }

    let result = '';
    for (let i = 0; i < data.length; i += BLOCK_SIZE) {
        const block = data.slice(i, i + BLOCK_SIZE);
        result += encodeBlock(block);
    }
    return result;
}

/**
 * Compute Monero deposit address from user and LP public keys.
 *
 * The deposit is LP-VIEWABLE: the view pub is the LP's public view key, so the LP
 * scans the chain for the deposit itself — no user→LP messaging, no HTTP. The LP
 * posts lpPublicViewKey = lpSpendPub (i.e. lpSecret·G), so the deposit's private
 * view key IS lpSecret. When lpSecret is revealed on-chain (claim/abandon paths),
 * the user gets both keys and can sweep with a normal wallet:
 *
 *   deposit = ( view = lpSpendPub , spend = userPub + lpSpendPub )
 *   private view key  = lpSecret            (revealed on-chain in cancel paths)
 *   private spend key = userSecret + lpSecret   (2-of-2 until lpSecret is revealed)
 *
 * @param {string} userCommitment - User's public key P_a (hex string with 0x prefix)
 * @param {string} lpPublicSpendKey - LP's public spend key P_b (hex string with 0x prefix)
 * @param {string} lpPublicViewKey - LP's public view key V_b (LP sets this = lpSpendPub)
 * @returns {Promise<string>} - Monero deposit address
 */
export async function computeDepositAddress(userCommitment, lpPublicSpendKey, lpPublicViewKey) {
    // Remove 0x prefix and convert to Uint8Array
    const userBytes = hexToBytes(userCommitment);
    const lpSpendBytes = hexToBytes(lpPublicSpendKey);
    const lpViewBytes = hexToBytes(lpPublicViewKey);

    // Add the public spend keys: P_combined = P_a + P_b
    const combinedSpendKey = await addEd25519Points(userBytes, lpSpendBytes);

    // View pub = LP's public view key (LP scans the deposit itself)
    const combinedViewKey = lpViewBytes;

    // Derive Monero address
    const address = deriveMoneroAddress(combinedSpendKey, combinedViewKey, true);

    return address;
}

/**
 * Compute Monero burn address from user and LP public keys
 * Combined spend key = user_pub_spend + LP_pub_spend
 * View key = user's public view key (so user can scan with their private view key)
 * @param {string} userPublicKey - User's Ed25519 public spend key (hex, 0x prefix)
 * @param {string} userViewKey - User's Ed25519 public view key (hex, 0x prefix)
 * @param {string} lpPublicSpendKey - LP's Ed25519 public spend key (hex, 0x prefix)
 * @returns {Promise<string>} - Monero address
 */
export async function computeBurnAddress(userPublicKey, userViewKey, lpPublicSpendKey) {
    const userSpendBytes = hexToBytes(userPublicKey);
    const userViewBytes = hexToBytes(userViewKey);
    const lpSpendBytes = hexToBytes(lpPublicSpendKey);
    
    const combinedSpendKey = await addEd25519Points(userSpendBytes, lpSpendBytes);
    const combinedViewKey = userViewBytes;
    
    return deriveMoneroAddress(combinedSpendKey, combinedViewKey, true);
}

/**
 * Validate the Solana mint-side LP key binding before displaying a deposit
 * address. On Solana the commitment is keccak256(compressedLpSpendKey), and the
 * view key must equal the spend key so the later LP secret reveal is also the
 * deposit's private view key.
 */
export function validateMintLpKeyBinding(lpPublicSpendKey, lpPublicViewKey, lpCommitment) {
    try {
        const clean = (v) => String(v || '').replace(/^0x/, '').toLowerCase();
        const spend = clean(lpPublicSpendKey);
        const view = clean(lpPublicViewKey);
        const commitment = clean(lpCommitment);
        if (!/^[0-9a-f]{64}$/.test(spend) || spend !== view || !/^[0-9a-f]{64}$/.test(commitment)) return false;
        return viemKeccak256(hexToBytes(spend)).toLowerCase() === '0x' + commitment;
    } catch {
        return false;
    }
}

/**
 * Verify that a compressed Ed25519 public key (32-byte hex) decompresses to the
 * exact affine point committed in `commitmentHex` (`keccak256(abi.encodePacked(px, py))`).
 * Protects clients from malicious LPs posting mismatched commitments vs spend keys.
 */
export async function verifyPubkeyMatchesCommitment(pubKeyHex, commitmentHex) {
    try {
        if (!pubKeyHex || !commitmentHex) return false;
        const ed = await import('./vendor/noble-ed25519.js');
        const point = ed.ExtendedPoint.fromHex(pubKeyHex.replace(/^0x/, ''));
        const affine = point.toAffine();
        const pxHex = affine.x.toString(16).padStart(64, '0');
        const pyHex = affine.y.toString(16).padStart(64, '0');
        const computed = viemKeccak256('0x' + pxHex + pyHex);
        return computed.toLowerCase() === commitmentHex.toLowerCase();
    } catch {
        return false;
    }
}

/**
 * Convert hex string to Uint8Array
 * @param {string} hex - Hex string (with or without 0x prefix)
 * @returns {Uint8Array}
 */
function hexToBytes(hex) {
    hex = hex.replace(/^0x/, '');
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    return bytes;
}

/**
 * Convert Uint8Array to hex string
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function bytesToHex(bytes) {
    return Array.from(bytes)
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}
