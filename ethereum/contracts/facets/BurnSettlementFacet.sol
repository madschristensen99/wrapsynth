// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {BurnFacetBase} from "./BurnFacetBase.sol";
import {IwsXmrHub} from "../interfaces/core/IwsXmrHub.sol";
import {Ed25519} from "../Ed25519.sol";

/**
 * @title BurnSettlementFacet
 * @notice Handles wsXMR -> XMR burn completion, refunds, compensation, and recovery.
 * @dev Split from BurnFacet to keep every deployed facet below the EIP-170
 *      runtime size limit. These functions execute in hub storage through the
 *      same diamond dispatch and preserve the existing atomic burn semantics.
 */
contract BurnSettlementFacet is BurnFacetBase {
    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        BurnFacetBase(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}


    /// @notice LP reveals the Ed25519 secret for a committed burn — pure reveal, no settlement
    /// @dev Splits reveal from settlement so the secret only appears in calldata of a tx that
    ///      cannot revert on vault state (mirrors the mint side's revealSecret/finalizeMint split).
    ///      After revealing, anyone can call settleBurn to complete the burn.
    /// @param requestId The burn request ID
    /// @param secret The Ed25519 scalar that unlocks the Monero output
    function revealBurnSecret(bytes32 requestId, bytes32 secret) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        if (secret == 0) revert InvalidSecret();

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.COMMITTED) revert InvalidStatus();
        if (request.revealedSecret != bytes32(0)) revert InvalidStatus();
        if (block.timestamp >= request.deadline + BURN_FINALIZE_GRACE_BLOCKS) revert DeadlineExpired();

        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 computedHash = keccak256(abi.encodePacked(px, py));
        if (computedHash != request.secretHash) revert InvalidSecret();

        request.revealedSecret = secret;
        emit BurnSecretRevealed(requestId, secret);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @notice Settles a burn whose secret was revealed via revealBurnSecret — permissionless
    /// @dev Contains no secret in calldata, so a revert cannot leak key material.
    ///      Once the secret is stored, settlement only touches vault accounting.
    /// @param requestId The burn request ID
    function settleBurn(bytes32 requestId) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.COMMITTED) revert InvalidStatus();
        if (request.revealedSecret == bytes32(0)) revert InvalidStatus();

        _settleBurn(request, requestId);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @notice LP finalizes the burn by revealing the Ed25519 secret — settles the burn and releases collateral
    /// @dev Verifies that scalarMultBase(secret) matches the committed secretHash from proposeHash.
    ///      Releases locked collateral, pays burn reward to user via pendingReturns, and reduces vault debt.
    ///      Can be called by anyone holding the secret (typically the LP after sending XMR).
    ///      Prefer revealBurnSecret + settleBurn: a revert here still leaks the secret in calldata.
    /// @param requestId The burn request ID
    /// @param secret The Ed25519 scalar that unlocks the Monero output
    function finalizeBurn(bytes32 requestId, bytes32 secret) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        if (secret == 0) revert InvalidSecret();

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.COMMITTED) revert InvalidStatus();
        if (block.timestamp >= request.deadline + BURN_FINALIZE_GRACE_BLOCKS) revert DeadlineExpired();

        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 computedHash = keccak256(abi.encodePacked(px, py));
        if (computedHash != request.secretHash) revert InvalidSecret();

        request.revealedSecret = secret;
        _settleBurn(request, requestId);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @dev Reduce the issuer-of-record's public debt after a burn settles and, for
    ///      clearing burns, preserve total obligations by creating an inter-LP claim.
    ///      Direct burns issuer == servicing vault are identical to the legacy path.
    function _recordIssuerDebtReduction(BurnRequest storage request) internal {
        Vault storage issuer = _vaults[request.issuerVault];
        uint256 normalizedBurnAmount = (request.wsxmrAmount * 1e18 + globalDebtIndex - 1) / globalDebtIndex;
        if (normalizedBurnAmount > issuer.normalizedDebt) {
            normalizedBurnAmount = issuer.normalizedDebt;
        }
        issuer.normalizedDebt -= normalizedBurnAmount;
        uint256 reducedDebt = _denormalizeDebt(normalizedBurnAmount);
        globalTotalDebt = globalTotalDebt >= reducedDebt ? globalTotalDebt - reducedDebt : 0;

        if (request.issuerVault == request.lpVault || reducedDebt == 0) return;

        issuer.interLPPayableTotal += reducedDebt;
        Vault storage claimant = _vaults[request.lpVault];
        claimant.interLPReceivableTotal += reducedDebt;

        bytes32 claimId =
            keccak256(abi.encodePacked(request.requestId, request.issuerVault, request.lpVault, ++_requestNonce));
        interLPClaims[claimId] = InterLPClaim({
            claimId: claimId,
            issuerVault: request.issuerVault,
            claimantVault: request.lpVault,
            wsxmrAmount: reducedDebt,
            // Insurance is priced at the issuer's OWN declared par-settlement
            // rate — never the endogenous mint coverage ratio. The coverage
            // threshold inflates to 150% of market when the risk engine is on;
            // using it here would let a self-dealt clearing burn extract 150%
            // collateral for 100% wsXMR cost. The issuer's raw threshold is the
            // par rate it itself declared for settling its debt — the same rate
            // a direct burn slash would pay. The issuer can always settle the
            // claim in wsXMR at par instead (see settleInterLPClaim), so this
            // seizure path exists only for a defaulting or dead issuer.
            insuranceCollateral: _parCollateral(reducedDebt, issuer.thresholdSharesPerWsxmr),
            deadline: block.timestamp + INTER_LP_SETTLEMENT_BLOCKS,
            settled: false,
            collateralClaimed: false
        });
        issuerInterLPClaims[request.issuerVault].push(claimId);
        claimantInterLPClaims[request.lpVault].push(claimId);
        emit InterLPClaimCreated(claimId, request.issuerVault, request.lpVault, reducedDebt, request.requestId);
    }

    /// @dev Shared settlement for finalizeBurn and settleBurn — releases the collateral
    ///      reservation, pays the burn reward to the user, and reduces vault debt.
    ///      Caller must have verified status == COMMITTED and revealedSecret != 0,
    ///      and must hold the reentrancy guard.
    function _settleBurn(BurnRequest storage request, bytes32 requestId) internal {
        Vault storage vault = _vaults[request.lpVault];

        uint256 safeReward = request.rewardCollateral;
        uint256 totalLock = request.lockedCollateral + request.rewardCollateral;

        // Total collateral model: release the reservation, AND remove the paid-out reward
        // from vault equity (it leaves the vault to the holder).
        // Defensive: never underflow — if state is inconsistent, cap to available.
        if (vault.lockedCollateral < totalLock) revert InsufficientCollateral();
        vault.lockedCollateral -= totalLock;

        uint256 rewardRaw = _rawFromNorm(safeReward);
        uint256 rewardNorm = _normFromRaw(rewardRaw);

        if (vault.collateralShares < rewardNorm) revert InsufficientCollateral();
        vault.collateralShares -= rewardNorm;

        // Debt reduction happens here at settlement, not at request time.
        _recordIssuerDebtReduction(request);
        IwsXmrHub(address(this)).burnTokens(address(this), request.wsxmrAmount);

        if (globalPendingBurnDebt < request.wsxmrAmount) globalPendingBurnDebt = 0;
        else globalPendingBurnDebt -= request.wsxmrAmount;

        if (rewardRaw > 0) {
            pendingReturns[request.user][collateralToken] += rewardRaw;
            emit ReturnQueued(request.user, collateralToken, rewardRaw);
        }

        request.status = BurnStatus.COMPLETED;
        _removeVaultBurnRequest(request.lpVault, requestId);
        emit BurnFinalized(requestId, request.revealedSecret, rewardRaw);
    }

    /// @notice Refund a committed burn after the LP fails to finalize.
    /// @dev Atomic-reversal path: restores the user's wsXMR instead of paying collateral.
    ///      The caller must reveal the user's Monero spend key half. Revealing it on-chain
    ///      lets the LP combine it with the LP key half and recover the shared XMR, so the
    ///      burn reverses on both chains rather than stranding the Monero side. This path is
    ///      mutually exclusive with claimSlashedCollateral, which remains the explicit
    ///      insurance/compensation path.
    /// @param requestId The burn request ID
    /// @param userSecret The user's Ed25519 private spend key half (revealed on-chain for LP recovery)
    function refundCommittedBurn(bytes32 requestId, bytes32 userSecret) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        if (userSecret == bytes32(0)) revert InvalidUserSecret();

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.COMMITTED) revert InvalidStatus();
        // If the LP already revealed, the burn is successful and settleable.
        if (request.revealedSecret != bytes32(0)) revert InvalidStatus();
        if (block.timestamp < request.deadline + BURN_FINALIZE_GRACE_BLOCKS) revert DeadlineNotExpired();

        // Verify userSecret corresponds to the stored compressed Ed25519 public key.
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(userSecret));
        if (bytes32(Ed25519.compressPoint(px, py)) != request.userPublicKey) revert InvalidUserSecret();

        Vault storage vault = _vaults[request.lpVault];

        // Release the servicing vault's collateral reservation. If liquidation already
        // settled or reclassified the request, do not resurrect collateral accounting.
        if (request.vaultLiquidationNonce == vault.liquidationNonce) {
            uint256 totalLock = request.lockedCollateral + request.rewardCollateral;
            if (vault.lockedCollateral >= totalLock) {
                vault.lockedCollateral -= totalLock;
            } else {
                vault.lockedCollateral = 0;
            }
        }

        if (globalPendingBurnDebt < request.wsxmrAmount) globalPendingBurnDebt = 0;
        else globalPendingBurnDebt -= request.wsxmrAmount;

        // Atomic reversal: debt was never reduced at request time, so restoring the
        // escrowed wsXMR returns the public supply/debt relation to its original state.
        IwsXmrHub(address(this)).transferAsset(wsxmrToken, request.user, request.wsxmrAmount);

        request.status = BurnStatus.CANCELLED;
        _removeVaultBurnRequest(request.lpVault, requestId);
        emit BurnRefunded(requestId, userSecret);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @notice User claims slashed collateral when LP fails to finalize after the commit deadline
    /// @dev User receives min(par, lockedCollateral) via pendingReturns — NO reward,
    ///      since the LP never completed the burn (the reward is only paid on finalize).
    ///      Par is fixed at request time via thresholdAtRequest — the LP's own declared
    ///      settlement rate — protecting the user from threshold repricing mid-flight.
    ///      Excess locked collateral above par returns to the vault.
    ///      The user MUST reveal their Monero spend key half (userSecret), verified against the
    ///      stored userPublicKey via Ed25519. The revealed userSecret is emitted in BurnSlashed so
    ///      the LP can combine it with their own key half to sweep the shared XMR back — preserving
    ///      the invariant that every exit reveals a secret (mirrors resolveDeclinedProposal).
    /// @param requestId The burn request ID
    /// @param userSecret The user's Ed25519 private spend key half (revealed on-chain for LP recovery)
    function claimSlashedCollateral(bytes32 requestId, bytes32 userSecret) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        if (userSecret == bytes32(0)) revert InvalidUserSecret();

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.COMMITTED) revert InvalidStatus();
        // If the LP already revealed, the burn is settleable — slashing would double-pay
        // the user (XMR via the public secret + collateral). Route to settleBurn instead.
        if (request.revealedSecret != bytes32(0)) revert InvalidStatus();
        if (block.timestamp < request.deadline + BURN_FINALIZE_GRACE_BLOCKS) revert DeadlineNotExpired();
        if (msg.sender != request.user) revert Unauthorized();

        // Verify userSecret corresponds to the stored userPublicKey (compressed Ed25519 point),
        // exactly as resolveDeclinedProposal does.
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(userSecret));
        if (bytes32(Ed25519.compressPoint(px, py)) != request.userPublicKey) revert InvalidUserSecret();

        Vault storage vault = _vaults[request.lpVault];

        uint256 parCollateral = _parCollateral(request.wsxmrAmount, request.thresholdAtRequest);

        uint256 userPayout = parCollateral < request.lockedCollateral ? parCollateral : request.lockedCollateral;
        if (userPayout > vault.collateralShares) {
            userPayout = vault.collateralShares;
        }

        uint256 totalLock = request.lockedCollateral + request.rewardCollateral;

        // Total collateral model: release the reservation, AND remove the paid-out amount
        // (par only) from vault equity. The reward stays in the vault — the LP never
        // completed the burn, so no reward is earned.
        if (vault.lockedCollateral < totalLock) revert InsufficientCollateral();
        vault.lockedCollateral -= totalLock;

        uint256 payoutRaw = _rawFromNorm(userPayout);
        uint256 payoutNorm = _normFromRaw(payoutRaw);

        if (vault.collateralShares < payoutNorm) revert InsufficientCollateral();
        vault.collateralShares -= payoutNorm;

        // Debt reduction happens here at settlement. The escrowed wsXMR is burned
        // because the user is receiving collateral instead of reversing the swap.
        _recordIssuerDebtReduction(request);
        IwsXmrHub(address(this)).burnTokens(address(this), request.wsxmrAmount);
        if (globalPendingBurnDebt < request.wsxmrAmount) globalPendingBurnDebt = 0;
        else globalPendingBurnDebt -= request.wsxmrAmount;

        pendingReturns[request.user][collateralToken] += payoutRaw;
        emit ReturnQueued(request.user, collateralToken, payoutRaw);

        request.status = BurnStatus.SLASHED;
        _removeVaultBurnRequest(request.lpVault, requestId);
        emit BurnSlashed(requestId, request.user, payoutRaw, userSecret);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @notice User aborts a burn request before the LP has proposed a hash (status must be REQUESTED)
    /// @dev Only callable after the burn deadline has expired and the LP has not proposed.
    ///      Restores wsXMR to the user and releases the locked LP collateral.
    ///      If the vault was liquidated since the burn was requested (liquidationNonce changed),
    ///      the locked collateral is not released back (it was already handled by liquidation).
    /// @param requestId The burn request ID
    function abortBurn(bytes32 requestId) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.REQUESTED) revert InvalidStatus();
        if (block.timestamp < request.deadline) revert DeadlineNotExpired();
        if (msg.sender != request.user) revert Unauthorized();

        Vault storage vault = _vaults[request.lpVault];

        if (request.vaultLiquidationNonce == vault.liquidationNonce) {
            uint256 totalLock = request.lockedCollateral + request.rewardCollateral;
            if (vault.lockedCollateral < totalLock) revert InsufficientCollateral();
            vault.lockedCollateral -= totalLock;
        }

        if (globalPendingBurnDebt < request.wsxmrAmount) globalPendingBurnDebt = 0;
        else globalPendingBurnDebt -= request.wsxmrAmount;

        // Restore the escrowed wsXMR to the holder.
        IwsXmrHub(address(this)).transferAsset(wsxmrToken, request.user, request.wsxmrAmount);

        request.status = BurnStatus.CANCELLED;
        _removeVaultBurnRequest(request.lpVault, requestId);
        emit BurnAborted(requestId);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @notice User force-settles a burn when the LP never proposed a hash (status must be REQUESTED, deadline expired)
    /// @dev Unlike abortBurn, this pays the user par value (no reward) instead of restoring wsXMR.
    ///      Par = wsxmrAmount × thresholdAtRequest — the declared rate snapshotted at request.
    ///      This is used when the user prefers collateral over getting wsXMR back.
    /// @param requestId The burn request ID
    function forceSettleBurn(bytes32 requestId) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.REQUESTED) revert InvalidStatus();
        if (block.timestamp < request.deadline) revert DeadlineNotExpired();
        if (msg.sender != request.user) revert Unauthorized();

        Vault storage vault = _vaults[request.lpVault];

        uint256 parCollateral = _parCollateral(request.wsxmrAmount, request.thresholdAtRequest);

        uint256 userBase = parCollateral < request.lockedCollateral ? parCollateral : request.lockedCollateral;
        uint256 totalLock = request.lockedCollateral + request.rewardCollateral;

        if (vault.lockedCollateral < totalLock) revert InsufficientCollateral();
        vault.lockedCollateral -= totalLock;

        uint256 baseRaw = _rawFromNorm(userBase);
        uint256 baseNorm = _normFromRaw(baseRaw);

        if (vault.collateralShares < baseNorm) revert InsufficientCollateral();
        vault.collateralShares -= baseNorm;

        // Debt reduction happens here at settlement. The escrowed wsXMR is burned
        // because the user is receiving collateral instead of reversing the swap.
        _recordIssuerDebtReduction(request);
        IwsXmrHub(address(this)).burnTokens(address(this), request.wsxmrAmount);

        if (globalPendingBurnDebt < request.wsxmrAmount) globalPendingBurnDebt = 0;
        else globalPendingBurnDebt -= request.wsxmrAmount;

        // Pay par value to holder (no reward for force-settle)
        pendingReturns[request.user][collateralToken] += baseRaw;
        emit ReturnQueued(request.user, collateralToken, baseRaw);

        request.status = BurnStatus.SLASHED;
        _removeVaultBurnRequest(request.lpVault, requestId);
        emit BurnForceSettled(requestId, baseRaw);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @notice Resolve a burn where the LP proposed a hash but the user never confirmed
    /// @dev Permissionless — anyone can call after the commit deadline expires.
    ///      Two accepted states:
    ///      - PROPOSED (normal path): restores wsXMR to the user and releases the locked
    ///        LP collateral.
    ///      - CANCELLED with abandonedBurns[requestId] set (late claim): the LP already
    ///        abandoned via abandonProposedBurn, so collateral and pending debt were
    ///        settled there — this path ONLY mints the user's wsXMR back.
    ///      Either way the caller MUST provide the user's Monero spend key half
    ///      (userSecret), verified on-chain via Ed25519.scalarMultBase against the stored
    ///      userPublicKey. The revealed userSecret is emitted in BurnProposalDeclined so
    ///      the LP can combine it with their own key half to sweep the shared XMR back —
    ///      ensuring atomicity. The user's wsXMR refund ALWAYS costs this reveal.
    ///      If the vault was liquidated since the burn was requested, the locked collateral
    ///      is not released.
    /// @param requestId The burn request ID
    /// @param userSecret The user's Ed25519 private spend key half (revealed on-chain for LP recovery)
    function resolveDeclinedProposal(bytes32 requestId, bytes32 userSecret) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        if (userSecret == bytes32(0)) revert InvalidUserSecret();

        BurnRequest storage request = burnRequests[requestId];
        bool lateClaim = abandonedBurns[requestId];
        if (lateClaim) {
            // LP already abandoned — collateral/debt settled, only the wsXMR claim remains.
            if (request.status != BurnStatus.CANCELLED) revert InvalidStatus();
        } else {
            if (request.status != BurnStatus.PROPOSED) revert InvalidStatus();
        }
        if (block.timestamp < request.deadline) revert DeadlineNotExpired();

        // Verify userSecret corresponds to the stored userPublicKey.
        // userPublicKey stores the *compressed* Ed25519 point (what the frontend
        // passes via publicSpendKey.toRawBytes()), so compare against
        // compressPoint(px,py), not the raw x-coordinate.
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(userSecret));
        if (bytes32(Ed25519.compressPoint(px, py)) != request.userPublicKey) revert InvalidUserSecret();

        if (!lateClaim) {
            Vault storage vault = _vaults[request.lpVault];

            if (request.vaultLiquidationNonce == vault.liquidationNonce) {
                uint256 totalLock = request.lockedCollateral + request.rewardCollateral;
                if (vault.lockedCollateral < totalLock) revert InsufficientCollateral();
                vault.lockedCollateral -= totalLock;
            }

            if (globalPendingBurnDebt < request.wsxmrAmount) globalPendingBurnDebt = 0;
            else globalPendingBurnDebt -= request.wsxmrAmount;

            request.status = BurnStatus.CANCELLED;
            _removeVaultBurnRequest(request.lpVault, requestId);
        } else {
            // Clear the flag so the late claim cannot execute twice.
            abandonedBurns[requestId] = false;
        }

        // Restore the escrowed wsXMR to the holder.
        IwsXmrHub(address(this)).transferAsset(wsxmrToken, request.user, request.wsxmrAmount);

        emit BurnProposalDeclined(requestId, userSecret);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @notice LP abandons a proposed burn the user never confirmed — releases collateral only
    /// @dev LP-only escape for the PROPOSED deadlock: resolveDeclinedProposal requires the
    ///      user's secret, so if the user is gone the LP's collateral would be locked forever.
    ///      Post-deadline only, so the LP cannot abandon while the user might still confirm.
    ///      The user's wsXMR is intentionally NOT restored here — it remains claimable via
    ///      resolveDeclinedProposal, which requires revealing userSecret (emitted on-chain so
    ///      the LP can sweep the shared XMR). This keeps the protocol invariant that a refund
    ///      always costs a key-half reveal: without it, a user could let the LP lock XMR,
    ///      ghost, wait for the abandon, and be refunded wsXMR while the LP's XMR burned —
    ///      griefing at zero cost. If the user never returns, the wsXMR stays burned and the
    ///      LP's XMR stays locked — a symmetric loss, not a free attack.
    /// @param requestId The burn request ID
    function abandonProposedBurn(bytes32 requestId) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        BurnRequest storage request = burnRequests[requestId];
        if (request.status != BurnStatus.PROPOSED) revert InvalidStatus();
        if (block.timestamp < request.deadline) revert DeadlineNotExpired();

        Vault storage vault = _vaults[request.lpVault];
        if (msg.sender != vault.lpAddress) revert Unauthorized();

        if (request.vaultLiquidationNonce == vault.liquidationNonce) {
            uint256 totalLock = request.lockedCollateral + request.rewardCollateral;
            if (vault.lockedCollateral < totalLock) revert InsufficientCollateral();
            vault.lockedCollateral -= totalLock;
        }

        if (globalPendingBurnDebt < request.wsxmrAmount) globalPendingBurnDebt = 0;
        else globalPendingBurnDebt -= request.wsxmrAmount;

        // Do NOT restore wsXMR — the user must reveal userSecret via
        // resolveDeclinedProposal to reclaim it, which also gives the LP the key
        // material to sweep the shared XMR output.
        abandonedBurns[requestId] = true;
        request.status = BurnStatus.CANCELLED;
        _removeVaultBurnRequest(request.lpVault, requestId);
        emit BurnAborted(requestId);

        _reentrancyStatus = _NOT_ENTERED;
    }

    // ========== DIAMOND INTROSPECTION ==========

    /// @notice Returns all function selectors implemented by this facet
    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](9);
        sels[0] = this.revealBurnSecret.selector;
        sels[1] = this.settleBurn.selector;
        sels[2] = this.finalizeBurn.selector;
        sels[3] = this.refundCommittedBurn.selector;
        sels[4] = this.claimSlashedCollateral.selector;
        sels[5] = this.abortBurn.selector;
        sels[6] = this.forceSettleBurn.selector;
        sels[7] = this.resolveDeclinedProposal.selector;
        sels[8] = this.abandonProposedBurn.selector;
        return sels;
    }
}
