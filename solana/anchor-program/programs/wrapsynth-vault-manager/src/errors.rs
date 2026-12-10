use anchor_lang::prelude::*;

#[error_code]
pub enum WrapSynthError {
    #[msg("Zero address provided")]
    ZeroAddress,
    #[msg("Zero amount provided")]
    ZeroAmount,
    #[msg("Vault already exists")]
    VaultAlreadyExists,
    #[msg("Vault does not exist")]
    VaultDoesNotExist,
    #[msg("Vault not active")]
    VaultNotActive,
    #[msg("Insufficient collateral")]
    InsufficientCollateral,
    #[msg("Fee or reward exceeds maximum")]
    ExceedsMaxMargin,
    #[msg("Invalid mint request")]
    InvalidMintRequest,
    #[msg("Invalid burn request")]
    InvalidBurnRequest,
    #[msg("Mint request already exists")]
    MintAlreadyExists,
    #[msg("Burn request already exists")]
    BurnAlreadyExists,
    #[msg("Invalid secret")]
    InvalidSecret,
    #[msg("Invalid user secret")]
    InvalidUserSecret,
    #[msg("Burn exceeds vault debt")]
    BurnExceedsVaultDebt,
    #[msg("Invalid commitment")]
    InvalidCommitment,
    #[msg("Pending mints must be resolved first")]
    PendingMintLock,
    #[msg("Invalid status for operation")]
    InvalidStatus,
    #[msg("Timeout not reached")]
    TimeoutNotReached,
    #[msg("Deadline expired")]
    DeadlineExpired,
    #[msg("Deadline not yet expired")]
    DeadlineNotExpired,
    #[msg("Vault is healthy, cannot liquidate")]
    VaultHealthy,
    #[msg("Insufficient debt")]
    InsufficientDebt,
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("Invalid value")]
    InvalidValue,
    #[msg("A kick/auction is active on this vault")]
    KickActive,
    #[msg("No active kick on this vault")]
    NoActiveKick,
    #[msg("Vault is frozen after an inconclusive auction")]
    VaultFrozen,
    #[msg("Vault is on kick cooldown")]
    KickOnCooldown,
    #[msg("Auction is not open for bids")]
    BidNotOpen,
    #[msg("Auction has not ended")]
    AuctionNotEnded,
    #[msg("Reauction already used for this vault")]
    NoReauctionAvailable,
    #[msg("Threshold below protocol minimum")]
    BelowMinThreshold,
    #[msg("Threshold above protocol maximum")]
    AboveMaxThreshold,
    #[msg("Insufficient deposit")]
    InsufficientDeposit,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Active burns must be resolved before liquidation")]
    UnresolvedBurns,
    #[msg("Pool not initialized")]
    PoolNotInitialized,
    #[msg("Below minimum burn amount")]
    BelowMinimumBurn,
    #[msg("Maximum burn requests per vault reached")]
    MaxBurnRequestsReached,
    #[msg("Only user can initiate this operation")]
    OnlyUserCanInitiate,
    #[msg("Burn invalidated by liquidation")]
    BurnInvalidatedByLiquidation,
    #[msg("Maximum vault count reached")]
    MaxVaultsReached,
    #[msg("Invalid configuration value")]
    InvalidConfig,
    #[msg("Liquidity router already set")]
    RouterAlreadySet,
    #[msg("Only liquidity router can call this")]
    OnlyRouter,
    #[msg("Only deployer can call this")]
    OnlyDeployer,
    #[msg("Vault mint nonce mismatch")]
    MintNonceMismatch,
    #[msg("XMR amount too small (minimum 1e4 atomic units)")]
    XmrAmountTooSmall,
    #[msg("Invalid collateral mint or token account")]
    InvalidCollateralAccount,
    #[msg("Invalid market pool or pool token account")]
    InvalidMarketPool,
    #[msg("Market pool is not initialized")]
    MarketNotInitialized,
    #[msg("Market liquidity or depth below activation floor")]
    MarketNotActive,
    #[msg("Co-LP request is invalid or expired")]
    InvalidCoLPRequest,
    #[msg("Co-LP amount does not match the pool-proportional requirement")]
    CoLPAmountMismatch,
    #[msg("Co-LP concentration cap exceeded")]
    CoLPConcentrationCap,
    #[msg("Insufficient idle redemption buffer")]
    InsufficientLPBuffer,
    #[msg("Swap output below minimum")]
    SlippageExceeded,
    #[msg("Vault is healthy under the active endogenous liquidation threshold")]
    VaultHealthyEndogenous,
    #[msg("Bootstrap debt cap exceeded")]
    BootstrapDebtCapExceeded,
    #[msg("Invalid wsXMR mint or token account")]
    InvalidWsxmrAccount,
    #[msg("Minting is paused by protocol governance")]
    MintPaused,
    #[msg("Vault creator is not allowlisted by protocol governance")]
    VaultNotAllowlisted,
    #[msg("Invalid or incomplete authority transfer")]
    InvalidAuthorityTransfer,
    #[msg("Bootstrap debt-cap increase is still timelocked")]
    CapIncreaseTimelocked,
    #[msg("Par redemption is not open until the auction has opened")]
    RedemptionNotOpen,
    #[msg("Security-flag change is still timelocked")]
    SecurityFlagTimelocked,
}
