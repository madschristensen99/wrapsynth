// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {wsXmrStorage} from "../../core/wsXmrStorage.sol";
import {IErrors} from "../IErrors.sol";

/**
 * @title IBurnOperations
 * @notice Interface for wsXMR -> XMR atomic swap burn operations
 * @dev Three-step atomic swap burn with guaranteed value redemption
 * 
 * Flow:
 * 1. User calls requestBurn() - wsXMR burned, collateral locked, XMR price locked
 * 2. LP locks XMR on Monero, calls proposeHash() with secret hash
 * 3. User verifies Monero lock, calls confirmMoneroLock()
 * 4. User claims XMR on Monero (LP sees secret)
 * 5. LP calls finalizeBurn() with secret to unlock collateral
 * 
 * Failure modes:
 * - No LP responds: User calls abortBurn() to get wsXMR back,
 *   or forceSettleBurn() for guaranteed par collateral at locked price
 * - LP proposes but holder doesn't commit: resolveDeclinedProposal() after timeout
 *   (wsXMR restored to holder)
 * - LP doesn't reveal secret after commit: User calls claimSlashedCollateral()
 *   (holder receives par collateral at locked price; revealing userSecret lets the LP
 *   sweep the shared XMR)
 */
interface IBurnOperations is IErrors {
    // Note: BurnRequest struct is defined in wsXmrStorage
    
    // ========== EVENTS ==========
    
    event BurnRequested(
        bytes32 indexed requestId,
        address indexed user,
        address indexed lpVault,
        uint256 wsxmrAmount,
        uint256 xmrAmount,
        uint256 rewardCollateral,
        bytes32 claimCommitment,
        bytes32 userPublicKey,
        bytes32 userViewKey
    );
    
    event HashProposed(bytes32 indexed requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey);
    event BurnCommitted(bytes32 indexed requestId, uint256 deadline);
    event BurnFinalized(bytes32 indexed requestId, bytes32 secret, uint256 rewardPaid);
    event BurnRewardShortfall(bytes32 indexed requestId, uint256 expected, uint256 actual);
    event BurnSlashed(bytes32 indexed requestId, address indexed user, uint256 collateralSeized, bytes32 userSecret);
    event BurnCancelled(bytes32 indexed requestId);
    event BurnAborted(bytes32 indexed requestId);
    event BurnForceSettled(bytes32 indexed requestId, uint256 collateralPayout);
    event BurnProposalDeclined(bytes32 indexed requestId, bytes32 userSecret);
    event BurnRefunded(bytes32 indexed requestId, bytes32 userSecret);
    event InterLPClaimCreated(bytes32 indexed claimId, address indexed issuerVault, address indexed claimantVault, uint256 wsxmrAmount, bytes32 burnRequestId);
    /// @notice Emitted when the LP reveals the burn secret via revealBurnSecret (pre-settlement).
    event BurnSecretRevealed(bytes32 indexed requestId, bytes32 secret);
    
    // ========== ERRORS ==========
    
    error BelowMinimumBurn();
    error MaxBurnRequestsReached();
    error BurnAlreadyExists();
    error OnlyUserCanInitiate();
    error OnlyRouter();
    error DeadlineNotExpired();
    error GracePeriodOnlyUser();
    error BurnInvalidatedByLiquidation();
    
    // ========== FUNCTIONS ==========
    
    /// @notice Request a burn (Step 1)
    /// @dev Burns wsXMR, locks collateral, and records XMR price for settlement.
    /// @param wsxmrAmount Amount of wsXMR to burn
    /// @param lpVault LP vault to handle the burn
    /// @param user Address whose wsXMR to burn (must be msg.sender)
    /// @return requestId Unique identifier
    function requestBurn(
        uint256 wsxmrAmount,
        address lpVault,
        address user,
        bytes32 claimCommitment,
        bytes32 userPublicKey,
        bytes32 userViewKey
    ) external returns (bytes32 requestId);
    
    /// @notice Request burn from router's internal balance
    /// @dev Only callable by authorized liquidity router.
    function requestBurnFromRouter(
        uint256 wsxmrAmount,
        address lpVault,
        address user,
        bytes32 claimCommitment,
        bytes32 userPublicKey,
        bytes32 userViewKey
    ) external returns (bytes32 requestId);
    
    /// @notice LP proposes secret hash after locking XMR (Step 2)
    /// @param requestId The burn request ID
    /// @param secretHash Hash of LP's secret
    /// @param lpPublicSpendKey LP's Ed25519 public spend key (x-coordinate)
    /// @param lpPublicViewKey LP's Ed25519 public view key (x-coordinate)
    function proposeHash(bytes32 requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey) external;
    
    /// @notice User confirms Monero lock is valid (Step 3)
    /// @param requestId The burn request ID
    function confirmMoneroLock(bytes32 requestId) external;
    
    /// @notice LP reveals secret to unlock collateral (Step 4)
    /// @param requestId The burn request ID
    /// @param secret The secret to reveal
    function finalizeBurn(bytes32 requestId, bytes32 secret) external;

    /// @notice LP reveals the Ed25519 secret for a committed burn — pure reveal, no settlement.
    /// @dev Splits reveal from settlement so the secret only appears in calldata of a tx that
    ///      cannot revert on vault state (mirrors the mint side's revealSecret/finalizeMint split).
    ///      After revealing, anyone can call settleBurn to complete the burn.
    function revealBurnSecret(bytes32 requestId, bytes32 secret) external;

    /// @notice Permissionless settlement of a burn whose secret was revealed via revealBurnSecret.
    /// @dev Contains no secret in calldata, so a revert cannot leak key material.
    function settleBurn(bytes32 requestId) external;
    
    /// @notice Claim slashed collateral after LP commits but fails to reveal
    /// @dev Holder receives par collateral at locked price (no reward — the LP never
    ///      completed the burn). The holder MUST reveal their Monero spend key half
    ///      (userSecret), verified against the stored userPublicKey via Ed25519.
    ///      The revealed userSecret is emitted in BurnSlashed so the LP can combine
    ///      it with their own key half to sweep the shared XMR back — preserving the
    ///      protocol invariant that every exit reveals a secret.
    /// @param requestId The burn request ID
    /// @param userSecret The user's Ed25519 private spend key half (revealed on-chain for LP recovery)
    function claimSlashedCollateral(bytes32 requestId, bytes32 userSecret) external;

    /// @notice Refund a committed burn after the LP fails to reveal/finalize.
    /// @dev This is the atomic reversal path: wsXMR is restored rather than collateral
    ///      being paid. The caller must reveal the user's Monero spend key half, which
    ///      lets the LP recover the shared XMR. Mutually exclusive with claimSlashedCollateral.
    function refundCommittedBurn(bytes32 requestId, bytes32 userSecret) external;

    /// @notice Request a burn through a servicing LP while settling another issuer's obligation.
    function requestBurnWithIssuer(
        uint256 wsxmrAmount,
        address lpVault,
        address issuerVault,
        address user,
        bytes32 claimCommitment,
        bytes32 userPublicKey,
        bytes32 userViewKey
    ) external returns (bytes32 requestId);
    
    /// @notice Holder aborts a REQUESTED burn after timeout. wsXMR restored.
    /// @param requestId The burn request ID
    function abortBurn(bytes32 requestId) external;
    
    /// @notice Holder force-settles a REQUESTED burn after timeout for guaranteed par collateral.
    /// @dev wsXMR stays burned. Holder receives par value in collateral at locked threshold.
    /// @param requestId The burn request ID
    function forceSettleBurn(bytes32 requestId) external;
    
    /// @notice Resolve a declined proposal after timeout (permissionless).
    /// @dev wsXMR restored to holder. The caller must provide the user's Monero spend key half
    ///      (userSecret) which is verified against the stored userPublicKey via Ed25519.scalarMultBase.
    ///      The revealed userSecret is emitted in the BurnProposalDeclined event so the LP can
    ///      combine it with their own key half to sweep the shared XMR back to their wallet.
    /// @param requestId The burn request ID
    /// @param userSecret The user's Ed25519 private spend key half (revealed on-chain for LP recovery)
    function resolveDeclinedProposal(bytes32 requestId, bytes32 userSecret) external;
    
    /// @notice LP abandons a PROPOSED burn the user never confirmed (post-deadline).
    /// @dev LP-only escape for the PROPOSED deadlock when the user is gone and
    ///      resolveDeclinedProposal can't be called. Releases locked collateral and
    ///      restores wsXMR to the holder. The LP's locked XMR is NOT recovered.
    /// @param requestId The burn request ID
    function abandonProposedBurn(bytes32 requestId) external;
    
    // ========== VIEW FUNCTIONS ==========
    
    /// @notice Get burn request details
    function getBurnRequest(bytes32 requestId) external view returns (wsXmrStorage.BurnRequest memory);
    
    /// @notice Get user's burn request IDs
    function getUserBurnRequests(address user) external view returns (bytes32[] memory);
    
    /// @notice Get vault's pending burn request IDs
    function getVaultBurnRequests(address vault) external view returns (bytes32[] memory);
}
