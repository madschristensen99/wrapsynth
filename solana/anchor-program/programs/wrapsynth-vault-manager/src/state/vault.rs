use anchor_lang::prelude::*;

use crate::constants::MAX_WHITELISTED_MINTERS;

#[account]
pub struct Vault {
    /// LP owner of this vault
    pub lp_address: Pubkey,
    /// Idle collateral base units held by the vault escrow — includes locked_collateral.
    /// Deployed co-LP collateral is tracked separately in deployed_collateral.
    pub collateral_amount: u64,
    /// Collateral reserved for pending burns/mints (still inside collateral_amount)
    pub locked_collateral: u64,
    /// Portion of locked_collateral reserved specifically for in-flight burn
    /// requests. Kick/cure accounting counts this reserve as backing because the
    /// corresponding debt remains in obligations until the burn resolves.
    pub burn_locked_collateral: u64,
    /// Normalized debt: actual_debt = normalized_debt * global_debt_index / 1e18
    pub normalized_debt: u64,
    /// Reserved capacity for pending mints (not liquidatable)
    pub pending_debt: u64,
    /// wsXMR debt reserved by non-terminal burn requests. Debt is reduced only
    /// at settlement, so this separate cumulative reservation prevents parallel
    /// burns from exceeding the vault's actual debt.
    pub pending_burn_debt: u64,
    /// wsXMR debt reserved by abandoned proposed burns awaiting late user claim
    /// or 30-day permissionless expiry. Excluded from circulating auction/repay/
    /// redeem debt so single-LP auctions cannot deadlock and abandoned liability
    /// remains backed until claimed or expired.
    pub abandoned_burn_debt: u64,
    /// LP-declared par rate: lamports of collateral per 1e8 wsXMR. Defines mint
    /// capacity, coverage, and par settlement — the oracle-free replacement for
    /// price-derived collateral ratios (EVM thresholdSharesPerWsxmr parity).
    pub threshold_lamports_per_wsxmr: u128,
    /// LP-configured absolute max single mint size in wsXMR (0 = no limit)
    /// (EVM maxMintWsxmr parity — replaces the price-relative max_mint_bps)
    pub max_mint_wsxmr: u64,
    /// SOL lamports required per mint request (anti-spam griefing deposit)
    pub mint_griefing_deposit: u64,
    /// Fee LP charges for minting (basis points, max 1000)
    pub mint_fee_bps: u16,
    /// Reward LP pays to incentivize burning (basis points, max 1000)
    pub burn_reward_bps: u16,
    /// Incremented on auction open to invalidate all pending burns
    pub liquidation_nonce: u64,
    /// Incremented on auction open to invalidate all pending mints
    pub mint_nonce: u64,
    /// LP-configurable minimum burn amount (0 = use global default)
    pub min_burn_amount: u64,
    /// Number of currently active (non-terminal) burn requests
    pub active_burn_count: u32,
    /// Number of mints in READY state — blocks state-changing vault ops until resolved
    pub pending_mint_count: u32,
    /// LP-configured mint request timeout in seconds (EVM mintTimeoutBlocks parity)
    pub mint_timeout_seconds: i64,
    /// LP-configured burn request timeout in seconds (EVM burnTimeoutBlocks parity)
    pub burn_timeout_seconds: i64,
    /// Whitelisted minters that bypass the griefing deposit (EVM whitelistedMinters parity)
    pub whitelisted_minters: [Pubkey; MAX_WHITELISTED_MINTERS],
    /// Number of entries in whitelisted_minters
    pub whitelisted_minter_count: u32,
    /// Collateral base units currently deployed in co-LP positions. In the
    /// deployed-vs-idle model this is NOT included in collateral_amount.
    pub deployed_collateral: u64,
    /// wsXMR leg currently deployed in co-LP positions (owned by position users,
    /// tracked for transparency; never netted against debt before unwind).
    pub deployed_wsxmr: u64,
    /// Aggregate pool shares attributable to this vault's co-LP positions.
    pub co_lp_shares: u128,
    /// LP's preferred max co-LP range width in basis points (EVM maxCoLPRangeBps parity)
    pub max_co_lp_range_bps: u16,
    /// A kick/auction is live on this vault — new mints/burns/withdrawals revert
    pub kick_active: bool,
    /// Vault froze after an inconclusive auction — only repay_debt,
    /// deposit_collateral, reauction and backstop_vault remain
    pub frozen: bool,
    /// One-shot retry flag: true once a frozen vault has been reauctioned
    pub reauction_used: bool,
    /// Timestamp of the last kick resolution — enforces KICK_COOLDOWN_SECONDS
    pub last_kick_resolved: i64,
    /// Timestamp of the latest holder force-settle/slash. While recent and the
    /// idle redemption buffer is below floor, anyone may recall this vault's
    /// co-LP collateral back to idle escrow (H1 holder-exit forcing function).
    pub last_forced_exit_at: i64,
    pub active: bool,
    pub bump: u8,
}

impl Vault {
    /// 8 disc + 32 + 8*6 + 16 (threshold) + 2*2 + 3*4 + 2*8 (timeouts)
    /// + 32*32 (whitelist) + 8+8+16 (deployed/shares) + 2 (max range)
    /// + flags + slack
    pub const LEN: usize = 1280;
}
