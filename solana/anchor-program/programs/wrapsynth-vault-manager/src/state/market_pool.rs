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
    /// Seconds actually accrued into this bucket. The live bucket is usually
    /// partial; scaling by the full width would bias every TWAP low.
    pub filled_seconds: u32,
}

impl RiskBucket {
    pub const LEN: usize = 8 + 16 + 16 + 4;
}

pub const RISK_BUCKET_COUNT: usize = 32;

/// Program-owned constant-product wsXMR/collateral market and its endogenous
/// risk oracle. This is deliberately not an Orca/Uniswap clone: the deciding
/// requirement is exact internal transition semantics, not a blanket inability
/// to observe external AMMs (Raydium CPMM/CLMM and Meteora DLMM keep on-chain
/// observation buffers). Every swap/liquidity transition accrues the
/// pre-transition state before mutating reserves; multi-window confidence and
/// the harmonic-liquidity gate are the safety rationale.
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
    /// for transparency/concentration checks. Despite the legacy name this is
    /// all position shares, including user-requested positions.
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
    /// Risk-weighted external liquidity credit. Direct LP self-opens contribute
    /// zero; user-requested positions contribute only a discount of their shares
    /// because the vault still supplies the collateral leg.
    pub external_colp_credit: u128,
    /// Deployment-governed hard cap on total wsXMR debt while the endogenous
    /// oracle is inactive. Zero means static-fallback minting is disabled.
    pub bootstrap_debt_cap: u64,
    /// Per-vault wsXMR debt cap while the endogenous oracle is inactive.
    pub bootstrap_vault_debt_cap: u64,
    /// Global wsXMR-denominated mint exposure reserved by unresolved requests.
    /// This prevents parallel pending mints from racing around the bootstrap cap.
    pub pending_mint_debt: u64,
    /// Cumulative collateral-input trading fees per pool share, scaled by
    /// FEE_INDEX_PRECISION. Positions checkpoint this index at open so fees
    /// can be split 50/50 independently of the value-split principal legs.
    pub collateral_fee_index: u128,
    /// Cumulative wsXMR-input trading fees per pool share, scaled by
    /// FEE_INDEX_PRECISION.
    pub wsxmr_fee_index: u128,
    /// Exact collateral-input fees not yet removed by a co-LP unwind. This is a
    /// deliberately conservative backing ledger: index/rounding dust can leave
    /// it slightly high, but it must never overstate principal backing.
    pub collateral_fees_unclaimed: u64,
    /// Exact wsXMR-input fees not yet removed by a co-LP unwind.
    pub wsxmr_fees_unclaimed: u64,
    /// Last slot containing a swap. Unwinds use TWAP/entry-price value splitting;
    /// this slot is retained as defense-in-depth evidence for keepers and future guards.
    pub last_swap_slot: u64,
    /// Authority-controlled oracle gate. Zero means the endogenous risk engine
    /// always fails closed to static terms even if every market floor is met.
    pub oracle_enabled: u8,
    /// Set permanently after the first nonzero cap configuration. The initial
    /// zero-debt deployment configuration may apply immediately exactly once;
    /// later zero-cap/zero-debt cycles do not re-enable instant cap raises.
    pub bootstrap_caps_configured: u8,
    /// Timelocked bootstrap-cap proposal. Values become active only through a
    /// matching set_bootstrap_debt_caps call after bootstrap_cap_update_after.
    pub pending_bootstrap_debt_cap: u64,
    pub pending_bootstrap_vault_debt_cap: u64,
    pub bootstrap_cap_update_after: i64,
    /// Timelocked oracle-enable proposal. Zero means no proposal pending; the
    /// first set_oracle_enabled(true) call schedules activation at this time
    /// and a second call at or after it flips the flag.
    pub oracle_enable_after: i64,
    /// Rate-limited reference price used as the input to risk-bucket accrual.
    /// This is not itself the TWAP; it is the anti-spike oracle input state.
    pub oracle_price_reference: u128,
}

impl MarketPool {
    // Exact serialized v2 size. Mainnet is a fresh deployment; devnet markets
    // are intentionally reinitialized rather than migrated through slack math.
    pub const LEN: usize = 8
        + 32 * 5       // mints/vaults/escrow keys
        + 8 * 2        // token reserves
        + 16 * 3       // total/protocol/external shares/credit
        + 8 * 3        // created_at/last_update/bucket_width
        + 4 * 3        // TWAP windows
        + 16           // min_liquidity
        + 8            // min_depth_value
        + RiskBucket::LEN * RISK_BUCKET_COUNT
        + 1            // bump
        + 8 * 3        // bootstrap caps + pending mint debt
        + 16 * 2       // collateral/wsXMR cumulative fee indices
        + 8 * 3        // unclaimed input-fee backing ledgers + last swap slot
        + 1            // oracle_enabled
        + 1            // bootstrap caps configured latch
        + 8 * 2        // pending bootstrap caps
        + 8            // bootstrap cap timelock timestamp
        + 8            // oracle-enable timelock timestamp
        + 16; // oracle price reference
}
