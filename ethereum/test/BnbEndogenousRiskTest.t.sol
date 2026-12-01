// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IBurnFacet} from "../contracts/interfaces/facets/IBurnFacet.sol";
import {BnbTestBase} from "./BnbTestBase.sol";
import {MockEndogenousPool} from "../contracts/mocks/MockEndogenousPool.sol";
import {VaultFacet} from "../contracts/facets/VaultFacet.sol";
import {MintFacet} from "../contracts/facets/MintFacet.sol";
import {LiquidationAuctionFacet} from "../contracts/facets/LiquidationAuctionFacet.sol";
import {CoLPFacet} from "../contracts/facets/CoLPFacet.sol";
import {OracleLPFacet} from "../contracts/facets/OracleLPFacet.sol";
import {CoLPPositionFacet} from "../contracts/facets/CoLPPositionFacet.sol";
import {LiquidationBackstopFacet} from "../contracts/facets/LiquidationBackstopFacet.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {Ed25519} from "../contracts/Ed25519.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {stdStorage, StdStorage} from "forge-std/StdStorage.sol";

/// @notice Tests the security-gated endogenous market-risk engine on BNB Chain with real QQQB collateral.
/// @dev The mock pool exposes independent multi-window TWAP/liquidity samples so
///      manipulation asymmetry can be tested without aging a real pool.
contract BnbEndogenousRiskTest is BnbTestBase {
    using stdStorage for StdStorage;
    MockEndogenousPool internal riskPool;

    uint32 internal SHORT;
    uint32 internal MEDIUM;
    uint32 internal LONG;

    function setUp() public override {
        super.setUp();
        riskPool = new MockEndogenousPool();
        SHORT = uint32(hub.TWAP_SHORT_WINDOW());
        MEDIUM = uint32(hub.TWAP_MEDIUM_WINDOW());
        LONG = uint32(hub.TWAP_LONG_WINDOW());
    }

    function _oneToOneTick() internal view returns (int24) {
        // Raw-unit price must include the 18-vs-8 decimal correction: one whole
        // collateral token per wsXMR corresponds to a raw ratio of 1e10.
        // ln(1e10)/ln(1.0001) ≈ 230258.
        return address(wsxmr) < USDE ? int24(230258) : int24(-230258);
    }

    function _highTick(int24 baseTick) internal view returns (int24) {
        // Positive ticks increase the collateral/wsXMR quote only when wsXMR
        // is token0. When token order is reversed the slope is inverted.
        int24 delta = address(wsxmr) < USDE ? int24(10000) : int24(-10000);
        return baseTick + delta;
    }

    function _setAllSamples(int24 tick, uint128 liquidity) internal {
        riskPool.setSample(SHORT, tick, liquidity);
        riskPool.setSample(MEDIUM, tick, liquidity);
        riskPool.setSample(LONG, tick, liquidity);
    }

    function _seedOracleSecurityCheckpoints() internal {
        // Endogenous-confidence unit tests isolate current-window/security behavior.
        // Recovery/maturity continuity is tested separately; seed aged checkpoints here
        // so these tests do not need to warp hours or invalidate atomic-flow deadlines.
        // The simplified oracle has one continuity checkpoint. Seed it older than
        // both the recovery and pool-maturity requirements so unit tests can isolate
        // current security/price behavior without multi-hour warps.
        stdstore.target(address(hub)).sig("oracleSecuritySince()")
            .checked_write(block.timestamp - hub.ACTIVATION_MATURITY_SECONDS() - 1);
    }

    function _activate(int24 tick, uint128 liquidity, uint256 minLiquidity) internal {
        _setAllSamples(tick, liquidity);
        hub.setEndogenousRiskConfig(address(riskPool), minLiquidity);
        // Seed oracle-eligible direct liquidity so these pool-manipulation tests
        // exercise confidence behavior independently from bootstrap capital availability.
        stdstore.target(address(hub)).sig("directOracleLiquidityTotal()").checked_write(uint256(1e16));
        _seedOracleSecurityCheckpoints();
    }

    function _getUserMintRequests(address u) internal returns (bytes32[] memory) {
        (bool success, bytes memory result) =
            address(hub).call(abi.encodeWithSignature("getUserMintRequests(address)", u));
        require(success, "hub view call failed");
        return abi.decode(result, (bytes32[]));
    }

    function _completeOneWsxmrMint(address lpAddr, address userAddr) internal {
        vm.prank(lpAddr);
        VaultFacet(address(hub)).setMinterWhitelist(userAddr, true);

        bytes32 secret = bytes32(uint256(0xabcdef));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));

        vm.prank(userAddr);
        MintFacet(address(hub)).initiateMint(lpAddr, userAddr, 1e12, commitment, bytes32(uint256(0xbeef)));
        bytes32 requestId = _getUserMintRequests(userAddr)[0];

        bytes32 lpKey = bytes32(uint256(0x1234));
        vm.prank(lpAddr);
        MintFacet(address(hub)).provideLPKey(requestId, lpKey, lpKey, lpKey);
        vm.prank(lpAddr);
        MintFacet(address(hub)).setMintReady(requestId);
        vm.prank(userAddr);
        MintFacet(address(hub)).revealSecret(requestId, secret);
        MintFacet(address(hub)).finalizeMint(requestId);
    }

    function test_RiskEngineActivatesOnlyAboveLiquidityFloor() public {
        int24 tick = _oneToOneTick();
        _activate(tick, 999, 1000);
        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertFalse(risk.active, "must stay inactive below harmonic-liquidity floor");

        _activate(tick, 1000, 1000);
        risk = hub.getEndogenousRisk();
        assertTrue(risk.active, "must activate at floor");
        assertEq(risk.harmonicLiquidity, 1000);
        assertGt(risk.mintThreshold, 1.4e18, "mint threshold should be near 1.5 collateral/wsXMR");
        assertLt(risk.mintThreshold, 1.6e18, "mint threshold should be near 1.5 collateral/wsXMR");
        assertGt(risk.liquidationThreshold, 1.12e18, "liquidation threshold should be near 1.2 collateral/wsXMR");
        assertLt(risk.liquidationThreshold, 1.28e18, "liquidation threshold should be near 1.2 collateral/wsXMR");
    }

    function test_WithdrawnCurrentLiquidityCannotActivateFromStaleHistory() public {
        int24 tick = _oneToOneTick();
        _activate(tick, 1000, 1000);
        assertTrue(hub.getEndogenousRisk().active, "sustained samples should activate at the floor");

        // The pool oracle can retain historical depth inside a TWAP window after
        // liquidity is withdrawn. Current active liquidity must cap those samples
        // so a withdrawal immediately fails closed instead of activating on stale depth.
        riskPool.setCurrentLiquidity(999);
        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertFalse(risk.active, "withdrawn current liquidity must not activate from stale history");
    }

    function test_MarketPricedMintAdmissionReplacesDustFloor() public {
        int24 tick = _oneToOneTick();
        _activate(tick, 1000, 1000);

        // 1 unit of collateral is ample under the legacy dust floor but below
        // the market-priced key-bond requirement for a 1 wsXMR mint.
        _lpVaultWithCollateral(lp, 1 ether);
        vm.prank(lp);
        VaultFacet(address(hub)).setMinterWhitelist(user, true);

        bytes32 secret = bytes32(uint256(0xabcdef));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));

        vm.prank(user);
        vm.expectRevert();
        MintFacet(address(hub)).initiateMint(lp, user, 1e12, commitment, bytes32(uint256(0xbeef)));

        // A sufficiently collateralized vault can still mint under the same price.
        address lp2 = makeAddr("lp2");
        _lpVaultWithCollateral(lp2, 4 ether);
        _completeOneWsxmrMint(lp2, user);
        assertEq(wsxmr.balanceOf(user), 1e8, "well-collateralized mint should complete");
    }

    function test_ShortWindowManipulationCannotTriggerLiquidation() public {
        // Create debt while the engine is inactive/static so the vault can carry
        // 130 collateral against 1 wsXMR. At the base market price (~120 required)
        // it is healthy; at a ~65% higher manipulated price it is not.
        _lpVaultWithCollateral(lp, 2.2 ether);
        _completeOneWsxmrMint(lp, user);

        int24 baseTick = _oneToOneTick();
        int24 highTick = _highTick(baseTick);

        riskPool.setSample(SHORT, highTick, 1000);
        riskPool.setSample(MEDIUM, baseTick, 1000);
        riskPool.setSample(LONG, baseTick, 1000);
        hub.setEndogenousRiskConfig(address(riskPool), 1000);
        stdstore.target(address(hub)).sig("directOracleLiquidityTotal()").checked_write(uint256(1e16));
        _seedOracleSecurityCheckpoints();

        assertFalse(hub.isVaultLiquidatable(lp), "short-window pump must not liquidate");
        hub.pokeOracleSecurity(); // keeper checkpoint records the degraded interruption

        (bool ok,) = address(hub).call(abi.encodeWithSelector(LiquidationAuctionFacet.kick.selector, lp));
        assertFalse(ok, "kick must revert when only the short window is manipulated");

        // Once the price is sustained across every window, the same vault is
        // objectively below market-priced liquidation coverage and may be kicked.
        _setAllSamples(highTick, 1000);
        assertFalse(hub.isVaultLiquidatable(lp), "recovery checkpoints must reset after the manipulated interruption");
        _seedOracleSecurityCheckpoints();
        assertTrue(hub.isVaultLiquidatable(lp), "sustained price move should liquidate after recovery evidence");
        _kickVault(makeAddr("kicker"), lp);
    }

    function test_SustainedHighPriceRaisesMintRequirementEvenIfLongWindowLow() public {
        int24 baseTick = _oneToOneTick();
        int24 highTick = _highTick(baseTick);

        riskPool.setSample(SHORT, highTick, 1000);
        riskPool.setSample(MEDIUM, baseTick, 1000);
        riskPool.setSample(LONG, baseTick, 1000);
        hub.setEndogenousRiskConfig(address(riskPool), 1000);

        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        uint256 baseMintThreshold = 1.8e18; // sanity band only
        assertGt(risk.mintThreshold, baseMintThreshold, "mint side must use the conservative highest window");
    }

    function test_NormalCoLPLiquidityBootstrapsOracle() public {
        _lpVaultWithCollateral(lp, 4 ether);
        _completeOneWsxmrMint(lp, user);
        _initializePool();

        uint256 coLpWsxmr = 1e5;
        uint256 collateralLeg = 0.39 ether;
        vm.prank(user);
        wsxmr.approve(address(hub), coLpWsxmr);
        uint256 tokenId = _openUserCoLP(coLpWsxmr, collateralLeg, block.timestamp + 1 hours);

        uint256 trackedLiquidity = hub.protocolCoLPLiquidity();
        assertGt(trackedLiquidity, 0, "co-LP position must still be tracked for transparency");

        // Simplified canonical security: normal protocol co-LP is full-range and
        // bootstraps the oracle as part of the single canonical liquidity class.
        // Debt-scaled requirements are zeroed here to isolate the accounting rule.
        int24 tick = _oneToOneTick();
        uint128 coLpLiquidity = uint128(trackedLiquidity);
        _activate(tick, coLpLiquidity, coLpLiquidity);
        stdstore.target(address(hub)).sig("directOracleLiquidityTotal()").checked_write(uint256(0));
        stdstore.target(address(hub)).sig("globalTotalDebt()").checked_write(uint256(0));
        stdstore.target(address(hub)).sig("globalPendingMintWsxmr()").checked_write(uint256(0));
        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertEq(risk.canonicalLiquidity, trackedLiquidity, "normal co-LP must be canonical oracle liquidity");
        assertGt(risk.oracleSecuritySystem, 0, "canonical co-LP must produce positive manipulation-cost security");
        assertTrue(risk.active, "normal full-range co-LP must bootstrap the simplified oracle");
        assertEq(risk.harmonicLiquidity, trackedLiquidity, "raw reported liquidity must not subtract co-LP");

        vm.prank(user);
        CoLPFacet(address(hub)).unwindCoLP(tokenId, block.timestamp + 1 hours);
        assertEq(hub.protocolCoLPLiquidity(), 0, "draining must remove tracked co-LP liquidity");
    }

    function test_EndogenousLiquidationCannotOverridePostRevealMint() public {
        // First mint creates debt. The second mint reaches SECRET_REVEALED while the
        // engine is inactive, then the market moves against the vault and liquidation begins.
        _lpVaultWithCollateral(lp, 4 ether);
        _completeOneWsxmrMint(lp, user);

        bytes32 secret = bytes32(uint256(0xfeed));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));

        vm.prank(user);
        MintFacet(address(hub)).initiateMint(lp, user, 1e12, commitment, bytes32(uint256(0xbeef)));
        bytes32 requestId = _getUserMintRequests(user)[1];
        bytes32 lpKey = bytes32(uint256(0x1234));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(requestId, lpKey, lpKey, lpKey);
        vm.prank(lp);
        MintFacet(address(hub)).setMintReady(requestId);
        vm.prank(user);
        MintFacet(address(hub)).revealSecret(requestId, secret);

        int24 baseTick = _oneToOneTick();
        int24 highTick = _highTick(baseTick);
        _activate(highTick, 1000, 1000);
        assertTrue(hub.isVaultLiquidatable(lp), "sustained high price should make vault liquidatable");
        _kickVault(makeAddr("kicker"), lp);
        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() + 1);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);

        uint256 beforeBalance = wsxmr.balanceOf(user);
        MintFacet(address(hub)).finalizeMint(requestId);
        assertGt(wsxmr.balanceOf(user), beforeBalance, "post-reveal mint must complete under endogenous liquidation");
    }

    function test_ExecutedAtomicBurnRefundSurvivesEndogenousLiquidation() public {
        _lpVaultWithCollateral(lp, 2.2 ether);
        _completeOneWsxmrMint(lp, user);

        uint256 burnAmount = 5e7;
        bytes32 userSecret = bytes32(uint256(0xdeadbeef));
        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 upx, uint256 upy) = Ed25519.scalarMultBase(uint256(userSecret));
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upx, upy));

        vm.startPrank(user);
        wsxmr.approve(address(hub), burnAmount);
        bytes32 burnId = IBurnFacet(address(hub))
            .requestBurn(burnAmount, lp, user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));
        vm.stopPrank();

        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnHash = keccak256(abi.encodePacked(bpx, bpy));
        vm.prank(lp);
        IBurnFacet(address(hub)).proposeHash(burnId, burnHash, bytes32(Ed25519.compressPoint(bpx, bpy)), bytes32(uint256(0x2222)));
        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);

        // Let most of the burn finalization window elapse before the market-triggered
        // kick. By the time auction open is possible, the user has had a real window
        // in which the atomic refund was valid.
        vm.warp(block.timestamp + 4300);
        int24 baseTick = _oneToOneTick();
        int24 highTick = _highTick(baseTick);
        _activate(highTick, 1000, 1000);
        _kickVault(makeAddr("kicker"), lp);

        vm.warp(block.timestamp + 3500);
        uint256 balanceBeforeRefund = wsxmr.balanceOf(user);
        vm.prank(user);
        IBurnFacet(address(hub)).refundCommittedBurn(burnId, userSecret);
        assertEq(wsxmr.balanceOf(user), balanceBeforeRefund + burnAmount, "atomic refund must restore escrowed wsXMR");

        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() - 3500 + 1);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);
        assertEq(
            wsxmr.balanceOf(user), balanceBeforeRefund + burnAmount, "auction must not claw back the executed refund"
        );
    }
    function test_PartialBidsFillProportionallyAndFinalizeAuction() public {
        _lpVaultWithCollateral(lp, 2.2 ether);
        _completeOneWsxmrMint(lp, user);
        assertEq(hub.globalPendingMintWsxmr(), 0, "finalized mint must release pending-debt reservation");

        int24 highTick = _highTick(_oneToOneTick());
        _activate(highTick, 1000, 1000);
        assertTrue(hub.isVaultLiquidatable(lp), "sustained high price should make vault liquidatable");
        _kickVault(makeAddr("kicker"), lp);

        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() + hub.AUCTION_OPEN_DELAY_BLOCKS() + 1);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);

        uint256 collateralBefore = IERC20(USDE).balanceOf(user);
        vm.prank(user);
        LiquidationAuctionFacet(address(hub)).bid(lp, 4e7);
        assertEq(hub.getVaultDebt(lp), 6e7, "partial bid must clear exactly the paid debt fraction");
        assertGt(IERC20(USDE).balanceOf(user), collateralBefore, "partial bidder must receive collateral");

        uint256 collateralAfterPartial = IERC20(USDE).balanceOf(user);
        vm.prank(user);
        LiquidationAuctionFacet(address(hub)).bid(lp);
        assertEq(hub.getVaultDebt(lp), 0, "final bid must clear remaining debt");
        assertGt(IERC20(USDE).balanceOf(user), collateralAfterPartial, "final bidder must receive collateral");
        (bool kickActive,,,,,,,) = LiquidationBackstopFacet(address(hub)).auctionState(lp);
        assertFalse(kickActive, "kick must resolve after final fill");
    }

    function test_FallbackAuctionRejectsPartialBid() public {
        _lpVaultWithCollateral(lp, 4 ether);
        _completeOneWsxmrMint(lp, user);
        _kickVault(makeAddr("kicker"), lp);

        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() + hub.AUCTION_OPEN_DELAY_BLOCKS() + 1);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);

        vm.prank(user);
        vm.expectRevert();
        LiquidationAuctionFacet(address(hub)).bid(lp, 4e7);
    }

    function test_DirectOracleLPUnbondingLifecycle() public {
        _lpVaultWithCollateral(lp, 4 ether);
        _completeOneWsxmrMint(lp, user);
        _initializePool();

        deal(USDE, user, 100 ether);
        vm.startPrank(user);
        IERC20(USDE).approve(address(hub), 100 ether);
        wsxmr.approve(address(hub), 1e8);
        uint256 tokenId = OracleLPFacet(address(hub)).depositOracleLP(100 ether, 1e8, block.timestamp + 1 hours);
        vm.stopPrank();

        uint256 liquidity = hub.directOracleLiquidityTotal();
        assertGt(liquidity, 0, "direct oracle LP must receive oracle-liquidity credit");

        vm.expectRevert();
        OracleLPFacet(address(hub)).withdrawOracleLP(tokenId, block.timestamp + 1 hours);

        vm.prank(user);
        OracleLPFacet(address(hub)).startOracleLPUnbonding(tokenId);
        assertEq(hub.directOracleLiquidityTotal(), 0, "unbonding start must remove oracle credit immediately");

        vm.expectRevert();
        vm.prank(user);
        OracleLPFacet(address(hub)).withdrawOracleLP(tokenId, block.timestamp + 1 hours);

        vm.warp(block.timestamp + hub.ORACLE_LP_UNBONDING_SECONDS() + 1);
        vm.prank(user);
        OracleLPFacet(address(hub)).withdrawOracleLP(tokenId, type(uint256).max);
        assertEq(OracleLPFacet(address(hub)).getOracleLPPosition(tokenId).owner, address(0), "position metadata must clear after withdrawal");
    }

    function test_OracleCoLPRequiresUnbondingAndLosesCreditImmediately() public {
        _lpVaultWithCollateral(lp, 4 ether);
        _completeOneWsxmrMint(lp, user);
        _initializePool();

        vm.prank(user);
        wsxmr.transfer(lp, 1e7);
        vm.prank(lp);
        wsxmr.approve(address(hub), 1e7);
        vm.prank(lp);
        uint256 tokenId = CoLPFacet(address(hub)).userOpenOracleCoLP(lp, 1e7, 0.1 ether, block.timestamp + 1 hours);

        assertGt(hub.coLPOracleLiquidityTotal(), 0, "oracle-eligible co-LP must be tracked");
        assertEq(hub.coLPOracleLiquidityByVault(lp), hub.coLPOracleLiquidityTotal(), "vault accounting mismatch");
        assertFalse(hub.getEndogenousRisk().active, "circular co-LP alone must not activate oracle security");

        vm.expectRevert();
        vm.prank(lp);
        CoLPFacet(address(hub)).unwindCoLP(tokenId, block.timestamp + 1 hours);

        vm.prank(lp);
        CoLPFacet(address(hub)).startCoLPOracleUnbonding(tokenId);
        assertEq(hub.coLPOracleLiquidityTotal(), 0, "unbonding start must remove oracle credit immediately");

        vm.warp(block.timestamp + hub.ORACLE_LP_UNBONDING_SECONDS() + 1);
        vm.prank(lp);
        CoLPFacet(address(hub)).unwindCoLP(tokenId, type(uint256).max);
        assertEq(CoLPPositionFacet(address(hub)).getPositionMetadata(tokenId).vaultOwner, address(0), "co-LP metadata must clear after unwind");
    }

    function test_BootstrapDebtCapsCountReservedPendingMints() public {
        hub.setBootstrapDebtCaps(1e8, 1e8);
        _lpVaultWithCollateral(lp, 4 ether);
        vm.prank(lp);
        VaultFacet(address(hub)).setMinterWhitelist(user, true);

        bytes32 secret = bytes32(uint256(0xabcdef));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));

        vm.prank(user);
        MintFacet(address(hub)).initiateMint(lp, user, 1e12, commitment, bytes32(uint256(0xbeef)));
        bytes32 requestId = _getUserMintRequests(user)[0];
        bytes32 lpKey = bytes32(uint256(0x1234));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(requestId, lpKey, lpKey, lpKey);
        assertEq(hub.globalPendingMintWsxmr(), 1e8, "LP engagement must reserve global pending mint debt");

        vm.prank(user);
        vm.expectRevert();
        MintFacet(address(hub)).initiateMint(lp, user, 1e10, bytes32(uint256(1)), bytes32(uint256(2)));

        vm.warp(block.timestamp + 2 days);
        MintFacet(address(hub)).cancelMint(requestId, bytes32(0));
        assertEq(hub.globalPendingMintWsxmr(), 0, "terminal cancellation must release reserved pending debt");

        vm.prank(user);
        MintFacet(address(hub)).initiateMint(lp, user, 1e12, bytes32(uint256(3)), bytes32(uint256(4)));
    }

    function test_MintAdmissionScalesWithMeasuredOracleSecurity() public {
        int24 tick = _oneToOneTick();
        _activate(tick, 1000, 1000);
        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertTrue(risk.active, "test requires active oracle confidence");
        assertGt(risk.oracleSecuritySystem, 0, "test requires positive measured security");

        (,, uint256 longPrice) = hub.getOraclePrices();
        (,,, uint256 activationSecurityMultiple,,) = hub.getOracleSecurityModel();
        uint256 boundaryWsxmr = (risk.oracleSecuritySystem * 1e8 * 10000)
            / (longPrice * activationSecurityMultiple) + 1;
        uint256 xmrAmount = boundaryWsxmr * 1e4;

        _lpVaultWithCollateral(lp, 1 ether);
        vm.prank(lp);
        VaultFacet(address(hub)).setMinterWhitelist(user, true);

        vm.prank(user);
        vm.expectRevert(wsXmrStorage.OracleSecurityInsufficient.selector);
        MintFacet(address(hub)).initiateMint(lp, user, xmrAmount, bytes32(uint256(1)), bytes32(uint256(2)));
    }

    function test_CoLPBackingIsBelowIdleFaceValueAfterDeployment() public {
        _lpVaultWithCollateral(lp, 4 ether);
        _completeOneWsxmrMint(lp, user);
        _initializePool();

        uint256 healthBefore = hub.getVaultHealth(lp);
        vm.prank(user);
        wsxmr.approve(address(hub), 5e5);
        _openUserCoLP(5e5, 0, block.timestamp + 1 hours);
        uint256 healthAfter = hub.getVaultHealth(lp);

        assertLt(healthAfter, healthBefore, "deployed co-LP collateral must not count at idle face value");
    }

}
