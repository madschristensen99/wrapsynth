use anchor_lang::prelude::*;

#[account]
pub struct PendingReturns {
    pub owner: Pubkey,
    /// Pending collateral token withdrawals
    pub collateral_amount: u64,
    /// Pending SOL (lamport) withdrawals
    pub sol_amount: u64,
    pub bump: u8,
}

impl PendingReturns {
    pub const LEN: usize = 8 + 32 + 8 + 8 + 1 + 7; // = 64
}

/// Initialize or validate a PendingReturns PDA for `owner`.
///
/// Legacy auction resolution could create the correctly seeded account without
/// writing `owner`/`bump`; because the seed itself is the owner's pubkey it is
/// safe and desirable to repair that ownerless shell in place, preserving any
/// balance already credited to it.
pub fn ensure_pending_returns(
    returns: &mut PendingReturns,
    owner: Pubkey,
    bump: u8,
) -> Result<()> {
    if returns.owner == Pubkey::default() {
        returns.owner = owner;
        returns.bump = bump;
    }
    require!(returns.owner == owner, crate::errors::WrapSynthError::Unauthorized);
    require!(returns.bump == bump, crate::errors::WrapSynthError::InvalidValue);
    Ok(())
}
