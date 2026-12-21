use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod instructions;
pub mod state;
pub mod utils;

use instructions::*;

declare_id!("monerozbuBBb9c5dQMQUmtSMBGzPuFPgErGwwVA5vNc");

#[program]
pub mod wrapsynth_vault_manager {
    use super::*;

    // ── Initialization ────────────────────────────────────────────────────────

    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        initialize::handler(ctx)
    }

    pub fn build_profile(ctx: Context<BuildProfile>) -> Result<u8> {
        initialize::build_profile(ctx)
    }

    pub fn transfer_authority(
        ctx: Context<UpdateGlobalAuthority>,
        new_authority: Pubkey,
    ) -> Result<()> {
        initialize::transfer_authority(ctx, new_authority)
    }

    pub fn accept_authority(ctx: Context<AcceptAuthority>) -> Result<()> {
        initialize::accept_authority(ctx)
    }

    pub fn set_vault_allowlist_enabled(
        ctx: Context<UpdateGlobalAuthority>,
        enabled: bool,
    ) -> Result<()> {
        initialize::set_vault_allowlist_enabled(ctx, enabled)
    }

    pub fn set_vault_allowlist(
        ctx: Context<SetVaultAllowlist>,
        lp: Pubkey,
        allowed: bool,
    ) -> Result<()> {
        initialize::set_vault_allowlist(ctx, lp, allowed)
    }

    // ── Vault Management ──────────────────────────────────────────────────────

    pub fn create_vault(ctx: Context<CreateVault>) -> Result<()> {
        vault_management::create_vault(ctx)
    }

    pub fn deposit_collateral(ctx: Context<DepositCollateral>, amount: u64) -> Result<()> {
        vault_management::deposit_collateral(ctx, amount)
    }

    pub fn withdraw_collateral(ctx: Context<WithdrawCollateral>, amount: u64) -> Result<()> {
        vault_management::withdraw_collateral(ctx, amount)
    }

    pub fn set_mint_griefing_deposit(ctx: Context<UpdateVaultConfig>, deposit: u64) -> Result<()> {
        vault_management::set_mint_griefing_deposit(ctx, deposit)
    }

    pub fn set_vault_market_metrics(
        ctx: Context<UpdateVaultConfig>,
        mint_fee_bps: u16,
        burn_reward_bps: u16,
    ) -> Result<()> {
        vault_management::set_vault_market_metrics(ctx, mint_fee_bps, burn_reward_bps)
    }

    /// LP-declared collateral threshold: lamports per 1e8 wsXMR. Governs mint
    /// capacity, vault coverage, and par settlement (EVM setThreshold parity).
    pub fn set_threshold(ctx: Context<UpdateVaultConfig>, threshold: u128) -> Result<()> {
        vault_management::set_threshold(ctx, threshold)
    }

    /// LP-declared absolute mint cap in wsXMR units (0 = uncapped).
    /// (EVM setMaxMintWsxmr parity — replaces the price-relative max_mint_bps.)
    pub fn set_max_mint_wsxmr(ctx: Context<UpdateVaultConfig>, max_wsxmr: u64) -> Result<()> {
        vault_management::set_max_mint_wsxmr(ctx, max_wsxmr)
    }

    /// Burn wsXMR to reduce vault debt. In the kick grace window any amount
    /// cancels the kick; after grace only a full repay cancels the auction.
    /// (EVM repayDebt parity — replaces the mint-for-redemption hack.)
    pub fn repay_debt(ctx: Context<RepayDebt>, wsxmr_amount: u64) -> Result<()> {
        vault_management::repay_debt(ctx, wsxmr_amount)
    }

    pub fn set_min_burn_amount(ctx: Context<UpdateVaultConfig>, min_amount: u64) -> Result<()> {
        vault_management::set_min_burn_amount(ctx, min_amount)
    }

    pub fn set_mint_timeout(ctx: Context<UpdateVaultConfig>, seconds: i64) -> Result<()> {
        vault_management::set_mint_timeout(ctx, seconds)
    }

    pub fn set_burn_timeout(ctx: Context<UpdateVaultConfig>, seconds: i64) -> Result<()> {
        vault_management::set_burn_timeout(ctx, seconds)
    }

    pub fn set_minter_whitelist(
        ctx: Context<UpdateVaultConfig>,
        minter: Pubkey,
        whitelisted: bool,
    ) -> Result<()> {
        vault_management::set_minter_whitelist(ctx, minter, whitelisted)
    }

    pub fn batch_set_minter_whitelist(
        ctx: Context<UpdateVaultConfig>,
        minters: Vec<Pubkey>,
        whitelisted: bool,
    ) -> Result<()> {
        vault_management::batch_set_minter_whitelist(ctx, minters, whitelisted)
    }

    pub fn deactivate_vault(ctx: Context<DeactivateVault>) -> Result<()> {
        vault_management::deactivate_vault(ctx)
    }

    pub fn reactivate_vault(ctx: Context<ReactivateVault>) -> Result<()> {
        vault_management::reactivate_vault(ctx)
    }

    // ── Minting Flow ──────────────────────────────────────────────────────────

    pub fn initiate_mint(
        ctx: Context<InitiateMint>,
        xmr_amount: u64,
        claim_commitment: [u8; 32],
        user_public_key: [u8; 32],
        request_id: [u8; 32],
        max_fee_bps: u16,
        max_griefing_deposit: u64,
    ) -> Result<()> {
        mint_flow::initiate_mint(
            ctx,
            xmr_amount,
            claim_commitment,
            user_public_key,
            request_id,
            max_fee_bps,
            max_griefing_deposit,
        )
    }

    pub fn provide_lp_key(
        ctx: Context<ProvideLPKey>,
        lp_public_spend_key: [u8; 32],
        lp_public_view_key: [u8; 32],
        lp_commitment: [u8; 32],
    ) -> Result<()> {
        mint_flow::provide_lp_key(ctx, lp_public_spend_key, lp_public_view_key, lp_commitment)
    }

    pub fn set_mint_ready(ctx: Context<SetMintReady>) -> Result<()> {
        mint_flow::set_mint_ready(ctx)
    }

    pub fn reveal_secret(ctx: Context<RevealSecret>, secret: [u8; 32]) -> Result<()> {
        mint_flow::reveal_secret(ctx, secret)
    }

    pub fn finalize_mint(ctx: Context<FinalizeMint>) -> Result<()> {
        mint_flow::finalize_mint(ctx)
    }

    pub fn cancel_mint(ctx: Context<CancelMint>) -> Result<()> {
        mint_flow::cancel_mint(ctx)
    }

    pub fn abandon_key_provided_mint(
        ctx: Context<AbandonKeyProvidedMint>,
        lp_secret: [u8; 32],
    ) -> Result<()> {
        mint_flow::abandon_key_provided_mint(ctx, lp_secret)
    }

    pub fn reclaim_parked_deposit(ctx: Context<ReclaimParkedDeposit>) -> Result<()> {
        mint_flow::reclaim_parked_deposit(ctx)
    }

    pub fn claim_griefing_deposit(
        ctx: Context<ClaimGriefingDeposit>,
        lp_secret: [u8; 32],
    ) -> Result<()> {
        mint_flow::claim_griefing_deposit(ctx, lp_secret)
    }

    pub fn sweep_unclaimed_expired_mint(ctx: Context<SweepUnclaimedExpiredMint>) -> Result<()> {
        mint_flow::sweep_unclaimed_expired_mint(ctx)
    }


    // ── Burning Flow (3-step handshake) ───────────────────────────────────────

    pub fn request_burn(
        ctx: Context<RequestBurn>,
        wsxmr_amount: u64,
        claim_commitment: [u8; 32],
        user_public_key: [u8; 32],
        user_view_key: [u8; 32],
        request_id: [u8; 32],
        min_burn_reward_bps: u16,
    ) -> Result<()> {
        burn_flow::request_burn(
            ctx,
            wsxmr_amount,
            claim_commitment,
            user_public_key,
            user_view_key,
            request_id,
            min_burn_reward_bps,
        )
    }

    pub fn redeem_par(ctx: Context<RedeemPar>, wsxmr_amount: u64) -> Result<()> {
        burn_flow::redeem_par(ctx, wsxmr_amount)
    }

    pub fn propose_hash(
        ctx: Context<ProposeHash>,
        secret_hash: [u8; 32],
        lp_public_spend_key: [u8; 32],
    ) -> Result<()> {
        burn_flow::propose_hash(ctx, secret_hash, lp_public_spend_key)
    }

    pub fn confirm_monero_lock(ctx: Context<ConfirmMoneroLock>) -> Result<()> {
        burn_flow::confirm_monero_lock(ctx)
    }

    pub fn reveal_burn_secret(ctx: Context<RevealBurnSecret>, secret: [u8; 32]) -> Result<()> {
        burn_flow::reveal_burn_secret(ctx, secret)
    }

    pub fn settle_burn(ctx: Context<SettleBurn>) -> Result<()> {
        burn_flow::settle_burn(ctx)
    }

    pub fn finalize_burn(ctx: Context<FinalizeBurn>, secret: [u8; 32]) -> Result<()> {
        burn_flow::finalize_burn(ctx, secret)
    }

    pub fn claim_slashed_collateral(
        ctx: Context<ClaimSlashedCollateral>,
        user_secret: [u8; 32],
    ) -> Result<()> {
        burn_flow::claim_slashed_collateral(ctx, user_secret)
    }

    pub fn abort_burn(ctx: Context<AbortBurn>) -> Result<()> {
        burn_flow::abort_burn(ctx)
    }

    pub fn force_settle_burn(ctx: Context<ForceSettleBurn>) -> Result<()> {
        burn_flow::force_settle_burn(ctx)
    }

    pub fn resolve_declined_proposal(
        ctx: Context<ResolveDeclinedProposal>,
        user_secret: [u8; 32],
    ) -> Result<()> {
        burn_flow::resolve_declined_proposal(ctx, user_secret)
    }

    /// After an unconfirmed proposal expires, the requester may take collateral at the
    /// AMM price instead of wsXMR, so an LP cannot block redemption by never paying.
    pub fn settle_declined_at_market(
        ctx: Context<SettleDeclinedAtMarket>,
        user_secret: [u8; 32],
    ) -> Result<()> {
        burn_flow::settle_declined_at_market(ctx, user_secret)
    }

    /// Permissionless: free the slot of a committed burn whose LP never revealed,
    /// keeping the requester's par claim reserved.
    pub fn park_expired_commit(ctx: Context<CleanUpBurn>) -> Result<()> {
        burn_flow::park_expired_commit(ctx)
    }

    /// Permissionless: return a long-unclaimed slash claim to the vault.
    pub fn expire_slash_claim(ctx: Context<CleanUpBurn>) -> Result<()> {
        burn_flow::expire_slash_claim(ctx)
    }

    pub fn abandon_proposed_burn(ctx: Context<AbandonProposedBurn>) -> Result<()> {
        burn_flow::abandon_proposed_burn(ctx)
    }

    /// Permissionless expiry of an abandoned burn claim. Once the user claim
    /// window has elapsed, the supply burned at request time is matched by
    /// extinguishing the same amount of vault debt instead of leaving permanent
    /// unburnable debt in the system.
    pub fn expire_abandoned_burn(ctx: Context<ExpireAbandonedBurn>) -> Result<()> {
        burn_flow::expire_abandoned_burn(ctx)
    }


    // ── Auction Liquidation (permissionless kick → Dutch auction) ────────────

    /// Kick a vault — post a bond and open the grace window. Permissionless,
    /// but objectively coverage-gated: healthy vaults cannot be kicked.
    pub fn kick(ctx: Context<Kick>) -> Result<()> {
        auction::kick(ctx)
    }

    /// Retry liquidation on a frozen vault — exactly once. (EVM reauction parity.)
    pub fn reauction(ctx: Context<Reauction>) -> Result<()> {
        auction::reauction(ctx)
    }

    /// Resolve a single active burn on a kicked vault — permissionless,
    /// callable once the grace window has elapsed. Call once per active burn
    /// before open_auction.
    pub fn resolve_burn_for_auction(ctx: Context<ResolveBurnForAuction>) -> Result<()> {
        auction::resolve_burn_for_auction(ctx)
    }

    /// Open the auction — permissionless, idempotent. Requires all in-flight
    /// burns resolved and co-LP positions unwound; snapshots the offered
    /// collateral and bumps both nonces.
    pub fn open_auction(ctx: Context<OpenAuction>) -> Result<()> {
        auction::open_auction(ctx)
    }

    /// Bid — burn up to the vault's remaining actual debt in wsXMR for
    /// X(t)% of the pro-rata offered collateral. Partial bids are allowed and
    /// repeatable while the auction is ACTIVE; the auction settles once the
    /// circulating debt reaches zero. (EVM bid parity, tranche-extended.)
    pub fn bid(ctx: Context<Bid>, wsxmr_amount: u64) -> Result<()> {
        auction::bid(ctx, wsxmr_amount)
    }

    /// Resolve a no-bid auction — freeze the vault. Inconclusive auctions
    /// forfeit the bond to vault equity; zero-debt resolutions refund it as a cure.
    pub fn resolve_kick(ctx: Context<ResolveKick>) -> Result<()> {
        auction::resolve_kick(ctx)
    }

    /// A healthy LP assumes the debt and collateral of a frozen vault.
    /// (EVM backstopVault parity.)
    pub fn backstop_vault(ctx: Context<BackstopVault>) -> Result<()> {
        auction::backstop_vault(ctx)
    }

    // ── Solana-native endogenous market + co-LP ──────────────────────────────

    /// Create the program-owned wsXMR/collateral market and risk oracle.
    pub fn initialize_market(
        ctx: Context<InitializeMarket>,
        short_window: u32,
        medium_window: u32,
        long_window: u32,
        min_liquidity: u128,
        min_depth_value: u64,
    ) -> Result<()> {
        co_lp::initialize_market(
            ctx,
            short_window,
            medium_window,
            long_window,
            min_liquidity,
            min_depth_value,
        )
    }

    pub fn set_bootstrap_debt_caps(
        ctx: Context<SetBootstrapDebtCaps>,
        global_cap: u64,
        vault_cap: u64,
    ) -> Result<()> {
        co_lp::set_bootstrap_debt_caps(ctx, global_cap, vault_cap)
    }

    /// Authority gate for endogenous oracle activation.
    pub fn set_oracle_enabled(ctx: Context<SetOracleEnabled>, enabled: bool) -> Result<()> {
        co_lp::set_oracle_enabled(ctx, enabled)
    }

    /// Ratchet-only oracle security floor governance — see co_lp::set_market_floors.
    pub fn set_market_floors(
        ctx: Context<SetMarketFloors>,
        min_liquidity: u128,
        min_depth_value: u64,
    ) -> Result<()> {
        co_lp::set_market_floors(ctx, min_liquidity, min_depth_value)
    }

    /// Legacy LP range preference, retained for compatibility; native positions are full-range.
    pub fn set_max_co_lp_range(ctx: Context<SetMaxCoLPRange>, bps: u16) -> Result<()> {
        co_lp::set_max_co_lp_range(ctx, bps)
    }

    /// LP-only direct co-LP bootstrap/open.
    pub fn user_open_co_lp(
        ctx: Context<UserOpenCoLP>,
        wsxmr_amount: u64,
        collateral_amount: u64,
        nonce: u64,
    ) -> Result<()> {
        co_lp::user_open_co_lp(ctx, wsxmr_amount, collateral_amount, nonce)
    }

    /// Third-party user escrows wsXMR on-chain for LP fulfillment.
    pub fn request_co_lp(
        ctx: Context<RequestCoLP>,
        wsxmr_amount: u64,
        min_collateral_amount: u64,
        deadline: i64,
        request_id: [u8; 32],
    ) -> Result<()> {
        co_lp::request_co_lp(
            ctx,
            wsxmr_amount,
            min_collateral_amount,
            deadline,
            request_id,
        )
    }

    /// LP fulfills an escrowed co-LP request at exact pool proportionality.
    pub fn fulfill_co_lp(ctx: Context<FulfillCoLP>, collateral_amount: u64) -> Result<()> {
        co_lp::fulfill_co_lp(ctx, collateral_amount)
    }

    /// Cancel an unfulfilled request and refund escrowed wsXMR.
    pub fn cancel_co_lp_request(ctx: Context<CancelCoLPRequest>) -> Result<()> {
        co_lp::cancel_co_lp_request(ctx)
    }

    /// Close a co-LP position; permissionless while the vault is kicked.
    pub fn unwind_co_lp(ctx: Context<UnwindCoLP>) -> Result<()> {
        co_lp::unwind_co_lp(ctx)
    }

    /// Exact-in swap in the endogenous market.
    pub fn swap(
        ctx: Context<Swap>,
        collateral_in: bool,
        amount_in: u64,
        min_out: u64,
    ) -> Result<()> {
        co_lp::swap(ctx, collateral_in, amount_in, min_out)
    }

    // ── Withdrawals ───────────────────────────────────────────────────────────

    pub fn initialize_pending_returns(ctx: Context<InitializePendingReturns>) -> Result<()> {
        withdrawals::initialize_pending_returns(ctx)
    }

    pub fn withdraw_collateral_returns(ctx: Context<WithdrawCollateralReturns>) -> Result<()> {
        withdrawals::withdraw_collateral_returns(ctx)
    }

    pub fn withdraw_sol_returns(ctx: Context<WithdrawSolReturns>) -> Result<()> {
        withdrawals::withdraw_sol_returns(ctx)
    }

    // ── Reconciliation ────────────────────────────────────────────────────────

    pub fn reconcile_global_debt(ctx: Context<ReconcileGlobalDebt>) -> Result<()> {
        reconciliation::reconcile_global_debt(ctx)
    }
}

#[cfg(test)]
pub mod tests;
