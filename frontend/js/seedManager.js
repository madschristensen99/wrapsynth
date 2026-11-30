export function derivePerMintKeySet(seedPhrase, mintNonce) {
    // Derive unique private spend key: H(seed || nonce) mod L
    const hashInput = toHex(seedPhrase + ':' + mintNonce);
    const hash = keccak256(hashInput);
    const privateSpendKey = bytesToBigInt(hexToBytes(hash)) % ED25519_L;
    
    // Derive private view key from private spend key (Monero style)
    const privateSpendKeyHex = '0x' + privateSpendKey.toString(16).padStart(64, '0');
    let bytes = hexToBytes(privateSpendKeyHex);
    bytes.reverse(); // Little endian
    const privateViewKey = bytesToBigInt(hexToBytes(keccak256(bytes).reverse())) % ED25519_L;
    
    // Generate public keys via Ed25519 scalar multiplication
    const publicSpendKey = Point.BASE.multiply(privateSpendKey, true);
    const publicViewKey = Point.BASE.multiply(privateViewKey, true);
    
    const commitment = generateCommitment(privateSpendKey);
    
    return {
        privateSpendKey,
        publicSpendKey: publicSpendKey.toRawBytes(),
        privateViewKey,
        publicViewKey: publicViewKey.toRawBytes(),
        commitment,
        secret: '0x' + privateSpendKey.toString(16).padStart(64, '0')
    };
}