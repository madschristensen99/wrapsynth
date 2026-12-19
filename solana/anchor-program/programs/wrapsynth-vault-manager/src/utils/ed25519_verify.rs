#[cfg(not(target_os = "solana"))]
use curve25519_dalek::{constants::ED25519_BASEPOINT_POINT, edwards::EdwardsPoint, scalar::Scalar};
/// Ed25519 secret verification — curve25519-dalek scheme.
///
/// Commitment is computed as:
///   commitment = keccak256(compress(secret · G))
///
/// where:
///   - `secret` is a 32-byte scalar (little-endian, reduced mod L)
///   - `G` is the Ed25519 basepoint
///   - `compress` produces a 32-byte CompressedEdwardsY (little-endian Y coordinate
///     with the high bit encoding the sign of X)
///   - `keccak256` is the standard Ethereum/Solana keccak hash
///
/// This is the canonical Monero public-key format: a compressed Ed25519 point in
/// little-endian exactly matches Monero's encoding, so the same secret derives the
/// same Monero address on the XMR side.
///
/// NOTE: This does NOT mirror the EVM `MintFacet.sol` / `BurnFacet.sol` scheme,
/// which uses `keccak256(abi.encodePacked(uint256(px), uint256(py)))` over the
/// 64-byte big-endian affine pair. The two schemes produce different preimages
/// and therefore different commitments. All off-chain generators (LP server,
/// frontend) must use this 32-byte compressed scheme to verify on Solana.
use sha3::{Digest, Keccak256};

/// The Ed25519 basepoint, compressed (y = 4/5 mod p, little-endian).
/// `compress(G)` in canonical form — a constant 32-byte value.
/// Only referenced by the `target_os = "solana"` syscall path.
#[allow(dead_code)]
const ED25519_BASE_COMPRESSED: [u8; 32] = [
    0x58, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
    0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
];

/// Compute `compress(secret · G)` — the 32-byte compressed Ed25519 public point.
///
/// On-chain (`target_os = "solana"`) this is done with the `sol_curve_multiscalar_mul`
/// native syscall, which is cheap and returns the compressed point directly.
/// In-curve `scalar * G` via curve25519-dalek exceeds the SBF compute budget
/// (software field math) and its windowed table paths overflow the 4KB stack.
/// Off-chain (tests / tools) we use curve25519-dalek directly.
#[cfg(target_os = "solana")]
fn basepoint_compress(secret: &[u8; 32]) -> Option<[u8; 32]> {
    use anchor_lang::solana_program::syscalls::sol_curve_multiscalar_mul;
    const CURVE25519_EDWARDS: u64 = 0;
    // `sol_curve_multiscalar_mul` enforces canonical scalar encoding (< L) via
    // `Scalar::from_canonical_bytes`; non-canonical scalars return rc != 0.
    let mut out = [0u8; 32];
    let rc = unsafe {
        sol_curve_multiscalar_mul(
            CURVE25519_EDWARDS,
            secret.as_ptr(),
            ED25519_BASE_COMPRESSED.as_ptr(),
            1,
            out.as_mut_ptr(),
        )
    };
    if rc == 0 {
        Some(out)
    } else {
        None
    }
}

#[cfg(not(target_os = "solana"))]
fn basepoint_compress(secret: &[u8; 32]) -> Option<[u8; 32]> {
    let scalar: Option<Scalar> = Scalar::from_canonical_bytes(*secret).into();
    let point: EdwardsPoint = ED25519_BASEPOINT_POINT * scalar?;
    Some(point.compress().to_bytes())
}

/// Known-answer test vector — canonical scalar (< L) reduced from
/// `0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef` (LE mod L)
/// so both the host `from_canonical_bytes` path and the on-chain
/// `sol_curve_multiscalar_mul` syscall accept the exact same 32-byte secret and
/// produce `TEST_VECTOR_COMMITMENT`.
pub const TEST_VECTOR_SECRET_UNREDUCED: [u8; 32] = [
    0x12, 0x34, 0x56, 0x78, 0x90, 0xab, 0xcd, 0xef, 0x12, 0x34, 0x56, 0x78, 0x90, 0xab, 0xcd, 0xef,
    0x12, 0x34, 0x56, 0x78, 0x90, 0xab, 0xcd, 0xef, 0x12, 0x34, 0x56, 0x78, 0x90, 0xab, 0xcd, 0xef,
];

/// Canonical mod-L reduction of `TEST_VECTOR_SECRET_UNREDUCED` (little-endian, < L).
pub const TEST_VECTOR_SECRET: [u8; 32] = [
    0x1c, 0x9d, 0xe4, 0x62, 0x1f, 0x40, 0xcc, 0x1e, 0x5a, 0xa0, 0xcb, 0x8e, 0x63, 0x01, 0x9c, 0xcb,
    0x11, 0x34, 0x56, 0x78, 0x90, 0xab, 0xcd, 0xef, 0x12, 0x34, 0x56, 0x78, 0x90, 0xab, 0xcd, 0x0f,
];

/// Commitment generated from TEST_VECTOR_SECRET using the dalek compressed scheme.
/// This value was produced by `compute_commitment(&TEST_VECTOR_SECRET)`.
pub const TEST_VECTOR_COMMITMENT: [u8; 32] = [
    0xda, 0x3d, 0xb2, 0xd5, 0xb6, 0x1d, 0x1c, 0xa3, 0xb1, 0x1f, 0x21, 0xe7, 0x47, 0xb2, 0xe5, 0xc6,
    0x3b, 0x27, 0x66, 0x04, 0xa7, 0xe3, 0xe1, 0xcf, 0x98, 0x7b, 0x70, 0x41, 0x18, 0x64, 0xc8, 0x78,
];

/// Compute keccak256(compress(secret · G)) on the Ed25519 basepoint.
/// Returns the 32-byte commitment hash.
pub fn compute_commitment(secret: &[u8; 32]) -> [u8; 32] {
    match basepoint_compress(secret) {
        Some(compressed) => {
            // Compress → 32 bytes: Y in little-endian, bit 255 = X sign bit
            let mut hasher = Keccak256::new();
            hasher.update(&compressed);
            hasher.finalize().into()
        }
        // syscall unavailable → commitment that can't match any real value
        None => [0u8; 32],
    }
}

/// Verify a secret against a stored commitment.
/// Returns true iff keccak256(compress(secret * G)) == commitment.
pub fn mul_verify(secret: &[u8; 32], commitment: &[u8; 32]) -> bool {
    let computed = compute_commitment(secret);
    computed == *commitment
}

/// Verify a secret against a stored compressed Ed25519 public key.
/// Returns true iff compress(secret * G) == public_key.
/// Used on the burn side to verify the user's Monero spend key half on slash /
/// decline paths (mirrors the EVM's compressPoint comparison).
pub fn verify_public_key(secret: &[u8; 32], public_key: &[u8; 32]) -> bool {
    match basepoint_compress(secret) {
        Some(compressed) => &compressed == public_key,
        None => false,
    }
}

/// L - 1, little-endian (L = order of the prime-order Ed25519 subgroup).
const ED25519_L_MINUS_ONE: [u8; 32] = [
    0xec, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
];

/// Compute `compress(scalar * P)` for a caller-supplied compressed point.
#[cfg(target_os = "solana")]
fn point_mul(scalar: &[u8; 32], point: &[u8; 32]) -> Option<[u8; 32]> {
    use anchor_lang::solana_program::syscalls::sol_curve_multiscalar_mul;
    const CURVE25519_EDWARDS: u64 = 0;
    let mut out = [0u8; 32];
    let rc = unsafe {
        sol_curve_multiscalar_mul(
            CURVE25519_EDWARDS,
            scalar.as_ptr(),
            point.as_ptr(),
            1,
            out.as_mut_ptr(),
        )
    };
    (rc == 0).then_some(out)
}

#[cfg(not(target_os = "solana"))]
fn point_mul(scalar: &[u8; 32], point: &[u8; 32]) -> Option<[u8; 32]> {
    let scalar: Option<Scalar> = Scalar::from_canonical_bytes(*scalar).into();
    let point = curve25519_dalek::edwards::CompressedEdwardsY(*point).decompress()?;
    Some((point * scalar?).compress().to_bytes())
}

/// True iff `point` is a canonical encoding of a non-identity point in the
/// prime-order subgroup, i.e. a key some secret can actually open.
///
/// For such a point (L-1)*P = -P, whose encoding is P with the sign bit flipped.
/// Off-curve input fails to decompress; non-canonical encodings fail because the
/// result is always canonical; torsion and the identity fail because L*T != 0 or
/// because -0 = 0.
pub fn is_valid_public_key(point: &[u8; 32]) -> bool {
    let mut negated = *point;
    negated[31] ^= 0x80;
    point_mul(&ED25519_L_MINUS_ONE, point) == Some(negated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_key_validation_matches_lp_server_rules() {
        use curve25519_dalek::constants::EIGHT_TORSION;
        for n in [1u64, 2, 7, 0xdead_beef] {
            let p = ED25519_BASEPOINT_POINT * Scalar::from(n);
            assert!(is_valid_public_key(&p.compress().to_bytes()));
            assert!(is_valid_public_key(&(-p).compress().to_bytes()));
            for t in &EIGHT_TORSION[1..] {
                assert!(!is_valid_public_key(&(p + t).compress().to_bytes()), "torsioned key");
            }
        }
        for t in &EIGHT_TORSION {
            assert!(!is_valid_public_key(&t.compress().to_bytes()), "small-order key");
        }
        let mut off_curve = [0u8; 32];
        off_curve[0] = 2;
        assert!(!is_valid_public_key(&off_curve));
        assert!(!is_valid_public_key(&[0u8; 32]));
        assert!(!is_valid_public_key(&[0xff; 32]), "non-canonical encoding");
    }

    #[test]
    fn test_vector_matches() {
        let commitment = compute_commitment(&TEST_VECTOR_SECRET);
        assert_eq!(
            commitment, TEST_VECTOR_COMMITMENT,
            "On-chain commitment does not match known test vector — scheme has drifted"
        );
    }

    #[test]
    fn verify_correct_secret_succeeds() {
        assert!(mul_verify(&TEST_VECTOR_SECRET, &TEST_VECTOR_COMMITMENT));
    }

    #[test]
    fn verify_wrong_secret_fails() {
        let wrong = [0x01u8; 32];
        assert!(!mul_verify(&wrong, &TEST_VECTOR_COMMITMENT));
    }

    #[test]
    fn reject_non_canonical_scalar_matching_sbf_syscall() {
        assert_eq!(
            Scalar::from_bytes_mod_order(TEST_VECTOR_SECRET_UNREDUCED).to_bytes(),
            TEST_VECTOR_SECRET
        );
        assert!(basepoint_compress(&TEST_VECTOR_SECRET_UNREDUCED).is_none());
        assert!(!mul_verify(&TEST_VECTOR_SECRET_UNREDUCED, &TEST_VECTOR_COMMITMENT));
        assert!(basepoint_compress(&[0xffu8; 32]).is_none());
    }
}
