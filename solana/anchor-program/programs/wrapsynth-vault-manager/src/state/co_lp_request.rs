use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum CoLPRequestStatus {
    Invalid,
    Requested,
    Completed,
    Cancelled,
}

impl Default for CoLPRequestStatus {
    fn default() -> Self {
        CoLPRequestStatus::Invalid
    }
}

/// On-chain co-LP open request. The user's wsXMR is escrowed when the request
/// is created; the vault LP fulfills it by supplying the proportional collateral
/// leg. No off-chain signature or trusted keeper authorization is involved.
#[account]
pub struct CoLPRequest {
    pub request_id: [u8; 32],
    pub vault: Pubkey,
    pub user: Pubkey,
    pub wsxmr_amount: u64,
    /// Minimum collateral the user requires the LP to pair. Because fulfillment
    /// uses the pool-proportional exact collateral amount, this is a direct
    /// user-supplied anti-manipulation/fairness floor.
    pub min_collateral_amount: u64,
    pub deadline: i64,
    pub position_nonce: u64,
    pub status: CoLPRequestStatus,
    pub bump: u8,
}

impl CoLPRequest {
    pub const LEN: usize = 8 + 32 + 32 + 32 + 8 + 8 + 8 + 8 + 1 + 1 + 32;
}
