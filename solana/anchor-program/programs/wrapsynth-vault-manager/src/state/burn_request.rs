use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum BurnStatus {
    Invalid,
    /// Step 1: wsXMR burned, collateral locked (not escrowed, still liquidatable)
    Requested,
    /// Step 2: LP proposed secretHash (waiting for user confirmation)
    Proposed,
    /// Step 3: User confirmed Monero lock (slashing timer T2 starts)
    Committed,
    /// Step 4: LP revealed secret, locked collateral released
    Completed,
    /// LP failed to reveal secret after user confirmation
    Slashed,
    /// Cancelled before user confirmation
    Cancelled,
}

impl Default for BurnStatus {
    fn default() -> Self {
        BurnStatus::Invalid
    }
}

#[account]
pub struct BurnRequest {
    pub request_id: [u8; 32],
    pub user: Pubkey,
    pub lp_vault: Pubkey,
    /// wsXMR burned (8 decimals)
    pub wsxmr_amount: u64,
    /// Equivalent XMR atomic units (12 decimals)
    pub xmr_amount: u64,
    /// Base collateral locked for this burn
    pub locked_collateral: u64,
    /// Extra collateral locked as burn reward
    pub reward_collateral: u64,
    /// User's Ed25519 commitment: keccak256(compress(secret · G))
    pub user_claim_commitment: [u8; 32],
    /// User's compressed Ed25519 public spend key (for Monero address derivation + slash verification)
    pub user_public_key: [u8; 32],
    /// User's Ed25519 public view key (x-coordinate)
    pub user_view_key: [u8; 32],
    /// Vault threshold snapshot at request time (par settlement rate for
    /// slashes, lamports per 1e8 wsXMR — EVM thresholdAtRequest parity)
    pub threshold_at_request: u128,
    /// Hash of LP's secret (set in propose_hash)
    pub secret_hash: [u8; 32],
    /// LP's Ed25519 public spend key (x-coordinate) — set at propose_hash
    pub lp_public_spend_key: [u8; 32],
    /// Reserved layout slot. Burn payout addresses use the user's view key;
    /// the legacy LP public-view-key argument was meaningless and is not stored.
    pub reserved_lp_public_view_key: [u8; 32],
    /// LP's revealed Ed25519 secret (set by reveal_burn_secret / finalize_burn)
    pub revealed_secret: [u8; 32],
    /// User's revealed Ed25519 spend secret. This is distinct from the LP secret:
    /// slash/decline claims must persist it on-chain so the LP can sweep back XMR.
    pub user_secret: [u8; 32],
    /// Collateral claim deferred by auction-time resolution until the user reveals
    /// user_secret. Zero once claimed or when no auction claim exists.
    pub auction_slash_claim: u64,
    /// Deadline unix timestamp
    pub deadline: i64,
    /// Snapshot of vault liquidation nonce at creation
    pub vault_liquidation_nonce: u64,
    /// Normalized debt amount deducted at settlement (0 until then — debt is NOT
    /// reduced at request time, eliminating index-shift debt inflation bugs)
    pub normalized_debt_amount: u64,
    /// True when the LP abandoned a PROPOSED burn — the user's wsXMR remains
    /// claimable via resolve_declined_proposal (requires userSecret reveal)
    pub abandoned: bool,
    pub status: BurnStatus,
    pub bump: u8,
    /// AMM settlement price when the burn was requested; zero if the pool had no
    /// usable history. Appended last so existing field offsets do not move.
    pub amm_price_at_request: u128,
}

impl BurnRequest {
    /// 8 disc + 3*32 (ids) + 4*8 (amounts) + 9*32 (commitments/keys/secrets)
    /// + 8 (deadline) + 8 (nonce) + 8 (normalized) + 1 (abandoned) + 1 (status)
    /// + 1 (bump) + 16 (AMM price) + padding = ~460 → 512 for safety
    pub const LEN: usize = 512;
}
