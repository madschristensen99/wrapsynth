// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {BurnFacetBase} from "./BurnFacetBase.sol";
import {IwsXmrHub} from "../interfaces/core/IwsXmrHub.sol";

/**
 * @title BurnFacet
 * @notice Handles wsXMR -> XMR burn request creation, negotiation, and inspection.
 * @dev Oracle-free: burn locks are proportional — (burn/debt) × freeCollateral ×
 *      BURN_LOCK_MULTIPLIER — but never below the request's par redemption amount;
 *      par settlement uses the vault's declared
 *      threshold snapshotted into the request at request time
 *      (thresholdAtRequest). Settlement and recovery paths live in
 *      BurnSettlementFacet; the hub exposes them as one logical burn API.
 */
contract BurnFacet is BurnFacetBase {
    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        BurnFacetBase(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}


    /// @notice Initiate a burn request — user locks wsXMR and commits to a Monero destination via Ed25519 keys
    /// @dev Caller must be the user. Burns wsXMR from the user's balance and locks LP collateral.
    /// @param wsxmrAmount Amount of wsXMR to burn (8 decimals)
    /// @param lpVault Address of the LP vault serving the burn
    /// @param user Address of the user initiating the burn (must be msg.sender)
    /// @param claimCommitment keccak256(secret·G) — Ed25519 point commitment binding the user's secret
    /// @param userPublicKey User's Ed25519 public spend key (x-coordinate, 32 bytes)
    /// @param userViewKey User's Ed25519 public view key (x-coordinate, 32 bytes)
    /// @return requestId Unique burn request identifier
    function requestBurn(
        uint256 wsxmrAmount,
        address lpVault,
        address user,
        bytes32 claimCommitment,
        bytes32 userPublicKey,
        bytes32 userViewKey
    ) external returns (bytes32) {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        if (msg.sender != user) revert OnlyUserCanInitiate();
        bytes32 requestId =
            _requestBurn(wsxmrAmount, lpVault, user, claimCommitment, userPublicKey, userViewKey, false, lpVault);

        _reentrancyStatus = _NOT_ENTERED;
        return requestId;
    }

    /// @notice Initiate a burn through a servicing LP while settling another issuer's obligation.
    /// @dev This is the user-facing entry point to the clearing network. The servicing vault
    ///      performs the atomic XMR delivery and posts the burn insurance lock; the issuer vault
    ///      is the issuer-of-record whose public obligation is transformed into an inter-LP
    ///      settlement claim when the burn completes. Passing issuerVault == lpVault is equivalent
    ///      to a direct burn.
    function requestBurnWithIssuer(
        uint256 wsxmrAmount,
        address lpVault,
        address issuerVault,
        address user,
        bytes32 claimCommitment,
        bytes32 userPublicKey,
        bytes32 userViewKey
    ) external returns (bytes32) {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        if (msg.sender != user) revert OnlyUserCanInitiate();
        bytes32 requestId =
            _requestBurn(wsxmrAmount, lpVault, user, claimCommitment, userPublicKey, userViewKey, false, issuerVault);

        _reentrancyStatus = _NOT_ENTERED;
        return requestId;
    }

    /// @notice Initiate a burn request from the liquidity router — burns wsXMR from the router's internal balance
    /// @dev Only callable by the registered liquidity router. Same as requestBurn but burns from hub balance
    ///      (router has already received wsXMR via depositWsxmr).
    /// @param wsxmrAmount Amount of wsXMR to burn (8 decimals)
    /// @param lpVault Address of the LP vault serving the burn
    /// @param user Address of the user on whose behalf the router is burning
    /// @param claimCommitment keccak256(secret·G) — Ed25519 point commitment
    /// @param userPublicKey User's Ed25519 public spend key (x-coordinate)
    /// @param userViewKey User's Ed25519 public view key (x-coordinate)
    /// @return requestId Unique burn request identifier
    function requestBurnFromRouter(
        uint256 wsxmrAmount,
        address lpVault,
        address user,
        bytes32 claimCommitment,
        bytes32 userPublicKey,
        bytes32 userViewKey
    ) external returns (bytes32) {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        if (msg.sender != liquidityRouter) revert OnlyRouter();
        bytes32 requestId =
            _requestBurn(wsxmrAmount, lpVault, user, claimCommitment, userPublicKey, userViewKey, true, lpVault);

        _reentrancyStatus = _NOT_ENTERED;
        return requestId;
    }

    /// @dev Internal burn request logic shared by requestBurn and requestBurnFromRouter.
    ///      Validates vault state, checks burn limits, locks LP collateral (total model — only increments
    ///      lockedCollateral, never decrements collateralShares), burns wsXMR tokens, and records the request.
    ///      Debt is NOT reduced at request time — it is reduced only at settlement (finalize, slash, forceSettle, abort).
    ///      This eliminates the class of index-shift debt inflation bugs that would occur if debt were reduced
    ///      and then needed to be restored on cancel/abort.
    function _requestBurn(
        uint256 wsxmrAmount,
        address lpVault,
        address user,
        bytes32 claimCommitment,
        bytes32 userPublicKey,
        bytes32 userViewKey,
        bool fromRouter,
        address issuerVault
    ) internal returns (bytes32) {
        if (claimCommitment == bytes32(0)) revert InvalidCommitment();
        if (wsxmrAmount == 0) revert ZeroAmount();
        if (lpVault == address(0)) revert ZeroAddress();
        if (user == address(0)) revert ZeroAddress();
        if (!_vaults[lpVault].active) revert VaultDoesNotExist();
        if (vaultFrozen[lpVault]) revert VaultIsFrozen();
        if (vaultKicks[lpVault].active) revert KickActive();

        if (wsxmrAmount < MIN_BURN_AMOUNT) revert BelowMinimumBurn();

        Vault storage vault = _vaults[lpVault];

        if (vault.minBurnAmount > 0 && wsxmrAmount < vault.minBurnAmount) revert BelowMinimumBurn();

        uint256 threshold = _coverageThreshold(vault);
        if (threshold < minThreshold) revert BelowMinThreshold();

        if (issuerVault == address(0)) issuerVault = lpVault;
        if (!_vaults[issuerVault].active) revert VaultDoesNotExist();
        // A clearing burn converts the issuer's public debt into an inter-LP
        // claim. Doing that to a frozen or kicked issuer would corrupt the
        // auction/backstop accounting the freeze is meant to protect.
        if (issuerVault != lpVault) {
            if (vaultFrozen[issuerVault]) revert VaultIsFrozen();
            if (vaultKicks[issuerVault].active) revert KickActive();
        }
        Vault storage issuer = _vaults[issuerVault];

        // Burn settles the issuer-of-record's public obligation. For direct burns
        // issuerVault == lpVault; for clearing burns the servicing vault advances
        // the XMR and receives an inter-LP claim at settlement.
        uint256 issuerActualDebt = _denormalizeDebt(issuer.normalizedDebt);
        if (wsxmrAmount > issuerActualDebt) revert BurnExceedsVaultDebt();

        bytes32[] storage vaultBurns = vaultBurnRequests[lpVault];
        uint256 activeCount = 0;
        for (uint256 i = 0; i < vaultBurns.length; i++) {
            BurnRequest storage existing = burnRequests[vaultBurns[i]];
            BurnStatus status = existing.status;
            if (status == BurnStatus.REQUESTED || status == BurnStatus.PROPOSED || status == BurnStatus.COMMITTED) {
                activeCount++;
            }
        }
        if (activeCount >= MAX_BURN_REQUESTS_PER_VAULT) revert MaxBurnRequestsReached();

        uint256 issuerPending = issuerPendingBurnWsxmr[issuerVault];
        if (issuerPending >= issuerActualDebt || wsxmrAmount > issuerActualDebt - issuerPending) {
            revert BurnExceedsVaultDebt();
        }

        uint256 collateralToLock;
        uint256 rewardCollateral;
        if (issuerVault == lpVault) {
            uint256 remainingDebt = issuerActualDebt - issuerPending;
            uint256 freeCollateral = _freeCollateral(vault);
            uint256 par = _parCollateral(wsxmrAmount, threshold);
            rewardCollateral = (par * vault.burnRewardBps) / BPS_DENOMINATOR;
            // Burn insurance must be collateral that is actually idle in the hub
            // and can be locked/seized atomically. Deployed co-LP collateral backs
            // vault solvency but is not slashable until unwound, so it must not be
            // counted in the burn reservation numerator or cap.
            collateralToLock = remainingDebt == 0
                ? 0
                : (freeCollateral * wsxmrAmount * BURN_LOCK_MULTIPLIER_BPS) / (remainingDebt * BPS_DENOMINATOR);
            uint256 maxBase = freeCollateral > rewardCollateral ? freeCollateral - rewardCollateral : 0;
            if (collateralToLock > maxBase) collateralToLock = maxBase;
            // A burn whose slash/force-settle payout is below par is not a safe
            // redemption: settlement still erases the LP's debt even when the
            // user receives only a fraction of par. Deployed co-LP collateral
            // backs solvency but is not atomically slashable, so if capping to
            // hub-idle collateral would under-collateralize the payout, the
            // burn must not open at all.
            if (collateralToLock < par) revert InsufficientCollateral();
        } else {
            // Clearing burns cannot use the servicing vault's proportional share of its
            // own debt — that debt may be zero. Use the servicing LP's explicit collateral-unit
            // insurance quote for the full burn amount instead. This is oracle-free because it
            // is denominated in collateral units, not market value.
            uint256 par = _parCollateral(wsxmrAmount, threshold);
            collateralToLock = (par * BURN_LOCK_MULTIPLIER_BPS) / BPS_DENOMINATOR;
            rewardCollateral = (par * vault.burnRewardBps) / BPS_DENOMINATOR;
        }
        uint256 totalLock = collateralToLock + rewardCollateral;

        // Check available unlocked collateral (total model: collateralShares = total, lockedCollateral = reserved)
        uint256 availableCollateral =
            vault.collateralShares > vault.lockedCollateral ? vault.collateralShares - vault.lockedCollateral : 0;
        if (availableCollateral < totalLock) revert InsufficientCollateral();

        // Remaining free collateral must still back pending mints at the vault's
        // declared threshold.
        if (vault.pendingDebt > 0) {
            uint256 remainingFree = availableCollateral - totalLock;
            if (remainingFree < _requiredCollateral(vault.pendingDebt, threshold)) {
                revert InsufficientCollateral();
            }
        }

        if (!fromRouter) {
            // Escrow, not supply reduction: move the user's wsXMR into hub custody.
            // The hub already has controlled burn/mint authority; using burn+mint in
            // the same transaction preserves total supply while avoiding a user-facing
            // allowance requirement that the legacy burn flow never had. The escrowed
            // inventory is burned only on successful/compensated settlement.
            IwsXmrHub(address(this)).burnTokens(user, wsxmrAmount);
            IwsXmrHub(address(this)).mintTokens(address(this), wsxmrAmount);
        }
        // Router burns already hold their wsXMR inventory at the hub, so no transfer is needed.

        // B1: Total collateral model - never subtract from collateralShares when locking
        vault.lockedCollateral += totalLock;

        // Debt is NOT reduced here — it stays until the burn settles (finalizeBurn,
        // claimSlashedCollateral, forceSettleBurn, or _settleCommittedBurnSlash).
        // This eliminates the need to restore debt on cancel/abort, removing the
        // entire class of index-shift debt inflation bugs.
        globalPendingBurnDebt += wsxmrAmount;
        issuerPendingBurnWsxmr[issuerVault] += wsxmrAmount;

        bytes32 requestId = keccak256(abi.encodePacked(user, lpVault, wsxmrAmount, ++_requestNonce));
        if (burnRequests[requestId].status != BurnStatus.INVALID) revert BurnAlreadyExists();

        BurnRequest storage req = burnRequests[requestId];
        req.requestId = requestId;
        req.user = user;
        req.lpVault = lpVault;
        req.issuerVault = issuerVault;
        req.wsxmrAmount = wsxmrAmount;
        req.xmrAmount = wsxmrAmount * XMR_TO_WSXMR_DIVISOR;
        req.lockedCollateral = collateralToLock;
        req.rewardCollateral = rewardCollateral;
        req.deadline = block.timestamp + vault.burnTimeoutBlocks;
        req.vaultLiquidationNonce = vault.liquidationNonce;
        req.normalizedDebtAmount = 0; // No longer set at request time — debt not reduced
        req.status = BurnStatus.REQUESTED;
        req.userClaimCommitment = claimCommitment;
        req.userPublicKey = userPublicKey;
        req.userViewKey = userViewKey;
        req.thresholdAtRequest = threshold;

        userBurnRequests[user].push(requestId);
        vaultBurnRequests[lpVault].push(requestId);
        burnRequestIndexPlusOne[requestId] = vaultBurnRequests[lpVault].length;

        emit BurnRequested(
            requestId,
            user,
            lpVault,
            wsxmrAmount,
            wsxmrAmount * XMR_TO_WSXMR_DIVISOR,
            rewardCollateral,
            claimCommitment,
            userPublicKey,
            userViewKey
        );
        return requestId;
    }

    /**
     * @notice LP proposes secret hash after locking XMR on Monero
     * @dev The secretHash emitted here, combined with request.xmrAmount from BurnRequested event,
     *      provides all information clients need to verify the Monero lock before confirmMoneroLock
     * @param requestId The burn request ID
     * @param secretHash keccak256(secret·G) where secret unlocks the Monero output
     * @param lpPublicSpendKey LP's Ed25519 public spend key (x-coordinate)
     * @param lpPublicViewKey LP's Ed25519 public view key (x-coordinate)
     */
    function proposeHash(bytes32 requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey)
        external
    {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.REQUESTED) revert InvalidStatus();
        if (block.timestamp >= request.deadline) revert DeadlineExpired();

        Vault storage vault = _vaults[request.lpVault];
        if (msg.sender != vault.lpAddress) revert Unauthorized();
        if (secretHash == bytes32(0)) revert InvalidSecret();
        if (lpPublicSpendKey == bytes32(0)) revert InvalidCommitment();
        if (lpPublicViewKey == bytes32(0)) revert InvalidCommitment();
        if (burnLpPublicKeys[requestId] != bytes32(0)) revert InvalidStatus(); // Already provided

        request.secretHash = secretHash;
        request.status = BurnStatus.PROPOSED;
        request.deadline = block.timestamp + BURN_COMMIT_TIMEOUT_BLOCKS;

        burnLpPublicKeys[requestId] = lpPublicSpendKey;
        burnLpPublicViewKeys[requestId] = lpPublicViewKey;

        emit HashProposed(requestId, secretHash, lpPublicSpendKey, lpPublicViewKey);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /**
     * @notice User confirms the Monero output is locked with correct amount and secret binding
     * @dev CRITICAL CLIENT REQUIREMENT: This is a trust-minimized attestation. Clients MUST verify
     *      off-chain BEFORE calling this function:
     *      1. The Monero output amount matches request.xmrAmount (available in BurnRequested event)
     *      2. The secret binding is correct - the adaptor signature construction ensures that
     *         revealing the secret on-chain (via finalizeBurn) is the ONLY way the user can
     *         claim the locked XMR
     *      3. The LP cannot expose the secret Monero-side before finalizeBurn, or double-claim
     *         becomes possible (user gets XMR + slashes collateral)
     *
     *      Once COMMITTED, the user is bound. If the LP fails to finalize, the user receives
     *      par value + reward via claimSlashedCollateral. There is no on-chain Monero verification.
     * @param requestId The burn request ID
     */
    function confirmMoneroLock(bytes32 requestId) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.PROPOSED) revert InvalidStatus();
        if (msg.sender != request.user) revert Unauthorized();
        // Enforce the proposal deadline — after it lapses the burn resolves via
        // resolveDeclinedProposal/abandonProposedBurn, not a late commit.
        if (block.timestamp >= request.deadline) revert DeadlineExpired();

        request.deadline = block.timestamp + BURN_COMMIT_TIMEOUT_BLOCKS;
        request.status = BurnStatus.COMMITTED;

        emit BurnCommitted(requestId, request.deadline);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @notice Get full burn request state
    /// @param requestId The burn request ID
    /// @return BurnRequest struct with all fields
    function getBurnRequest(bytes32 requestId) external view returns (BurnRequest memory) {
        return burnRequests[requestId];
    }

    /// @notice Get all burn request IDs for a user
    /// @param user Address to query
    /// @return Array of burn request IDs
    function getUserBurnRequests(address user) external view returns (bytes32[] memory) {
        return userBurnRequests[user];
    }

    /// @notice Get all burn request IDs for a vault
    /// @param vault Vault address to query
    /// @return Array of burn request IDs
    function getVaultBurnRequests(address vault) external view returns (bytes32[] memory) {
        return vaultBurnRequests[vault];
    }

    /// @notice Calculate the collateral to lock for a burn request
    /// @dev PROPORTIONAL LOCK: the collateral seized on slash equals the burn's fair share
    ///      of the vault's free collateral times BURN_LOCK_MULTIPLIER (1.3×):
    ///          baseLock = freeCollateral × (wsxmr/debt) × 1.3
    ///      Reward = par × burnRewardBps where par = wsxmr × threshold (declared rate).
    ///      The quote reverts when the proportional/capped lock would be below par;
    ///      partial-par burns are unsafe because settlement still erases LP debt.
    /// @param lpVault The LP vault address
    /// @param wsxmrAmount Amount of wsXMR to burn (8 decimals)
    /// @return baseLock Normalized collateral locked for the burn
    /// @return rewardLock Normalized collateral locked as burn reward for the user
    function calculateBurnCollateral(address lpVault, uint256 wsxmrAmount)
        public
        view
        returns (uint256 baseLock, uint256 rewardLock)
    {
        Vault memory vault = _vaults[lpVault];
        uint256 debt = _denormalizeDebt(vault.normalizedDebt);
        uint256 pending = issuerPendingBurnWsxmr[lpVault];
        uint256 remainingDebt = debt > pending ? debt - pending : 0;
        uint256 freeCollateral = _freeCollateral(vault);

        uint256 par = _parCollateral(wsxmrAmount, _coverageThreshold(vault));
        rewardLock = (par * vault.burnRewardBps) / BPS_DENOMINATOR;

        baseLock = remainingDebt == 0
            ? 0
            : (freeCollateral * wsxmrAmount * BURN_LOCK_MULTIPLIER_BPS) / (remainingDebt * BPS_DENOMINATOR);
        uint256 maxBase = freeCollateral > rewardLock ? freeCollateral - rewardLock : 0;
        if (baseLock > maxBase) baseLock = maxBase;
        // Match requestBurn's safety invariant: callers must not treat an
        // under-par reservation as an available burn quote. Settlement erases
        // debt regardless of payout size, so under-par lockups are unsafe and
        // are rejected rather than merely displayed as partially backed.
        if (baseLock < par) revert InsufficientCollateral();
    }

    /// @notice Check if a burn amount meets the vault's minimum burn requirement
    /// @param lpVault The LP vault address
    /// @param wsxmrAmount Amount to check (8 decimals)
    /// @return True if amount meets both global and vault-specific minimums
    function meetsMinimumBurn(address lpVault, uint256 wsxmrAmount) external view returns (bool) {
        if (wsxmrAmount < MIN_BURN_AMOUNT) return false;
        uint256 vaultMin = _vaults[lpVault].minBurnAmount;
        if (vaultMin > 0 && wsxmrAmount < vaultMin) return false;
        return true;
    }

    /// @notice Get an inter-LP clearing claim.
    function getInterLPClaim(bytes32 claimId) external view returns (InterLPClaim memory) {
        return interLPClaims[claimId];
    }

    /// @notice Get claim IDs where the vault is the issuer/debtor.
    function getIssuerInterLPClaims(address vault) external view returns (bytes32[] memory) {
        return issuerInterLPClaims[vault];
    }

    /// @notice Get claim IDs where the vault is the claimant/creditor.
    function getClaimantInterLPClaims(address vault) external view returns (bytes32[] memory) {
        return claimantInterLPClaims[vault];
    }

    /// @notice Count active burn requests for a vault (REQUESTED, PROPOSED, or COMMITTED status)
    /// @param lpVault The LP vault address
    /// @return Number of active burn requests
    function getActiveBurnCount(address lpVault) external view returns (uint256) {
        bytes32[] storage vaultBurns = vaultBurnRequests[lpVault];
        uint256 count = 0;
        for (uint256 i = 0; i < vaultBurns.length; i++) {
            BurnStatus status = burnRequests[vaultBurns[i]].status;
            if (status == BurnStatus.REQUESTED || status == BurnStatus.PROPOSED || status == BurnStatus.COMMITTED) {
                count++;
            }
        }
        return count;
    }

    /// @notice Keeper function to cleanup completed/cancelled burn requests for a vault
    /// @dev Removes inactive requests from vaultBurnRequests array to save gas
    function cleanupVaultBurnRequests(address lpVault) external returns (uint256 removed) {
        bytes32[] storage vaultBurns = vaultBurnRequests[lpVault];
        uint256 initialLength = vaultBurns.length;
        _cleanupBurnRequests(vaultBurns);
        removed = initialLength - vaultBurns.length;
        emit BurnRequestsCleanedUp(lpVault, removed);
    }

    /// @dev Removes inactive (completed/cancelled/slashed) burn requests from the vault's burn array.
    ///      Compacts the array in-place by shifting active requests to the front and popping the rest.
    /// @return activeCount Number of active burn requests remaining after cleanup
    function _cleanupBurnRequests(bytes32[] storage vaultBurns) internal returns (uint256 activeCount) {
        uint256 writeIndex = 0;
        activeCount = 0;

        for (uint256 i = 0; i < vaultBurns.length; i++) {
            bytes32 reqId = vaultBurns[i];
            BurnStatus status = burnRequests[reqId].status;

            if (status == BurnStatus.REQUESTED || status == BurnStatus.PROPOSED || status == BurnStatus.COMMITTED) {
                if (writeIndex != i) {
                    vaultBurns[writeIndex] = reqId;
                }
                burnRequestIndexPlusOne[reqId] = writeIndex + 1;
                writeIndex++;
                activeCount++;
            } else {
                delete burnRequestIndexPlusOne[reqId];
            }
        }

        while (vaultBurns.length > writeIndex) {
            vaultBurns.pop();
        }

        return activeCount;
    }

    // ========== DIAMOND INTROSPECTION ==========

    /// @notice Returns all function selectors implemented by this facet
    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](15);
        sels[0] = this.requestBurn.selector;
        sels[1] = this.requestBurnFromRouter.selector;
        sels[2] = this.requestBurnWithIssuer.selector;
        sels[3] = this.proposeHash.selector;
        sels[4] = this.confirmMoneroLock.selector;
        sels[5] = this.getBurnRequest.selector;
        sels[6] = this.getUserBurnRequests.selector;
        sels[7] = this.getVaultBurnRequests.selector;
        sels[8] = this.calculateBurnCollateral.selector;
        sels[9] = this.meetsMinimumBurn.selector;
        sels[10] = this.getActiveBurnCount.selector;
        sels[11] = this.cleanupVaultBurnRequests.selector;
        sels[12] = this.getInterLPClaim.selector;
        sels[13] = this.getIssuerInterLPClaims.selector;
        sels[14] = this.getClaimantInterLPClaims.selector;
        return sels;
    }
}
