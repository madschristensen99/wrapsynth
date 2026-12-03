// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {wsXmrStorage} from "../core/wsXmrStorage.sol";
import {IwsXmrHub} from "../interfaces/core/IwsXmrHub.sol";
import {IwsXmrLiquidityRouter} from "../interfaces/router/IwsXmrLiquidityRouter.sol";

/// @notice Shared liquidation settlement internals used by the auction facet and
///         the split backstop facet. Keeping these helpers in one source avoids
///         semantic drift; each facet's bytecode still includes only the helpers it uses.
abstract contract LiquidationSettlementBase is wsXmrStorage {
    event CoLPUnwound(
        uint256 indexed tokenId,
        address indexed vault,
        address indexed user,
        uint256 collateralReturned,
        uint256 wsxmrReturned,
        bool liquidationTriggered
    );
    event BurnCancelled(bytes32 indexed requestId);
    event BurnSlashed(bytes32 indexed requestId, address indexed user, uint256 collateralSeized, bytes32 userSecret);
    event BurnFinalized(bytes32 indexed requestId, bytes32 secret, uint256 rewardPaid);
    event InterLPClaimCollateralPaid(
        bytes32 indexed claimId, address indexed issuerVault, address indexed claimantVault, uint256 collateralPaid
    );


    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        wsXmrStorage(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}

    event AuctionOpened(address indexed vault, uint256 offeredCollateral);
    event VaultFrozen(address indexed vault);

    /// @dev Runs the grace→auction transition exactly once. Returns false when an
    ///      objectively triggered kick is cancelled because the market defense
    ///      succeeded during the public grace window.
    function _ensureAuctionOpened(address lpVault, Vault storage v, Kick storage k) internal returns (bool) {
        if (k.auctionOpened) return true;

        // Battle/defense recheck for objectively triggered endogenous kicks. The
        // kick is not a point-of-no-return at the manipulated price observed hours
        // earlier: before burning state into an auction, re-read current market
        // risk. If current time-weighted pricing shows the vault covered again,
        // the challenge was repelled and the kicker's bond compensates the vault.
        // Loss of activation security must not itself cancel the kick; a vault
        // cannot escape liquidation by withdrawing its own canonical liquidity.
        if (k.oracleConfidenceAtKick == OracleConfidence.ACTIVE) {
            EndogenousRisk memory risk = _endogenousRisk();
            uint256 obligations = _totalObligations(v);
            // The recheck must not require the oracle to remain ACTIVE. Otherwise
            // a vault could repel a valid objective kick simply by withdrawing its
            // own canonical liquidity and driving security below the activation
            // requirement. Price evidence is still useful in BOOTSTRAP: cancellation
            // is allowed only when current time-weighted market pricing says the
            // vault is covered again. If pricing is unreadable or stress-divergent,
            // fail closed and leave the kick open for a later retry rather than
            // converting possibly manipulated data into irreversible collateral
            // seizure.
            if (risk.confidence == OracleConfidence.DEGRADED || risk.liquidationThreshold == 0) {
                revert OracleDegraded();
            }
            if (_marketLiquidationCoverageOk(v, obligations, risk.liquidationThreshold)) {
                v.collateralShares += k.bond;
                vaultLastKickResolved[lpVault] = block.timestamp;
                delete vaultKicks[lpVault];
                emit KickCancelled(lpVault, k.kicker, k.bond, true);
                return false;
            }
        }

        k.auctionOpened = true;

        _settleInFlightBurns(v, lpVault);

        if (_vaultPositions[lpVault].length > 0) {
            _unwindAllVaultPositions(lpVault);
        }

        _settleInterLPClaims(v, lpVault);

        v.liquidationNonce++;
        v.mintNonce++;

        // Offer = free collateral post-settlement; locked key bonds are never seizable.
        k.offeredCollateral = _freeCollateral(v);

        emit AuctionOpened(lpVault, k.offeredCollateral);
        return true;
    }

    /// @dev ENDED kick → FROZEN. Runs in-flight settlement first if the auction
    ///      never opened, then returns the kicker's bond.
    function _resolveKickToFrozen(address lpVault) internal {
        Vault storage v = _vaults[lpVault];
        Kick storage k = vaultKicks[lpVault];
        if (!k.active) revert NoActiveKick();
        if (_kickPhase(k) != KickPhase.ENDED) revert AuctionNotEnded();

        if (!_ensureAuctionOpened(lpVault, v, k)) return;

        vaultFrozen[lpVault] = true;
        vaultLastKickResolved[lpVault] = block.timestamp;

        uint256 bondRaw = _rawFromNorm(k.bond);
        if (bondRaw > 0) {
            pendingReturns[k.kicker][collateralToken] += bondRaw;
            emit ReturnQueued(k.kicker, collateralToken, bondRaw);
        }

        delete vaultKicks[lpVault];
        emit VaultFrozen(lpVault);
    }

    // ========== IN-FLIGHT SETTLEMENT (ported from LiquidationFacet) ==========

    /// @dev Par-capped slash settlement for a COMMITTED burn.
    ///      User receives min(par, locked) + reward; excess locked collateral returns
    ///      to the vault. Par = wsxmrAmount × thresholdAtRequest (declared rate
    ///      snapshotted at request — no oracle).
    function _settleCommittedBurnSlash(BurnRequest storage burnReq, Vault storage v) internal {
        uint256 parCollateral = _parCollateral(burnReq.wsxmrAmount, burnReq.thresholdAtRequest);

        uint256 userBase = parCollateral < burnReq.lockedCollateral ? parCollateral : burnReq.lockedCollateral;
        uint256 userPayout = userBase + burnReq.rewardCollateral;

        uint256 totalLockSlash = burnReq.lockedCollateral + burnReq.rewardCollateral;
        if (v.lockedCollateral < totalLockSlash) v.lockedCollateral = 0;
        else v.lockedCollateral -= totalLockSlash;

        uint256 payoutRaw = _rawFromNorm(userPayout);
        uint256 payoutNorm = _normFromRaw(payoutRaw);
        if (v.collateralShares < payoutNorm) v.collateralShares = 0;
        else v.collateralShares -= payoutNorm;

        _clearPendingBurnAccounting(burnReq);

        // Debt reduction happens here at settlement (supports both direct and clearing burns)
        _recordIssuerDebtReduction(burnReq);
        IwsXmrHub(address(this)).burnTokens(address(this), burnReq.wsxmrAmount);

        if (payoutRaw > 0) {
            pendingReturns[burnReq.user][collateralToken] += payoutRaw;
            emit ReturnQueued(burnReq.user, collateralToken, payoutRaw);
        }

        burnReq.status = BurnStatus.SLASHED;
        // userSecret unknown to the liquidator — zero signals the LP server there is
        // nothing to sweep (the user's key half was not revealed on this path).
        emit BurnSlashed(burnReq.requestId, burnReq.user, payoutRaw, bytes32(0));
    }

    /// @dev Settles a COMMITTED burn whose secret was already revealed, during liquidation.
    ///      The user can claim the XMR with the public secret, so they receive only the burn
    ///      reward — the locked collateral is released to the vault (and becomes seizable),
    ///      unlike _settleCommittedBurnSlash which would pay out par + reward.
    function _settleRevealedBurnLiquidation(BurnRequest storage burnReq, Vault storage v) internal {
        uint256 totalLock = burnReq.lockedCollateral + burnReq.rewardCollateral;
        if (v.lockedCollateral < totalLock) v.lockedCollateral = 0;
        else v.lockedCollateral -= totalLock;

        uint256 rewardNorm = burnReq.rewardCollateral;
        if (v.collateralShares < rewardNorm) rewardNorm = v.collateralShares;
        uint256 rewardRaw = _rawFromNorm(rewardNorm);
        uint256 rewardDeduct = _normFromRaw(rewardRaw);
        v.collateralShares -= rewardDeduct;

        _recordIssuerDebtReduction(burnReq);
        IwsXmrHub(address(this)).burnTokens(address(this), burnReq.wsxmrAmount);

        _clearPendingBurnAccounting(burnReq);

        if (rewardRaw > 0) {
            pendingReturns[burnReq.user][collateralToken] += rewardRaw;
            emit ReturnQueued(burnReq.user, collateralToken, rewardRaw);
        }

        burnReq.status = BurnStatus.COMPLETED;
        emit BurnFinalized(burnReq.requestId, burnReq.revealedSecret, rewardRaw);
    }

    function _settleInterLPClaims(Vault storage v, address lpVault) internal {
        if (v.interLPPayableTotal == 0) return;
        bytes32[] storage claimIds = issuerInterLPClaims[lpVault];
        uint256 totalObl = _denormalizeDebt(v.normalizedDebt) + v.interLPPayableTotal;
        uint256 freeBefore = _freeCollateral(v);

        for (uint256 i = 0; i < claimIds.length; i++) {
            InterLPClaim storage claim = interLPClaims[claimIds[i]];
            if (claim.settled || claim.collateralClaimed) continue;

            claim.collateralClaimed = true;
            v.interLPPayableTotal =
                v.interLPPayableTotal >= claim.wsxmrAmount ? v.interLPPayableTotal - claim.wsxmrAmount : 0;
            Vault storage claimant = _vaults[claim.claimantVault];
            claimant.interLPReceivableTotal = claimant.interLPReceivableTotal >= claim.wsxmrAmount
                ? claimant.interLPReceivableTotal - claim.wsxmrAmount
                : 0;

            uint256 freeNow = _freeCollateral(v);
            if (freeNow == 0 || totalObl == 0) {
                emit InterLPClaimCollateralPaid(claim.claimId, lpVault, claim.claimantVault, 0);
                continue;
            }
            uint256 pariPassu = (freeBefore * claim.wsxmrAmount) / totalObl;
            uint256 payoutNorm = claim.insuranceCollateral < pariPassu ? claim.insuranceCollateral : pariPassu;
            if (payoutNorm > freeNow) payoutNorm = freeNow;

            uint256 payoutRaw = _rawFromNorm(payoutNorm);
            uint256 deductNorm = _normFromRaw(payoutRaw);
            if (deductNorm > 0) {
                v.collateralShares -= deductNorm;
                pendingReturns[claim.claimantVault][collateralToken] += payoutRaw;
                emit ReturnQueued(claim.claimantVault, collateralToken, payoutRaw);
            }
            emit InterLPClaimCollateralPaid(claim.claimId, lpVault, claim.claimantVault, payoutRaw);
        }
    }

    /// @dev Settles every active burn on the vault so the auction offers clean state.
    ///      REQUESTED/PROPOSED force-cancel (wsXMR re-minted to user); COMMITTED
    ///      settle via par-capped slash or reward-only if the secret was revealed.
    function _settleInFlightBurns(Vault storage v, address lpVault) internal {
        bytes32[] storage vaultBurns = vaultBurnRequests[lpVault];
        for (uint256 i = 0; i < vaultBurns.length; i++) {
            BurnRequest storage burnReq = burnRequests[vaultBurns[i]];
            delete burnRequestIndexPlusOne[vaultBurns[i]];

            if (burnReq.status == BurnStatus.REQUESTED || burnReq.status == BurnStatus.PROPOSED) {
                // Force-cancel: unwind burn to free collateral for liquidation
                if (burnReq.vaultLiquidationNonce == v.liquidationNonce) {
                    uint256 totalLock = burnReq.lockedCollateral + burnReq.rewardCollateral;
                    if (v.lockedCollateral < totalLock) v.lockedCollateral = 0;
                    else v.lockedCollateral -= totalLock;
                }
                _clearPendingBurnAccounting(burnReq);

                // Return the escrowed wsXMR to the user.
                IwsXmrHub(address(this)).transferAsset(wsxmrToken, burnReq.user, burnReq.wsxmrAmount);

                burnReq.status = BurnStatus.CANCELLED;
                emit BurnCancelled(burnReq.requestId);
            } else if (burnReq.status == BurnStatus.COMMITTED) {
                if (burnReq.revealedSecret != bytes32(0)) {
                    // LP already revealed — the user can claim the XMR. Settle rather than
                    // slash: release the lock to the vault (seizable) and pay only the reward.
                    _settleRevealedBurnLiquidation(burnReq, v);
                } else {
                    // Settle committed burn: par-capped slash (user gets par + reward, excess to vault)
                    _settleCommittedBurnSlash(burnReq, v);
                }
            }
        }
        // Every entry was transitioned to terminal above — clear the array outright.
        delete vaultBurnRequests[lpVault];
    }

    /// @dev Unwinds all deployed Uniswap V3 positions for a vault during auction
    ///      open or backstop. Drains each position via the router (spot-tick
    ///      bounded — no oracle), returns raw collateral to the vault and wsXMR
    ///      to the user via pendingReturns. Removes positions from both arrays.
    function _unwindAllVaultPositions(address lpVault) internal {
        Vault storage vault = _vaults[lpVault];

        while (_vaultPositions[lpVault].length > 0) {
            uint256 idx = _vaultPositions[lpVault].length - 1;
            uint256 tokenId = _vaultPositions[lpVault][idx];
            PositionMetadata memory meta = _positionMetadata[tokenId];

            _collectAndDistributeCoLPFees(tokenId, meta.vaultOwner, meta.user);
            (uint256 collOut, uint256 wsxmrOut) =
                IwsXmrLiquidityRouter(liquidityRouter).drainPosition(tokenId, uint16(DEFAULT_COLP_SLIPPAGE_BPS));

            // Same asset-leg principal distribution as voluntary unwind — collateral
            // enlarges the auctionable backing while wsXMR principal returns to the user.
            _distributeCoLPProceeds(vault, meta.user, collOut, wsxmrOut);

            if (vault.deployedCollateral >= meta.collateralOriginal) {
                vault.deployedCollateral -= meta.collateralOriginal;
            } else {
                vault.deployedCollateral = 0;
            }
            if (vault.deployedWsxmr >= meta.wsxmrOriginal) {
                vault.deployedWsxmr -= meta.wsxmrOriginal;
            } else {
                vault.deployedWsxmr = 0;
            }
            _removeProtocolCoLPLiquidity(lpVault, meta.liquidity);
            if (meta.oracleEligible && meta.unbondingStart == 0) {
                _removeCoLPOracleLiquidity(lpVault, meta.liquidity);
            }
            _updateOracleSecurityCheckpoints();

            _vaultPositions[lpVault].pop();

            uint256[] storage upos = _userPositions[meta.user];
            for (uint256 i = 0; i < upos.length; i++) {
                if (upos[i] == tokenId) {
                    upos[i] = upos[upos.length - 1];
                    upos.pop();
                    break;
                }
            }

            delete _positionMetadata[tokenId];

            emit CoLPUnwound(tokenId, lpVault, meta.user, collOut, wsxmrOut, true);
        }
    }

}
