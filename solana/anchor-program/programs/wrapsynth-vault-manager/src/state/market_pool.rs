use anchor_lang::prelude::*;

/// Fixed-width accumulator bucket used by the endogenous market-risk oracle.
///
/// The program accrues the exact pre-state price/liquidity integral into these
/// buckets before every state transition. Because all swaps and liquidity moves
/// are protocol instructions (rather than external unobservable AMM CPIs), the
/// time integral is exact up to the small boundary proration in `sample_window`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default)]
pub struct RiskBucket {
    /// Bucket index: floor(unix_timestamp / bucket_width). Zero/negative means empty.
    pub index: i64,
    /// Σ spot_price(collateral per 1e8 wsXMR) × elapsed_seconds inside this bucket.
    pub price_integral: u128,
    /// Σ elapsed_seconds×2^64 / total_shares inside this bucket. Saturated when empty.
    pub inverse_liquidity_integral_q64: u128,
}

impl RiskBucket {
    pub const LEN: usize = 8 + 16 + 16;
}

pub const RISK_BUCKET_COUNT: usize = 32;

/// Program-owned constant-product wsXMR/collateral market and its endogenous
/// risk oracle. This is deliberately not an Orca/Uniswap clone: Solana cannot
/// observe external pool history natively, so the protocol uses its own fully
/// instrumented full-range market. Every swap/liquidity transition accrues the
/// pre-transition state before mutating reserves.
#[account]
pub struct MarketPool {
    pub collateral_mint: Pubkey,
    pub wsxmr_mint: Pubkey,
    /// SPL token account holding the pool collateral leg; authority = this PDA.
    pub collateral_vault: Pubkey,
    /// Token-2022 account holding the pool wsXMR leg; authority = this PDA.
    pub wsxmr_vault: Pubkey,
    /// Collateral token account holding wsXMR escrowed in unfulfilled co-LP
    /// requests (despite the legacy field name, this is a wsXMR account).
    pub colp_request_escrow: Pubkey,

    pub collateral_reserve: u64,
    pub wsxmr_reserve: u64,
    pub total_shares: u128,

    /// Current open co-LP shares. Included in total_shares; tracked separately
    /// for transparency/concentration checks.
    pub protocol_colp_shares: u128,

    /// Pool creation timestamp; risk windows are unavailable before they have fully elapsed.
    pub created_at: i64,
    /// Last timestamp through which risk buckets have been accrued.
    pub last_update: i64,
    /// Width of one risk bucket in seconds. Chosen at initialization as
    /// ceil(long_window/32), so the ring covers the long window plus boundary slack while staying inside Solana BPF stack/account limits.
    pub bucket_width: i64,
    /// TWAP/risk windows in seconds: short, medium, long.
    pub twap_windows: [u32; 3],
    /// Minimum harmonic share liquidity required in every window (and currently).
    pub min_liquidity: u128,
    /// Minimum current balanced pool depth, denominated in collateral base units,
    /// valuing wsXMR conservatively at the weakest window price.
    pub min_depth_value: u64,

    /// Ring of fixed-width buckets. `bucket_width` is selected so this covers
    /// at least the long window plus boundary slack.
    pub buckets: [RiskBucket; RISK_BUCKET_COUNT],
    pub bump: u8,
}

impl MarketPool {
    pub const LEN: usize = 8
        + 32 * 5
        + 8 * 2
        + 16 * 2
        + 8 * 3
        + 4 * 3
        + 16
        + 8
        + RiskBucket::LEN * RISK_BUCKET_COUNT
        + 1
        + 64; // alignment/future-proofing slack
}
