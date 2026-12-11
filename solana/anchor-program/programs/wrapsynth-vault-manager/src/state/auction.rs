use anchor_lang::prelude::*;

/// Bonded-kick Dutch haircut auction.
///
/// Triggering `kick()` requires proven undercoverage against the endogenous
/// market TWAP liquidation threshold (or the vault's declared par threshold
/// when the endogenous market is inactive). Settlement pricing never consults
/// an external oracle — the auction discovers the collateral fraction needed
/// to clear the vault's wsXMR debt.
///
/// Lifecycle (times are unix seconds):
///   1. `kick()` posts a collateral bond into the vault's bond-escrow PDA → GRACE.
///      The LP cancels by restoring effective coverage via `deposit_collateral`
///      or `repay_debt` (bond → vault).
///   2. After `KICK_GRACE_SECONDS`, keepers unwind co-LP positions and resolve
///      in-flight burns, then `open_auction()` snapshots `offered_collateral`
///      (free collateral; mint key bonds excluded) and bumps both nonces.
///   3. During `AUCTION_OPEN_DELAY_SECONDS` bids still revert — the LP may
///      repay debt in full to cancel outright (bond → vault).
///   4. ACTIVE: `X(t)` ascends linearly from `HAIRCUT_FLOOR_BPS` (5%) to
///      `HAIRCUT_START_BPS` (100%) over `AUCTION_DURATION_SECONDS`. First bid
///      wins: bidder burns the vault's full actual debt in wsXMR and receives
///      `X(t)%` of `offered_collateral`. Kicker receives `CHIP_BPS` of the
///      surplus and their bond back: kicks are objectively coverage-gated, so
///      a low clearing fraction is a consequence of beta's high par floor
///      rather than evidence of a wrongful kick.
///   5. ENDED with no bid → `resolve_kick()` freezes the vault and forfeits the
///      bond to the vault. `reauction()` retries discovery once; `backstop_vault()`
///      lets a healthy LP absorb a frozen vault's debt and free collateral.
#[account]
pub struct Auction {
    /// Vault this auction belongs to (one auction per vault)
    pub vault: Pubkey,
    /// Who posted the kick bond
    pub kicker: Pubkey,
    /// Bond held in the bond-escrow PDA (collateral base units)
    pub bond: u64,
    /// Kick timestamp
    pub kick_time: i64,
    /// open_time + OPEN_DELAY + DURATION — no-bid resolution point. Zero until
    /// the auction is actually opened; the price clock must not consume auction
    /// time while keepers are still unwinding positions/resolving burns.
    pub auction_end: i64,
    /// Timestamp when open_auction transitioned the kick. The Dutch price curve
    /// and open delay start here, not at the original kick timestamp.
    pub open_time: i64,
    /// Free collateral snapshotted at open_auction (collateral base units)
    pub offered_collateral: u64,
    /// True once open_auction() ran the grace→auction transition
    pub auction_opened: bool,
    /// True while the kick is unresolved
    pub active: bool,
    /// True when this kick was started via reauction
    pub is_reauction: bool,
    pub bump: u8,
}

/// Auction lifecycle phase: GRACE → OPEN_DELAY → ACTIVE → ENDED.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum KickPhase {
    Grace,
    OpenDelay,
    Active,
    Ended,
}

impl Auction {
    /// 8 disc + 32*2 + 8*5 + 1*4 = 118 → pad to 128
    pub const LEN: usize = 128;
}
