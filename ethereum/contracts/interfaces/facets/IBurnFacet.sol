// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IBurnOperations} from "../swap/IBurnOperations.sol";
import {wsXmrStorage} from "../../core/wsXmrStorage.sol";

/**
 * @title IBurnFacet
 * @notice Composite interface for the hub-facing burn API.
 * @dev The diamond implements this logical API across BurnFacet (requests,
 *      negotiation, and views) and BurnSettlementFacet (completion, refunds,
 *      and recovery). It is a client/test typing abstraction; no single facet
 *      needs to implement every function.
 */
interface IBurnFacet is IBurnOperations {
    // ========== CONSTANTS ==========
    // Note: Constants are defined in wsXmrStorage:
    // - MIN_BURN_TIMEOUT_BLOCKS
    // - MAX_BURN_TIMEOUT_BLOCKS
    // - DEFAULT_BURN_TIMEOUT_BLOCKS
    // - BURN_COMMIT_TIMEOUT_BLOCKS
    // - BURN_LOCK_RATIO
    // - MIN_BURN_AMOUNT
    // - MAX_BURN_REQUESTS_PER_VAULT
    
    // ========== ADDITIONAL VIEWS ==========

    // Redeclare inherited views so their selectors are directly addressable as
    // IBurnFacet.<fn>.selector in tests and off-chain encoding helpers.
    function getBurnRequest(bytes32 requestId) external view override returns (wsXmrStorage.BurnRequest memory);
    function getUserBurnRequests(address user) external view override returns (bytes32[] memory);
    function getVaultBurnRequests(address vault) external view override returns (bytes32[] memory);
    
    /// @notice Calculate collateral to lock for a burn
    function calculateBurnCollateral(
        address lpVault,
        uint256 wsxmrAmount
    ) external view returns (uint256 baseLock, uint256 rewardLock);
    
    /// @notice Check if burn amount meets vault minimum
    function meetsMinimumBurn(address lpVault, uint256 wsxmrAmount) external view returns (bool);
    
    /// @notice Get active burn request count for vault
    function getActiveBurnCount(address lpVault) external view returns (uint256);

    /// @notice Clean up completed/cancelled burn requests for a vault
    function cleanupVaultBurnRequests(address lpVault) external returns (uint256 removed);

    /// @notice Get an inter-LP clearing claim
    function getInterLPClaim(bytes32 claimId) external view returns (wsXmrStorage.InterLPClaim memory);

    /// @notice Get claim IDs where the vault is the issuer/debtor
    function getIssuerInterLPClaims(address vault) external view returns (bytes32[] memory);

    /// @notice Get claim IDs where the vault is the claimant/creditor
    function getClaimantInterLPClaims(address vault) external view returns (bytes32[] memory);
}
