use anchor_lang::prelude::*;

/// A full-range co-market-making position in the protocol-owned wsXMR/collateral
/// pool. The LP vault supplies the collateral leg and the user supplies the
/// wsXMR leg at entry. Ownership is economic rather than asset-specific: at
/// unwind the position value is split 50/50 at the short-window TWAP, with the
/// vault share favoring collateral and the user share favoring wsXMR only as
/// the residual balancing asset. Accrued input-token fees split 50/50 in kind.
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
    /// Risk-weighted external liquidity credit attributable to this position.
    /// Zero for LP self-opens; discounted for user-requested positions.
    pub oracle_credit: u128,
    /// Market collateral fee index checkpoint at position open.
    pub collateral_fee_index_checkpoint: u128,
    /// Market wsXMR fee index checkpoint at position open.
    pub wsxmr_fee_index_checkpoint: u128,
}

impl CoLPPosition {
    pub const LEN: usize = 8 + 32 + 32 + 8 + 8 + 16 + 8 + 8 + 1 + 1 + 16 + 16 + 16;
}
