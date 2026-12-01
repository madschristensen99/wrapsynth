// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IBurnFacet} from "../contracts/interfaces/facets/IBurnFacet.sol";
import {console} from "forge-std/Test.sol";
import {BaseMockTestBase} from "./BaseTestBase.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {VaultFacet} from "../contracts/facets/VaultFacet.sol";
import {MintFacet} from "../contracts/facets/MintFacet.sol";
import {LiquidationAuctionFacet} from "../contracts/facets/LiquidationAuctionFacet.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ed25519} from "../contracts/Ed25519.sol";
import {IErrors} from "../contracts/interfaces/IErrors.sol";

/**
 * @title Auction Lifecycle Tests (oracle-free solvency)
 * @notice End-to-end coverage of the bonded-kick Dutch haircut auction:
 *         grace rescue, open-delay bid lock, active bidding (justified vs
 *         wrongful kick), no-bid freeze, reauction, backstop, cooldown,
 *         and in-flight burn settlement at auction open.
 * @dev    Block math mirrors wsXmrStorage constants:
 *           kickBlock = K
 *           GRACE      [K,      K+14400)
 *           OPEN_DELAY [K+14400, K+16200)
 *           ACTIVE     [K+5400, K+91800)
 *           ENDED      >= K+91800
 *         X(t) ascends 500→10000 bps over 86400 blocks from K+5400.
 *         X ≤ 8000 (KICK_SANE) → wrongful kick → bond to LP.
 */
contract AuctionLifecycleTest is BaseMockTestBase {
    address lp2 = makeAddr("lp2");
    address bidder = makeAddr("bidder");
    address keeper = makeAddr("keeper");
    address user2 = makeAddr("user2");

    // Phase offsets (blocks) — mirror wsXmrStorage constants
    uint256 constant GRACE_BLOCKS = 14400;
    uint256 constant OPEN_DELAY_BLOCKS = 1800;
    uint256 constant DURATION_BLOCKS = 86400;
    uint256 constant DECAY_START = GRACE_BLOCKS + OPEN_DELAY_BLOCKS; // 5400
    uint256 constant AUCTION_END = DECAY_START + DURATION_BLOCKS;    // 91800
    uint256 constant COOLDOWN = 21600;
    uint256 constant SANE_BPS = 8000;

    uint256 constant LP_COLLATERAL = 1000 ether;
    uint256 constant LP2_COLLATERAL = 1000 ether;
    // 0.5 XMR -> 50_000_000 wsXMR gross (8 dec)
    uint256 constant MINT_XMR = 500_000_000_000;
    uint256 constant DEBT_WSXMR = 50_000_000;

    function setUp() public override {
        super.setUp();
        vm.deal(lp2, 100 ether);
        vm.deal(bidder, 100 ether);
        vm.deal(keeper, 100 ether);
        vm.deal(user2, 100 ether);

        _createVaultAndDepositAmount(lp, LP_COLLATERAL, THRESHOLD_150);
        _configureVault(lp, 100, 0);
        _createVaultAndDepositAmount(lp2, LP2_COLLATERAL, THRESHOLD_150);
        _configureVault(lp2, 100, 0);
    }

    // ========== GRACE: LP RESCUE ==========

    /// @notice LP depositCollateral during GRACE cancels the kick; bond → vault.
    function test_Grace_LPDepositCollateral_CancelsKick() public {
        _mintDebt(user, lp, MINT_XMR);
        uint256 bond = _kickVault(keeper, lp);

        deal(USDE, lp, 10 ether);
        vm.startPrank(lp);
        IERC20(USDE).approve(address(hub), 10 ether);
        VaultFacet(address(hub)).depositCollateral(10 ether);
        vm.stopPrank();

        (bool active,,,,,,, bool frozen) = _auctionState(lp);
        assertFalse(active);
        assertFalse(frozen);
        assertEq(_vaultDebt(lp), DEBT_WSXMR);
        // collateralShares = 1000 deposit + 10 new deposit + 20 bond
        // (bond = 2% of pre-deposit 1000e18 shares = 20e18)
        assertEq(_collateralShares(lp), LP_COLLATERAL + 10 ether + bond);
    }

    /// @notice LP partial repayDebt during GRACE cancels the kick AND repays.
    function test_Grace_LPPartialRepay_CancelsKickAndReducesDebt() public {
        _mintDebt(user, lp, MINT_XMR);
        _kickVault(keeper, lp);

        // lp holds the 1% mint fee in wsXMR (500_000) — repay part of it
        uint256 lpWsxmr = wsxmr.balanceOf(lp);
        assertGt(lpWsxmr, 0);
        uint256 repay = lpWsxmr / 2;

        vm.prank(lp);
        VaultFacet(address(hub)).repayDebt(repay);

        (bool active,,,,,,, bool frozen) = _auctionState(lp);
        assertFalse(active);
        assertFalse(frozen);
        assertEq(_vaultDebt(lp), DEBT_WSXMR - repay);
    }

    /// @notice Under-covered vault: a dust deposit during GRACE does NOT
    ///         cancel the kick — coverage at the declared threshold is required.
    function test_Grace_Undercovered_DustDeposit_KickSurvives() public {
        _mintDebt(user, lp, MINT_XMR);
        // Raise the declared threshold so the vault is under-covered at its
        // own solvency line (1000e18 collateral vs 2000e18 required).
        _setThreshold(lp, 4000e18);
        _kickVault(keeper, lp);

        deal(USDE, lp, 1 ether);
        vm.startPrank(lp);
        IERC20(USDE).approve(address(hub), 1 ether);
        VaultFacet(address(hub)).depositCollateral(1 ether);
        vm.stopPrank();

        (bool active,,,,,,, bool frozen) = _auctionState(lp);
        assertTrue(active); // kick still running
        assertFalse(frozen);
        // Deposit credited, but the kicker's bond was NOT paid to the vault.
        assertEq(_collateralShares(lp), LP_COLLATERAL + 1 ether);
    }

    /// @notice Under-covered vault: a deposit large enough to restore
    ///         threshold coverage DOES cancel the kick during GRACE.
    function test_Grace_Undercovered_SufficientDeposit_CancelsKick() public {
        _mintDebt(user, lp, MINT_XMR);
        _setThreshold(lp, 4000e18);
        uint256 bond = _kickVault(keeper, lp);

        // 1000e18 existing + 1001e18 new = 2001e18 ≥ 2000e18 required.
        deal(USDE, lp, 1001 ether);
        vm.startPrank(lp);
        IERC20(USDE).approve(address(hub), 1001 ether);
        VaultFacet(address(hub)).depositCollateral(1001 ether);
        vm.stopPrank();

        (bool active,,,,,,, bool frozen) = _auctionState(lp);
        assertFalse(active);
        assertFalse(frozen);
        assertEq(_collateralShares(lp), LP_COLLATERAL + 1001 ether + bond);
    }

    /// @notice Under-covered vault: a partial repayDebt during GRACE reduces
    ///         debt but does NOT cancel the kick while still under-covered.
    function test_Grace_Undercovered_PartialRepay_KickSurvives() public {
        _mintDebt(user, lp, MINT_XMR);
        _setThreshold(lp, 4000e18);
        _kickVault(keeper, lp);

        uint256 lpWsxmr = wsxmr.balanceOf(lp);
        assertGt(lpWsxmr, 0);
        uint256 repay = lpWsxmr / 2;

        vm.prank(lp);
        VaultFacet(address(hub)).repayDebt(repay);

        (bool active,,,,,,, bool frozen) = _auctionState(lp);
        assertTrue(active); // still under-covered → kick survives
        assertFalse(frozen);
        assertEq(_vaultDebt(lp), DEBT_WSXMR - repay);
    }

    /// @notice Under-covered vault: repaying the FULL debt during GRACE
    ///         restores coverage trivially and cancels the kick.
    function test_Grace_Undercovered_FullRepay_CancelsKick() public {
        _mintDebt(user, lp, MINT_XMR);
        _setThreshold(lp, 4000e18);
        _kickVault(keeper, lp);

        uint256 debt = _vaultDebt(lp);
        uint256 lpHas = wsxmr.balanceOf(lp);
        uint256 need = debt > lpHas ? debt - lpHas : 0;
        if (need > 0) {
            vm.prank(user);
            wsxmr.transfer(lp, need);
        }
        vm.prank(lp);
        VaultFacet(address(hub)).repayDebt(debt);

        (bool active,,,,,,, bool frozen) = _auctionState(lp);
        assertFalse(active);
        assertFalse(frozen);
        assertEq(_vaultDebt(lp), 0);
    }

    // ========== BID TIMING ==========

    /// @notice bid() reverts during GRACE.
    function test_Bid_Grace_Reverts() public {
        _mintDebt(user, lp, MINT_XMR);
        _fundBidder();
        _kickVault(keeper, lp);

        _advanceBlocks(GRACE_BLOCKS - 1);
        vm.prank(bidder);
        vm.expectRevert(wsXmrStorage.BidNotOpen.selector);
        LiquidationAuctionFacet(address(hub)).bid(lp);
    }

    /// @notice bid() reverts during OPEN_DELAY (bid-locked rescue window).
    function test_Bid_OpenDelay_Reverts() public {
        _mintDebt(user, lp, MINT_XMR);
        _fundBidder();
        uint256 kickBlock = block.timestamp;
        _kickVault(keeper, lp);

        _advanceBlocks(GRACE_BLOCKS + OPEN_DELAY_BLOCKS - 1);
        assertEq(block.timestamp, kickBlock + GRACE_BLOCKS + OPEN_DELAY_BLOCKS - 1);
        vm.prank(bidder);
        vm.expectRevert(wsXmrStorage.BidNotOpen.selector);
        LiquidationAuctionFacet(address(hub)).bid(lp);
    }

    /// @notice Partial bids are reserved for objectively endogenous-triggered auctions;
    ///         fallback bonded challenges retain whole-debt clearing semantics.
    function test_Bid_PartialInFallback_Reverts() public {
        _mintDebt(user, lp, MINT_XMR);
        _fundBidder();
        _kickVault(keeper, lp);

        _advanceBlocks(DECAY_START + 1);
        vm.prank(bidder);
        vm.expectRevert(IErrors.InvalidValue.selector);
        LiquidationAuctionFacet(address(hub)).bid(lp, DEBT_WSXMR / 2);
    }

    /// @notice resolveKick before auctionEnd reverts AuctionNotEnded.
    function test_ResolveKick_TooEarly_Reverts() public {
        _mintDebt(user, lp, MINT_XMR);
        _kickVault(keeper, lp);

        _advanceBlocks(AUCTION_END - 2);
        vm.expectRevert(wsXmrStorage.AuctionNotEnded.selector);
        LiquidationAuctionFacet(address(hub)).resolveKick(lp);
    }

    // ========== ACTIVE: SETTLEMENT ==========

    /// @notice Late ACTIVE bid (X=90%) settles: bidder pays full debt, gets X%
    ///         of offered collateral; justified kick → bond+chip to kicker.
    function test_Bid_Active_Justified_Settles() public {
        _mintDebt(user, lp, MINT_XMR);
        _fundBidder();
        _kickVault(keeper, lp);
        uint256 bond = _getKickBondNorm(lp);
        uint256 debt = _vaultDebt(lp);
        assertEq(debt, DEBT_WSXMR);

        // auctionStart = kickBlock + 5400; elapsed 77306 → X = 9000 bps
        _advanceBlocks(DECAY_START + 77306);
        LiquidationAuctionFacet(address(hub)).openAuction(lp); // snapshot offered collateral
        (bool active, uint8 phase,, uint256 offered,,,,) = _auctionState(lp);
        assertTrue(active);
        assertEq(phase, 2); // ACTIVE
        assertEq(offered, LP_COLLATERAL);

        uint256 bidderCollBefore = IERC20(USDE).balanceOf(bidder);
        uint256 bidderWsxmrBefore = wsxmr.balanceOf(bidder);

        vm.prank(bidder);
        LiquidationAuctionFacet(address(hub)).bid(lp);

        // Debt fully cleared
        assertEq(_vaultDebt(lp), 0);
        (bool activeAfter,,,,,,, bool frozenAfter) =
            _auctionState(lp);
        assertFalse(activeAfter);
        assertFalse(frozenAfter);

        // Bidder burned exactly the debt, received X% of offered
        assertEq(wsxmr.balanceOf(bidder), bidderWsxmrBefore - debt);
        uint256 bidderGot = IERC20(USDE).balanceOf(bidder) - bidderCollBefore;
        // X = 500 + floor(9500*77306/86400) = 500 + 8500 = 9000 bps
        uint256 expectedBidder = (offered * 9000) / 10000;
        assertEq(bidderGot, expectedBidder);

        // Justified (X=90% > 80%): kicker gets bond + chip(0.5% of surplus)
        uint256 surplus = offered - expectedBidder;
        uint256 expectedChip = (surplus * 50) / 10000;
        assertEq(
            _pendingReturns(keeper, USDE),
            bond + expectedChip
        );
    }

    /// @notice Mid/late ACTIVE bid (X≤80%) settles as wrongful: bond → LP vault,
    ///         kicker keeps only the chip.
    function test_Bid_Active_Wrongful_BondToLP() public {
        _mintDebt(user, lp, MINT_XMR);
        _fundBidder();
        uint256 bond = _kickVault(keeper, lp);

        // elapsed 68202 after ascent start → X = 500 + floor(9500*68202/86400)
        //                        = 500 + 7499 = 7999 ≤ 8000 → wrongful
        _advanceBlocks(DECAY_START + 68202);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);
        (,, uint256 xBps,,,,,) = _auctionState(lp);
        assertLe(xBps, SANE_BPS);
        uint256 offered = _auctionStateOffered(lp);

        uint256 collBefore = _collateralShares(lp);
        vm.prank(bidder);
        LiquidationAuctionFacet(address(hub)).bid(lp);

        assertEq(_vaultDebt(lp), 0);
        uint256 bidderGot = IERC20(USDE).balanceOf(bidder);
        uint256 expectedBidderNorm = (offered * 7999) / 10000;
        assertEq(bidderGot, expectedBidderNorm);
        // collateralShares = collBefore - bidder - chip + bond (wrongful)
        uint256 surplus = offered - expectedBidderNorm;
        uint256 expectedChip = (surplus * 50) / 10000;
        assertEq(_collateralShares(lp), collBefore - expectedBidderNorm - expectedChip + bond);
        // Kicker gets only chip = 0.5% of surplus
        assertEq(_pendingReturns(keeper, USDE), expectedChip);
    }

    // ========== NO-BID → FREEZE ==========

    /// @notice No bid by auctionEnd → resolveKick freezes the vault; bond → kicker.
    function test_NoBid_ResolveKick_Freezes() public {
        _mintDebt(user, lp, MINT_XMR);
        uint256 bond = _kickVault(keeper, lp);

        _advanceBlocks(AUCTION_END);
        LiquidationAuctionFacet(address(hub)).resolveKick(lp);

        (bool active,,,,,,, bool frozen) = _auctionState(lp);
        assertFalse(active);
        assertTrue(frozen);
        assertEq(_vaultDebt(lp), DEBT_WSXMR); // debt untouched
        // Bond returned to kicker via pendingReturns
        assertEq(_pendingReturns(keeper, USDE), bond);
    }

    /// @notice Frozen vault blocks mints/burns/withdrawals/config but allows
    ///         deposits and full repayDebt (which unfreezes at zero debt).
    function test_Frozen_BlocksOps_AllowsRepayUnfreeze() public {
        _mintDebt(user, lp, MINT_XMR);
        _kickVault(keeper, lp);
        _advanceBlocks(AUCTION_END + 1);
        LiquidationAuctionFacet(address(hub)).resolveKick(lp);

        // initiateMint blocked
        vm.prank(user2);
        vm.expectRevert(wsXmrStorage.KickActive.selector);
        MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user2, MINT_XMR, bytes32(uint256(1)), bytes32(uint256(2))
        );

        // withdrawCollateral blocked
        vm.prank(lp);
        vm.expectRevert(wsXmrStorage.VaultIsFrozen.selector);
        VaultFacet(address(hub)).withdrawCollateral(1 ether);

        // setThreshold blocked
        vm.prank(lp);
        vm.expectRevert(wsXmrStorage.VaultIsFrozen.selector);
        VaultFacet(address(hub)).setThreshold(THRESHOLD_200);

        // depositCollateral allowed, does NOT unfreeze
        deal(USDE, lp, 5 ether);
        vm.startPrank(lp);
        IERC20(USDE).approve(address(hub), 5 ether);
        VaultFacet(address(hub)).depositCollateral(5 ether);
        vm.stopPrank();
        (,,,,,,, bool stillFrozen) = _auctionState(lp);
        assertTrue(stillFrozen);

        // Full repayDebt unfreezes: give lp exactly the debt in wsXMR
        uint256 debt = _vaultDebt(lp);
        // user holds ~99% of the minted wsXMR; transfer the needed amount
        uint256 lpHas = wsxmr.balanceOf(lp);
        uint256 need = debt > lpHas ? debt - lpHas : 0;
        if (need > 0) {
            vm.prank(user);
            wsxmr.transfer(lp, need);
        }
        vm.prank(lp);
        VaultFacet(address(hub)).repayDebt(debt);
        assertEq(_vaultDebt(lp), 0);

        // Frozen flag cleared — vault usable again
        (,,,,,,, bool unfrozen) = _auctionState(lp);
        assertFalse(unfrozen);
        assertTrue(_hasActiveVault(lp));
    }

    // ========== REAUCTION ==========

    /// @notice Frozen vault can be reauctioned exactly once; second attempt reverts.
    function test_Reauction_Once_ThenExhausted() public {
        _mintDebt(user, lp, MINT_XMR);
        _kickVault(keeper, lp);
        _advanceBlocks(AUCTION_END + 1);
        LiquidationAuctionFacet(address(hub)).resolveKick(lp);

        // Cooldown must pass before reauction; keeper needs a fresh bond.
        _advanceBlocks(COOLDOWN);
        _dealApproveBond(keeper, lp);

        vm.prank(keeper);
        LiquidationAuctionFacet(address(hub)).reauction(lp);
        (bool active,,,,,,, bool frozen) = _auctionState(lp);
        assertTrue(active);
        assertFalse(frozen);

        // Drive the reauction to a no-bid end and resolve → frozen again
        _advanceBlocks(AUCTION_END + 1);
        LiquidationAuctionFacet(address(hub)).resolveKick(lp);

        // Second reauction → NoReauctionAvailable
        _advanceBlocks(COOLDOWN);
        vm.prank(keeper);
        vm.expectRevert(wsXmrStorage.NoReauctionAvailable.selector);
        LiquidationAuctionFacet(address(hub)).reauction(lp);
    }

    // ========== BACKSTOP ==========

    /// @notice Healthy LP backstops a frozen vault: absorbs debt + collateral,
    ///         old vault zeroed and unfrozen.
    function test_BackstopVault_AbsorbsFrozen() public {
        _mintDebt(user, lp, MINT_XMR);
        _kickVault(keeper, lp);
        _advanceBlocks(AUCTION_END + 1);
        LiquidationAuctionFacet(address(hub)).resolveKick(lp);

        uint256 oldDebt = _vaultDebt(lp);
        uint256 oldColl = _collateralShares(lp);
        uint256 lp2DebtBefore = _vaultDebt(lp2);
        uint256 lp2CollBefore = _collateralShares(lp2);

        vm.prank(lp2);
        LiquidationAuctionFacet(address(hub)).backstopVault(lp);

        assertEq(_vaultDebt(lp), 0);
        assertEq(_collateralShares(lp), 0);
        (,,,,,,, bool frozenAfter) = _auctionState(lp);
        assertFalse(frozenAfter);

        assertEq(_vaultDebt(lp2), lp2DebtBefore + oldDebt);
        assertEq(_collateralShares(lp2), lp2CollBefore + oldColl);
    }

    /// @notice backstopVault on a non-frozen vault reverts InvalidStatus.
    function test_BackstopVault_NotFrozen_Reverts() public {
        _mintDebt(user, lp, MINT_XMR);
        vm.prank(lp2);
        vm.expectRevert(IErrors.InvalidStatus.selector);
        LiquidationAuctionFacet(address(hub)).backstopVault(lp);
    }

    // ========== COOLDOWN ==========

    /// @notice After a kick resolves, the next kick on the same vault is
    ///         cooldown-gated (needs fresh debt to be kickable at all).
    function test_Kick_AfterResolution_Cooldown() public {
        _mintDebt(user, lp, MINT_XMR);
        _fundBidder();
        _kickVault(keeper, lp);
        _advanceBlocks(DECAY_START + 77306);
        vm.prank(bidder);
        LiquidationAuctionFacet(address(hub)).bid(lp); // settles, debt cleared

        // Mint fresh (smaller) debt so the vault is kickable again — the
        // auction paid out ~90% of collateral, so keep the mint tiny.
        _mintDebt(user, lp, (DEBT_WSXMR / 20) * 1e4);

        // Inside cooldown → KickOnCooldown
        _advanceBlocks(1);
        _kickExpectCooldown(keeper, lp);

        // Past cooldown → succeeds
        _advanceBlocks(COOLDOWN);
        _kickVault(keeper, lp);
    }

    // ========== IN-FLIGHT BURNS ==========

    /// @notice REQUESTED burn on a kicked vault is force-cancelled at auction
    ///         open — user's wsXMR re-minted, lock released to the vault.
    function test_AuctionOpen_SettlesInFlightBurn() public {
        _mintDebt(user, lp, MINT_XMR);
        uint256 userWsxmr = wsxmr.balanceOf(user);
        uint256 burnAmt = userWsxmr / 2;

        // REQUESTED burn (no LP proposal)
        bytes32 userPubKey = bytes32(uint256(0xbeef));
        vm.startPrank(user);
        wsxmr.approve(address(hub), burnAmt);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(
            burnAmt, lp, user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3))
        );
        vm.stopPrank();

        _kickVault(keeper, lp);
        // Move into OPEN_DELAY and open the auction explicitly
        _advanceBlocks(GRACE_BLOCKS);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);

        // Burn force-cancelled, wsXMR re-minted to user
        assertTrue(_burnRequest(burnId).status == wsXmrStorage.BurnStatus.CANCELLED);
        assertEq(wsxmr.balanceOf(user), userWsxmr);
    }

    /// @notice auctionState view tracks the lifecycle phases.
    function test_AuctionState_PhaseTransitions() public {
        _mintDebt(user, lp, MINT_XMR);
        _kickVault(keeper, lp);

        // GRACE
        _advanceBlocks(10);
        (bool active, uint8 phase,,,,,,) = _auctionState(lp);
        assertTrue(active);
        assertEq(phase, 0);

        // OPEN_DELAY — after explicit openAuction, phase still reports OPEN_DELAY
        _advanceBlocks(GRACE_BLOCKS);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);
        (bool a2, uint8 p2, , uint256 offered, , , , ) = _auctionState(lp);
        active = a2;
        phase = p2;
        assertTrue(active);
        assertEq(phase, 1);
        assertEq(offered, LP_COLLATERAL);

        // ACTIVE
        _advanceBlocks(OPEN_DELAY_BLOCKS);
        (bool a3, uint8 p3,,,,,,) = _auctionState(lp);
        active = a3;
        phase = p3;
        assertTrue(active);
        assertEq(phase, 2);

        // ENDED
        _advanceBlocks(DURATION_BLOCKS);
        (bool a4, uint8 p4,,,,,,) = _auctionState(lp);
        active = a4;
        phase = p4;
        assertTrue(active);
        assertEq(phase, 3);
    }

    // ========== HELPERS ==========

    function _createVaultAndDepositAmount(address who, uint256 amount, uint256 threshold) internal {
        vm.startPrank(who);
        VaultFacet(address(hub)).createVault();
        vm.stopPrank();
        deal(USDE, who, amount);
        vm.startPrank(who);
        IERC20(USDE).approve(address(hub), amount);
        VaultFacet(address(hub)).depositCollateral(amount);
        VaultFacet(address(hub)).setThreshold(threshold);
        vm.stopPrank();
    }

    function _configureVault(address who, uint16 mintFeeBps, uint16 burnRewardBps) internal {
        vm.startPrank(who);
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);
        VaultFacet(address(hub)).setVaultMarketMetrics(mintFeeBps, burnRewardBps);
        vm.stopPrank();
    }

    /// @dev Full mint flow on `vault`; returns gross wsXMR minted (debt amount).
    function _mintDebt(address _user, address vault, uint256 xmrAmount) internal returns (uint256 gross) {
        uint256 wsxmrAmount = xmrAmount / 1e4;
        bytes32 secret = bytes32(uint256(0x1234));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));

        bytes32 reqId;
        vm.prank(_user);
        reqId = MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            vault, _user, xmrAmount, commitment, bytes32(uint256(0xdeadbeef))
        );
        vm.prank(vault);
        MintFacet(address(hub)).provideLPKey(reqId, bytes32(uint256(0xdeadbeef)), bytes32(uint256(0xdeadbeef)), bytes32(uint256(0xdeadbeef)));
        vm.prank(vault);
        MintFacet(address(hub)).setMintReady(reqId);
        vm.prank(_user);
        MintFacet(address(hub)).revealSecret(reqId, secret);
        vm.prank(_user);
        MintFacet(address(hub)).finalizeMint(reqId);
        return wsxmrAmount;
    }

    /// @dev Give bidder enough wsXMR to cover the lp vault's debt by minting
    ///      on lp2's vault. 0.6 XMR → 60M wsXMR gross (fee leaves ~59.4M ≥ 50M debt).
    function _fundBidder() internal {
        _mintDebt(bidder, lp2, (DEBT_WSXMR * 12) / 10 * 1e4);
    }

    function _collateralShares(address vault) internal returns (uint256) {
        return _vault(vault).collateralShares;
    }

    /// @dev Kick-bond view for a vault (normalized units).
    function _getKickBondNorm(address vault) internal returns (uint256) {
        (bool ok, bytes memory res) = address(hub).call(
            abi.encodeWithSelector(LiquidationAuctionFacet.getKickBond.selector, vault)
        );
        require(ok, "getKickBond failed");
        return abi.decode(res, (uint256));
    }


    /// @dev Hub fallback TSTOREs on every call, so facet VIEW functions must be
    ///      invoked with a non-static low-level call and abi.decode'd manually.
    function _auctionState(address vault)
        internal
        returns (bool active, uint8 phase, uint256 xBps, uint256 offered, uint256 bond, address kicker, uint256 auctionEnd, bool frozen)
    {
        (bool ok, bytes memory res) = address(hub).call(
            abi.encodeWithSelector(LiquidationAuctionFacet.auctionState.selector, vault)
        );
        require(ok, "auctionState failed");
        return abi.decode(res, (bool, uint8, uint256, uint256, uint256, address, uint256, bool));
    }

    function _auctionStateOffered(address vault) internal returns (uint256) {
        (, , , uint256 offered, , , , ) = _auctionState(vault);
        return offered;
    }

    function _vault(address who) internal returns (wsXmrStorage.Vault memory v) {
        (bool ok, bytes memory res) = address(hub).call(
            abi.encodeWithSelector(VaultFacet.getVault.selector, who)
        );
        require(ok, "getVault failed");
        return abi.decode(res, (wsXmrStorage.Vault));
    }

    function _vaultDebt(address who) internal returns (uint256) {
        (bool ok, bytes memory res) = address(hub).call(
            abi.encodeWithSelector(VaultFacet.getVaultDebt.selector, who)
        );
        require(ok, "getVaultDebt failed");
        return abi.decode(res, (uint256));
    }

    function _pendingReturns(address who, address token) internal returns (uint256) {
        (bool ok, bytes memory res) = address(hub).call(
            abi.encodeWithSelector(VaultFacet.getPendingReturns.selector, who, token)
        );
        require(ok, "getPendingReturns failed");
        return abi.decode(res, (uint256));
    }

    function _hasActiveVault(address who) internal returns (bool) {
        (bool ok, bytes memory res) = address(hub).call(
            abi.encodeWithSelector(VaultFacet.hasActiveVault.selector, who)
        );
        require(ok, "hasActiveVault failed");
        return abi.decode(res, (bool));
    }

    function _burnRequest(bytes32 id) internal returns (wsXmrStorage.BurnRequest memory) {
        (bool ok, bytes memory res) = address(hub).call(
            abi.encodeWithSelector(IBurnFacet.getBurnRequest.selector, id)
        );
        require(ok, "getBurnRequest failed");
        return abi.decode(res, (wsXmrStorage.BurnRequest));
    }

    /// @dev Deal + approve the current kick bond for `kicker` on `vault`.
    function _dealApproveBond(address kicker, address vault) internal {
        uint256 bond = _getKickBondNorm(vault);
        uint256 bondRaw = bond / hub.collateralScale();
        deal(USDE, kicker, IERC20(USDE).balanceOf(kicker) + bondRaw);
        vm.startPrank(kicker);
        IERC20(USDE).approve(address(hub), bondRaw);
        vm.stopPrank();
    }

    function _kickExpectCooldown(address kicker, address vault) internal {
        _dealApproveBond(kicker, vault);
        vm.startPrank(kicker);
        vm.expectRevert(wsXmrStorage.KickOnCooldown.selector);
        LiquidationAuctionFacet(address(hub)).kick(vault);
        vm.stopPrank();
    }
}
