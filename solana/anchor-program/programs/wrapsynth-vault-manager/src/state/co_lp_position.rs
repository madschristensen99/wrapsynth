use anchor_lang::prelude::*;

/// A full-range co-market-making position in the protocol-owned wsXMR/collateral
/// pool. The LP vault supplies the collateral leg and the user supplies the
/// wsXMR leg. Shares are jointly owned; unwind proceeds in each token split
/// 50/50, with the vault's wsXMR half burned against debt first.
#[account]
pub struct CoLPPosition {
    /// LP vault that supplied the collateral leg
    pub vault: Pubkey,
    /// User that supplied the wsXMR leg
    pub user: Pubkey,
    /// Collateral base units originally deployed from the vault
    pub collateral_original: u64,
    /// wsXMR base units originally deployed by the user
    pub wsxmr_original: u64,
    /// Pool shares jointly owned by this position
    pub liquidity: u128,
    /// Unix timestamp of position creation
    pub created_at: i64,
    /// Nonce used in the PDA seed (global request nonce at creation)
    pub nonce: u64,
    /// True while the position is open. The account is retained for indexing/audit.
    pub active: bool,
    pub bump: u8,
}

impl CoLPPosition {
    pub const LEN: usize = 8 + 32 + 32 + 8 + 8 + 16 + 8 + 8 + 1 + 1 + 32;
}
