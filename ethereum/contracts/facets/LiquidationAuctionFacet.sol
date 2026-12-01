// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {wsXmrStorage} from "../core/wsXmrStorage.sol";
import {LiquidationSettlementBase} from "./LiquidationSettlementBase.sol";
import {IErrors} from "../interfaces/IErrors.sol";
import {ILiquidationAuctionFacet} from "../interfaces/facets/ILiquidationAuctionFacet.sol";
import {IwsXmrHub} from "../interfaces/core/IwsXmrHub.sol";
import {IwsXmrLiquidityRouter} from "../interfaces/router/IwsXmrLiquidityRouter.sol";

/**
 * @title LiquidationAuctionFacet
 * @notice Bonded-kick Dutch haircut liquidation with endogenous market-priced
 *         trigger gating when the deployment's pool oracle is active.
 * @dev Mechanism:
 *
 *      1. kick(vault): anyone posts a bond (2% of vault collateral, floored at
 *         kickBondMin). When the endogenous engine is active, the vault must
 *         objectively be below market-priced liquidation coverage. Opens a
 *         GRACE window where the LP cancels only by restoring coverage —
 *         depositCollateral or repayDebt must leave the vault covered; the bond
 *         is paid to the vault either way the kick resolves in the LP's favor.
 *      2. After grace the auction opens. In-flight burns are settled and co-LP
 *         positions unwound so the offer is clean, then offeredCollateral is
 *         snapshotted (free collateral; key bonds excluded). During
 *         AUCTION_OPEN_DELAY bids still revert — the LP may repayDebt in full
 *         to cancel outright (bond → LP).
 *      3. ACTIVE: X(t) rises linearly from 5% to 100% over AUCTION_DURATION.
 *         First bid wins: bidder burns wsXMR equal to the vault's FULL actual
 *         debt and receives X% of offeredCollateral. Because payment is fixed,
 *         the rising offer creates price discovery: competitive bidders clear
 *         at the smallest X covering the debt. Surplus above X returns to
 *         the LP; the kicker receives CHIP_BPS of the surplus plus their bond.
 *         In fallback mode, clearing X* ≤ KICK_SANE (80%) classifies the kick as
 *         wrongful and sends the bond to the LP. Under endogenous triggering there
 *         is no self-declared threshold for that ex-post comparison.
 *      4. ENDED with no bid → resolveKick freezes the vault: mints/burns/
 *         withdrawals revert; only repayDebt, depositCollateral, reauction and
 *         backstopVault remain. Bond returns to the kicker.
 *      5. reauction retries discovery exactly once per vault. backstopVault lets
 *         a healthy LP absorb a frozen vault's debt+collateral outright.
 *
 *      The endogenous TWAP can only gate whether a kick starts. It never sets
 *      the collateral seizure price — the auction discovers execution in the
 *      market. In fallback mode the permissionless bonded challenge remains.
 */
contract LiquidationAuctionFacet is LiquidationSettlementBase, ILiquidationAuctionFacet {
    using SafeERC20 for IERC20;

    error ReentrancyGuard();

    // ========== EVENTS ==========
    // Kick lifecycle events come from ILiquidationAuctionFacet. The burn/co-LP
    // events below mirror IBurnOperations/ICoLPFacet — declared locally because
    // this facet only ports their settlement semantics, not their interfaces.

    // ========== CONSTRUCTOR ==========

    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        LiquidationSettlementBase(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}

    // ========== KICK LIFECYCLE ==========

    // ========== SPLIT KICK STUBS ==========
    // Implementations live in LiquidationKickFacet and are omitted from selectors below.
    function kick(address) external { revert(); }
    function reauction(address) external { revert(); }

    /**
     * @notice Transition a kicked vault from grace into the auction —
     *         permissionless, idempotent.
     * @dev Settles every in-flight burn, unwinds all co-LP positions, bumps
     *      liquidation/mint nonces (invalidating pending mints and future burn
     *      cancellations), and snapshots the collateral being auctioned.
     *      Callable by anyone once the grace window has elapsed; also invoked
     *      lazily inside bid()/resolveKick()/backstopVault().
     */
    function openAuction(address lpVault) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        Kick storage k = vaultKicks[lpVault];
        if (!k.active) revert NoActiveKick();
        if (block.timestamp < k.kickBlock + KICK_GRACE_BLOCKS) revert BidNotOpen();

        _ensureAuctionOpened(lpVault, _vaults[lpVault], k);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /**
     * @notice Bid on an active auction — pay the vault's full remaining debt.
     * @dev Compatibility wrapper for the original whole-debt bid flow.
     */
    function bid(address lpVault) external {
        _bid(lpVault, type(uint256).max);
    }

    /**
     * @notice Bid on an active auction — pay `wsxmrAmount` of remaining debt.
     * @dev Partial bids are enabled only for auctions whose kick was objectively
     *      triggered in FULL_ACTIVE endogenous confidence. Fallback bonded
     *      challenges remain whole-debt because their ex-post wrongful-kick bond
     *      classification is defined for a single clearing haircut.
     *
     *      Each slice auctions the same collateral-per-debt ratio as a full bid:
     *      the collateral slice associated with the repaid debt fraction leaves
     *      the remaining auction pool entirely. The bidder receives X(t)% of
     *      that slice, the kicker receives the configured chip on that slice,
     *      and the remainder stays as LP equity outside the auction. Subsequent
     *      bidders therefore face the same debt/collateral ratio rather than a
     *      deteriorating residual vault.
     */
    function bid(address lpVault, uint256 wsxmrAmount) external {
        _bid(lpVault, wsxmrAmount);
    }

    function _bid(address lpVault, uint256 wsxmrAmount) internal {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        Vault storage v = _vaults[lpVault];
        Kick storage k = vaultKicks[lpVault];
        if (!k.active) revert NoActiveKick();
        if (_kickPhase(k) != KickPhase.ACTIVE) revert BidNotOpen();

        _ensureAuctionOpened(lpVault, v, k);

        uint256 debt = _denormalizeDebt(v.normalizedDebt);
        if (debt == 0) {
            // In-flight settlement cleared the vault's whole debt — nothing left
            // to liquidate. Cancel the kick; bond → LP.
            _cancelKickBondToLP(v, k, lpVault);
            _reentrancyStatus = _NOT_ENTERED;
            return;
        }
        if (wsxmrAmount == 0) revert IErrors.ZeroAmount();

        uint256 payment = wsxmrAmount > debt ? debt : wsxmrAmount;
        if (payment < debt && k.oracleConfidenceAtKick != OracleConfidence.FULL_ACTIVE) {
            revert IErrors.InvalidValue();
        }

        uint256 xBps = _currentXBps(k);
        uint256 sliceNorm = payment == debt ? k.offeredCollateral : (k.offeredCollateral * payment) / debt;
        if (sliceNorm == 0) revert IErrors.InvalidValue();
        uint256 bidderNorm = (sliceNorm * xBps) / BPS_DENOMINATOR;
        uint256 sliceSurplusNorm = sliceNorm - bidderNorm;
        uint256 chipNorm = (sliceSurplusNorm * CHIP_BPS) / BPS_DENOMINATOR;

        // Payout legs in raw units; vault equity deducts exactly what moves.
        uint256 bidderRaw = _rawFromNorm(bidderNorm);
        uint256 chipRaw = _rawFromNorm(chipNorm);
        if (bidderRaw == 0) revert IErrors.InvalidValue();

        uint256 totalOutNorm = _normFromRaw(bidderRaw) + _normFromRaw(chipRaw);
        v.collateralShares = totalOutNorm > v.collateralShares ? 0 : v.collateralShares - totalOutNorm;

        // The full slice associated with the repaid debt fraction leaves the
        // auction pool. Its LP-surplus portion remains vault collateral but is
        // no longer available to future bidders; this preserves the ratio faced
        // by subsequent partial bidders.
        k.offeredCollateral = sliceNorm > k.offeredCollateral ? 0 : k.offeredCollateral - sliceNorm;

        if (chipRaw > 0) {
            pendingReturns[k.kicker][collateralToken] += chipRaw;
            emit ReturnQueued(k.kicker, collateralToken, chipRaw);
        }

        // Clear exactly the paid debt fraction. Proportional normalized reduction
        // avoids debt-index rounding dust; a final payment clears the remainder exactly.
        uint256 normalizedPayment = payment == debt ? v.normalizedDebt : (v.normalizedDebt * payment) / debt;
        v.normalizedDebt = normalizedPayment > v.normalizedDebt ? 0 : v.normalizedDebt - normalizedPayment;
        globalTotalDebt = globalTotalDebt > payment ? globalTotalDebt - payment : 0;
        k.filledDebt += payment;

        IwsXmrHub(address(this)).burnTokens(msg.sender, payment);
        IERC20(collateralToken).safeTransfer(msg.sender, bidderRaw);

        bool finalFill = payment == debt;
        if (!finalFill) {
            emit AuctionPartiallySettled(lpVault, msg.sender, payment, xBps, bidderRaw, chipRaw);
            _reentrancyStatus = _NOT_ENTERED;
            return;
        }

        // Final fill: resolve the kick and pay/impound the bond. Under endogenous
        // triggering there is no self-declared ex-post "sane" threshold to compare
        // against — the auction clearing result is execution discovery, not proof
        // that the objective trigger was wrongful. In fallback bonded-kick mode
        // retain the legacy wrongful-kick classification.
        bool endogenousKick = k.oracleConfidenceAtKick == OracleConfidence.FULL_ACTIVE;
        bool wrongful = endogenousKick ? false : xBps <= KICK_SANE_BPS;
        uint256 bondRaw = _rawFromNorm(k.bond);
        if (wrongful) {
            // Wrongful kick — bond compensates the LP (credited to vault equity).
            v.collateralShares += k.bond;
        } else if (bondRaw > 0) {
            pendingReturns[k.kicker][collateralToken] += bondRaw;
            emit ReturnQueued(k.kicker, collateralToken, bondRaw);
        }

        uint256 totalDebtCleared = k.filledDebt;
        uint256 finalKickerPayout = wrongful ? chipRaw : bondRaw + chipRaw;
        vaultLastKickResolved[lpVault] = block.timestamp;
        delete vaultKicks[lpVault];

        emit AuctionSettled(
            lpVault, msg.sender, totalDebtCleared, xBps, bidderRaw, finalKickerPayout, wrongful
        );

        _reentrancyStatus = _NOT_ENTERED;
    }

    /**
     * @notice Resolve a no-bid auction — freeze the vault and return the bond.
     * @dev Permissionless, callable once the auction window has fully elapsed.
     */
    function resolveKick(address lpVault) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        _resolveKickToFrozen(lpVault);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @dev Shared by bid() (debt-already-cleared edge) and post-grace rescues.
    ///      Cancels the kick and pays the bond to the LP's vault equity.
    function _cancelKickBondToLP(Vault storage v, Kick storage k, address lpVault) internal {
        v.collateralShares += k.bond;
        vaultLastKickResolved[lpVault] = block.timestamp;
        delete vaultKicks[lpVault];
        emit KickCancelled(lpVault, k.kicker, k.bond, true);
    }

    /// @dev Dutch haircut X(t): linear ASCENT from HAIRCUT_FLOOR_BPS to
    ///      HAIRCUT_START_BPS over AUCTION_DURATION_BLOCKS, measured from the
    ///      end of the open delay.
    ///
    ///      The bidder's debt payment is fixed for any chosen slice (whole-debt in
    ///      fallback mode), so the collateral offer must IMPROVE over time for
    ///      price discovery to exist: X starts low
    ///      (5% of offered collateral — unprofitable for any realistically
    ///      collateralized vault) and rises toward 100%. Competing bidders then
    ///      clear at the smallest X that covers debt at market value, returning
    ///      the remaining surplus to the LP. If X instead decayed from 100%,
    ///      waiting would strictly worsen the deal (same debt, less collateral),
    ///      so every profitable auction would be sniped at t=0 at X=100% — zero
    ///      discovery, LP always wiped out, and the wrongful-kick test
    ///      (clearing X* ≤ KICK_SANE) could never trigger.
    function _currentXBps(Kick memory k) internal view returns (uint256) {
        uint256 auctionStart = k.kickBlock + KICK_GRACE_BLOCKS + AUCTION_OPEN_DELAY_BLOCKS;
        if (block.timestamp <= auctionStart) return HAIRCUT_FLOOR_BPS;
        uint256 elapsed = block.timestamp - auctionStart;
        if (elapsed >= AUCTION_DURATION_BLOCKS) return HAIRCUT_START_BPS;
        uint256 span = HAIRCUT_START_BPS - HAIRCUT_FLOOR_BPS;
        return HAIRCUT_FLOOR_BPS + (span * elapsed) / AUCTION_DURATION_BLOCKS;
    }

    // ========== SPLIT BACKSTOP/VIEW STUBS ==========
    // Implementations live in LiquidationBackstopFacet and are omitted from selectors below.
    function backstopVault(address) external { revert(); }
    function auctionState(address)
        external
        view
        returns (bool, uint8, uint256, uint256, uint256, address, uint256, bool)
    {
        revert();
    }
    function getKickBond(address) external view returns (uint256) { revert(); }

    // ========== DIAMOND INTROSPECTION ==========

    /// @notice Returns all function selectors implemented by this facet
    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](4);
        sels[0] = this.openAuction.selector;
        sels[1] = bytes4(keccak256("bid(address)"));
        sels[2] = this.resolveKick.selector;
        sels[3] = bytes4(keccak256("bid(address,uint256)"));
        return sels;
    }
}
