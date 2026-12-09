use anchor_lang::prelude::*;

/// Governance-controlled permission to create one LP vault during capped beta.
/// The account is keyed by LP so vault creation does not consume a scarce global
/// slot and entries can be revoked independently.
#[account]
pub struct VaultAllowlistEntry {
    pub lp: Pubkey,
    pub allowed: bool,
    pub bump: u8,
}

impl VaultAllowlistEntry {
    pub const LEN: usize = 8 + 32 + 1 + 1;
}
