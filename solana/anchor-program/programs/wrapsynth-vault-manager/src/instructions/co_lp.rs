use anchor_lang::prelude::*;
use anchor_spl::token::{
    self as collateral_token, Mint as CollateralMint, Token, TokenAccount as CollateralTokenAccount,
};
use anchor_spl::token_2022::{
    burn as burn_wsxmr, transfer_checked as transfer_checked_2022, Burn as BurnWsxmrCpi, Token2022,
    TransferChecked as TransferChecked2022,
};
use anchor_spl::token_interface::{Mint, TokenAccount};

use crate::constants::*;
use crate::errors::WrapSynthError;
use crate::state::{CoLPPosition, CoLPRequest, CoLPRequestStatus, GlobalState, MarketPool, Vault};
use crate::utils::market::{
    accrue_market, colp_direct_open_spot_twap_band_ok, colp_spot_twap_band_ok, coverage_threshold, increment_fee_index, input_fee_amount,
    position_fee_entitlement, proportional_collateral, sample_window, shares_for_deposit, spot_price, swap_quote,
};
use crate::utils::math::{
    free_collateral, get_actual_debt, normalize_debt, required_collateral,
    total_backing_with_market,
};

// ─── initialize_market ───────────────────────────────────────────────────────
/// Create the protocol-owned full-range wsXMR/collateral market and its risk
/// oracle. Windows/floors are deployment parameters recorded immutably in the
/// MarketPool account; devnet uses shorter windows only because it is capped beta.
pub fn initialize_market(
    ctx: Context<InitializeMarket>,
    short_window: u32,
    medium_window: u32,
    long_window: u32,
    min_liquidity: u128,
    min_depth_value: u64,
) -> Result<()> {
    require!(
        short_window >= MIN_TWAP_WINDOW_SECONDS
            && short_window < medium_window
            && medium_window < long_window
            && long_window <= MAX_TWAP_WINDOW_SECONDS,
        WrapSynthError::InvalidConfig
    );
    require!(
        min_liquidity >= MIN_POOL_SHARES,
        WrapSynthError::InvalidConfig
    );

    {
        let global = &mut ctx.accounts.global_state.load_mut()?;
        require!(
            ctx.accounts.authority.key() == global.authority,
            WrapSynthError::OnlyDeployer
        );
        require!(
            global.market_pool == Pubkey::default(),
            WrapSynthError::InvalidConfig
        );
        require!(
            ctx.accounts.collateral_mint.key() == global.collateral_mint
                && ctx.accounts.wsxmr_mint.key() == global.wsxmr_mint,
            WrapSynthError::InvalidMarketPool
        );
        global.market_pool = ctx.accounts.market_pool.key();
    }

    let now = Clock::get()?.unix_timestamp;
    let pool = &mut ctx.accounts.market_pool;
    pool.collateral_mint = ctx.accounts.collateral_mint.key();
    pool.wsxmr_mint = ctx.accounts.wsxmr_mint.key();
    pool.collateral_vault = ctx.accounts.market_collateral_vault.key();
    pool.wsxmr_vault = ctx.accounts.market_wsxmr_vault.key();
    pool.colp_request_escrow = ctx.accounts.colp_request_escrow.key();
    pool.collateral_reserve = 0;
    pool.wsxmr_reserve = 0;
    pool.total_shares = 0;
    pool.protocol_colp_shares = 0;
    pool.external_colp_credit = 0;
    // Zero means static-fallback minting is disabled until the authority
    // explicitly configures a bootstrap cap for this deployment.
    pool.bootstrap_debt_cap = 0;
    pool.bootstrap_vault_debt_cap = 0;
    pool.pending_mint_debt = 0;
    pool.collateral_fee_index = 0;
    pool.wsxmr_fee_index = 0;
    pool.collateral_fees_unclaimed = 0;
    pool.wsxmr_fees_unclaimed = 0;
    pool.last_swap_slot = 0;
    // Oracle activation is governance-gated even after all market floors are
    // objectively satisfied. Beta deployments keep this disabled so caps and
    // static terms cannot be switched off by Sybil liquidity.
    pool.oracle_enabled = 0;
    pool.bootstrap_caps_configured = 0;
    pool.oracle_enable_after = 0;
    pool.oracle_price_reference = 0;
    pool.pending_bootstrap_debt_cap = 0;
    pool.pending_bootstrap_vault_debt_cap = 0;
    pool.bootstrap_cap_update_after = 0;
    pool.created_at = now;
    pool.last_update = now;
    pool.twap_windows = [short_window, medium_window, long_window];
    // 32 fixed-width buckets must cover strictly more than the long window:
    // floor(long/31) leaves one extra bucket of ring slack for boundary overlap.
    pool.bucket_width = ((long_window as i64) / 31).max(1);
    pool.min_liquidity = min_liquidity;
    pool.min_depth_value = min_depth_value;
    pool.buckets = [crate::state::RiskBucket::default(); crate::state::RISK_BUCKET_COUNT];
    pool.bump = ctx.bumps.market_pool;

    msg!(
        "Market initialized: windows {}/{}/{} bucket {}s, min liquidity {}, min depth {}",
        short_window,
        medium_window,
        long_window,
        pool.bucket_width,
        min_liquidity,
        min_depth_value
    );
    Ok(())
}

// ─── bootstrap debt cap governance ───────────────────────────────────────────
/// Configure hard caps on total wsXMR exposure. Caps bind in both static and
/// oracle-active modes; oracle activation is a pricing change, never a stealthy
/// removal of the beta exposure limit. Zero disables minting. Increases are
/// two-step and timelocked: the first call records a matching pending proposal,
/// and the same call inside a bounded activation window after the delay
/// activates it. Expired proposals must be re-proposed from current conditions.
/// Decreases apply immediately and cancel any pending increase.
pub fn set_bootstrap_debt_caps(
    ctx: Context<SetBootstrapDebtCaps>,
    global_cap: u64,
    vault_cap: u64,
) -> Result<()> {
    let no_existing_exposure = {
        let global = ctx.accounts.global_state.load()?;
        require!(
            ctx.accounts.authority.key() == global.authority,
            WrapSynthError::OnlyDeployer
        );
        require!(
            global.market_pool == ctx.accounts.market_pool.key(),
            WrapSynthError::InvalidMarketPool
        );
        global.global_total_debt == 0
    };

    let pool = &mut ctx.accounts.market_pool;
    let now = Clock::get()?.unix_timestamp;
    let is_increase = global_cap > pool.bootstrap_debt_cap
        || vault_cap > pool.bootstrap_vault_debt_cap;
    // Initial deployment configuration is safe to apply immediately while the
    // caps are still their zero disabled defaults and no debt exists: there are
    // no holders whose exposure limit is being changed. Later increases remain
    // timelocked even if the exposure is temporarily small.
    let initial_safe_configuration = no_existing_exposure
        && pool.pending_mint_debt == 0
        && pool.bootstrap_debt_cap == 0
        && pool.bootstrap_vault_debt_cap == 0
        && pool.bootstrap_caps_configured == 0;
    if !is_increase || initial_safe_configuration {
        pool.bootstrap_debt_cap = global_cap;
        pool.bootstrap_vault_debt_cap = vault_cap;
        pool.pending_bootstrap_debt_cap = 0;
        pool.pending_bootstrap_vault_debt_cap = 0;
        pool.bootstrap_cap_update_after = 0;
        if global_cap > 0 || vault_cap > 0 {
            pool.bootstrap_caps_configured = 1;
        }
        msg!(
            "Bootstrap debt caps lowered immediately: global {} wsXMR units, per-vault {} wsXMR units",
            global_cap,
            vault_cap
        );
        return Ok(());
    }

    let proposal_expired = pool.bootstrap_cap_update_after > 0
        && now > pool.bootstrap_cap_update_after + BOOTSTRAP_CAP_PROPOSAL_TTL_SECONDS;
    let matching_pending = !proposal_expired
        && pool.pending_bootstrap_debt_cap == global_cap
        && pool.pending_bootstrap_vault_debt_cap == vault_cap
        && pool.bootstrap_cap_update_after > 0;
    if matching_pending {
        require!(
            now >= pool.bootstrap_cap_update_after,
            WrapSynthError::CapIncreaseTimelocked
        );
        pool.bootstrap_debt_cap = global_cap;
        pool.bootstrap_vault_debt_cap = vault_cap;
        pool.pending_bootstrap_debt_cap = 0;
        pool.pending_bootstrap_vault_debt_cap = 0;
        pool.bootstrap_cap_update_after = 0;
        msg!(
            "Timelocked bootstrap debt caps activated: global {} wsXMR units, per-vault {} wsXMR units",
            global_cap,
            vault_cap
        );
    } else {
        pool.bootstrap_caps_configured = 1;
        pool.pending_bootstrap_debt_cap = global_cap;
        pool.pending_bootstrap_vault_debt_cap = vault_cap;
        pool.bootstrap_cap_update_after = now + BOOTSTRAP_CAP_TIMELOCK_SECONDS;
        msg!(
            "Bootstrap debt-cap increase proposed: global {} wsXMR units, per-vault {} wsXMR units, activates after {}",
            global_cap,
            vault_cap,
            pool.bootstrap_cap_update_after
        );
    }
    Ok(())
}

/// Governance gate for endogenous oracle activation. Market floors still have
/// to be satisfied; this flag only prevents unilateral Sybil activation while
/// the capped beta is intended to use static terms.
pub fn set_oracle_enabled(ctx: Context<SetOracleEnabled>, enabled: bool) -> Result<()> {
    let global = ctx.accounts.global_state.load()?;
    require!(
        ctx.accounts.authority.key() == global.authority,
        WrapSynthError::OnlyDeployer
    );
    require!(
        global.market_pool == ctx.accounts.market_pool.key(),
        WrapSynthError::InvalidMarketPool
    );
    drop(global);
    let pool = &mut ctx.accounts.market_pool;
    if !enabled {
        // Protective direction: oracle failure must be instant so a thin or
        // manipulated pool can never keep re-pricing liquidations.
        pool.oracle_enabled = 0;
        pool.oracle_enable_after = 0;
        msg!("Endogenous oracle disabled");
        return Ok(());
    }
    if pool.oracle_enabled != 0 {
        return Ok(());
    }
    // Risk-increasing direction: activation re-prices every vault's liquidation
    // threshold in one transaction, so it goes through the same two-step
    // timelock as cap increases. This gives keepers and holders a
    // full day to review market depth before the new terms go live.
    let now = Clock::get()?.unix_timestamp;
    let proposal_expired = pool.oracle_enable_after > 0
        && now > pool.oracle_enable_after + SECURITY_FLAG_PROPOSAL_TTL_SECONDS;
    if pool.oracle_enable_after == 0 || proposal_expired {
        pool.oracle_enable_after = now + SECURITY_FLAG_TIMELOCK_SECONDS;
        msg!("Oracle enable scheduled for {}", pool.oracle_enable_after);
        return Ok(());
    }
    require!(
        now >= pool.oracle_enable_after,
        WrapSynthError::SecurityFlagTimelocked
    );
    pool.oracle_enabled = 1;
    pool.oracle_enable_after = 0;
    msg!("Endogenous oracle enabled");
    Ok(())
}

// ─── oracle security floor governance ────────────────────────────────────────
/// Raise the market oracle activation floors as TVL grows. Ratchet-only: the
/// authority can never lower min_liquidity or min_depth_value, so moving the
/// authority to a multisig cannot be used to weaken oracle security — only a
/// program upgrade could. Floors are written once at initialize_market and
/// otherwise immutable without this instruction.
pub fn set_market_floors(
    ctx: Context<SetMarketFloors>,
    min_liquidity: u128,
    min_depth_value: u64,
) -> Result<()> {
    let global = ctx.accounts.global_state.load()?;
    require!(
        ctx.accounts.authority.key() == global.authority,
        WrapSynthError::OnlyDeployer
    );
    require!(
        global.market_pool == ctx.accounts.market_pool.key(),
        WrapSynthError::InvalidMarketPool
    );
    let pool = &mut ctx.accounts.market_pool;
    require!(
        min_liquidity >= pool.min_liquidity && min_depth_value >= pool.min_depth_value,
        WrapSynthError::InvalidValue
    );
    pool.min_liquidity = min_liquidity;
    pool.min_depth_value = min_depth_value;
    msg!(
        "Market oracle floors set: min_liquidity {} shares, min_depth_value {}",
        min_liquidity,
        min_depth_value
    );
    Ok(())
}

// ─── shared liquidity accounting ─────────────────────────────────────────────

fn validate_market_accounts(
    global: &GlobalState,
    pool: &MarketPool,
    collateral_vault: Pubkey,
    wsxmr_vault: Pubkey,
) -> Result<()> {
    require!(
        global.market_pool != Pubkey::default(),
        WrapSynthError::MarketNotInitialized
    );
    require!(
        pool.collateral_mint == global.collateral_mint && pool.wsxmr_mint == global.wsxmr_mint,
        WrapSynthError::InvalidMarketPool
    );
    require!(
        pool.collateral_vault == collateral_vault && pool.wsxmr_vault == wsxmr_vault,
        WrapSynthError::InvalidMarketPool
    );
    Ok(())
}

/// Co-LP entry uses exact pool proportions, so its economic fairness depends on
/// spot not being a freshly manipulated outlier. Enforce the short-TWAP band in
/// every oracle mode — including the capped beta where the endogenous risk
/// engine is deliberately disabled — and reject same-slot swap→entry composition.
/// Empty bootstrap liquidity is exempt because there is no market price to band;
/// once the pool is two-sided, user fulfillment waits for a fully elapsed short
/// window instead of trusting a manipulable young spot price.
fn require_colp_spot_twap_band(pool: &mut MarketPool, direct_lp_open: bool) -> Result<()> {
    if pool.collateral_reserve == 0 || pool.wsxmr_reserve == 0 {
        return Ok(());
    }
    accrue_market(pool)?;
    let ok = if direct_lp_open {
        colp_direct_open_spot_twap_band_ok(pool, Clock::get()?.slot)
    } else {
        colp_spot_twap_band_ok(pool, Clock::get()?.slot)
    };
    require!(ok, WrapSynthError::CoLPAmountMismatch);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn transfer_collateral_from_vault<'info>(
    collateral_token_program: &Program<'info, Token>,
    from: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    vault_authority: &AccountInfo<'info>,
    lp_address: Pubkey,
    vault_bump: u8,
    amount: u64,
    decimals: u8,
) -> Result<()> {
    let seeds: &[&[u8]] = &[VAULT_SEED, lp_address.as_ref(), &[vault_bump]];
    collateral_token::transfer_checked(
        CpiContext::new_with_signer(
            collateral_token_program.to_account_info(),
            collateral_token::TransferChecked {
                from: from.clone(),
                mint: mint.clone(),
                to: to.clone(),
                authority: vault_authority.clone(),
            },
            &[seeds],
        ),
        amount,
        decimals,
    )
}

#[allow(clippy::too_many_arguments)]
fn transfer_collateral_from_market<'info>(
    collateral_token_program: &Program<'info, Token>,
    from: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    market_authority: &AccountInfo<'info>,
    market_bump: u8,
    amount: u64,
    decimals: u8,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[MARKET_POOL_SEED, &[market_bump]];
    collateral_token::transfer_checked(
        CpiContext::new_with_signer(
            collateral_token_program.to_account_info(),
            collateral_token::TransferChecked {
                from: from.clone(),
                mint: mint.clone(),
                to: to.clone(),
                authority: market_authority.clone(),
            },
            &[seeds],
        ),
        amount,
        decimals,
    )
}

#[allow(clippy::too_many_arguments)]
fn transfer_wsxmr_from_market<'info>(
    token_program: &Program<'info, Token2022>,
    from: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    market_authority: &AccountInfo<'info>,
    market_bump: u8,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[MARKET_POOL_SEED, &[market_bump]];
    transfer_checked_2022(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            TransferChecked2022 {
                from: from.clone(),
                mint: mint.clone(),
                to: to.clone(),
                authority: market_authority.clone(),
            },
            &[seeds],
        ),
        amount,
        8,
    )
}

/// Add a balanced position after both token transfers have executed. Returns shares.
#[allow(clippy::too_many_arguments)]
fn commit_liquidity(
    pool: &mut MarketPool,
    vault: &mut Vault,
    collateral_amount: u64,
    wsxmr_amount: u64,
    enforce_concentration: bool,
    external_credit_bps: u64,
) -> Result<(u128, u128)> {
    // Oracle accrues the pre-deposit state before reserve mutation.
    accrue_market(pool)?;
    let shares = shares_for_deposit(pool, collateral_amount, wsxmr_amount)?;
    require!(shares >= MIN_POOL_SHARES, WrapSynthError::ZeroAmount);
    require!(
        external_credit_bps <= BPS_DENOMINATOR,
        WrapSynthError::InvalidValue
    );
    let external_credit =
        shares.saturating_mul(external_credit_bps as u128) / BPS_DENOMINATOR as u128;

    if enforce_concentration && pool.min_liquidity > 0 {
        let cap = pool
            .min_liquidity
            .saturating_mul(COLP_VAULT_SHARE_CAP_BPS as u128)
            / BPS_DENOMINATOR as u128;
        require!(
            vault.co_lp_shares.saturating_add(shares) <= cap,
            WrapSynthError::CoLPConcentrationCap
        );
    }

    pool.collateral_reserve = pool
        .collateral_reserve
        .checked_add(collateral_amount)
        .ok_or(WrapSynthError::MathOverflow)?;
    pool.wsxmr_reserve = pool
        .wsxmr_reserve
        .checked_add(wsxmr_amount)
        .ok_or(WrapSynthError::MathOverflow)?;
    pool.total_shares = pool
        .total_shares
        .checked_add(shares)
        .ok_or(WrapSynthError::MathOverflow)?;
    pool.protocol_colp_shares = pool
        .protocol_colp_shares
        .checked_add(shares)
        .ok_or(WrapSynthError::MathOverflow)?;
    pool.external_colp_credit = pool
        .external_colp_credit
        .checked_add(external_credit)
        .ok_or(WrapSynthError::MathOverflow)?;

    vault.collateral_amount = vault
        .collateral_amount
        .checked_sub(collateral_amount)
        .ok_or(WrapSynthError::InsufficientCollateral)?;
    vault.deployed_collateral = vault
        .deployed_collateral
        .checked_add(collateral_amount)
        .ok_or(WrapSynthError::MathOverflow)?;
    vault.deployed_wsxmr = vault
        .deployed_wsxmr
        .checked_add(wsxmr_amount)
        .ok_or(WrapSynthError::MathOverflow)?;
    vault.co_lp_shares = vault
        .co_lp_shares
        .checked_add(shares)
        .ok_or(WrapSynthError::MathOverflow)?;

    Ok((shares, external_credit))
}

/// Post-deploy coverage + idle-redemption checks. Deployed market collateral is
/// valued conservatively as the current vault-owned collateral principal leg,
/// and a conservative idle buffer must remain for burn/par redemption operations.
fn require_post_colp_health(
    pool: &mut MarketPool,
    vault: &Vault,
    global_debt_index: u64,
) -> Result<()> {
    let threshold = coverage_threshold(pool, vault)?;
    require!(
        threshold >= MIN_THRESHOLD_COLLATERAL,
        WrapSynthError::BelowMinThreshold
    );
    let obligations = get_actual_debt(vault.normalized_debt, global_debt_index)
        .saturating_add(vault.pending_debt);
    require!(
        total_backing_with_market(pool, vault) >= required_collateral(obligations, threshold),
        WrapSynthError::InsufficientCollateral
    );
    if obligations > 0 && vault.deployed_collateral > 0 {
        let min_idle = (required_collateral(obligations, threshold) as u128)
            .saturating_mul(MIN_IDLE_REDEMPTION_BPS as u128)
            / BPS_DENOMINATOR as u128;
        require!(
            free_collateral(vault) as u128 >= min_idle,
            WrapSynthError::InsufficientLPBuffer
        );
    }
    Ok(())
}

/// Coverage deficit: required collateral minus backing, floored at zero.
/// Used by unwind so positions can close whenever the unwind does not make an
/// existing shortfall worse — an absolute health requirement would brick unwinds
/// (and trap user capital) precisely in the undercollateralized vaults where
/// collateral recall is most needed.
fn coverage_shortfall(pool: &mut MarketPool, vault: &Vault, global_debt_index: u64) -> Result<u64> {
    let threshold = coverage_threshold(pool, vault)?;
    require!(
        threshold >= MIN_THRESHOLD_COLLATERAL,
        WrapSynthError::BelowMinThreshold
    );
    let obligations = get_actual_debt(vault.normalized_debt, global_debt_index)
        .saturating_add(vault.pending_debt);
    let required = required_collateral(obligations, threshold);
    Ok(required.saturating_sub(total_backing_with_market(pool, vault)))
}

// ─── user_open_co_lp (LP direct/self open) ───────────────────────────────────
/// Direct opens are LP-only, matching the EVM reference. Third-party users use
/// request_co_lp so capital is escrowed on-chain and the LP fulfills from events.
pub fn user_open_co_lp(
    ctx: Context<UserOpenCoLP>,
    wsxmr_amount: u64,
    collateral_amount: u64,
    nonce: u64,
) -> Result<()> {
    require!(
        wsxmr_amount > 0 && collateral_amount > 0,
        WrapSynthError::ZeroAmount
    );
    let vault_authority_info = ctx.accounts.vault.to_account_info();
    let vault_key = ctx.accounts.vault.key();
    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    require!(
        ctx.accounts.lp.key() == vault.lp_address,
        WrapSynthError::Unauthorized
    );
    let vault_lp_address = vault.lp_address;
    let vault_bump = vault.bump;

    // Direct position nonces are LP-chosen and only scope that LP's own PDAs;
    // there is no global ordering requirement or shared nonce to jam (M4).
    require!(nonce != 0, WrapSynthError::InvalidValue);
    {
        let global = ctx.accounts.global_state.load()?;
        validate_market_accounts(
            &global,
            &ctx.accounts.market_pool,
            ctx.accounts.market_collateral_vault.key(),
            ctx.accounts.market_wsxmr_vault.key(),
        )?;
    }

    // On a non-empty pool the collateral leg is not a price opinion: it must be
    // exactly proportional to current reserves. Direct opens are LP-only, so
    // bootstrap history may be immature; once meaningful history exists the
    // short-TWAP anti-sandwich band binds these additions too.
    require_colp_spot_twap_band(&mut ctx.accounts.market_pool, true)?;
    if ctx.accounts.market_pool.wsxmr_reserve > 0 {
        let required = proportional_collateral(&ctx.accounts.market_pool, wsxmr_amount)?;
        require!(
            required == collateral_amount,
            WrapSynthError::CoLPAmountMismatch
        );
    }
    require!(
        free_collateral(vault) >= collateral_amount,
        WrapSynthError::InsufficientCollateral
    );

    // Transfer both legs into the market.
    transfer_checked_2022(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked2022 {
                from: ctx.accounts.lp_wsxmr_ata.to_account_info(),
                mint: ctx.accounts.wsxmr_mint.to_account_info(),
                to: ctx.accounts.market_wsxmr_vault.to_account_info(),
                authority: ctx.accounts.lp.to_account_info(),
            },
        ),
        wsxmr_amount,
        ctx.accounts.wsxmr_mint.decimals,
    )?;
    transfer_collateral_from_vault(
        &ctx.accounts.collateral_token_program,
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.market_collateral_vault.to_account_info(),
        &vault_authority_info,
        vault_lp_address,
        vault_bump,
        collateral_amount,
        ctx.accounts.collateral_mint.decimals,
    )?;

    let (shares, oracle_credit) = commit_liquidity(
        &mut ctx.accounts.market_pool,
        vault,
        collateral_amount,
        wsxmr_amount,
        true,
        0,
    )?;
    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    require_post_colp_health(&mut ctx.accounts.market_pool, vault, global_debt_index)?;

    let pos = &mut ctx.accounts.co_lp_position;
    pos.vault = vault_key;
    pos.user = ctx.accounts.lp.key();
    pos.collateral_original = collateral_amount;
    pos.wsxmr_original = wsxmr_amount;
    pos.liquidity = shares;
    pos.created_at = Clock::get()?.unix_timestamp;
    pos.nonce = nonce;
    pos.active = true;
    pos.bump = ctx.bumps.co_lp_position;
    pos.oracle_credit = oracle_credit;
    pos.collateral_fee_index_checkpoint = ctx.accounts.market_pool.collateral_fee_index;
    pos.wsxmr_fee_index_checkpoint = ctx.accounts.market_pool.wsxmr_fee_index;

    msg!(
        "Co-LP direct open: {} collateral + {} wsXMR, {} shares",
        collateral_amount,
        wsxmr_amount,
        shares
    );
    Ok(())
}

// ─── request / fulfill / cancel co-LP ────────────────────────────────────────

pub fn request_co_lp(
    ctx: Context<RequestCoLP>,
    wsxmr_amount: u64,
    min_collateral_amount: u64,
    deadline: i64,
    request_id: [u8; 32],
) -> Result<()> {
    require!(wsxmr_amount > 0, WrapSynthError::ZeroAmount);
    require!(min_collateral_amount > 0, WrapSynthError::ZeroAmount);
    require!(
        deadline > Clock::get()?.unix_timestamp,
        WrapSynthError::DeadlineExpired
    );
    let vault = &ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    require!(
        ctx.accounts.user.key() != vault.lp_address,
        WrapSynthError::Unauthorized
    );
    {
        let global = ctx.accounts.global_state.load()?;
        validate_market_accounts(
            &global,
            &ctx.accounts.market_pool,
            ctx.accounts.market_collateral_vault.key(),
            ctx.accounts.market_wsxmr_vault.key(),
        )?;
    }

    // Client-chosen request id; PDA init enforces uniqueness. The position nonce is
    // derived from that id rather than a shared global sequence, so unrelated
    // users cannot collide in the same slot (M4). A user who deliberately grinds
    // a u64 prefix collision can only make their own later fulfillment fail.
    require!(request_id != [0u8; 32], WrapSynthError::InvalidCoLPRequest);
    let nonce = u64::from_le_bytes(request_id[0..8].try_into().unwrap());

    // Escrow the user's exact wsXMR leg before the request becomes fulfillable.
    transfer_checked_2022(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked2022 {
                from: ctx.accounts.user_wsxmr_ata.to_account_info(),
                mint: ctx.accounts.wsxmr_mint.to_account_info(),
                to: ctx.accounts.colp_request_escrow.to_account_info(),
                authority: ctx.accounts.user.to_account_info(),
            },
        ),
        wsxmr_amount,
        ctx.accounts.wsxmr_mint.decimals,
    )?;

    let req = &mut ctx.accounts.co_lp_request;
    req.request_id = request_id;
    req.vault = ctx.accounts.vault.key();
    req.user = ctx.accounts.user.key();
    req.wsxmr_amount = wsxmr_amount;
    req.min_collateral_amount = min_collateral_amount;
    req.deadline = deadline;
    req.position_nonce = nonce;
    req.status = CoLPRequestStatus::Requested;
    req.bump = ctx.bumps.co_lp_request;

    msg!(
        "Co-LP requested: {} wsXMR, min collateral {}",
        wsxmr_amount,
        min_collateral_amount
    );
    Ok(())
}

pub fn fulfill_co_lp(ctx: Context<FulfillCoLP>, collateral_amount: u64) -> Result<()> {
    let req = &mut ctx.accounts.co_lp_request;
    require!(
        req.status == CoLPRequestStatus::Requested,
        WrapSynthError::InvalidStatus
    );
    require!(
        Clock::get()?.unix_timestamp <= req.deadline,
        WrapSynthError::DeadlineExpired
    );
    let vault_key = ctx.accounts.vault.key();
    let vault_authority_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    require!(
        ctx.accounts.lp.key() == vault.lp_address,
        WrapSynthError::Unauthorized
    );
    require!(req.vault == vault_key, WrapSynthError::InvalidCoLPRequest);
    require!(
        vault.active && !vault.kick_active && !vault.frozen,
        WrapSynthError::VaultNotActive
    );
    let vault_lp_address = vault.lp_address;
    let vault_bump = vault.bump;
    {
        let global = ctx.accounts.global_state.load()?;
        validate_market_accounts(
            &global,
            &ctx.accounts.market_pool,
            ctx.accounts.market_collateral_vault.key(),
            ctx.accounts.market_wsxmr_vault.key(),
        )?;
    }
    require!(
        ctx.accounts.market_pool.wsxmr_reserve > 0,
        WrapSynthError::MarketNotActive
    );

    let required = proportional_collateral(&ctx.accounts.market_pool, req.wsxmr_amount)?;
    require!(
        required == collateral_amount,
        WrapSynthError::CoLPAmountMismatch
    );
    require!(
        required >= req.min_collateral_amount,
        WrapSynthError::CoLPAmountMismatch
    );
    require!(
        free_collateral(vault) >= required,
        WrapSynthError::InsufficientCollateral
    );

    // Never permit fulfillment at a freshly manipulated spot, regardless of the
    // governance oracle flag. This is the user-facing sandwich defense: the LP
    // cannot swap inside the same transaction/slot and cannot fulfill while spot
    // is outside the short-TWAP band. Because the user's floor is only a minimum,
    // this on-chain market-consistency check is load-bearing even when beta
    // deployments keep endogenous pricing disabled.
    require_colp_spot_twap_band(&mut ctx.accounts.market_pool, false)?;

    // Move vault collateral into the market and the escrowed user wsXMR out of
    // request escrow into the market. Both are exact amounts stored/validated on-chain.
    transfer_collateral_from_vault(
        &ctx.accounts.collateral_token_program,
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.market_collateral_vault.to_account_info(),
        &vault_authority_info,
        vault_lp_address,
        vault_bump,
        required,
        ctx.accounts.collateral_mint.decimals,
    )?;
    transfer_wsxmr_from_market(
        &ctx.accounts.token_program,
        &ctx.accounts.colp_request_escrow.to_account_info(),
        &ctx.accounts.wsxmr_mint.to_account_info(),
        &ctx.accounts.market_wsxmr_vault.to_account_info(),
        &ctx.accounts.market_pool.to_account_info(),
        ctx.accounts.market_pool.bump,
        req.wsxmr_amount,
    )?;

    let (shares, oracle_credit) = commit_liquidity(
        &mut ctx.accounts.market_pool,
        vault,
        required,
        req.wsxmr_amount,
        true,
        USER_COLP_ORACLE_CREDIT_BPS,
    )?;
    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    require_post_colp_health(&mut ctx.accounts.market_pool, vault, global_debt_index)?;

    let pos = &mut ctx.accounts.co_lp_position;
    pos.vault = vault_key;
    pos.user = req.user;
    pos.collateral_original = required;
    pos.wsxmr_original = req.wsxmr_amount;
    pos.liquidity = shares;
    pos.created_at = Clock::get()?.unix_timestamp;
    pos.nonce = req.position_nonce;
    pos.active = true;
    pos.bump = ctx.bumps.co_lp_position;
    pos.oracle_credit = oracle_credit;
    pos.collateral_fee_index_checkpoint = ctx.accounts.market_pool.collateral_fee_index;
    pos.wsxmr_fee_index_checkpoint = ctx.accounts.market_pool.wsxmr_fee_index;
    req.status = CoLPRequestStatus::Completed;

    msg!(
        "Co-LP fulfilled: {} collateral + {} wsXMR, {} shares",
        required,
        pos.wsxmr_original,
        shares
    );
    Ok(())
}

pub fn cancel_co_lp_request(ctx: Context<CancelCoLPRequest>) -> Result<()> {
    let req = &mut ctx.accounts.co_lp_request;
    require!(
        req.status == CoLPRequestStatus::Requested,
        WrapSynthError::InvalidStatus
    );
    let now = Clock::get()?.unix_timestamp;
    let caller = ctx.accounts.caller.key();
    let is_party = caller == req.user || ctx.accounts.vault.lp_address == caller;
    require!(is_party || now > req.deadline, WrapSynthError::Unauthorized);

    transfer_wsxmr_from_market(
        &ctx.accounts.token_program,
        &ctx.accounts.colp_request_escrow.to_account_info(),
        &ctx.accounts.wsxmr_mint.to_account_info(),
        &ctx.accounts.user_wsxmr_ata.to_account_info(),
        &ctx.accounts.market_pool.to_account_info(),
        ctx.accounts.market_pool.bump,
        req.wsxmr_amount,
    )?;
    req.status = CoLPRequestStatus::Cancelled;
    msg!(
        "Co-LP request cancelled: {} wsXMR refunded",
        req.wsxmr_amount
    );
    Ok(())
}

/// H1 holder-exit forcing function. A recent force-settled/slashed burn is
/// objective evidence that the LP is not servicing exits; if the vault's idle
/// collateral is also below the redemption floor, any caller may recall co-LP
/// positions. The instruction still pays every user leg only to accounts owned
/// by the position user and the vault leg only to vault escrow, so the caller
/// cannot profit directly from triggering the recall.
fn permissionless_colp_recall_open(
    pool: &mut MarketPool,
    vault: &Vault,
    global_debt_index: u64,
    now: i64,
) -> Result<bool> {
    if vault.deployed_collateral == 0 || vault.last_forced_exit_at == 0 {
        return Ok(false);
    }
    if now > vault.last_forced_exit_at + PERMISSIONLESS_COLP_RECALL_WINDOW_SECONDS {
        return Ok(false);
    }
    let threshold = coverage_threshold(pool, vault)?;
    let obligations = get_actual_debt(vault.normalized_debt, global_debt_index)
        .saturating_add(vault.pending_debt);
    if obligations == 0 {
        return Ok(false);
    }
    let required = required_collateral(obligations, threshold);
    let min_idle = (required as u128)
        .saturating_mul(MIN_IDLE_REDEMPTION_BPS as u128)
        / BPS_DENOMINATOR as u128;
    Ok((free_collateral(vault) as u128) < min_idle)
}

// ─── unwind ─────────────────────────────────────────────────────────────────
/// Close a full-range co-LP position using value-at-TWAP principal ownership:
/// each party receives half the withdrawn principal value, with collateral used
/// first and wsXMR covering any imbalance; accrued fees in both input tokens
/// split 50/50. During an
/// active kick this instruction is permissionless so liquidation cannot be griefed
/// by a passive co-LP participant.
pub fn unwind_co_lp(ctx: Context<UnwindCoLP>) -> Result<()> {
    let pos = &mut ctx.accounts.co_lp_position;
    require!(pos.active, WrapSynthError::InvalidStatus);
    let vault_key = ctx.accounts.vault.key();
    let vault = &mut ctx.accounts.vault;
    require!(pos.vault == vault_key, WrapSynthError::InvalidValue);
    let caller = ctx.accounts.caller.key();
    let is_party = caller == vault.lp_address || caller == pos.user;
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    {
        let global = ctx.accounts.global_state.load()?;
        validate_market_accounts(
            &global,
            &ctx.accounts.market_pool,
            ctx.accounts.market_collateral_vault.key(),
            ctx.accounts.market_wsxmr_vault.key(),
        )?;
    }

    let market_authority_info = ctx.accounts.market_pool.to_account_info();
    let market_bump = ctx.accounts.market_pool.bump;
    let pool = &mut ctx.accounts.market_pool;
    accrue_market(pool)?;
    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    let recall_open = permissionless_colp_recall_open(
        pool,
        vault,
        global_debt_index,
        Clock::get()?.unix_timestamp,
    )?;
    if !vault.kick_active {
        require!(is_party || recall_open, WrapSynthError::Unauthorized);
    }
    // Snapshot the coverage deficit BEFORE any position/share/vault mutation.
    // The post-unwind deficit may not exceed this value (R1): unwinds that
    // improve or preserve coverage are always allowed, even in vaults already
    // undercollateralized, so neither the LP nor users can be trapped.
    let pre_unwind_shortfall = coverage_shortfall(pool, vault, global_debt_index)?;
    require!(
        pool.total_shares >= pos.liquidity,
        WrapSynthError::InvalidValue
    );
    let collateral_out = ((pool.collateral_reserve as u128)
        .checked_mul(pos.liquidity)
        .ok_or(WrapSynthError::MathOverflow)?
        / pool.total_shares) as u64;
    let wsxmr_out = ((pool.wsxmr_reserve as u128)
        .checked_mul(pos.liquidity)
        .ok_or(WrapSynthError::MathOverflow)?
        / pool.total_shares) as u64;

    pool.collateral_reserve = pool.collateral_reserve.saturating_sub(collateral_out);
    pool.wsxmr_reserve = pool.wsxmr_reserve.saturating_sub(wsxmr_out);
    pool.total_shares = pool.total_shares.saturating_sub(pos.liquidity);
    pool.protocol_colp_shares = pool.protocol_colp_shares.saturating_sub(pos.liquidity);
    pool.external_colp_credit = pool.external_colp_credit.saturating_sub(pos.oracle_credit);

    vault.deployed_collateral = vault
        .deployed_collateral
        .saturating_sub(pos.collateral_original);
    vault.deployed_wsxmr = vault.deployed_wsxmr.saturating_sub(pos.wsxmr_original);
    vault.co_lp_shares = vault.co_lp_shares.saturating_sub(pos.liquidity);

    // Asset-leg principal ownership: collateral principal belongs to the vault and
    // wsXMR principal belongs to the user. Because Solana CPMM fees remain inside
    // reserves, the per-share fee index entitlement is first removed from the
    // pro-rata reserve withdrawal; only then are both accrued fee tokens split
    // 50/50. This avoids counting the same retained fee once as reserve principal
    // and again through the index.
    let collateral_fees = position_fee_entitlement(
        pos.liquidity,
        pos.collateral_fee_index_checkpoint,
        pool.collateral_fee_index,
    )?
    .min(collateral_out);
    let wsxmr_fees = position_fee_entitlement(
        pos.liquidity,
        pos.wsxmr_fee_index_checkpoint,
        pool.wsxmr_fee_index,
    )?
    .min(wsxmr_out);

    pool.collateral_fees_unclaimed = pool
        .collateral_fees_unclaimed
        .saturating_sub(collateral_fees);
    pool.wsxmr_fees_unclaimed = pool.wsxmr_fees_unclaimed.saturating_sub(wsxmr_fees);

    let collateral_principal = collateral_out
        .checked_sub(collateral_fees)
        .ok_or(WrapSynthError::MathOverflow)?;
    let wsxmr_principal = wsxmr_out
        .checked_sub(wsxmr_fees)
        .ok_or(WrapSynthError::MathOverflow)?;

    // Split the withdrawn principal basket by VALUE at a manipulation-resistant
    // price, not by whichever asset composition the pool happens to have after
    // the last swap. Each co-LP party supplied half the position's value at
    // entry and receives half at exit; accrued input fees are still split in
    // kind. Cross-asset dust amounts may be paid to either party when the pool
    // is imbalanced — that is exactly what prevents a swap→unwind→swap sandwich
    // from moving value between the vault and the user.
    let (twap_price, _) = sample_window(pool, pool.twap_windows[0]);
    let entry_price = (pos.collateral_original as u128)
        .saturating_mul(WSXMR_DECIMALS as u128)
        / pos.wsxmr_original.max(1) as u128;
    let fair_price = if twap_price > 0 { twap_price } else { entry_price };
    require!(fair_price > 0, WrapSynthError::MarketNotActive);

    let wsxmr_value = (wsxmr_principal as u128)
        .saturating_mul(fair_price)
        / WSXMR_DECIMALS as u128;
    let total_value = (collateral_principal as u128).saturating_add(wsxmr_value);
    let vault_value_target = total_value / 2;

    let (vault_collateral_principal, vault_wsxmr_principal) = if vault_value_target <= collateral_principal as u128 {
        (vault_value_target, 0u128)
    } else {
        let remaining_value = vault_value_target - collateral_principal as u128;
        let wsxmr_needed = remaining_value
            .saturating_mul(WSXMR_DECIMALS as u128)
            / fair_price;
        (
            collateral_principal as u128,
            wsxmr_needed.min(wsxmr_principal as u128),
        )
    };

    // Odd fee units favor the user by construction (vault receives floor half).
    let vault_collateral_fee = collateral_fees / 2;
    let user_collateral_fee = collateral_fees - vault_collateral_fee;
    let vault_wsxmr_fee = wsxmr_fees / 2;
    let user_wsxmr_fee = wsxmr_fees - vault_wsxmr_fee;

    let vault_collateral_total = (vault_collateral_principal as u64)
        .checked_add(vault_collateral_fee)
        .ok_or(WrapSynthError::MathOverflow)?;
    let user_collateral_total = collateral_principal
        .checked_sub(vault_collateral_principal as u64)
        .ok_or(WrapSynthError::MathOverflow)?
        .checked_add(user_collateral_fee)
        .ok_or(WrapSynthError::MathOverflow)?;
    let vault_wsxmr_total = (vault_wsxmr_principal as u64)
        .checked_add(vault_wsxmr_fee)
        .ok_or(WrapSynthError::MathOverflow)?;
    let user_wsxmr_total = wsxmr_principal
        .checked_sub(vault_wsxmr_principal as u64)
        .ok_or(WrapSynthError::MathOverflow)?
        .checked_add(user_wsxmr_fee)
        .ok_or(WrapSynthError::MathOverflow)?;

    transfer_collateral_from_market(
        &ctx.accounts.collateral_token_program,
        &ctx.accounts.market_collateral_vault.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &market_authority_info,
        market_bump,
        vault_collateral_total,
        ctx.accounts.collateral_mint.decimals,
    )?;
    transfer_collateral_from_market(
        &ctx.accounts.collateral_token_program,
        &ctx.accounts.market_collateral_vault.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.user_collateral_ata.to_account_info(),
        &market_authority_info,
        market_bump,
        user_collateral_total,
        ctx.accounts.collateral_mint.decimals,
    )?;
    // M3/L1: burn the vault's wsXMR share only up to the vault's outstanding
    // debt. Burning X wsXMR reduces the vault's obligation by the same amount,
    // so that portion stays inside the system exactly as if it had been repaid
    // and remains manipulation-independent. Any excess is ordinary circulating
    // wsXMR backed by the rest of the system rather than a claim on this vault;
    // on a debt-free (or nearly repaid) vault, burning it would destroy LP
    // value without reducing any obligation, so return only that excess to the
    // LP's wsXMR account.
    let actual_debt_before_burn = get_actual_debt(vault.normalized_debt, global_debt_index);
    let burnable_debt = actual_debt_before_burn
        .saturating_sub(vault.pending_burn_debt)
        .saturating_sub(vault.abandoned_burn_debt);
    let vault_wsxmr_burn = vault_wsxmr_total.min(burnable_debt);
    if vault_wsxmr_burn > 0 {
        let seeds: &[&[u8]] = &[MARKET_POOL_SEED, &[market_bump]];
        burn_wsxmr(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                BurnWsxmrCpi {
                    mint: ctx.accounts.wsxmr_mint.to_account_info(),
                    from: ctx.accounts.market_wsxmr_vault.to_account_info(),
                    authority: market_authority_info.clone(),
                },
                &[seeds],
            ),
            vault_wsxmr_burn,
        )?;
        let mut global = ctx.accounts.global_state.load_mut()?;
        let normalized_burn =
            normalize_debt(vault_wsxmr_burn, global.global_debt_index).min(vault.normalized_debt);
        vault.normalized_debt = vault.normalized_debt.saturating_sub(normalized_burn);
        global.global_total_debt = global
            .global_total_debt
            .saturating_sub(get_actual_debt(normalized_burn, global.global_debt_index));
    }
    let lp_wsxmr_excess = vault_wsxmr_total.saturating_sub(vault_wsxmr_burn);
    if lp_wsxmr_excess > 0 {
        // Direct LP positions already have an LP-owned user ATA in the
        // instruction, so callers may pass `lp_wsxmr_ata = null` in that case.
        // External-user positions must supply the LP-owned account explicitly.
        let lp_destination = if pos.user == vault.lp_address {
            ctx.accounts.user_wsxmr_ata.to_account_info()
        } else {
            ctx.accounts
                .lp_wsxmr_ata
                .as_ref()
                .ok_or(WrapSynthError::InvalidValue)?
                .to_account_info()
        };
        transfer_wsxmr_from_market(
            &ctx.accounts.token_program,
            &ctx.accounts.market_wsxmr_vault.to_account_info(),
            &ctx.accounts.wsxmr_mint.to_account_info(),
            &lp_destination,
            &market_authority_info,
            market_bump,
            lp_wsxmr_excess,
        )?;
    }
    transfer_wsxmr_from_market(
        &ctx.accounts.token_program,
        &ctx.accounts.market_wsxmr_vault.to_account_info(),
        &ctx.accounts.wsxmr_mint.to_account_info(),
        &ctx.accounts.user_wsxmr_ata.to_account_info(),
        &market_authority_info,
        market_bump,
        user_wsxmr_total,
    )?;

    // The vault's collateral fee share is retained in vault collateral together
    // with its principal leg. This is economically equivalent to an LP pending
    // return, while also making the asset immediately visible to conservative
    // backing accounting. The vault's wsXMR share was canceled against vault debt
    // up to the outstanding obligation; only debtless excess is returned to the LP.
    vault.collateral_amount = vault
        .collateral_amount
        .checked_add(vault_collateral_total)
        .ok_or(WrapSynthError::MathOverflow)?;

    // Outside liquidation, an unwind must not deepen the vault's coverage
    // deficit — but it never has to repair one either. A fully covered vault
    // (deficit 0) still cannot unwind into deficit, while a short vault can
    // always recall collateral as long as coverage does not get worse. During
    // a kick the permissionless liquidation path proceeds regardless.
    if !vault.kick_active && !(recall_open && !is_party) {
        let post_unwind_shortfall = coverage_shortfall(pool, vault, global_debt_index)?;
        require!(
            post_unwind_shortfall <= pre_unwind_shortfall,
            WrapSynthError::InsufficientCollateral
        );
    }

    pos.active = false;
    msg!(
        "Co-LP unwound value-split: vault {} collateral, user {} wsXMR, fees {} collateral/{} wsXMR",
        vault_collateral_total,
        user_wsxmr_total,
        collateral_fees,
        wsxmr_fees
    );
    Ok(())
}

// ─── swap ────────────────────────────────────────────────────────────────────
/// Exact-in swap in the protocol-owned market. `collateral_in=true` sells collateral
/// for wsXMR; false sells wsXMR for collateral. Fees remain inside reserves.
pub fn swap(ctx: Context<Swap>, collateral_in: bool, amount_in: u64, min_out: u64) -> Result<()> {
    {
        let global = ctx.accounts.global_state.load()?;
        validate_market_accounts(
            &global,
            &ctx.accounts.market_pool,
            ctx.accounts.market_collateral_vault.key(),
            ctx.accounts.market_wsxmr_vault.key(),
        )?;
    }
    let market_authority_info = ctx.accounts.market_pool.to_account_info();
    let market_bump = ctx.accounts.market_pool.bump;
    let pool = &mut ctx.accounts.market_pool;
    accrue_market(pool)?;
    require!(pool.total_shares > 0, WrapSynthError::MarketNotActive);
    let fee_in = input_fee_amount(amount_in)?;
    let total_shares = pool.total_shares;
    if collateral_in {
        increment_fee_index(&mut pool.collateral_fee_index, fee_in, total_shares)?;
        pool.collateral_fees_unclaimed = pool
            .collateral_fees_unclaimed
            .checked_add(fee_in)
            .ok_or(WrapSynthError::MathOverflow)?;
    } else {
        increment_fee_index(&mut pool.wsxmr_fee_index, fee_in, total_shares)?;
        pool.wsxmr_fees_unclaimed = pool
            .wsxmr_fees_unclaimed
            .checked_add(fee_in)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    let (reserve_in, reserve_out) = if collateral_in {
        (pool.collateral_reserve, pool.wsxmr_reserve)
    } else {
        (pool.wsxmr_reserve, pool.collateral_reserve)
    };
    let out = swap_quote(amount_in, reserve_in, reserve_out)?;
    require!(out >= min_out, WrapSynthError::SlippageExceeded);
    require!(out < reserve_out, WrapSynthError::InsufficientCollateral);

    if collateral_in {
        collateral_token::transfer_checked(
            CpiContext::new(
                ctx.accounts.collateral_token_program.to_account_info(),
                collateral_token::TransferChecked {
                    from: ctx.accounts.user_collateral_ata.to_account_info(),
                    mint: ctx.accounts.collateral_mint.to_account_info(),
                    to: ctx.accounts.market_collateral_vault.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount_in,
            ctx.accounts.collateral_mint.decimals,
        )?;
        transfer_wsxmr_from_market(
            &ctx.accounts.token_program,
            &ctx.accounts.market_wsxmr_vault.to_account_info(),
            &ctx.accounts.wsxmr_mint.to_account_info(),
            &ctx.accounts.user_wsxmr_ata.to_account_info(),
            &market_authority_info,
            market_bump,
            out,
        )?;
        pool.collateral_reserve = pool
            .collateral_reserve
            .checked_add(amount_in)
            .ok_or(WrapSynthError::MathOverflow)?;
        pool.wsxmr_reserve = pool
            .wsxmr_reserve
            .checked_sub(out)
            .ok_or(WrapSynthError::MathOverflow)?;
    } else {
        transfer_checked_2022(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked2022 {
                    from: ctx.accounts.user_wsxmr_ata.to_account_info(),
                    mint: ctx.accounts.wsxmr_mint.to_account_info(),
                    to: ctx.accounts.market_wsxmr_vault.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount_in,
            ctx.accounts.wsxmr_mint.decimals,
        )?;
        transfer_collateral_from_market(
            &ctx.accounts.collateral_token_program,
            &ctx.accounts.market_collateral_vault.to_account_info(),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.user_collateral_ata.to_account_info(),
            &market_authority_info,
            market_bump,
            out,
            ctx.accounts.collateral_mint.decimals,
        )?;
        pool.wsxmr_reserve = pool
            .wsxmr_reserve
            .checked_add(amount_in)
            .ok_or(WrapSynthError::MathOverflow)?;
        pool.collateral_reserve = pool
            .collateral_reserve
            .checked_sub(out)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    pool.last_swap_slot = Clock::get()?.slot;

    msg!(
        "Swap: {} in {} → {} out",
        amount_in,
        if collateral_in { "collateral" } else { "wsXMR" },
        out
    );
    Ok(())
}

// ─── legacy LP preference (retained; full-range positions do not consume it) ─
pub fn set_max_co_lp_range(ctx: Context<SetMaxCoLPRange>, bps: u16) -> Result<()> {
    require!(
        bps >= MIN_CO_LP_RANGE_BPS && bps <= MAX_CO_LP_RANGE_BPS,
        WrapSynthError::InvalidConfig
    );
    ctx.accounts.vault.max_co_lp_range_bps = bps;
    Ok(())
}

// ─── Accounts ────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct InitializeMarket<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(
        init,
        payer = authority,
        space = MarketPool::LEN,
        seeds = [MARKET_POOL_SEED],
        bump,
    )]
    pub market_pool: Box<Account<'info, MarketPool>>,
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        init,
        payer = authority,
        seeds = [MARKET_COLLATERAL_VAULT_SEED],
        bump,
        token::mint = collateral_mint,
        token::authority = market_pool,
        token::token_program = collateral_token_program,
    )]
    pub market_collateral_vault: Box<Account<'info, CollateralTokenAccount>>,
    #[account(
        init,
        payer = authority,
        seeds = [MARKET_WSXMR_VAULT_SEED],
        bump,
        token::mint = wsxmr_mint,
        token::authority = market_pool,
        token::token_program = token_program,
    )]
    pub market_wsxmr_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init,
        payer = authority,
        seeds = [CO_LP_REQUEST_ESCROW_SEED],
        bump,
        token::mint = wsxmr_mint,
        token::authority = market_pool,
        token::token_program = token_program,
    )]
    pub colp_request_escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetBootstrapDebtCaps<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, MarketPool>>,
}

#[derive(Accounts)]
pub struct SetOracleEnabled<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, MarketPool>>,
}

#[derive(Accounts)]
pub struct SetMarketFloors<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, MarketPool>>,
}

#[derive(Accounts)]
#[instruction(wsxmr_amount: u64, collateral_amount: u64, nonce: u64)]
pub struct UserOpenCoLP<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, lp.key().as_ref()],
        bump = vault.bump,
        constraint = vault.lp_address == lp.key() @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, MarketPool>>,
    #[account(
        init,
        payer = lp,
        space = CoLPPosition::LEN,
        seeds = [CO_LP_POSITION_SEED, vault.key().as_ref(), lp.key().as_ref(), &nonce.to_le_bytes()],
        bump,
    )]
    pub co_lp_position: Box<Account<'info, CoLPPosition>>,
    #[account(mut, constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidMarketPool)]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, constraint = market_collateral_vault.key() == market_pool.collateral_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_collateral_vault: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, constraint = market_wsxmr_vault.key() == market_pool.wsxmr_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_wsxmr_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = lp_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidMarketPool,
        constraint = lp_wsxmr_ata.owner == lp.key() @ WrapSynthError::Unauthorized,
    )]
    pub lp_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(wsxmr_amount: u64, min_collateral_amount: u64, deadline: i64, request_id: [u8; 32])]
pub struct RequestCoLP<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [VAULT_SEED, vault.lp_address.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, MarketPool>>,
    #[account(
        init,
        payer = user,
        space = CoLPRequest::LEN,
        seeds = [CO_LP_REQUEST_SEED, user.key().as_ref(), request_id.as_ref()],
        bump,
    )]
    pub co_lp_request: Box<Account<'info, CoLPRequest>>,
    #[account(constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidMarketPool)]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidMarketPool, constraint = user_wsxmr_ata.owner == user.key() @ WrapSynthError::Unauthorized)]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, constraint = colp_request_escrow.key() == market_pool.colp_request_escrow @ WrapSynthError::InvalidMarketPool)]
    pub colp_request_escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: key-only validation of market token accounts happens against the pool state in the handler.
    #[account(constraint = market_collateral_vault.key() == market_pool.collateral_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_collateral_vault: Box<Account<'info, CollateralTokenAccount>>,
    #[account(constraint = market_wsxmr_vault.key() == market_pool.wsxmr_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_wsxmr_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FulfillCoLP<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, lp.key().as_ref()], bump = vault.bump, constraint = vault.lp_address == lp.key() @ WrapSynthError::Unauthorized)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, MarketPool>>,
    #[account(mut, seeds = [CO_LP_REQUEST_SEED, co_lp_request.user.as_ref(), co_lp_request.request_id.as_ref()], bump = co_lp_request.bump)]
    pub co_lp_request: Box<Account<'info, CoLPRequest>>,
    #[account(
        init,
        payer = lp,
        space = CoLPPosition::LEN,
        seeds = [CO_LP_POSITION_SEED, vault.key().as_ref(), co_lp_request.user.as_ref(), co_lp_request.position_nonce.to_le_bytes().as_ref()],
        bump,
    )]
    pub co_lp_position: Box<Account<'info, CoLPPosition>>,
    #[account(mut, constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidMarketPool)]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()], bump, constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, constraint = market_collateral_vault.key() == market_pool.collateral_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_collateral_vault: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, constraint = market_wsxmr_vault.key() == market_pool.wsxmr_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_wsxmr_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, constraint = colp_request_escrow.key() == market_pool.colp_request_escrow @ WrapSynthError::InvalidMarketPool)]
    pub colp_request_escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelCoLPRequest<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [VAULT_SEED, vault.lp_address.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [CO_LP_REQUEST_SEED, co_lp_request.user.as_ref(), co_lp_request.request_id.as_ref()], bump = co_lp_request.bump, constraint = co_lp_request.vault == vault.key() @ WrapSynthError::InvalidCoLPRequest)]
    pub co_lp_request: Box<Account<'info, CoLPRequest>>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, MarketPool>>,
    #[account(constraint = wsxmr_mint.key() == market_pool.wsxmr_mint @ WrapSynthError::InvalidMarketPool)]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    /// CHECK: refund recipient is constrained by ownership/mint on the token account.
    #[account(mut, constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidMarketPool, constraint = user_wsxmr_ata.owner == co_lp_request.user @ WrapSynthError::Unauthorized)]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, constraint = colp_request_escrow.key() == market_pool.colp_request_escrow @ WrapSynthError::InvalidMarketPool)]
    pub colp_request_escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Program<'info, Token2022>,
}

#[derive(Accounts)]
pub struct UnwindCoLP<'info> {
    pub caller: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.lp_address.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, MarketPool>>,
    #[account(mut, seeds = [CO_LP_POSITION_SEED, co_lp_position.vault.as_ref(), co_lp_position.user.as_ref(), co_lp_position.nonce.to_le_bytes().as_ref()], bump = co_lp_position.bump)]
    pub co_lp_position: Box<Account<'info, CoLPPosition>>,
    #[account(mut, constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidMarketPool)]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()], bump, constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, constraint = market_collateral_vault.key() == market_pool.collateral_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_collateral_vault: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, constraint = market_wsxmr_vault.key() == market_pool.wsxmr_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_wsxmr_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, constraint = user_collateral_ata.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = user_collateral_ata.owner == co_lp_position.user @ WrapSynthError::Unauthorized)]
    pub user_collateral_ata: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidMarketPool, constraint = user_wsxmr_ata.owner == co_lp_position.user @ WrapSynthError::Unauthorized)]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
    /// LP-owned wsXMR account used only when the vault's share exceeds its
    /// outstanding debt. Optional for direct LP positions, where user_wsxmr_ata
    /// is already LP-owned; required for external-user positions with excess.
    #[account(mut, constraint = lp_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidMarketPool, constraint = lp_wsxmr_ata.owner == vault.lp_address @ WrapSynthError::Unauthorized)]
    pub lp_wsxmr_ata: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
}

#[derive(Accounts)]
pub struct Swap<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, MarketPool>>,
    #[account(mut, constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidMarketPool)]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, constraint = market_collateral_vault.key() == market_pool.collateral_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_collateral_vault: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, constraint = market_wsxmr_vault.key() == market_pool.wsxmr_vault @ WrapSynthError::InvalidMarketPool)]
    pub market_wsxmr_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, constraint = user_collateral_ata.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = user_collateral_ata.owner == user.key() @ WrapSynthError::Unauthorized)]
    pub user_collateral_ata: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidMarketPool, constraint = user_wsxmr_ata.owner == user.key() @ WrapSynthError::Unauthorized)]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
}

#[derive(Accounts)]
pub struct SetMaxCoLPRange<'info> {
    pub lp: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, lp.key().as_ref()], bump = vault.bump, constraint = vault.lp_address == lp.key() @ WrapSynthError::Unauthorized)]
    pub vault: Box<Account<'info, Vault>>,
}
