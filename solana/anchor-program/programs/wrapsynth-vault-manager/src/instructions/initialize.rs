use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable::{self, UpgradeableLoaderState};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::solana_program::system_instruction;
use anchor_spl::token::{Mint as CollateralMint, Token, TokenAccount as CollateralTokenAccount};
use anchor_spl::token_2022::{self, InitializeMint2, Token2022};

use crate::constants::*;
use crate::errors::WrapSynthError;
use crate::state::GlobalState;

/// Initialize the protocol: create GlobalState PDA, the wsXMR Token-2022 mint,
/// and the program-owned collateral pending-returns pool. The collateral mint
/// is supplied by the deployer (canonical 9-decimal Wrapped SOL / NATIVE_MINT
/// on mainnet and devnet).
pub fn handler(ctx: Context<Initialize>) -> Result<()> {
    require!(
        ctx.accounts.collateral_mint.decimals == COLLATERAL_TOKEN_DECIMALS,
        WrapSynthError::InvalidCollateralAccount
    );
    // Production deployments accept only canonical Wrapped SOL. The lifecycle
    // localnet build keeps a test mint so the integration suite can control supply.
    #[cfg(not(feature = "test-lifecycle"))]
    require!(
        ctx.accounts.collateral_mint.key() == anchor_spl::token::spl_token::native_mint::ID,
        WrapSynthError::InvalidCollateralAccount
    );

    // Initialization is one-time but the transaction itself is permissionless to
    // submit. Bind it to the upgrade authority recorded in the program's
    // ProgramData account so a third party cannot front-run deployment and
    // capture GlobalState.authority or choose hostile collateral terms.
    let (expected_program_data, _) = Pubkey::find_program_address(
        &[crate::ID.as_ref()],
        &bpf_loader_upgradeable::ID,
    );
    let programdata_valid = ctx.accounts.program_data.key() == expected_program_data
        && ctx.accounts.program_data.owner == &bpf_loader_upgradeable::ID;
    if programdata_valid {
        let loader_state: UpgradeableLoaderState = bincode::deserialize(
            &ctx.accounts.program_data.try_borrow_data()?,
        )
        .map_err(|_| WrapSynthError::Unauthorized)?;
        let upgrade_authority = match loader_state {
            UpgradeableLoaderState::ProgramData {
                upgrade_authority_address,
                ..
            } => upgrade_authority_address,
            _ => None,
        };
        // Genesis-loaded localnet programs (solana-test-validator --bpf-program)
        // are written with the upgrade authority set to the default pubkey,
        // i.e. effectively immutable. The lifecycle test build permits
        // initialization in that environment only; production binaries require
        // the signer to be the real recorded upgrade authority.
        let genesis_defaulted = upgrade_authority.is_none()
            || upgrade_authority == Some(Pubkey::default());
        require!(
            upgrade_authority == Some(ctx.accounts.authority.key())
                || (cfg!(feature = "test-lifecycle") && genesis_defaulted),
            WrapSynthError::OnlyDeployer
        );
    } else {
        // Genesis-loaded localnet programs (solana-test-validator --bpf-program)
        // have no ProgramData account at all. The lifecycle test build permits
        // initialization in that environment only; production binaries refuse.
        require!(
            cfg!(feature = "test-lifecycle"),
            WrapSynthError::Unauthorized
        );
    }

    let global = &mut ctx.accounts.global_state.load_init()?;
    global.authority = ctx.accounts.authority.key();
    global.wsxmr_mint = ctx.accounts.wsxmr_mint.key();
    global.collateral_mint = ctx.accounts.collateral_mint.key();
    global.liquidity_router = Pubkey::default();
    global.market_pool = Pubkey::default();
    global.global_total_debt = 0;
    global.global_debt_index = INITIAL_DEBT_INDEX;
    global.global_pending_collateral = 0;
    global.global_pending_sol = 0;
    global.global_bad_debt = 0;
    global.global_pending_burn_debt = 0;
    global.request_nonce = 0;
    global.vault_count = 0;
    global.bump = ctx.bumps.global_state;
    global.mint_paused = 0;
    global._reserved = [0u8; 6];

    // Manual Token-2022 mint allocation/initialization. Anchor 0.30/0.31's
    // InterfaceAccount<Mint> init path double-invokes InitializeMint2 on Token-2022.
    let mint_bump = ctx.bumps.wsxmr_mint;
    let mint_seeds: &[&[u8]] = &[WSXMR_MINT_SEED, &[mint_bump]];
    let mint_signer = &[mint_seeds];
    let mint_space: u64 = 82;
    let mint_rent = Rent::get()?.minimum_balance(mint_space as usize);

    // A griefing transfer of lamports to the mint PDA before initialize must not
    // brick deployment. Fund any missing rent first, then allocate/assign with
    // the PDA signature instead of relying on create_account's zero-balance case.
    let mint_info = ctx.accounts.wsxmr_mint.to_account_info();
    let mint_key = ctx.accounts.wsxmr_mint.key();
    let mint_lamports = mint_info.lamports();
    if mint_lamports < mint_rent {
        anchor_lang::system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.authority.to_account_info(),
                    to: mint_info.clone(),
                },
            ),
            mint_rent - mint_lamports,
        )?;
    }
    invoke_signed(
        &system_instruction::allocate(&mint_key, mint_space),
        &[mint_info.clone()],
        mint_signer,
    )?;
    invoke_signed(
        &system_instruction::assign(&mint_key, ctx.accounts.token_program.key),
        &[mint_info],
        mint_signer,
    )?;

    let global_key = ctx.accounts.global_state.key();
    token_2022::initialize_mint2(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            InitializeMint2 {
                mint: ctx.accounts.wsxmr_mint.to_account_info(),
            },
        ),
        8,
        &global_key,
        None,
    )?;

    // Pre-fund the zero-data SOL griefing escrow to rent exemption. Without a
    // permanent floor the escrow balance could land in (0, rent_minimum) after
    // deposits/withdrawals and every non-zero system transfer touching it would
    // revert with InsufficientFundsForRent — freezing mints or SOL withdrawals.
    // Deposit payout logic only ever pays out user-deposited amounts, so this
    // floor lamport balance is never spent.
    let escrow_rent = Rent::get()?.minimum_balance(0);
    anchor_lang::system_program::transfer(
        CpiContext::new(
            ctx.accounts.system_program.to_account_info(),
            anchor_lang::system_program::Transfer {
                from: ctx.accounts.authority.to_account_info(),
                to: ctx.accounts.sol_escrow.to_account_info(),
            },
        ),
        escrow_rent,
    )?;

    msg!(
        "WrapSynth initialized. wsXMR mint: {}, collateral mint: {}",
        ctx.accounts.wsxmr_mint.key(),
        ctx.accounts.collateral_mint.key()
    );
    Ok(())
}

/// Set the liquidity router — one-time, deployer only. Retained for compatibility;
/// the Solana-native market/co-LP path does not require a trusted router.
pub fn set_liquidity_router(ctx: Context<SetLiquidityRouter>, router: Pubkey) -> Result<()> {
    let global = &mut ctx.accounts.global_state.load_mut()?;
    require!(
        ctx.accounts.authority.key() == global.authority,
        WrapSynthError::OnlyDeployer
    );
    require!(
        global.liquidity_router == Pubkey::default(),
        WrapSynthError::RouterAlreadySet
    );
    require!(router != Pubkey::default(), WrapSynthError::ZeroAddress);
    global.liquidity_router = router;
    msg!("Liquidity router set: {}", router);
    Ok(())
}

/// Transfer `GlobalState.authority` (e.g. from deployer hot wallet to Squads multisig).
pub fn transfer_authority(ctx: Context<UpdateGlobalAuthority>, new_authority: Pubkey) -> Result<()> {
    let global = &mut ctx.accounts.global_state.load_mut()?;
    require!(
        ctx.accounts.authority.key() == global.authority,
        WrapSynthError::OnlyDeployer
    );
    require!(new_authority != Pubkey::default(), WrapSynthError::ZeroAddress);
    let prev = global.authority;
    global.authority = new_authority;
    msg!("Protocol authority transferred: {} -> {}", prev, new_authority);
    Ok(())
}

/// Emergency kill-switch for new mint initiation. Burns, reveals, finalizations,
/// co-LP unwinds, collateral withdrawals, and liquidations remain live so users can exit.
pub fn set_mint_paused(ctx: Context<UpdateGlobalAuthority>, paused: bool) -> Result<()> {
    let global = &mut ctx.accounts.global_state.load_mut()?;
    require!(
        ctx.accounts.authority.key() == global.authority,
        WrapSynthError::OnlyDeployer
    );
    global.mint_paused = u8::from(paused);
    msg!("Protocol mint_paused set to {}", paused);
    Ok(())
}

// ─── Accounts ────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        init,
        payer = authority,
        space = GlobalState::LEN,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    /// wsXMR Token-2022 mint PDA, manually allocated/initialized in the handler.
    #[account(
        mut,
        seeds = [WSXMR_MINT_SEED],
        bump,
    )]
    /// CHECK: allocated and initialized as a Token-2022 mint inside the handler
    pub wsxmr_mint: UncheckedAccount<'info>,

    /// Existing 6-decimal collateral mint. Not created by the program: devnet
    /// uses a labelled substitute minted by the deployment script.
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    /// Program collateral pool backing pending collateral returns.
    #[account(
        init,
        payer = authority,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        token::mint = collateral_mint,
        token::authority = global_state,
        token::token_program = collateral_token_program,
    )]
    pub program_collateral_vault: Box<Account<'info, CollateralTokenAccount>>,

    /// Canonical zero-data SOL escrow PDA for griefing deposits. Pre-funded to
    /// rent exemption in the handler so partial withdrawal remainders can never
    /// leave the account in the non-rent-exempt (0, floor) lamport range.
    /// CHECK: validated purely by seed constraint; zero-data system account.
    #[account(mut, seeds = [SOL_ESCROW_SEED], bump)]
    pub sol_escrow: AccountInfo<'info>,

    pub token_program: Program<'info, Token2022>,
    pub collateral_token_program: Program<'info, Token>,

    /// CHECK: canonical ProgramData account for this executable. The handler
    /// validates its PDA, owner, and upgrade-authority record before accepting
    /// initialize, which is what prevents deployment front-running.
    pub program_data: AccountInfo<'info>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct SetLiquidityRouter<'info> {
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,
}

#[derive(Accounts)]
pub struct UpdateGlobalAuthority<'info> {
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,
}
