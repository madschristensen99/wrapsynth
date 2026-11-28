// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {wsXmrStorage} from "../core/wsXmrStorage.sol";
import {IErrors} from "../interfaces/IErrors.sol";

/**
 * @title BurnFacetBase
 * @notice Shared events, errors, and constructor for the split burn facets.
 * @dev The burn API is implemented across BurnFacet (request/negotiation) and
 *      BurnSettlementFacet (resolution/settlement) so each runtime contract
 *      remains below the EIP-170 size limit. Events and errors intentionally
 *      match IBurnOperations exactly; the diamond exposes one logical burn ABI.
 */
abstract contract BurnFacetBase is wsXmrStorage, IErrors {
    error ReentrancyGuard();

    error BelowMinimumBurn();
    error MaxBurnRequestsReached();
    error BurnAlreadyExists();
    error OnlyUserCanInitiate();
    error OnlyRouter();
    error DeadlineNotExpired();
    error GracePeriodOnlyUser();
    error BurnInvalidatedByLiquidation();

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
    event InterLPClaimCreated(
        bytes32 indexed claimId,
        address indexed issuerVault,
        address indexed claimantVault,
        uint256 wsxmrAmount,
        bytes32 burnRequestId
    );
    event BurnSecretRevealed(bytes32 indexed requestId, bytes32 secret);
    event BurnRequestsCleanedUp(address indexed vault, uint256 removed);

    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        wsXmrStorage(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}
}
