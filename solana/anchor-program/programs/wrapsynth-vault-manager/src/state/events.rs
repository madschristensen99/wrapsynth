use anchor_lang::prelude::*;

use super::{BurnRequest, MintRequest};

// Compact canonical lifecycle events. Solana account state remains the source
// of truth; these events carry the same transition information indexers need
// without forcing them to reconstruct every transition from instructions.
pub const MINT_EVENT_INITIATED: u8 = 1;
pub const MINT_EVENT_KEY_PROVIDED: u8 = 2;
pub const MINT_EVENT_READY: u8 = 3;
pub const MINT_EVENT_SECRET_REVEALED: u8 = 4;
pub const MINT_EVENT_FINALIZED: u8 = 5;
pub const MINT_EVENT_CANCELLED: u8 = 6;
pub const MINT_EVENT_KEY_CANCELLED: u8 = 7;
pub const MINT_EVENT_EXPIRED_READY: u8 = 8;
pub const MINT_EVENT_ABANDONED: u8 = 9;
pub const MINT_EVENT_PARKED_RECLAIMED: u8 = 10;
pub const MINT_EVENT_GRIEFING_CLAIMED: u8 = 11;
pub const MINT_EVENT_UNCLAIMED_SWEPT: u8 = 12;

pub const BURN_EVENT_REQUESTED: u8 = 1;
pub const BURN_EVENT_PROPOSED: u8 = 2;
pub const BURN_EVENT_COMMITTED: u8 = 3;
pub const BURN_EVENT_SECRET_REVEALED: u8 = 4;
pub const BURN_EVENT_COMPLETED: u8 = 5;
pub const BURN_EVENT_SLASHED: u8 = 6;
pub const BURN_EVENT_CANCELLED: u8 = 7;
pub const BURN_EVENT_PROPOSAL_DECLINED: u8 = 8;
pub const BURN_EVENT_ABANDONED: u8 = 9;
pub const BURN_EVENT_FORCE_SETTLED: u8 = 10;
pub const BURN_EVENT_ABANDONED_EXPIRED: u8 = 11;
pub const BURN_EVENT_MARKET_SETTLED: u8 = 12;
pub const BURN_EVENT_COMMIT_PARKED: u8 = 13;
pub const BURN_EVENT_SLASH_CLAIM_EXPIRED: u8 = 14;

#[event]
pub struct MintLifecycleEvent {
    pub request_id: [u8; 32],
    pub vault: Pubkey,
    pub initiator: Pubkey,
    pub recipient: Pubkey,
    pub action: u8,
    pub xmr_amount: u64,
    pub wsxmr_amount: u64,
    pub timeout: i64,
}

#[event]
pub struct BurnLifecycleEvent {
    pub request_id: [u8; 32],
    pub vault: Pubkey,
    pub user: Pubkey,
    pub action: u8,
    pub xmr_amount: u64,
    pub wsxmr_amount: u64,
    pub deadline: i64,
}

pub fn emit_mint_lifecycle(request: &MintRequest, action: u8) {
    emit!(MintLifecycleEvent {
        request_id: request.request_id,
        vault: request.lp_vault,
        initiator: request.initiator,
        recipient: request.recipient,
        action,
        xmr_amount: request.xmr_amount,
        wsxmr_amount: request.wsxmr_amount,
        timeout: request.timeout,
    });
}

pub fn emit_burn_lifecycle(request: &BurnRequest, action: u8) {
    emit!(BurnLifecycleEvent {
        request_id: request.request_id,
        vault: request.lp_vault,
        user: request.user,
        action,
        xmr_amount: request.xmr_amount,
        wsxmr_amount: request.wsxmr_amount,
        deadline: request.deadline,
    });
}
