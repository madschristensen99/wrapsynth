// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IErrors} from "../interfaces/IErrors.sol";
import {LiquidationSettlementBase} from "./LiquidationSettlementBase.sol";

/// @notice Frozen-vault backstop plus auction display views, split from the
///         main liquidation facet for EIP-170 size headroom.
contract LiquidationBackstopFacet is LiquidationSettlementBase {
    error ReentrancyGuard();

    event VaultBackstopped(
        address indexed oldVault,
        address indexed newVault,
        uint256 debtAssumed,
        uint256 collateralAbsorbed
    );

    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        LiquidationSettlementBase(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}

    /**
     * @notice Backstop a frozen vault — a healthy LP assumes its debt and collateral.
     * @dev Callable only when the vault is FROZEN (or the kick has ended
     *      unresolved, which is resolved to frozen inline first). No wsXMR
     *      sourcing needed — the new vault takes on the normalized debt and
     *      absorbs all remaining collateral. Post-check: the absorbing vault
     *      must still cover debt+pendingDebt at its effective coverage threshold.
     */
    function backstopVault(address oldVault) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        if (!_vaults[oldVault].active) revert IErrors.VaultDoesNotExist();
        if (!_vaults[msg.sender].active) revert IErrors.VaultDoesNotExist();
        if (oldVault == msg.sender) revert IErrors.InvalidValue();
        // The absorbing vault must itself be unencumbered.
        if (vaultFrozen[msg.sender]) revert VaultIsFrozen();
        if (vaultKicks[msg.sender].active) revert KickActive();

        Vault storage oldV = _vaults[oldVault];
        Vault storage newV = _vaults[msg.sender];

        Kick storage k = vaultKicks[oldVault];
        if (k.active) {
            if (_kickPhase(k) != KickPhase.ENDED) revert KickActive();
            _resolveKickToFrozen(oldVault);
        }
        if (!vaultFrozen[oldVault]) revert IErrors.InvalidStatus();

        // Belt & suspenders: settle anything that didn't run through the auction.
        _settleInFlightBurns(oldV, oldVault);
        if (_vaultPositions[oldVault].length > 0) {
            _unwindAllVaultPositions(oldVault);
        }
        _settleInterLPClaims(oldV, oldVault);

        // A backstop cannot service the old vault's mint requests (they are keyed
        // to oldVault as lpVault), so all mint-side obligations must already be
        // finalized, cancelled, or slashed. Otherwise a post-reveal mint could
        // later create unbacked debt on the empty vault, or a locked key bond
        // could be stranded outside the absorber's accounting.
        if (
            oldV.pendingDebt != 0 || oldV.pendingMintCount != 0 || oldV.lockedCollateral != 0
                || oldV.interLPPayableTotal != 0
        ) {
            revert IErrors.InvalidStatus();
        }

        uint256 oldDebt = _denormalizeDebt(oldV.normalizedDebt);
        if (oldDebt == 0) revert IErrors.InsufficientDebt();

        uint256 absorbedCollateral = _freeCollateral(oldV);

        // New vault assumes the debt and absorbs the remaining free collateral.
        newV.normalizedDebt += oldV.normalizedDebt;
        newV.collateralShares += absorbedCollateral;

        oldV.normalizedDebt = 0;
        oldV.collateralShares -= absorbedCollateral;
        oldV.deployedCollateral = 0;
        oldV.deployedWsxmr = 0;
        oldV.liquidationNonce++;
        oldV.mintNonce++;
        vaultFrozen[oldVault] = false;

        // Post-check: absorbing vault must cover debt+pendingDebt at its own threshold.
        uint256 newDebt = _denormalizeDebt(newV.normalizedDebt);
        uint256 freeNew = _freeCollateral(newV);
        if (
            freeNew
                < _requiredCollateral(newDebt + newV.pendingDebt + newV.interLPPayableTotal, _coverageThreshold(newV))
        ) {
            revert IErrors.InsufficientCollateral();
        }

        emit VaultBackstopped(oldVault, msg.sender, oldDebt, absorbedCollateral);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /**
     * @notice Current auction state for a vault — display/keeper view.
     * @return active True while a kick exists on the vault
     * @return phase 0=GRACE, 1=OPEN_DELAY, 2=ACTIVE, 3=ENDED (invalid if !active)
     * @return xBps Current haircut in bps (what a bidder receives of offeredCollateral)
     * @return offeredCollateral Normalized collateral the auction pays X% of
     * @return bond Kicker's bond (normalized)
     * @return kicker Kick initiator
     * @return auctionEnd Block at which a no-bid auction becomes resolvable
     * @return frozen Vault frozen after an inconclusive auction
     */
    function auctionState(address lpVault)
        external
        view
        returns (
            bool active,
            uint8 phase,
            uint256 xBps,
            uint256 offeredCollateral,
            uint256 bond,
            address kicker,
            uint256 auctionEnd,
            bool frozen
        )
    {
        Kick memory k = vaultKicks[lpVault];
        active = k.active;
        frozen = vaultFrozen[lpVault];
        if (!active) return (false, 0, 0, 0, 0, address(0), 0, frozen);
        KickPhase p = _kickPhase(k);
        return (
            true,
            uint8(p),
            p == KickPhase.ACTIVE ? _currentXBps(k) : (p == KickPhase.ENDED ? HAIRCUT_START_BPS : HAIRCUT_FLOOR_BPS),
            k.offeredCollateral,
            k.bond,
            k.kicker,
            k.auctionEnd,
            frozen
        );
    }

    /// @notice Bond required to kick (or reauction) a vault right now — normalized units.
    function getKickBond(address lpVault) external view returns (uint256) {
        uint256 bondNorm = (_vaults[lpVault].collateralShares * KICK_BOND_BPS) / BPS_DENOMINATOR;
        return bondNorm < kickBondMin ? kickBondMin : bondNorm;
    }



    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](3);
        sels[0] = this.backstopVault.selector;
        sels[1] = this.auctionState.selector;
        sels[2] = this.getKickBond.selector;
        return sels;
    }

    function _currentXBps(Kick memory k) internal view returns (uint256) {
        uint256 auctionStart = k.kickBlock + KICK_GRACE_BLOCKS + AUCTION_OPEN_DELAY_BLOCKS;
        if (block.timestamp <= auctionStart) return HAIRCUT_FLOOR_BPS;
        uint256 elapsed = block.timestamp - auctionStart;
        if (elapsed >= AUCTION_DURATION_BLOCKS) return HAIRCUT_START_BPS;
        uint256 span = HAIRCUT_START_BPS - HAIRCUT_FLOOR_BPS;
        return HAIRCUT_FLOOR_BPS + (span * elapsed) / AUCTION_DURATION_BLOCKS;
    }
}
