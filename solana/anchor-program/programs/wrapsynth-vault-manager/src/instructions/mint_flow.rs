use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke;
use anchor_lang::solana_program::system_instruction;
use anchor_spl::token::{Mint as CollateralMint, Token, TokenAccount as CollateralTokenAccount};
use anchor_spl::token_2022::{mint_to, MintTo, Token2022};
use anchor_spl::token_interface::{Mint, TokenAccount};

use crate::constants::*;
use crate::errors::WrapSynthError;
use crate::instructions::vault_management::slash_to_pool;
use crate::state::events::{
    emit_mint_lifecycle, MINT_EVENT_ABANDONED, MINT_EVENT_CANCELLED, MINT_EVENT_EXPIRED_READY,
    MINT_EVENT_FINALIZED, MINT_EVENT_GRIEFING_CLAIMED, MINT_EVENT_INITIATED,
    MINT_EVENT_KEY_CANCELLED, MINT_EVENT_KEY_PROVIDED, MINT_EVENT_PARKED_RECLAIMED,
    MINT_EVENT_READY, MINT_EVENT_SECRET_REVEALED, MINT_EVENT_UNCLAIMED_SWEPT,
};
use crate::state::{GlobalState, MintRequest, MintStatus, PendingReturns, Vault};
use crate::utils::{
    market::{coverage_threshold_with_risk, enforce_bootstrap_debt_caps},
    math::{
        free_collateral, get_actual_debt, normalize_debt, par_lock_for, required_lamports,
        total_backing_with_market,
    },
    mul_verify,
};

// ─── initiate_mint ────────────────────────────────────────────────────────────

pub fn initiate_mint(
    ctx: Context<InitiateMint>,
    xmr_amount: u64,
    claim_commitment: [u8; 32],
    user_public_key: [u8; 32],
    request_id: [u8; 32],
    max_fee_bps: u16,
    max_griefing_deposit: u64,
) -> Result<()> {
    require!(
        xmr_amount >= XMR_TO_WSXMR_DIVISOR,
        WrapSynthError::XmrAmountTooSmall
    );
    require!(
        claim_commitment != [0u8; 32],
        WrapSynthError::InvalidCommitment
    );
    require!(
        user_public_key != [0u8; 32],
        WrapSynthError::InvalidCommitment
    );
    require!(
        anchor_lang::solana_program::keccak::hash(&user_public_key).0 == claim_commitment,
        WrapSynthError::InvalidCommitment
    );
    require!(
        ctx.accounts.recipient.key() != Pubkey::default(),
        WrapSynthError::ZeroAddress
    );

    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);
    // New obligations cannot open while a kick is live or the vault is frozen
    // (EVM vaultNotBlocked parity).
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    require!(
        vault.mint_fee_bps <= max_fee_bps,
        WrapSynthError::SlippageExceeded
    );
    let wsxmr_amount = xmr_amount / XMR_TO_WSXMR_DIVISOR;
    let (threshold, risk) = coverage_threshold_with_risk(&mut ctx.accounts.market_pool, vault)?;
    require!(
        threshold >= MIN_THRESHOLD_COLLATERAL,
        WrapSynthError::BelowMinThreshold
    );

    let (global_debt_index, global_total_debt) = {
        let global = ctx.accounts.global_state.load()?;
        (global.global_debt_index, global.global_total_debt)
    };
    let vault_total_debt = get_actual_debt(vault.normalized_debt, global_debt_index)
        .checked_add(vault.pending_debt)
        .ok_or(WrapSynthError::MathOverflow)?;
    enforce_bootstrap_debt_caps(
        &risk,
        &ctx.accounts.market_pool,
        global_total_debt,
        vault_total_debt,
        wsxmr_amount,
    )?;

    // Griefing deposit check — whitelisted minters bypass it (EVM parity)
    let is_whitelisted = {
        let count = vault.whitelisted_minter_count as usize;
        let mut found = false;
        for i in 0..count {
            if vault.whitelisted_minters[i] == ctx.accounts.initiator.key() {
                found = true;
                break;
            }
        }
        found
    };
    let griefing_deposit = if is_whitelisted {
        0
    } else {
        vault.mint_griefing_deposit
    };
    require!(
        griefing_deposit <= max_griefing_deposit,
        WrapSynthError::SlippageExceeded
    );
    if griefing_deposit > 0 {
        // Custody the deposit in the canonical program-controlled SOL escrow.
        // Merely checking a third-party balance would let the same lamports back
        // unlimited requests and would leave later pending-return credits unbacked.
        invoke(
            &system_instruction::transfer(
                &ctx.accounts.initiator.key(),
                &ctx.accounts.griefing_escrow.key(),
                griefing_deposit,
            ),
            &[
                ctx.accounts.initiator.to_account_info(),
                ctx.accounts.griefing_escrow.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;
    }

    let fee_amount = (wsxmr_amount as u128)
        .checked_mul(vault.mint_fee_bps as u128)
        .unwrap_or(0)
        / BPS_DENOMINATOR as u128;
    let fee_amount = fee_amount as u64;

    // Enforce the LP's absolute mint cap (EVM maxMintWsxmr parity — replaces
    // the price-relative max_mint_bps).
    if vault.max_mint_wsxmr > 0 {
        require!(
            wsxmr_amount <= vault.max_mint_wsxmr,
            WrapSynthError::InvalidValue
        );
    }

    // Capacity check — EVM initiateMint parity with Solana deployed-vs-idle
    // accounting. The physical key bond must fit in idle collateral, while
    // coverage may count the deployed co-LP collateral leg. This mint's own debt
    // is excluded because the 110% bond strictly exceeds its marginal success
    // coverage and the failure/success outcomes are mutually exclusive.
    let actual_debt = get_actual_debt(vault.normalized_debt, global_debt_index);
    let bond_shares = par_lock_for(wsxmr_amount, threshold);
    let idle_free = free_collateral(vault);
    require!(
        idle_free >= bond_shares,
        WrapSynthError::InsufficientCollateral
    );
    let backing_after_bond =
        total_backing_with_market(&ctx.accounts.market_pool, vault).saturating_sub(bond_shares);
    let other_obligations = actual_debt
        .checked_add(vault.pending_debt)
        .ok_or(WrapSynthError::MathOverflow)?;
    require!(
        backing_after_bond >= required_lamports(other_obligations, threshold),
        WrapSynthError::InsufficientCollateral
    );

    // Request IDs are client-chosen unique identifiers. The PDA `init` constraint
    // is the replay/collision check; there is no shared global nonce that another
    // user can use to jam unrelated requests in the same slot (M4).
    require!(request_id != [0u8; 32], WrapSynthError::InvalidMintRequest);

    // Extract vault key before mutable borrow.
    let vault_key = ctx.accounts.vault.key();

    let clock = Clock::get()?;
    let request = &mut ctx.accounts.mint_request;
    let vault = &mut ctx.accounts.vault;
    request.request_id = request_id;
    request.initiator = ctx.accounts.initiator.key();
    request.recipient = ctx.accounts.recipient.key();
    request.lp_vault = vault_key;
    request.xmr_amount = xmr_amount;
    request.wsxmr_amount = wsxmr_amount;
    request.fee_amount = fee_amount;
    request.claim_commitment = claim_commitment;
    request.user_public_key = user_public_key;
    request.lp_public_spend_key = [0u8; 32];
    request.lp_public_view_key = [0u8; 32];
    request.lp_commitment = [0u8; 32];
    request.timeout = clock.unix_timestamp + vault.mint_timeout_seconds;
    request.griefing_deposit = griefing_deposit;
    request.locked_collateral = 0;
    request.threshold_at_ready = 0;
    request.normalized_debt_amount = 0;
    request.vault_mint_nonce = vault.mint_nonce;
    request.revealed_secret = [0u8; 32];
    request.status = MintStatus::Pending;
    request.bump = ctx.bumps.mint_request;
    emit_mint_lifecycle(request, MINT_EVENT_INITIATED);

    msg!(
        "Mint initiated: {:?} for {} wsXMR",
        request_id,
        wsxmr_amount
    );
    Ok(())
}

// ─── provide_lp_key ───────────────────────────────────────────────────────────

pub fn provide_lp_key(
    ctx: Context<ProvideLPKey>,
    lp_public_spend_key: [u8; 32],
    lp_public_view_key: [u8; 32],
    lp_commitment: [u8; 32],
) -> Result<()> {
    let request = &mut ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::Pending,
        WrapSynthError::InvalidStatus
    );
    require!(
        ctx.accounts.lp.key() == ctx.accounts.vault.lp_address,
        WrapSynthError::Unauthorized
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp < request.timeout,
        WrapSynthError::DeadlineExpired
    );
    require!(
        request.vault_mint_nonce == ctx.accounts.vault.mint_nonce,
        WrapSynthError::MintNonceMismatch
    );
    require!(
        lp_public_spend_key != [0u8; 32],
        WrapSynthError::InvalidCommitment
    );
    require!(
        lp_public_view_key != [0u8; 32],
        WrapSynthError::InvalidCommitment
    );
    require!(
        lp_commitment != [0u8; 32],
        WrapSynthError::InvalidCommitment
    );
    // The commitment is the hash of the LP's compressed public spend key. Binding
    // the two values here is what makes the later secret reveal prove control of
    // the exact key half used to derive the user's deposit address; otherwise a
    // malicious LP could abandon with an unrelated secret and strand the XMR.
    require!(
        anchor_lang::solana_program::keccak::hash(&lp_public_spend_key).0 == lp_commitment,
        WrapSynthError::InvalidCommitment
    );
    // The deposit scheme deliberately uses the LP spend public key as the view
    // public key, making the revealable LP secret the deposit private view key.
    require!(
        lp_public_view_key == lp_public_spend_key,
        WrapSynthError::InvalidCommitment
    );
    // Already provided
    require!(
        request.lp_commitment == [0u8; 32],
        WrapSynthError::InvalidStatus
    );

    // The LP must not engage new keys while a kick is live — the vault is in
    // dispute (EVM vaultNotBlocked parity).
    require!(!ctx.accounts.vault.kick_active, WrapSynthError::KickActive);
    require!(!ctx.accounts.vault.frozen, WrapSynthError::VaultFrozen);

    // Reserve debt capacity now that the LP has engaged. Reverts if the vault
    // cannot plausibly serve this mint — prevents over-reservation.
    let vault = &mut ctx.accounts.vault;
    vault.pending_debt = vault
        .pending_debt
        .checked_add(request.wsxmr_amount)
        .ok_or(WrapSynthError::MathOverflow)?;
    // Reserve global bootstrap exposure only when the LP engages. Unengaged
    // user requests must not be able to occupy the global cap; committing the
    // LP key and bond is the first economically meaningful reservation.
    ctx.accounts.market_pool.pending_mint_debt = ctx
        .accounts
        .market_pool
        .pending_mint_debt
        .checked_add(request.wsxmr_amount)
        .ok_or(WrapSynthError::MathOverflow)?;

    // Compute the par-value key bond at the effective threshold — same sizing as
    // the set_mint_ready lock (EVM _parLockFor parity). Re-check the bootstrap cap
    // before the LP first locks collateral; the reservation itself is already
    // included in pending_mint_debt, so the additional amount is zero here.
    let (threshold, risk) = coverage_threshold_with_risk(&mut ctx.accounts.market_pool, vault)?;
    let global = ctx.accounts.global_state.load()?;
    let vault_total_debt = get_actual_debt(vault.normalized_debt, global.global_debt_index)
        .checked_add(vault.pending_debt)
        .ok_or(WrapSynthError::MathOverflow)?;
    enforce_bootstrap_debt_caps(
        &risk,
        &ctx.accounts.market_pool,
        global.global_total_debt,
        vault_total_debt,
        0,
    )?;
    drop(global);
    let bond_shares = par_lock_for(request.wsxmr_amount, threshold);

    let idle_free = free_collateral(vault);
    require!(
        idle_free >= bond_shares,
        WrapSynthError::InsufficientCollateral
    );
    let backing_after_bond =
        total_backing_with_market(&ctx.accounts.market_pool, vault).saturating_sub(bond_shares);
    let actual_debt = get_actual_debt(
        vault.normalized_debt,
        ctx.accounts.global_state.load()?.global_debt_index,
    );
    // pending_debt already includes this mint; exclude it from coverage because
    // the bond covers the mutually exclusive failure outcome.
    let other_obligations = actual_debt
        .checked_add(vault.pending_debt)
        .ok_or(WrapSynthError::MathOverflow)?
        .saturating_sub(request.wsxmr_amount);
    require!(
        backing_after_bond >= required_lamports(other_obligations, threshold),
        WrapSynthError::InsufficientCollateral
    );

    // Lock the key bond (total model: only increment locked_collateral)
    vault.locked_collateral = vault
        .locked_collateral
        .checked_add(bond_shares)
        .ok_or(WrapSynthError::MathOverflow)?;
    request.locked_collateral = bond_shares;

    request.lp_public_spend_key = lp_public_spend_key;
    request.lp_public_view_key = lp_public_view_key;
    request.lp_commitment = lp_commitment;
    request.status = MintStatus::KeyProvided;
    emit_mint_lifecycle(request, MINT_EVENT_KEY_PROVIDED);

    msg!("LP key provided for mint: {:?}", request.request_id);
    Ok(())
}

// ─── set_mint_ready ───────────────────────────────────────────────────────────

pub fn set_mint_ready(ctx: Context<SetMintReady>) -> Result<()> {
    let request = &mut ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::KeyProvided,
        WrapSynthError::InvalidStatus
    );
    require!(
        ctx.accounts.lp.key() == ctx.accounts.vault.lp_address,
        WrapSynthError::Unauthorized
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp < request.timeout,
        WrapSynthError::DeadlineExpired
    );
    require!(
        request.vault_mint_nonce == ctx.accounts.vault.mint_nonce,
        WrapSynthError::MintNonceMismatch
    );

    let vault = &mut ctx.accounts.vault;
    // Like provide_lp_key, the LP must not move an interactive mint further
    // into obligation while the vault is in dispute or frozen.
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);

    // Snapshot the effective coverage threshold — market-priced when active,
    // otherwise the LP quote/static floor. This becomes the mint's par settlement rate.
    let (threshold, risk) = coverage_threshold_with_risk(&mut ctx.accounts.market_pool, vault)?;
    {
        let global = ctx.accounts.global_state.load()?;
        let vault_total_debt = get_actual_debt(vault.normalized_debt, global.global_debt_index)
            .checked_add(vault.pending_debt)
            .ok_or(WrapSynthError::MathOverflow)?;
        enforce_bootstrap_debt_caps(
            &risk,
            &ctx.accounts.market_pool,
            global.global_total_debt,
            vault_total_debt,
            0,
        )?;
    }
    let lock_shares = par_lock_for(request.wsxmr_amount, threshold);

    let current_locked = request.locked_collateral;
    let idle_before_reprice = free_collateral(vault)
        .checked_add(current_locked)
        .ok_or(WrapSynthError::MathOverflow)?;
    require!(
        idle_before_reprice >= lock_shares,
        WrapSynthError::InsufficientCollateral
    );
    let backing_before_reprice = total_backing_with_market(&ctx.accounts.market_pool, vault)
        .checked_add(current_locked)
        .ok_or(WrapSynthError::MathOverflow)?;
    let backing_after_lock = backing_before_reprice.saturating_sub(lock_shares);
    let actual_debt = get_actual_debt(
        vault.normalized_debt,
        ctx.accounts.global_state.load()?.global_debt_index,
    );
    let other_obligations = actual_debt
        .checked_add(vault.pending_debt)
        .ok_or(WrapSynthError::MathOverflow)?
        .saturating_sub(request.wsxmr_amount);
    require!(
        backing_after_lock >= required_lamports(other_obligations, threshold),
        WrapSynthError::InsufficientCollateral
    );

    // Adjust the bond to the re-priced lock (top up or release the excess)
    if lock_shares > current_locked {
        let delta = lock_shares - current_locked;
        vault.locked_collateral = vault
            .locked_collateral
            .checked_add(delta)
            .ok_or(WrapSynthError::MathOverflow)?;
    } else if lock_shares < current_locked {
        let delta = current_locked - lock_shares;
        vault.locked_collateral = vault.locked_collateral.saturating_sub(delta);
    }
    request.locked_collateral = lock_shares;
    request.threshold_at_ready = threshold;

    request.status = MintStatus::Ready;
    request.timeout = clock.unix_timestamp + MINT_READY_EXTENSION;
    vault.pending_mint_count = vault
        .pending_mint_count
        .checked_add(1)
        .ok_or(WrapSynthError::MathOverflow)?;
    emit_mint_lifecycle(request, MINT_EVENT_READY);
    msg!("Mint ready: {:?}", request.request_id);
    Ok(())
}

// ─── reveal_secret ────────────────────────────────────────────────────────────

pub fn reveal_secret(ctx: Context<RevealSecret>, secret: [u8; 32]) -> Result<()> {
    let request = &mut ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::Ready,
        WrapSynthError::InvalidStatus
    );
    require!(secret != [0u8; 32], WrapSynthError::InvalidSecret);

    // Pure Ed25519 verification — no oracle, no yield sync, no CR check. The
    // secret is stored on-chain; finalize_mint reads it from storage so the
    // secret never appears in the calldata of a tx that can revert on vault
    // state (mirrors the EVM revealSecret/finalizeMint split).
    require!(
        mul_verify(&secret, &request.claim_commitment),
        WrapSynthError::InvalidSecret
    );

    request.revealed_secret = secret;
    request.status = MintStatus::SecretRevealed;
    emit_mint_lifecycle(request, MINT_EVENT_SECRET_REVEALED);
    msg!("Secret revealed for mint: {:?}", request.request_id);
    Ok(())
}

// ─── finalize_mint ────────────────────────────────────────────────────────────

pub fn finalize_mint(ctx: Context<FinalizeMint>) -> Result<()> {
    let request = &mut ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::SecretRevealed,
        WrapSynthError::InvalidStatus
    );
    require!(
        request.revealed_secret != [0u8; 32],
        WrapSynthError::InvalidStatus
    );

    // Extract bump and account_info before mutable borrows (needed for CPIs).
    let gs_bump = ctx.accounts.global_state.load()?.bump;
    let gs_info = ctx.accounts.global_state.to_account_info();
    let vault_account_info = ctx.accounts.vault.to_account_info();

    execute_finalize(
        request,
        &mut ctx.accounts.vault,
        &ctx.accounts.global_state,
        &mut ctx.accounts.market_pool,
        &ctx.accounts.wsxmr_mint,
        &ctx.accounts.recipient_wsxmr_ata,
        &ctx.accounts.lp_wsxmr_ata,
        &vault_account_info,
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.collateral_escrow.to_account_info(),
        &mut ctx.accounts.pending_returns,
        &ctx.accounts.collateral_token_program,
        &ctx.accounts.token_program,
        gs_info,
        gs_bump,
    )
}

/// Shared finalize logic used by finalize_mint and by cancel_mint's
/// SECRET_REVEALED branch. Caller must have verified status == SecretRevealed
/// and revealed_secret != 0.
#[allow(clippy::too_many_arguments)]
fn execute_finalize<'a>(
    request: &mut MintRequest,
    vault: &mut Vault,
    global_state: &AccountLoader<'a, GlobalState>,
    market_pool: &mut crate::state::MarketPool,
    wsxmr_mint: &InterfaceAccount<'a, Mint>,
    recipient_wsxmr_ata: &InterfaceAccount<'a, TokenAccount>,
    lp_wsxmr_ata: &InterfaceAccount<'a, TokenAccount>,
    vault_account: &AccountInfo<'a>,
    vault_collateral_escrow: &AccountInfo<'a>,
    collateral_mint: &AccountInfo<'a>,
    collateral_escrow: &AccountInfo<'a>,
    initiator_returns: &mut PendingReturns,
    collateral_token_program: &Program<'a, Token>,
    token_program: &Program<'a, Token2022>,
    gs_info: AccountInfo<'a>,
    gs_bump: u8,
) -> Result<()> {
    // Liquidation nonce invalidation check
    if request.vault_mint_nonce != vault.mint_nonce {
        // Vault was liquidated — cancel and compensate the user. The user's
        // secret is public, so the LP can sweep the XMR; slash the locked
        // collateral to the user if still held.
        let global = &mut *global_state.load_mut()?;
        request.status = MintStatus::Cancelled;
        request.timeout = Clock::get()?.unix_timestamp;
        vault.pending_mint_count = vault.pending_mint_count.saturating_sub(1);

        // Release the debt reservation — liquidation never touches pending_debt,
        // so the reservation is still held and must be freed here. The nonce
        // guard applies to collateral only, never to debt.
        vault.pending_debt = vault.pending_debt.saturating_sub(request.wsxmr_amount);
        market_pool.pending_mint_debt = market_pool
            .pending_mint_debt
            .saturating_sub(request.wsxmr_amount);

        if request.locked_collateral > 0 && vault.locked_collateral >= request.locked_collateral {
            vault.locked_collateral -= request.locked_collateral;
            // Total model: the slashed bond leaves the vault to the user.
            vault.collateral_amount = vault
                .collateral_amount
                .saturating_sub(request.locked_collateral);
            initiator_returns.collateral_amount = initiator_returns
                .collateral_amount
                .checked_add(request.locked_collateral)
                .ok_or(WrapSynthError::MathOverflow)?;
            global.global_pending_collateral = global
                .global_pending_collateral
                .checked_add(request.locked_collateral)
                .ok_or(WrapSynthError::MathOverflow)?;
            // Physically move the slashed bond into the program pool so the
            // pending-returns credit is backed. The system transfer is signed
            // by the vault escrow PDA, so holding the global_state borrow
            // across it is safe.
            slash_to_pool(
                vault,
                vault_account,
                vault_collateral_escrow,
                collateral_mint,
                collateral_escrow,
                collateral_token_program,
                request.locked_collateral,
                COLLATERAL_TOKEN_DECIMALS,
            )?;
        }
        if request.griefing_deposit > 0 {
            initiator_returns.sol_amount = initiator_returns
                .sol_amount
                .checked_add(request.griefing_deposit)
                .ok_or(WrapSynthError::MathOverflow)?;
            global.global_pending_sol = global
                .global_pending_sol
                .checked_add(request.griefing_deposit)
                .ok_or(WrapSynthError::MathOverflow)?;
        }
        emit_mint_lifecycle(request, MINT_EVENT_CANCELLED);
        msg!(
            "Mint cancelled (vault liquidated): {:?}",
            request.request_id
        );
        return Ok(());
    }

    // Debt/collateral accounting — scope the global borrow so the RefMut is
    // dropped before the mint_to CPIs reuse gs_info (global_state's
    // AccountInfo). invoke_signed borrows the account data to serialize, so we
    // must not hold a load_mut() across the CPI.
    {
        let global = &mut *global_state.load_mut()?;

        // Release locked collateral — mint succeeded, reservation no longer needed.
        // Total model: only the reservation is released; collateral stays in the vault.
        if request.locked_collateral > 0 && vault.locked_collateral >= request.locked_collateral {
            vault.locked_collateral -= request.locked_collateral;
        }

        // Release pending debt reservation and add to actual normalized debt
        vault.pending_debt = vault.pending_debt.saturating_sub(request.wsxmr_amount);
        market_pool.pending_mint_debt = market_pool
            .pending_mint_debt
            .saturating_sub(request.wsxmr_amount);
        let normalized = normalize_debt(request.wsxmr_amount, global.global_debt_index);
        vault.normalized_debt = vault
            .normalized_debt
            .checked_add(normalized)
            .ok_or(WrapSynthError::MathOverflow)?;
        request.normalized_debt_amount = normalized;
        global.global_total_debt = global
            .global_total_debt
            .checked_add(request.wsxmr_amount)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    // Mint wsXMR to recipient (net of fee) and fee to LP
    let seeds: &[&[u8]] = &[GLOBAL_STATE_SEED, &[gs_bump]];
    let signer_seeds = &[seeds];

    let net_amount = request.wsxmr_amount - request.fee_amount;
    if net_amount > 0 {
        let cpi_ctx = CpiContext::new_with_signer(
            token_program.to_account_info(),
            MintTo {
                mint: wsxmr_mint.to_account_info(),
                to: recipient_wsxmr_ata.to_account_info(),
                authority: gs_info.clone(),
            },
            signer_seeds,
        );
        mint_to(cpi_ctx, net_amount)?;
    }

    // Mint the LP's full fee to lp_wsxmr_ata — the protocol takes no cut.
    if request.fee_amount > 0 {
        let cpi_ctx = CpiContext::new_with_signer(
            token_program.to_account_info(),
            MintTo {
                mint: wsxmr_mint.to_account_info(),
                to: lp_wsxmr_ata.to_account_info(),
                authority: gs_info.clone(),
            },
            signer_seeds,
        );
        mint_to(cpi_ctx, request.fee_amount)?;
    }

    // Refund griefing deposit to initiator
    if request.griefing_deposit > 0 {
        initiator_returns.sol_amount = initiator_returns
            .sol_amount
            .checked_add(request.griefing_deposit)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    // Post-CPI global bookkeeping — fresh scoped borrow (CPIs are done above).
    {
        let global = &mut *global_state.load_mut()?;
        if request.griefing_deposit > 0 {
            global.global_pending_sol = global
                .global_pending_sol
                .checked_add(request.griefing_deposit)
                .ok_or(WrapSynthError::MathOverflow)?;
        }
    }
    vault.pending_mint_count = vault.pending_mint_count.saturating_sub(1);
    request.status = MintStatus::Completed;
    request.timeout = Clock::get()?.unix_timestamp;
    emit_mint_lifecycle(request, MINT_EVENT_FINALIZED);
    msg!("Mint finalized: {:?}", request.request_id);
    Ok(())
}

// ─── cancel_mint ──────────────────────────────────────────────────────────────

pub fn cancel_mint(ctx: Context<CancelMint>) -> Result<()> {
    let request = &mut ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::Pending
            || request.status == MintStatus::KeyProvided
            || request.status == MintStatus::Ready
            || request.status == MintStatus::SecretRevealed,
        WrapSynthError::InvalidStatus
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp >= request.timeout,
        WrapSynthError::TimeoutNotReached
    );

    let vault_account_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    let original_status = request.status;

    // Release reserved debt for mints that engaged the LP (KEY_PROVIDED/READY).
    // SECRET_REVEALED is excluded — execute_finalize handles its own debt
    // accounting. Unconditional for engaged mints: liquidation never touches
    // pending_debt, so the reservation is still held even when the nonce no longer matches.
    if original_status != MintStatus::Pending && original_status != MintStatus::SecretRevealed {
        vault.pending_debt = vault.pending_debt.saturating_sub(request.wsxmr_amount);
    }
    if original_status == MintStatus::KeyProvided || original_status == MintStatus::Ready {
        ctx.accounts.market_pool.pending_mint_debt = ctx
            .accounts
            .market_pool
            .pending_mint_debt
            .saturating_sub(request.wsxmr_amount);
    }

    if original_status == MintStatus::Pending {
        // LP never engaged — cancel and return the griefing deposit to the user.
        request.status = MintStatus::Cancelled;
        emit_mint_lifecycle(request, MINT_EVENT_CANCELLED);
        if request.griefing_deposit > 0 {
            ctx.accounts.initiator_returns.sol_amount = ctx
                .accounts
                .initiator_returns
                .sol_amount
                .checked_add(request.griefing_deposit)
                .ok_or(WrapSynthError::MathOverflow)?;
            let __global_pending_sol_cur = ctx.accounts.global_state.load()?.global_pending_sol;
            ctx.accounts.global_state.load_mut()?.global_pending_sol = __global_pending_sol_cur
                .checked_add(request.griefing_deposit)
                .ok_or(WrapSynthError::MathOverflow)?;
        }
        msg!("Mint cancelled (pending): {:?}", request.request_id);
    } else if original_status == MintStatus::KeyProvided {
        // LP keyed but the mint never became READY — either no deposit arrived or
        // the LP ghosted. The key bond stays locked: it is released if the LP
        // publishes lp_secret (abandon_key_provided_mint), slashed to the user if
        // they don't (reclaim_parked_deposit). Park the deposit as the reveal bounty.
        request.status = MintStatus::KeyCancelled;
        request.timeout = clock.unix_timestamp + LP_CLAIM_WINDOW;
        emit_mint_lifecycle(request, MINT_EVENT_KEY_CANCELLED);
        msg!("Mint key cancelled: {:?}", request.request_id);
    } else if original_status == MintStatus::SecretRevealed {
        // Secret already public via reveal_secret — mint anyway (see execute_finalize).
        let gs_bump = ctx.accounts.global_state.load()?.bump;
        let gs_info = ctx.accounts.global_state.to_account_info();
        execute_finalize(
            request,
            vault,
            &ctx.accounts.global_state,
            &mut ctx.accounts.market_pool,
            &ctx.accounts.wsxmr_mint,
            &ctx.accounts.recipient_wsxmr_ata,
            &ctx.accounts.lp_wsxmr_ata,
            &vault_account_info,
            &ctx.accounts.vault_collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.collateral_escrow.to_account_info(),
            &mut ctx.accounts.initiator_returns,
            &ctx.accounts.collateral_token_program,
            &ctx.accounts.token_program,
            gs_info,
            gs_bump,
        )?;
    } else {
        // READY, timed out, user never finalized. Move to EXPIRED_READY — the LP
        // must claim with a secret reveal within the claim window.
        request.status = MintStatus::ExpiredReady;
        request.timeout = clock.unix_timestamp + LP_CLAIM_WINDOW;
        emit_mint_lifecycle(request, MINT_EVENT_EXPIRED_READY);
        msg!("Mint expired ready: {:?}", request.request_id);
    }

    Ok(())
}

// ─── abandon_key_provided_mint ────────────────────────────────────────────────

pub fn abandon_key_provided_mint(
    ctx: Context<AbandonKeyProvidedMint>,
    lp_secret: [u8; 32],
) -> Result<()> {
    let request = &mut ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::KeyProvided || request.status == MintStatus::KeyCancelled,
        WrapSynthError::InvalidStatus
    );
    require!(
        ctx.accounts.lp.key() == ctx.accounts.vault.lp_address,
        WrapSynthError::Unauthorized
    );

    let clock = Clock::get()?;
    let vault = &mut ctx.accounts.vault;

    if request.status == MintStatus::KeyProvided {
        // Direct abandon — only after the mint timeout so the LP cannot key-then-
        // instant-abandon to farm griefing deposits from users about to send XMR.
        require!(
            clock.unix_timestamp >= request.timeout,
            WrapSynthError::TimeoutNotReached
        );
        // Release the debt reservation unconditionally — liquidation never touches
        // pending_debt, so it is still held even when the nonce no longer matches.
        vault.pending_debt = vault.pending_debt.saturating_sub(request.wsxmr_amount);
        ctx.accounts.market_pool.pending_mint_debt = ctx
            .accounts
            .market_pool
            .pending_mint_debt
            .saturating_sub(request.wsxmr_amount);
    } else {
        // KEY_CANCELLED — must claim within the parked-deposit window. cancel_mint
        // already released both the vault and global pending reservations.
        require!(
            clock.unix_timestamp < request.timeout,
            WrapSynthError::DeadlineExpired
        );
    }

    // Verify the LP secret matches the commitment
    require!(
        mul_verify(&lp_secret, &request.lp_commitment),
        WrapSynthError::InvalidSecret
    );

    request.status = MintStatus::Cancelled;
    emit_mint_lifecycle(request, MINT_EVENT_ABANDONED);

    // Release the key bond — the LP fulfilled their obligation by publishing
    // lp_secret. Total model: only the reservation is released. Guard covers the
    // liquidation-takeover case where locked was zeroed.
    if request.locked_collateral > 0 && vault.locked_collateral >= request.locked_collateral {
        vault.locked_collateral -= request.locked_collateral;
        request.locked_collateral = 0;
    }

    if request.griefing_deposit > 0 {
        ctx.accounts.lp_returns.sol_amount = ctx
            .accounts
            .lp_returns
            .sol_amount
            .checked_add(request.griefing_deposit)
            .ok_or(WrapSynthError::MathOverflow)?;
        let __global_pending_sol_cur = ctx.accounts.global_state.load()?.global_pending_sol;
        ctx.accounts.global_state.load_mut()?.global_pending_sol = __global_pending_sol_cur
            .checked_add(request.griefing_deposit)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    msg!("Mint abandoned by LP: {:?}", request.request_id);
    Ok(())
}

// ─── reclaim_parked_deposit ───────────────────────────────────────────────────

pub fn reclaim_parked_deposit(ctx: Context<ReclaimParkedDeposit>) -> Result<()> {
    let request = &mut ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::KeyCancelled,
        WrapSynthError::InvalidStatus
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp >= request.timeout,
        WrapSynthError::TimeoutNotReached
    );

    request.status = MintStatus::Cancelled;
    emit_mint_lifecycle(request, MINT_EVENT_PARKED_RECLAIMED);

    let vault_account_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    // Release the key bond reservation and slash it to the user even when a
    // liquidation bumped the mint nonce. Liquidation deliberately excludes these
    // locks from offered collateral; returning them to the vault afterward would
    // let the LP keep the bond despite never revealing the secret needed to
    // recover the user's parked XMR.
    if request.locked_collateral > 0 {
        if vault.locked_collateral >= request.locked_collateral {
            vault.locked_collateral -= request.locked_collateral;
        }
        // Total model: the slashed bond leaves the vault to the user.
        vault.collateral_amount = vault
            .collateral_amount
            .saturating_sub(request.locked_collateral);
        ctx.accounts.initiator_returns.collateral_amount = ctx
            .accounts
            .initiator_returns
            .collateral_amount
            .checked_add(request.locked_collateral)
            .ok_or(WrapSynthError::MathOverflow)?;
        let __global_pending_collateral_cur =
            ctx.accounts.global_state.load()?.global_pending_collateral;
        ctx.accounts
            .global_state
            .load_mut()?
            .global_pending_collateral = __global_pending_collateral_cur
            .checked_add(request.locked_collateral)
            .ok_or(WrapSynthError::MathOverflow)?;
        slash_to_pool(
            vault,
            &vault_account_info,
            &ctx.accounts.vault_collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_token_program,
            request.locked_collateral,
            COLLATERAL_TOKEN_DECIMALS,
        )?;
    }

    if request.griefing_deposit > 0 {
        ctx.accounts.initiator_returns.sol_amount = ctx
            .accounts
            .initiator_returns
            .sol_amount
            .checked_add(request.griefing_deposit)
            .ok_or(WrapSynthError::MathOverflow)?;
        let __global_pending_sol_cur = ctx.accounts.global_state.load()?.global_pending_sol;
        ctx.accounts.global_state.load_mut()?.global_pending_sol = __global_pending_sol_cur
            .checked_add(request.griefing_deposit)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    msg!(
        "Parked deposit reclaimed for mint: {:?}",
        request.request_id
    );
    Ok(())
}

// ─── claim_griefing_deposit ───────────────────────────────────────────────────

pub fn claim_griefing_deposit(
    ctx: Context<ClaimGriefingDeposit>,
    lp_secret: [u8; 32],
) -> Result<()> {
    let request = &mut ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::ExpiredReady,
        WrapSynthError::InvalidStatus
    );
    require!(
        ctx.accounts.lp.key() == ctx.accounts.vault.lp_address,
        WrapSynthError::Unauthorized
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp < request.timeout,
        WrapSynthError::DeadlineExpired
    );

    // Verify the LP secret matches the commitment — proves the LP was ready to
    // finalize and the user abandoned the mint.
    require!(
        mul_verify(&lp_secret, &request.lp_commitment),
        WrapSynthError::InvalidSecret
    );

    let vault = &mut ctx.accounts.vault;
    request.status = MintStatus::Cancelled;
    emit_mint_lifecycle(request, MINT_EVENT_GRIEFING_CLAIMED);
    vault.pending_mint_count = vault.pending_mint_count.saturating_sub(1);

    // Release locked collateral back to vault — LP revealed their secret, user
    // can recover XMR from the shared address. Total model: reservation only.
    if request.locked_collateral > 0 && vault.locked_collateral >= request.locked_collateral {
        vault.locked_collateral -= request.locked_collateral;
    }

    if request.griefing_deposit > 0 {
        ctx.accounts.lp_returns.sol_amount = ctx
            .accounts
            .lp_returns
            .sol_amount
            .checked_add(request.griefing_deposit)
            .ok_or(WrapSynthError::MathOverflow)?;
        let __global_pending_sol_cur = ctx.accounts.global_state.load()?.global_pending_sol;
        ctx.accounts.global_state.load_mut()?.global_pending_sol = __global_pending_sol_cur
            .checked_add(request.griefing_deposit)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    msg!(
        "Griefing deposit claimed by LP for mint: {:?}",
        request.request_id
    );
    Ok(())
}

// ─── sweep_unclaimed_expired_mint ─────────────────────────────────────────────

pub fn sweep_unclaimed_expired_mint(ctx: Context<SweepUnclaimedExpiredMint>) -> Result<()> {
    let request = &mut ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::ExpiredReady,
        WrapSynthError::InvalidStatus
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp >= request.timeout,
        WrapSynthError::TimeoutNotReached
    );

    let vault_account_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    request.status = MintStatus::Cancelled;
    emit_mint_lifecycle(request, MINT_EVENT_UNCLAIMED_SWEPT);
    vault.pending_mint_count = vault.pending_mint_count.saturating_sub(1);

    // Release the par-value lock and slash it to the user even when liquidation
    // bumped the mint nonce. The lock was excluded from the liquidation offer,
    // so the user must retain the same bond protection after the auction.
    if request.locked_collateral > 0 {
        if vault.locked_collateral >= request.locked_collateral {
            vault.locked_collateral -= request.locked_collateral;
        }
        // Total model: the slashed lock leaves the vault to the user.
        vault.collateral_amount = vault
            .collateral_amount
            .saturating_sub(request.locked_collateral);
        ctx.accounts.initiator_returns.collateral_amount = ctx
            .accounts
            .initiator_returns
            .collateral_amount
            .checked_add(request.locked_collateral)
            .ok_or(WrapSynthError::MathOverflow)?;
        let __global_pending_collateral_cur =
            ctx.accounts.global_state.load()?.global_pending_collateral;
        ctx.accounts
            .global_state
            .load_mut()?
            .global_pending_collateral = __global_pending_collateral_cur
            .checked_add(request.locked_collateral)
            .ok_or(WrapSynthError::MathOverflow)?;
        slash_to_pool(
            vault,
            &vault_account_info,
            &ctx.accounts.vault_collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_token_program,
            request.locked_collateral,
            COLLATERAL_TOKEN_DECIMALS,
        )?;
    }

    if request.griefing_deposit > 0 {
        ctx.accounts.initiator_returns.sol_amount = ctx
            .accounts
            .initiator_returns
            .sol_amount
            .checked_add(request.griefing_deposit)
            .ok_or(WrapSynthError::MathOverflow)?;
        let __global_pending_sol_cur = ctx.accounts.global_state.load()?.global_pending_sol;
        ctx.accounts.global_state.load_mut()?.global_pending_sol = __global_pending_sol_cur
            .checked_add(request.griefing_deposit)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    msg!("Unclaimed expired mint swept: {:?}", request.request_id);
    Ok(())
}

// ─── close_mint_request ─────────────────────────────────────────────────────

/// Close a terminal mint request and refund its rent to the initiator. This is
/// deliberately user-signed rather than permissionless: completed mint accounts
/// can still be useful Monero recovery evidence until the user has exported or
/// swept the deposit, so only the owner of the rent may choose to discard it.
pub fn close_mint_request(ctx: Context<CloseMintRequest>) -> Result<()> {
    let request = &ctx.accounts.mint_request;
    require!(
        request.status == MintStatus::Completed || request.status == MintStatus::Cancelled,
        WrapSynthError::InvalidStatus
    );
    if request.revealed_secret != [0u8; 32] {
        let now = Clock::get()?.unix_timestamp;
        require!(
            now >= request.timeout.saturating_add(SECRET_CLOSE_GRACE_SECONDS),
            WrapSynthError::DeadlineNotExpired
        );
    }
    msg!("Mint request closed: {:?}", request.request_id);
    Ok(())
}

// ─── Accounts ────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct CloseMintRequest<'info> {
    #[account(mut)]
    pub initiator: Signer<'info>,
    #[account(
        mut,
        close = initiator,
        seeds = [MINT_REQUEST_SEED, initiator.key().as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
        constraint = mint_request.initiator == initiator.key() @ WrapSynthError::Unauthorized,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,
}

#[derive(Accounts)]
#[instruction(xmr_amount: u64, claim_commitment: [u8; 32], user_public_key: [u8; 32], request_id: [u8; 32], max_fee_bps: u16, max_griefing_deposit: u64)]
pub struct InitiateMint<'info> {
    #[account(mut)]
    pub initiator: Signer<'info>,

    /// CHECK: recipient may differ from initiator
    pub recipient: AccountInfo<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
        constraint = vault.active @ WrapSynthError::VaultNotActive,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,

    #[account(
        init,
        payer = initiator,
        space = MintRequest::LEN,
        seeds = [MINT_REQUEST_SEED, initiator.key().as_ref(), request_id.as_ref()],
        bump,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,

    /// Canonical program-controlled SOL escrow account for griefing deposits.
    /// CHECK: validated by seed constraint; custody transfer is performed in the instruction.
    #[account(mut, seeds = [SOL_ESCROW_SEED], bump)]
    pub griefing_escrow: AccountInfo<'info>,

    #[account(
        mut,
        seeds = [PENDING_RETURNS_SEED, initiator.key().as_ref()],
        bump,
    )]
    pub initiator_pending_returns: Account<'info, crate::state::PendingReturns>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetMintReady<'info> {
    pub lp: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, lp.key().as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,

    #[account(
        mut,
        seeds = [MINT_REQUEST_SEED, mint_request.initiator.as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
        constraint = mint_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,
}

#[derive(Accounts)]
pub struct FinalizeMint<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,

    #[account(
        mut,
        seeds = [MINT_REQUEST_SEED, mint_request.initiator.as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
        constraint = mint_request.lp_vault == vault.key() @ WrapSynthError::InvalidMintRequest,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,

    #[account(
        mut,
        constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidWsxmrAccount,
    )]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        constraint = recipient_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount,
        constraint = recipient_wsxmr_ata.owner == mint_request.recipient @ WrapSynthError::Unauthorized,
    )]
    pub recipient_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        constraint = lp_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount,
        constraint = lp_wsxmr_ata.owner == vault.lp_address @ WrapSynthError::Unauthorized,
    )]
    pub lp_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Pre-existing PendingReturns for mint initiator. Created via initialize_pending_returns.
    #[account(
        mut,
        seeds = [PENDING_RETURNS_SEED, mint_request.initiator.as_ref()],
        bump = pending_returns.bump,
        constraint = pending_returns.owner == mint_request.initiator @ WrapSynthError::InvalidMintRequest,
    )]
    pub pending_returns: Account<'info, crate::state::PendingReturns>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ProvideLPKey<'info> {
    pub lp: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, lp.key().as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,

    #[account(
        mut,
        seeds = [MINT_REQUEST_SEED, mint_request.initiator.as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
        constraint = mint_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,
}

#[derive(Accounts)]
pub struct RevealSecret<'info> {
    /// CHECK: permissionless — anyone can reveal the secret on behalf of the user
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [MINT_REQUEST_SEED, mint_request.initiator.as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,
}

#[derive(Accounts)]
pub struct AbandonKeyProvidedMint<'info> {
    pub lp: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, lp.key().as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,

    #[account(
        mut,
        seeds = [MINT_REQUEST_SEED, mint_request.initiator.as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
        constraint = mint_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,

    /// Pre-existing PendingReturns for vault LP.
    #[account(
        mut,
        seeds = [PENDING_RETURNS_SEED, vault.lp_address.as_ref()],
        bump = lp_returns.bump,
        constraint = lp_returns.owner == vault.lp_address @ WrapSynthError::Unauthorized,
    )]
    pub lp_returns: Box<Account<'info, PendingReturns>>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ReclaimParkedDeposit<'info> {
    /// CHECK: permissionless — anyone can reclaim after the LP claim window lapses
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [MINT_REQUEST_SEED, mint_request.initiator.as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
        constraint = mint_request.lp_vault == vault.key() @ WrapSynthError::InvalidMintRequest,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,

    /// Pre-existing PendingReturns for mint initiator (collateral slash + SOL refund).
    #[account(
        mut,
        seeds = [PENDING_RETURNS_SEED, mint_request.initiator.as_ref()],
        bump = initiator_returns.bump,
        constraint = initiator_returns.owner == mint_request.initiator @ WrapSynthError::InvalidMintRequest,
    )]
    pub initiator_returns: Box<Account<'info, PendingReturns>>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimGriefingDeposit<'info> {
    pub lp: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, lp.key().as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [MINT_REQUEST_SEED, mint_request.initiator.as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
        constraint = mint_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,

    /// Pre-existing PendingReturns for vault LP.
    #[account(
        mut,
        seeds = [PENDING_RETURNS_SEED, vault.lp_address.as_ref()],
        bump = lp_returns.bump,
        constraint = lp_returns.owner == vault.lp_address @ WrapSynthError::Unauthorized,
    )]
    pub lp_returns: Box<Account<'info, PendingReturns>>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SweepUnclaimedExpiredMint<'info> {
    /// CHECK: permissionless — anyone can sweep after the LP claim window lapses
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [MINT_REQUEST_SEED, mint_request.initiator.as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
        constraint = mint_request.lp_vault == vault.key() @ WrapSynthError::InvalidMintRequest,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,

    /// Pre-existing PendingReturns for mint initiator (collateral slash + SOL refund).
    #[account(
        mut,
        seeds = [PENDING_RETURNS_SEED, mint_request.initiator.as_ref()],
        bump = initiator_returns.bump,
        constraint = initiator_returns.owner == mint_request.initiator @ WrapSynthError::InvalidMintRequest,
    )]
    pub initiator_returns: Box<Account<'info, PendingReturns>>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelMint<'info> {
    /// CHECK: permissionless — anyone can cancel an expired request
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,

    #[account(
        mut,
        seeds = [MINT_REQUEST_SEED, mint_request.initiator.as_ref(), mint_request.request_id.as_ref()],
        bump = mint_request.bump,
        constraint = mint_request.lp_vault == vault.key() @ WrapSynthError::InvalidMintRequest,
    )]
    pub mint_request: Box<Account<'info, MintRequest>>,

    /// Pre-existing PendingReturns for mint initiator (SOL refund + collateral slash).
    #[account(
        mut,
        seeds = [PENDING_RETURNS_SEED, mint_request.initiator.as_ref()],
        bump = initiator_returns.bump,
        constraint = initiator_returns.owner == mint_request.initiator @ WrapSynthError::InvalidMintRequest,
    )]
    pub initiator_returns: Box<Account<'info, PendingReturns>>,

    // ── Accounts required only for the SECRET_REVEALED branch (inline finalize) ──
    #[account(
        mut,
        constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidWsxmrAccount,
    )]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        constraint = recipient_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount,
        constraint = recipient_wsxmr_ata.owner == mint_request.recipient @ WrapSynthError::Unauthorized,
    )]
    pub recipient_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        constraint = lp_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount,
        constraint = lp_wsxmr_ata.owner == vault.lp_address @ WrapSynthError::Unauthorized,
    )]
    pub lp_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}
