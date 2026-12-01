use anchor_lang::prelude::*;
use anchor_spl::token::{
    self as collateral_token, Mint as CollateralMint, Token, TokenAccount as CollateralTokenAccount,
};
use anchor_spl::token_2022::{
    burn as burn_token2022, transfer_checked as transfer_checked_2022, Burn as Burn2022, Token2022,
    TransferChecked as TransferChecked2022,
};
use anchor_spl::token_interface::{Mint, TokenAccount};

use crate::constants::*;
use crate::errors::WrapSynthError;
use crate::state::{CoLPPosition, CoLPRequest, CoLPRequestStatus, GlobalState, MarketPool, Vault};
use crate::utils::market::{
    accrue_market, coverage_threshold, endogenous_risk, proportional_collateral,
    shares_for_deposit, spot_price, swap_quote,
};
use crate::utils::math::{free_collateral, get_actual_debt, required_collateral, total_backing};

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
    pool.created_at = now;
    pool.last_update = now;
    pool.twap_windows = [short_window, medium_window, long_window];
    // 32 fixed-width buckets per long window. This is the Solana BPF stack/account
    // tradeoff; boundary proration error is bounded to one bucket on each side.
    pool.bucket_width = ((long_window as i64) + 31).max(32) / 32;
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

#[allow(clippy::too_many_arguments)]
fn burn_wsxmr_from_market<'info>(
    token_program: &Program<'info, Token2022>,
    from: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    market_authority: &AccountInfo<'info>,
    market_bump: u8,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[MARKET_POOL_SEED, &[market_bump]];
    burn_token2022(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            Burn2022 {
                mint: mint.clone(),
                from: from.clone(),
                authority: market_authority.clone(),
            },
            &[seeds],
        ),
        amount,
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
) -> Result<u128> {
    // Oracle accrues the pre-deposit state before reserve mutation.
    accrue_market(pool)?;
    let shares = shares_for_deposit(pool, collateral_amount, wsxmr_amount)?;
    require!(shares >= MIN_POOL_SHARES, WrapSynthError::ZeroAmount);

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

    Ok(shares)
}

/// Post-deploy coverage + idle-redemption checks. Collateral deployed into the
/// market counts as backing at face value, but a conservative idle buffer must
/// remain for burn/par redemption operations.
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
        total_backing(vault) >= required_collateral(obligations, threshold),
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

    let nonce_expected = ctx.accounts.global_state.load()?.request_nonce + 1;
    require!(nonce == nonce_expected, WrapSynthError::InvalidValue);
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
    // exactly proportional to current reserves. The first LP deposit bootstraps price.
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

    let shares = commit_liquidity(
        &mut ctx.accounts.market_pool,
        vault,
        collateral_amount,
        wsxmr_amount,
        true,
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
    ctx.accounts.global_state.load_mut()?.request_nonce = nonce;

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

    let nonce = ctx.accounts.global_state.load()?.request_nonce + 1;
    let expected_id = anchor_lang::solana_program::keccak::hashv(&[
        ctx.accounts.user.key().as_ref(),
        ctx.accounts.vault.key().as_ref(),
        &wsxmr_amount.to_le_bytes(),
        &min_collateral_amount.to_le_bytes(),
        &deadline.to_le_bytes(),
        &nonce.to_le_bytes(),
    ]);
    require!(
        request_id == expected_id.0,
        WrapSynthError::InvalidCoLPRequest
    );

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
    ctx.accounts.global_state.load_mut()?.request_nonce = nonce;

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

    // When the endogenous oracle is active, do not permit a fulfillment that is
    // materially distant from the short-window market price. The exact proportional
    // requirement already prevents imbalanced pool manipulation; this is an extra
    // sanity check against thin/stale books.
    let risk = endogenous_risk(&mut ctx.accounts.market_pool)?;
    if risk.active {
        let spot = spot_price(&ctx.accounts.market_pool);
        let upper = risk
            .short_price
            .saturating_mul(BPS_DENOMINATOR as u128 + COLP_SPOT_TWAP_MAX_DEVIATION_BPS as u128)
            / BPS_DENOMINATOR as u128;
        let lower = risk
            .short_price
            .saturating_mul(BPS_DENOMINATOR as u128 - COLP_SPOT_TWAP_MAX_DEVIATION_BPS as u128)
            / BPS_DENOMINATOR as u128;
        require!(
            spot <= upper && spot >= lower,
            WrapSynthError::CoLPAmountMismatch
        );
    }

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

    let shares = commit_liquidity(
        &mut ctx.accounts.market_pool,
        vault,
        required,
        req.wsxmr_amount,
        true,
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

// ─── unwind ─────────────────────────────────────────────────────────────────
/// Close a full-range co-LP position and split both token legs 50/50. The vault's
/// wsXMR half is burned against debt first; excess goes to the LP. During an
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
    if !vault.kick_active {
        require!(is_party, WrapSynthError::Unauthorized);
    }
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

    vault.deployed_collateral = vault
        .deployed_collateral
        .saturating_sub(pos.collateral_original);
    vault.deployed_wsxmr = vault.deployed_wsxmr.saturating_sub(pos.wsxmr_original);
    vault.co_lp_shares = vault.co_lp_shares.saturating_sub(pos.liquidity);

    // 50/50 ownership in both token legs. Odd units favor the user by construction
    // (vault receives floor half), matching the EVM distribution rule.
    let vault_collateral = collateral_out / 2;
    let user_collateral = collateral_out - vault_collateral;
    let vault_wsxmr = wsxmr_out / 2;
    let user_wsxmr = wsxmr_out - vault_wsxmr;

    transfer_collateral_from_market(
        &ctx.accounts.collateral_token_program,
        &ctx.accounts.market_collateral_vault.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &market_authority_info,
        market_bump,
        vault_collateral,
        ctx.accounts.collateral_mint.decimals,
    )?;
    transfer_collateral_from_market(
        &ctx.accounts.collateral_token_program,
        &ctx.accounts.market_collateral_vault.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.user_collateral_ata.to_account_info(),
        &market_authority_info,
        market_bump,
        user_collateral,
        ctx.accounts.collateral_mint.decimals,
    )?;
    vault.collateral_amount = vault
        .collateral_amount
        .checked_add(vault_collateral)
        .ok_or(WrapSynthError::MathOverflow)?;

    // Vault half of wsXMR is burned against actual debt. Remainder is transferable
    // to the LP; user half always goes to the position user.
    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    let debt = get_actual_debt(vault.normalized_debt, global_debt_index);
    let burn_amount = vault_wsxmr.min(debt);
    let normalized_burn = if burn_amount == 0 {
        0
    } else {
        ((burn_amount as u128).saturating_mul(DEBT_INDEX_PRECISION as u128)
            / global_debt_index as u128) as u64
    };
    let mut actual_burned = 0u64;
    if normalized_burn > 0 {
        actual_burned = burn_amount;
        burn_wsxmr_from_market(
            &ctx.accounts.token_program,
            &ctx.accounts.market_wsxmr_vault.to_account_info(),
            &ctx.accounts.wsxmr_mint.to_account_info(),
            &market_authority_info,
            market_bump,
            actual_burned,
        )?;
        vault.normalized_debt = vault.normalized_debt.saturating_sub(normalized_burn);
        let mut global = ctx.accounts.global_state.load_mut()?;
        global.global_total_debt = global.global_total_debt.saturating_sub(actual_burned);
    }
    let lp_wsxmr_excess = vault_wsxmr.saturating_sub(actual_burned);
    transfer_wsxmr_from_market(
        &ctx.accounts.token_program,
        &ctx.accounts.market_wsxmr_vault.to_account_info(),
        &ctx.accounts.wsxmr_mint.to_account_info(),
        &ctx.accounts.lp_wsxmr_ata.to_account_info(),
        &market_authority_info,
        market_bump,
        lp_wsxmr_excess,
    )?;
    transfer_wsxmr_from_market(
        &ctx.accounts.token_program,
        &ctx.accounts.market_wsxmr_vault.to_account_info(),
        &ctx.accounts.wsxmr_mint.to_account_info(),
        &ctx.accounts.user_wsxmr_ata.to_account_info(),
        &market_authority_info,
        market_bump,
        user_wsxmr,
    )?;

    pos.active = false;
    msg!(
        "Co-LP unwound: {} collateral/{} wsXMR out; burned {} debt",
        collateral_out,
        wsxmr_out,
        actual_burned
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
        seeds = [CO_LP_REQUEST_SEED, request_id.as_ref()],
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
    #[account(mut, seeds = [CO_LP_REQUEST_SEED, co_lp_request.request_id.as_ref()], bump = co_lp_request.bump)]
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
    #[account(mut, seeds = [CO_LP_REQUEST_SEED, co_lp_request.request_id.as_ref()], bump = co_lp_request.bump, constraint = co_lp_request.vault == vault.key() @ WrapSynthError::InvalidCoLPRequest)]
    pub co_lp_request: Box<Account<'info, CoLPRequest>>,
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
    #[account(mut, constraint = lp_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidMarketPool, constraint = lp_wsxmr_ata.owner == vault.lp_address @ WrapSynthError::Unauthorized)]
    pub lp_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidMarketPool, constraint = user_wsxmr_ata.owner == co_lp_position.user @ WrapSynthError::Unauthorized)]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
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
