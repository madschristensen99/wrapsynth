// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IBurnFacet} from "../contracts/interfaces/facets/IBurnFacet.sol";
import {BaseTestBase} from "./BaseTestBase.sol";
import {MockEndogenousPool} from "../contracts/mocks/MockEndogenousPool.sol";
import {VaultFacet} from "../contracts/facets/VaultFacet.sol";
import {MintFacet} from "../contracts/facets/MintFacet.sol";
import {LiquidationAuctionFacet} from "../contracts/facets/LiquidationAuctionFacet.sol";
import {CoLPFacet} from "../contracts/facets/CoLPFacet.sol";
import {OracleLPFacet} from "../contracts/facets/OracleLPFacet.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {Ed25519} from "../contracts/Ed25519.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniswapV3Pool} from "../contracts/interfaces/external/IUniswapV3Pool.sol";
import {stdStorage, StdStorage} from "forge-std/StdStorage.sol";

/// @notice Tests the security-gated endogenous market-risk engine on Base with real 8-decimal cbBTC collateral.
/// @dev The mock pool exposes independent multi-window TWAP/liquidity samples so
///      manipulation asymmetry can be tested without aging a real pool.
contract BaseEndogenousRiskTest is BaseTestBase {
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
        // cbBTC and wsXMR both use 8 raw decimals. One whole cbBTC per one
        // whole wsXMR is therefore a raw-token ratio of exactly 1 (tick 0);
        // collateralScale=1e10 normalizes that quote to 1e18 internally.
        return 0;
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
        // Oracle-confidence unit tests need a large directional-security measurement.
        // The integration of real direct-LP accounting is tested separately; here we
        // seed the aggregate directly so pool-window manipulation tests can focus on
        // confidence behavior rather than bootstrap capital availability.
        stdstore.target(address(hub)).sig("directOracleLiquidityTotal()").checked_write(uint256(1e16));
        _seedOracleSecurityCheckpoints();
    }

    function _openUserOracleCoLP(uint256 wsxmrAmount, uint256 deadline) internal returns (uint256) {
        (, int24 referenceTick,,,,,) = IUniswapV3Pool(pool).slot0();
        uint256 collateralAmount = CoLPFacet(address(hub)).getCoLPQuoteCollateralAmount(wsxmrAmount, referenceTick);
        vm.prank(user);
        bytes32 reqId = CoLPFacet(address(hub)).requestOracleCoLP(lp, wsxmrAmount, deadline);
        vm.prank(lp);
        return CoLPFacet(address(hub)).fulfillCoLP(reqId, collateralAmount, referenceTick);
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

    function test_OracleRecoveryCheckpointGatesActivation() public {
        int24 tick = _oneToOneTick();
        _setAllSamples(tick, 1000);
        hub.setEndogenousRiskConfig(address(riskPool), 1000);
        stdstore.target(address(hub)).sig("directOracleLiquidityTotal()").checked_write(uint256(1e16));

        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertFalse(risk.active, "current security alone must not activate before a continuity checkpoint");

        uint256 start = block.timestamp;
        hub.pokeOracleSecurity();
        assertGt(hub.oracleSecuritySince(), 0, "poke must start security continuity");
        assertFalse(hub.getEndogenousRisk().active, "fresh checkpoint must not activate immediately");

        vm.warp(start + hub.ACTIVATION_RECOVERY_SECONDS() + 1);
        risk = hub.getEndogenousRisk();
        assertTrue(risk.active, "aged continuity checkpoint must activate market pricing");
        assertTrue(risk.liquidationActive, "the simplified ACTIVE state includes objective liquidation");
        assertTrue(risk.confidence == wsXmrStorage.OracleConfidence.ACTIVE);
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

        // 1 normalized unit of collateral is ample under the legacy dust floor
        // but below the market-priced key-bond requirement for a 1 wsXMR mint.
        _lpVaultWithCollateral(lp, 100_000_000);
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
        _lpVaultWithCollateral(lp2, 400_000_000);
        _completeOneWsxmrMint(lp2, user);
        assertEq(wsxmr.balanceOf(user), 1e8, "well-collateralized mint should complete");
    }

    function test_ShortWindowManipulationCannotTriggerLiquidation() public {
        // Create debt while the engine is inactive/static so the vault can carry
        // 130 collateral against 1 wsXMR. At the base market price (~120 required)
        // it is healthy; at a ~65% higher manipulated price it is not.
        _lpVaultWithCollateral(lp, 220_000_000);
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

    function test_ObjectiveKickIsCancelledWhenMarketDefenseRecoversBeforeAuction() public {
        _lpVaultWithCollateral(lp, 220_000_000);
        _completeOneWsxmrMint(lp, user);

        int24 baseTick = _oneToOneTick();
        int24 highTick = _highTick(baseTick);
        _activate(highTick, 1000, 1000);
        assertTrue(hub.isVaultLiquidatable(lp), "sustained high price should justify the initial kick");

        address kicker = makeAddr("defenseKicker");
        uint256 bond = _kickVault(kicker, lp);
        uint256 collateralBefore = VaultFacet(address(hub)).getVault(lp).collateralShares;

        // The public defense window works: the market recovers before the auction
        // transition, so the manipulated/objective justification no longer exists.
        _setAllSamples(baseTick, 1000);
        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() + 1);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);

        (bool active,,,,,,,) = LiquidationAuctionFacet(address(hub)).auctionState(lp);
        assertFalse(active, "successful market defense must cancel the objective kick");
        assertEq(
            VaultFacet(address(hub)).getVault(lp).collateralShares,
            collateralBefore + bond,
            "repelled kicker bond must compensate vault equity"
        );
    }

    function test_VaultCannotCancelObjectiveKickByWithdrawingCanonicalSecurity() public {
        _lpVaultWithCollateral(lp, 220_000_000);
        _completeOneWsxmrMint(lp, user);

        int24 baseTick = _oneToOneTick();
        int24 highTick = _highTick(baseTick);
        _activate(highTick, 1000, 1000);
        assertTrue(hub.isVaultLiquidatable(lp), "sustained high price should justify the initial kick");

        address kicker = makeAddr("securityWithdrawalKicker");
        _kickVault(kicker, lp);

        // Canonical-security withdrawal turns the oracle back to BOOTSTRAP, but it
        // must not erase the objective kick. Otherwise a vault could escape a valid
        // liquidation simply by removing its own liquidity. Current price evidence is
        // unchanged, so the auction transition must proceed.
        stdstore.target(address(hub)).sig("directOracleLiquidityTotal()").checked_write(uint256(0));
        assertFalse(hub.getEndogenousRisk().active, "test setup requires security to fall below activation");
        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() + 1);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);

        (bool active, , , uint256 offeredCollateral, , , , ) = LiquidationAuctionFacet(address(hub)).auctionState(lp);
        assertTrue(active, "loss of oracle activation must not cancel an objectively triggered kick");
        assertGt(offeredCollateral, 0, "auction must still open against the unrecovered vault");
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

    function test_NormalCoLPBootstrapsCanonicalOracleAndOracleCoLPUnbonds() public {
        _lpVaultWithCollateral(lp, 400_000_000);
        _completeOneWsxmrMint(lp, user);
        _initializePool();

        uint256 coLpWsxmr = 1e5;
        vm.prank(user);
        wsxmr.approve(address(hub), 1e8);
        uint256 instantTokenId = _openUserCoLP(coLpWsxmr, 0, block.timestamp + 1 hours);

        uint256 trackedLiquidity = hub.protocolCoLPLiquidity();
        assertGt(trackedLiquidity, 0, "co-LP position must still be tracked for transparency");
        assertEq(hub.coLPOracleLiquidityTotal(), 0, "normal co-LP no longer uses the legacy oracle-eligibility ledger");

        // Simplified canonical security: normal protocol co-LP is full-range and does
        // bootstrap the oracle. Direct-liquidity seeding and debt-scaled requirements
        // are removed here so this isolates the canonical co-LP accounting rule.
        int24 tick = _oneToOneTick();
        // Use a high raw-L activation floor so the oracle-eligible position is small
        // relative to the per-vault concentration cap; raw pool depth is independently
        // mocked here and is not the security measurement being tested.
        _activate(tick, 1e12, 1e12);
        stdstore.target(address(hub)).sig("directOracleLiquidityTotal()").checked_write(uint256(0));
        stdstore.target(address(hub)).sig("globalTotalDebt()").checked_write(uint256(0));
        stdstore.target(address(hub)).sig("globalPendingMintWsxmr()").checked_write(uint256(0));
        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertEq(risk.canonicalLiquidity, trackedLiquidity, "normal co-LP must be canonical oracle liquidity");
        assertGt(risk.oracleSecuritySystem, 0, "canonical co-LP must produce positive manipulation-cost security");
        assertTrue(risk.active, "normal full-range co-LP must bootstrap the simplified oracle");

        uint256 oracleTokenId = _openUserOracleCoLP(coLpWsxmr, block.timestamp + 1 hours);
        assertGt(hub.coLPOracleLiquidityTotal(), 0, "legacy oracle-co-LP bookkeeping remains available for unbonding positions");
        assertEq(
            hub.coLPOracleLiquidityByVault(lp),
            hub.coLPOracleLiquidityTotal(),
            "oracle co-LP liquidity must be attributable to the backing vault"
        );

        vm.prank(user);
        vm.expectRevert();
        CoLPFacet(address(hub)).unwindCoLP(oracleTokenId, type(uint256).max);

        vm.prank(user);
        CoLPFacet(address(hub)).startCoLPOracleUnbonding(oracleTokenId);
        assertEq(hub.coLPOracleLiquidityTotal(), 0, "legacy unbonding ledger must be removed when exit starts");
        assertGt(hub.protocolCoLPLiquidity(), 0, "canonical liquidity remains while the position is still in the pool");

        vm.warp(block.timestamp + hub.ORACLE_LP_UNBONDING_SECONDS());
        vm.prank(user);
        CoLPFacet(address(hub)).unwindCoLP(oracleTokenId, type(uint256).max);

        // Ordinary instant-exit co-LP remains capital-efficient and immediately exitable.
        vm.prank(user);
        CoLPFacet(address(hub)).unwindCoLP(instantTokenId, type(uint256).max);
        assertEq(hub.protocolCoLPLiquidity(), 0, "draining must remove tracked co-LP liquidity");
    }

    function test_DirectOracleLPRequiresUnbondingAndUpdatesAggregate() public {
        _lpVaultWithCollateral(lp, 400_000_000);
        _completeOneWsxmrMint(lp, user);
        _initializePool();

        uint256 wsxmrLeg = 1e5;
        uint256 collateralLeg = 42_000_000; // initialized test-pool ratio: ~420 collateral per wsXMR
        deal(USDE, user, collateralLeg);
        vm.startPrank(user);
        wsxmr.approve(address(hub), wsxmrLeg);
        IERC20(USDE).approve(address(hub), collateralLeg);
        uint256 tokenId = OracleLPFacet(address(hub)).depositOracleLP(collateralLeg, wsxmrLeg, block.timestamp + 1 hours);
        vm.stopPrank();

        wsXmrStorage.OracleLPPosition memory position = OracleLPFacet(address(hub)).getOracleLPPosition(tokenId);
        assertEq(position.owner, user);
        assertGt(position.liquidity, 0);
        assertEq(hub.directOracleLiquidityTotal(), uint256(position.liquidity));

        vm.prank(user);
        vm.expectRevert();
        OracleLPFacet(address(hub)).withdrawOracleLP(tokenId, block.timestamp + 1 hours);

        vm.prank(user);
        OracleLPFacet(address(hub)).startOracleLPUnbonding(tokenId);
        assertEq(hub.directOracleLiquidityTotal(), 0, "credit must be removed as soon as exit begins");

        vm.prank(user);
        vm.expectRevert();
        OracleLPFacet(address(hub)).withdrawOracleLP(tokenId, block.timestamp + 1 hours);

        vm.warp(block.timestamp + hub.ORACLE_LP_UNBONDING_SECONDS());
        vm.prank(user);
        OracleLPFacet(address(hub)).withdrawOracleLP(tokenId, type(uint256).max);
        assertGt(hub.pendingReturns(user, USDE), 0, "collateral proceeds must be claimable after unbonding");
    }

    function test_EndogenousLiquidationCannotOverridePostRevealMint() public {
        // First mint creates debt. The second mint reaches SECRET_REVEALED while the
        // engine is inactive, then the market moves against the vault and liquidation begins.
        _lpVaultWithCollateral(lp, 400_000_000);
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
        _lpVaultWithCollateral(lp, 220_000_000);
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
    function test_PartialBidsClearEndogenousAuctionProportionally() public {
        _lpVaultWithCollateral(lp, 220_000_000);
        _completeOneWsxmrMint(lp, user);

        uint256 debt = hub.getVaultDebt(lp);
        uint256 slicePayment = (debt * 2) / 5;
        address bidder1 = makeAddr("bidder1");
        address bidder2 = makeAddr("bidder2");
        address bidder3 = makeAddr("bidder3");
        vm.prank(user);
        wsxmr.transfer(bidder1, slicePayment);
        vm.prank(user);
        wsxmr.transfer(bidder2, slicePayment);
        vm.prank(user);
        wsxmr.transfer(bidder3, debt - slicePayment - slicePayment);

        int24 highTick = _highTick(_oneToOneTick());
        _activate(highTick, 1000, 1000);
        assertTrue(hub.isVaultLiquidatable(lp), "sustained high price should make vault liquidatable");
        _kickVault(makeAddr("kicker"), lp);

        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() + hub.AUCTION_OPEN_DELAY_BLOCKS() + 1);
        vm.prank(bidder1);
        LiquidationAuctionFacet(address(hub)).bid(lp, slicePayment);

        assertEq(hub.getVaultDebt(lp), debt - slicePayment, "first partial bid must clear only its debt slice");
        (bool activeAfterPartial,,,,,,,) = LiquidationAuctionFacet(address(hub)).auctionState(lp);
        assertTrue(activeAfterPartial, "auction must remain open after a partial fill");
        uint256 firstCollateral = IERC20(USDE).balanceOf(bidder1);
        assertGt(firstCollateral, 0, "first partial bidder must receive its collateral slice");

        vm.prank(bidder2);
        LiquidationAuctionFacet(address(hub)).bid(lp, slicePayment);
        assertEq(hub.getVaultDebt(lp), debt - slicePayment - slicePayment, "second partial bid must clear its debt slice");
        (activeAfterPartial,,,,,,,) = LiquidationAuctionFacet(address(hub)).auctionState(lp);
        assertTrue(activeAfterPartial, "auction must remain open after the second partial fill");
        uint256 secondCollateral = IERC20(USDE).balanceOf(bidder2);

        vm.prank(bidder3);
        LiquidationAuctionFacet(address(hub)).bid(lp);

        assertEq(hub.getVaultDebt(lp), 0, "final bid must clear the remaining debt");
        (bool activeAfterFinal,,,,,,,) = LiquidationAuctionFacet(address(hub)).auctionState(lp);
        assertFalse(activeAfterFinal, "auction must close when debt reaches zero");
        uint256 finalCollateral = IERC20(USDE).balanceOf(bidder3);
        assertGt(finalCollateral, 0, "final bidder must receive collateral");
        assertApproxEqAbs(
            secondCollateral,
            firstCollateral,
            2,
            "equal same-time partial slices must preserve collateral-per-debt ratio"
        );
        assertApproxEqAbs(
            finalCollateral * 2,
            firstCollateral,
            3,
            "final half-size slice must preserve collateral-per-debt ratio"
        );
    }

}
