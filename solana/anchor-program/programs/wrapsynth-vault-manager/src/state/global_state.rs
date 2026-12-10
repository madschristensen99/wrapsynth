use anchor_lang::prelude::*;

#[account(zero_copy)]
pub struct GlobalState {
    /// Deployer/admin pubkey. Mutated only through the two-step
    /// transfer_authority/accept_authority handshake.
    pub authority: Pubkey,
    /// wsXMR SPL Token 2022 mint address
    pub wsxmr_mint: Pubkey,
    /// Collateral SPL token mint (Wrapped SOL / NATIVE_MINT; 9 decimals)
    pub collateral_mint: Pubkey,
    /// Pending authority in the two-step transfer handshake. Zero when no
    /// transfer is in progress. This slot replaced the removed liquidity-router
    /// trusted hot path; there is intentionally no router exemption anywhere.
    pub pending_authority: Pubkey,
    /// Program-owned endogenous wsXMR/collateral market pool PDA
    pub market_pool: Pubkey,
    /// Optional emergency pause role. It can pause new mints but cannot unpause
    /// or exercise any other authority power.
    pub pauser: Pubkey,

    /// Total wsXMR debt across all vaults (8 decimals)
    pub global_total_debt: u64,
    /// Debt multiplier for O(1) proportional forgiveness (scaled 1e18, stored as u64).
    /// Fixed at INITIAL_DEBT_INDEX — no buy-and-burn modifies it, but the
    /// normalized-debt machinery is retained for EVM accounting parity.
    pub global_debt_index: u64,
    /// Pending collateral withdrawals queued in PendingReturns accounts.
    /// Backed by the program_collateral_ata pool.
    pub global_pending_collateral: u64,
    /// Pending SOL/lamport withdrawals queued in PendingReturns accounts (griefing deposits only)
    pub global_pending_sol: u64,
    /// Unbacked wsXMR from liquidation shortfalls
    pub global_bad_debt: u64,
    /// wsXMR debt currently locked in pending burn requests
    pub global_pending_burn_debt: u64,
    /// Deprecated shared request nonce, retained only as reserved layout space.
    /// Request IDs are client-chosen and PDA uniqueness is enforced by init.
    pub request_nonce: u64,
    /// Number of vault PDAs ever created. Debt reconciliation must include all
    /// of them; otherwise a partial vault subset could artificially lower the cap.
    pub vault_count: u64,
    /// Timelocked allowlist-disable proposal. Zero means no proposal pending;
    /// the first set_vault_allowlist_enabled(false) call schedules the change
    /// and a matching call at or after this time applies it. Enabling the
    /// allowlist is always immediate (protective direction).
    pub allowlist_disable_after: i64,
    pub bump: u8,
    /// Non-zero pauses new mint initiation while keeping burns/exits/liquidations live
    pub mint_paused: u8,
    /// Non-zero requires every new vault LP to have a governance-created
    /// VaultAllowlistEntry. Enabled by default for capped-beta operation.
    pub vault_allowlist_enabled: u8,
    /// Explicit padding so the struct is Pod-compatible (no implicit alignment padding)
    pub _reserved: [u8; 5],
}

impl GlobalState {
    /// Account discriminator + all fields (zero-copy, no implicit padding).
    /// Pubkeys: 6 * 32 = 192
    /// u64/i64s: 9 * 8 = 72
    /// u8 flags/padding: 8
    /// Total data: 8 + 192 + 72 + 8 = 280
    pub const LEN: usize = 8 + 192 + 72 + 8;
}
