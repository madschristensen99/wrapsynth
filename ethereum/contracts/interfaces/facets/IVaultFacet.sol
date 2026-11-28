// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IErrors} from "../IErrors.sol";
import {wsXmrStorage} from "../../core/wsXmrStorage.sol";

/**
 * @title IVaultFacet
 * @notice Interface for vault management operations
 * @dev Handles vault creation, collateral, and configuration
 */
interface IVaultFacet is IErrors {
    // ========== EVENTS ==========
    
    event VaultCreated(address indexed lpAddress);
    event VaultEvicted(address indexed evictedVault, address indexed newVault);
    event CollateralDeposited(address indexed lpAddress, uint256 underlyingAmount, uint256 shares);
    event CollateralWithdrawn(address indexed lpAddress, uint256 underlyingAmount, uint256 shares);
    event MintGriefingDepositUpdated(address indexed lpVault, uint256 newDeposit);
    event VaultMarketMetricsUpdated(address indexed lpVault, uint16 mintFeeBps, uint16 burnRewardBps);
    event ThresholdUpdated(address indexed lpVault, uint256 newThreshold);
    event MaxMintWsxmrUpdated(address indexed lpVault, uint256 newMaxMintWsxmr);
    event MaxDebtWsxmrUpdated(address indexed lpVault, uint256 newMaxDebtWsxmr);
    event DebtRepaid(address indexed lpVault, uint256 wsxmrAmount);
    event MinBurnAmountUpdated(address indexed lpVault, uint256 newMinBurnAmount);
    event MintTimeoutBlocksUpdated(address indexed lpVault, uint256 newBlocks);
    event BurnTimeoutBlocksUpdated(address indexed lpVault, uint256 newBlocks);
    event MinterWhitelistUpdated(address indexed lpVault, address indexed minter, bool whitelisted);
    // Note: ReturnQueued event is defined in wsXmrStorage
    event ReturnsWithdrawn(address indexed recipient, address indexed token, uint256 amount);
    event InterLPClaimSettled(bytes32 indexed claimId, address indexed issuerVault, address indexed claimantVault, uint256 wsxmrAmount);
    event InterLPClaimCollateralPaid(bytes32 indexed claimId, address indexed issuerVault, address indexed claimantVault, uint256 collateralPaid);
    
    // ========== ERRORS ==========
    
    error VaultAlreadyExists();
    error MaxVaultsReached();
    error ExceedsMaxMargin();
    error ETHTransferFailed();
    error VaultHasDebt();
    error VaultHasCollateral();
    error VaultHasLockedCollateral();
    error VaultHasPositions();
    error VaultNotEvictable();
    
    // ========== VAULT LIFECYCLE ==========
    
    /// @notice Create a new LP vault
    function createVault() external;
    
    /// @notice Deactivate vault (LP can reactivate by depositing)
    function deactivateVault() external;
    
    // ========== COLLATERAL MANAGEMENT ==========
    
    /// @notice Deposit collateral tokens (raw underlying, normalized internally)
    /// @param amount Amount of collateral tokens to deposit
    function depositCollateral(uint256 amount) external;

    /// @notice Withdraw collateral (if threshold coverage allows)
    /// @param shares Amount of normalized collateral units to withdraw
    function withdrawCollateral(uint256 shares) external;
    
    // ========== VAULT CONFIGURATION ==========
    
    /// @notice Set griefing deposit required for mint requests
    /// @param deposit ETH amount required (0 to disable)
    function setMintGriefingDeposit(uint256 deposit) external;
    
    /// @notice Set mint fees and burn rewards
    /// @param mintFeeBps Fee charged for minting (basis points, max 1000)
    /// @param burnRewardBps Reward paid for burning (basis points, max 1000)
    function setVaultMarketMetrics(uint16 mintFeeBps, uint16 burnRewardBps) external;
    
    /// @notice Set the vault's threshold quote — normalized collateral required
    ///         per 1e8 wsXMR of debt. This is the static floor and par-settlement
    ///         rate; endogenous market pricing can impose a stricter coverage threshold.
    /// @param newThreshold New threshold (must be >= deployment minThreshold)
    function setThreshold(uint256 newThreshold) external;

    /// @notice Set maximum single mint size (LP-quoted absolute cap)
    /// @param maxMintWsxmr Max wsXMR mintable in one request (0 = uncapped)
    function setMaxMintWsxmr(uint256 maxMintWsxmr) external;

    /// @notice Set maximum aggregate wsXMR-denominated obligations (0 = uncapped)
    function setMaxDebtWsxmr(uint256 maxDebtWsxmr) external;

    /// @notice Repay vault debt by burning the LP's own wsXMR
    /// @dev During kick GRACE any repay cancels the kick; post-grace only a
    ///      full-debt repay cancels. On a frozen vault, reaching zero debt
    ///      unfreezes.
    /// @param wsxmrAmount Amount of wsXMR debt to repay
    function repayDebt(uint256 wsxmrAmount) external;
    
    /// @notice Set minimum burn amount
    /// @param minAmount Minimum wsXMR for burn requests (0 = global default)
    function setMinBurnAmount(uint256 minAmount) external;
    
    /// @notice Set mint timeout in blocks (360-17280, ~30 min to ~24 hours)
    /// @param blocks Number of blocks until mint request can be cancelled
    function setMintTimeoutBlocks(uint256 blocks) external;
    
    /// @notice Set burn timeout in blocks (360-17280, ~30 min to ~24 hours)
    /// @param blocks Number of blocks until burn request can be cancelled
    function setBurnTimeoutBlocks(uint256 blocks) external;
    
    /// @notice Whitelist a minter to bypass griefing deposit requirement
    /// @param minter Address to whitelist
    /// @param whitelisted True to whitelist, false to remove
    function setMinterWhitelist(address minter, bool whitelisted) external;
    
    /// @notice Batch whitelist multiple minters
    /// @param minters Array of addresses to whitelist
    /// @param whitelisted True to whitelist all, false to remove all
    function batchSetMinterWhitelist(address[] calldata minters, bool whitelisted) external;
    
    // ========== PENDING RETURNS ==========
    
    /// @notice Withdraw queued returns (pull pattern)
    /// @param token Token address (address(0) for ETH)
    function withdrawReturns(address token) external;
    
    /// @notice Confirm that an inter-LP settlement claim was satisfied off-chain.
    /// @dev Callable only by the claimant vault. In v1 the XMR settlement leg is verified
    ///      off-chain by the claimant; collateral default remains available before confirmation.
    function confirmInterLPClaimSettled(bytes32 claimId) external;

    /// @notice Claim issuer collateral for an expired unsettled inter-LP obligation.
    function claimInterLPCollateral(bytes32 claimId) external;

    // ========== VIEW FUNCTIONS ==========
    
    /// @notice Get vault details
    function getVault(address lpAddress) external view returns (wsXmrStorage.Vault memory);
    
    /// @notice Get vault health ratio
    /// @return ratio Collateral ratio (150 = 150%)
    function getVaultHealth(address lpAddress) external view returns (uint256 ratio);
    
    /// @notice Get vault's actual debt (after applying debt index)
    function getVaultDebt(address lpAddress) external view returns (uint256);
    function getTotalObligations(address lpAddress) external view returns (uint256);

    /// @notice Get max wsXMR amount a vault can mint in a single transaction
    /// @dev Threshold-derived and quote-capped — mirrors the bond-reserved
    ///      coverage check in initiateMint/provideLPKey.
    /// @param lpVault LP vault address
    /// @return maxWsxmrAmount Maximum wsXMR (8 decimals) that can be minted
    function getMintCapacity(address lpVault) external view returns (uint256 maxWsxmrAmount);
    
    /// @notice Get the largest collateral amount among all active vaults
    /// @return maxCollateral The maximum collateralShares value
    function getMaxVaultCollateral() external view returns (uint256 maxCollateral);
    
    /// @notice Get total number of vaults
    function getVaultCount() external view returns (uint256);
    
    /// @notice Get vault address by index
    function getVaultAtIndex(uint256 index) external view returns (address);
    
    /// @notice Get pending returns for user
    function getPendingReturns(address user, address token) external view returns (uint256);
    
    /// @notice Check if address has an active vault
    function hasActiveVault(address lpAddress) external view returns (bool);
    
    /// @notice Check if a minter is whitelisted for a vault
    function isMinterWhitelisted(address vault, address minter) external view returns (bool);
    
    /// @notice Calculate threshold-relative coverage for given amounts
    /// @dev collateral / (debt × threshold) × RATIO_PRECISION
    function calculateCollateralRatio(
        uint256 collateralAmount,
        uint256 debtAmount,
        uint256 threshold
    ) external pure returns (uint256);
}
