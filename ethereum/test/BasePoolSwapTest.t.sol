// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import {console} from "forge-std/Test.sol";
import {BaseMockTestBase} from "./BaseTestBase.sol";
import {VaultFacet} from "../contracts/facets/VaultFacet.sol";
import {CoLPFacet} from "../contracts/facets/CoLPFacet.sol";
import {MintFacet} from "../contracts/facets/MintFacet.sol";
import {BurnFacet} from "../contracts/facets/BurnFacet.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniswapV3Pool} from "../contracts/interfaces/external/IUniswapV3Pool.sol";
import {INonfungiblePositionManager} from "../contracts/interfaces/external/INonfungiblePositionManager.sol";
import {Ed25519} from "../contracts/Ed25519.sol";
import {IErrors} from "../contracts/interfaces/IErrors.sol";

/**
 * @title PoolSwapTestBase
 * @notice Validates that the HyperSwap V3 pool is initialized at the correct price
 *         and that swaps in both directions execute successfully.
 * @dev This catches the inverted-price bug where _priceToSqrtPriceX96
 *      computed USDe/wsXMR instead of wsXMR/USDe.
 */
interface IUniswapV3SwapCallbackBase {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

contract PoolSwapTestBase is BaseMockTestBase, IUniswapV3SwapCallbackBase {
    address public swapper;
    address public poolAddr;

    uint256 constant XMR_PRICE = 420 * 1e18; // ~$420 XMR
    uint256 constant TEST_XMR_PRICE_8DEC = 420_00000000; // $420

    // The known-buggy tick from the inverted-price deploy.
    // If the pool is initialized at this tick, the price formula is wrong.
    int24 constant BUGGY_TICK = 170_605;

    uint24 constant POOL_FEE = 3000; // UniV3 0.3% tier — matches the Base wsXMR/collateral pool

    function setUp() public override {
        super.setUp();
        swapper = makeAddr("swapper");
        vm.deal(swapper, 1000 ether);

        poolAddr = pool;
        console.log("Pool address:", poolAddr);

        // Initialize the HyperSwap pool at a deploy-time display price
        vm.prank(address(hub));
        router.initializePool(XMR_PRICE);

        // Fund swapper with USDe and wsXMR
        deal(USDE, swapper, 10_000 * 1e18); // 10,000 USDe
        deal(address(wsxmr), swapper, 100 * 1e8); // 100 wsXMR

        vm.prank(swapper);
        IERC20(USDE).approve(HYPERSWAP_ROUTER, type(uint256).max);
        vm.prank(swapper);
        wsxmr.approve(HYPERSWAP_ROUTER, type(uint256).max);
    }

    function test_PoolInitializedAtReasonableTick() public {
        console.log("Pool address in test:", poolAddr);
        (uint160 sqrtPriceX96, int24 tick,,,,,) = IUniswapV3Pool(poolAddr).slot0();
        uint128 liquidity = IUniswapV3Pool(poolAddr).liquidity();

        console.log("Pool tick:", tick);
        console.log("Pool liquidity:", liquidity);
        console.log("sqrtPriceX96:", sqrtPriceX96);

        // Pool must be initialized (sqrtPriceX96 != 0)
        assertGt(sqrtPriceX96, 0, "Pool not initialized");

        // Anti-regression: the buggy inverted-price formula always produces tick ~170,605
        assertTrue(tick != BUGGY_TICK, "Pool has the known-buggy tick (170605) from inverted price formula");

        // Validate price is reasonable for the $420 pool-init convention
        // USDe has 18 decimals, wsXMR has 8 decimals
        // When USDe is token0: price = wsXMR/USDe = 1e8 / (xmrPrice * 1e18 / 1e18) = 1/(xmrPrice*1e10)
        //   tick = log_1.0001(1/(xmrPrice*1e10)) ≈ -290676 for $420 XMR
        // When wsXMR is token0: price = USDe/wsXMR = (xmrPrice * 1e18 / 1e18) / 1e8 = xmrPrice*1e10
        //   tick = log_1.0001(xmrPrice*1e10) ≈ +290676 for $420 XMR
        bool usdeIsToken0 = USDE < address(wsxmr);

        if (usdeIsToken0) {
            // USDe is token0, wsXMR is token1
            // Pool price = token1/token0 = wsXMR/USDe
            // For the $420 convention, tick should be approximately -290676
            assertGt(tick, -293000, "Tick too low for $420 XMR (USDe is token0)");
            assertLt(tick, -288000, "Tick too high for $420 XMR (USDe is token0)");
        } else {
            // wsXMR is token0, USDe is token1
            // Pool price = token1/token0 = USDe/wsXMR (in raw units)
            // 1 wsXMR (1e8) = 420 USDe (420e18), so price = 420e18/1e8 = 420*1e10
            // tick = log_1.0001(420*1e10) ≈ 290676
            // For the $420 convention, tick should be near 290676
            assertGt(tick, 288000, "Tick too low for $420 XMR (wsXMR is token0)");
            assertLt(tick, 293000, "Tick too high for $420 XMR (wsXMR is token0)");
        }

        console.log("Price validation passed - tick is in expected range for $420 XMR");
    }

    function test_AddLiquidityAndSwapBothDirections() public {
        console.log("Pool address in test:", poolAddr);
        (uint160 sqrtPriceX96, int24 tick,,,,,) = IUniswapV3Pool(poolAddr).slot0();

        (address token0, address token1) = USDE < address(wsxmr) ? (USDE, address(wsxmr)) : (address(wsxmr), USDE);

        // Add a wide in-range liquidity position as swapper
        int24 tickSpacing = 60; // UniV3 fee-3000 uses tick spacing of 60
        int24 tickLower = ((tick - 300) / tickSpacing) * tickSpacing;
        int24 tickUpper = ((tick + 300) / tickSpacing) * tickSpacing;

        uint256 daiAmount = 50_000 * 1e18; // 50,000 USDe
        uint256 wsxmrAmount = 100 * 1e8; // 100 wsXMR

        deal(USDE, swapper, daiAmount);
        deal(address(wsxmr), swapper, wsxmrAmount);

        vm.startPrank(swapper);
        IERC20(USDE).approve(HYPERSWAP_NFPM, daiAmount);
        wsxmr.approve(HYPERSWAP_NFPM, wsxmrAmount);

        INonfungiblePositionManager.MintParams memory params = INonfungiblePositionManager.MintParams({
            token0: token0,
            token1: token1,
            fee: POOL_FEE,
            tickLower: tickLower,
            tickUpper: tickUpper,
            amount0Desired: token0 == USDE ? daiAmount : wsxmrAmount,
            amount1Desired: token0 == USDE ? wsxmrAmount : daiAmount,
            amount0Min: 0,
            amount1Min: 0,
            recipient: swapper,
            deadline: block.timestamp + 1 hours
        });

        (uint256 tokenId, uint128 liquidity,,) = INonfungiblePositionManager(HYPERSWAP_NFPM).mint(params);
        vm.stopPrank();

        assertGt(liquidity, 0, "No liquidity minted");
        console.log("Minted liquidity:", liquidity);

        uint256 daiBefore = IERC20(USDE).balanceOf(swapper);
        uint256 wsxmrBefore = wsxmr.balanceOf(swapper);

        // ---- Swap 1: wsXMR -> USDe (direct via test contract callback) ----
        bool wsxmrIsToken0 = address(wsxmr) < USDE;
        int256 amountSpecified1 = 0.1 * 1e8; // exact input of 0.1 wsXMR

        uint160 minSqrt = 4295128739 + 1;
        uint160 maxSqrt = 1461446703485210103287273052203988822378723970342 - 1;

        // Ensure test contract has tokens and approvals to pool
        deal(address(wsxmr), address(this), 1 * 1e8);
        deal(USDE, address(this), 1000 * 1e18);
        wsxmr.approve(poolAddr, type(uint256).max);
        IERC20(USDE).approve(poolAddr, type(uint256).max);

        (int256 amount0_1, int256 amount1_1) = IUniswapV3Pool(poolAddr)
            .swap(
                address(this),
                wsxmrIsToken0, // zeroForOne = true means token0 -> token1
                amountSpecified1,
                wsxmrIsToken0 ? minSqrt : maxSqrt,
                ""
            );

        uint256 sdaiReceived1 = wsxmrIsToken0 ? uint256(-amount1_1) : uint256(-amount0_1);
        assertGt(sdaiReceived1, 0, "Swap 1 received zero USDe");
        console.log("Swap 1: 0.1 wsXMR ->", sdaiReceived1 / 1e18, "USDe");

        // ---- Swap 2: USDe -> wsXMR (direct via test contract callback) ----
        int256 amountSpecified2 = 20 * 1e18; // exact input of 20 USDe

        (int256 amount0_2, int256 amount1_2) = IUniswapV3Pool(poolAddr)
            .swap(
                address(this),
                !wsxmrIsToken0, // zeroForOne = false means token1 -> token0
                amountSpecified2,
                wsxmrIsToken0 ? maxSqrt : minSqrt,
                ""
            );

        uint256 wsxmrReceived = wsxmrIsToken0 ? uint256(-amount0_2) : uint256(-amount1_2);
        assertGt(wsxmrReceived, 0, "Swap 2 received zero wsXMR");
        console.log("Swap 2: 20 sDAI ->", wsxmrReceived / 1e8, "wsXMR");

        // Sanity check: both swaps received non-trivial amounts
        assertGt(sdaiReceived1, 0, "Swap 1 received zero sDAI");
        assertGt(wsxmrReceived, 0, "Swap 2 received zero wsXMR");
    }

    // ========== TEST 3: Co-LP creation + trading (end-to-end) ==========

    function test_CoLPCreationAndTrading() public {
        // 1. Setup LP vault with collateral
        vm.startPrank(lp);
        VaultFacet(address(hub)).createVault();
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);

        deal(USDE, lp, 1000 ether);
        IERC20(USDE).approve(address(hub), 1000 ether);
        VaultFacet(address(hub)).depositCollateral(100 ether);
        vm.stopPrank();

        // 2. Mint wsXMR to user
        vm.startPrank(user);
        bytes32 testSecret = bytes32(uint256(0xabcdef));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(testSecret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));
        MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user, 20000000000, commitment, bytes32(uint256(0xdeadbeef))
        );
        vm.stopPrank();

        // Get the actual mint request ID from hub
        bytes32 mintRequestId = _getUserMintRequests(user)[0];

        // LP provides key and sets ready
        bytes32 lpPublicKey = bytes32(uint256(0xdeadbeef));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(mintRequestId, lpPublicKey, lpPublicKey, bytes32(uint256(0xdeadbeef)));

        vm.prank(lp);
        MintFacet(address(hub)).setMintReady(mintRequestId);

        vm.prank(user);
        MintFacet(address(hub)).revealSecret(mintRequestId, testSecret);
        MintFacet(address(hub)).finalizeMint(mintRequestId);

        // 3. User opens Co-LP position
        uint256 wsxmrBalance = wsxmr.balanceOf(user);
        uint256 wsxmrToDeposit = wsxmrBalance / 2;
        vm.prank(user);
        wsxmr.approve(address(hub), type(uint256).max);
        uint256 tokenId = _openUserCoLP(wsxmrToDeposit, 1e18, block.timestamp + 1 hours);
        assertTrue(tokenId > 0, "Co-LP should return valid tokenId");

        console.log("Co-LP created, tokenId:", tokenId);
        console.log("Pool liquidity after Co-LP:", IUniswapV3Pool(poolAddr).liquidity());

        // CRITICAL: Verify position is in-range (catches inverted price formula bug)
        (,,,,, int24 tickLower, int24 tickUpper, uint128 liquidity,,,,) =
            INonfungiblePositionManager(HYPERSWAP_NFPM).positions(tokenId);
        (, int24 currentTick,,,,,) = IUniswapV3Pool(poolAddr).slot0();

        assertTrue(tickLower < currentTick, "Position tickLower must be below current tick");
        assertTrue(currentTick < tickUpper, "Position tickUpper must be above current tick");
        assertGt(liquidity, 0, "Position must have liquidity");
        console.log("Position tickLower:", uint256(int256(tickLower)));
        console.log("Position tickUpper:", uint256(int256(tickUpper)));
        console.log("Current tick:", uint256(int256(currentTick)));

        // 4. Trade against the Co-LP position on both sides
        uint160 minSqrt = 4295128739 + 1;
        uint160 maxSqrt = 1461446703485210103287273052203988822378723970342 - 1;
        bool wsxmrIsToken0 = address(wsxmr) < USDE;

        // Ensure test contract has tokens for swaps
        deal(address(wsxmr), address(this), 1 * 1e8);
        deal(USDE, address(this), 1000 * 1e18);
        wsxmr.approve(poolAddr, type(uint256).max);
        IERC20(USDE).approve(poolAddr, type(uint256).max);

        // Swap 1: wsXMR -> USDe
        (int256 amount0_1, int256 amount1_1) = IUniswapV3Pool(poolAddr)
            .swap(address(this), wsxmrIsToken0, 0.1 * 1e8, wsxmrIsToken0 ? minSqrt : maxSqrt, "");
        uint256 sdaiReceived = wsxmrIsToken0 ? uint256(-amount1_1) : uint256(-amount0_1);
        console.log("Swap 1: 0.1 wsXMR ->", sdaiReceived / 1e18, "USDe");
        assertGt(sdaiReceived, 0, "Swap 1 received zero USDe");

        // Swap 2: USDe -> wsXMR
        (int256 amount0_2, int256 amount1_2) = IUniswapV3Pool(poolAddr)
            .swap(address(this), !wsxmrIsToken0, 20 * 1e18, wsxmrIsToken0 ? maxSqrt : minSqrt, "");
        uint256 wsxmrReceived = wsxmrIsToken0 ? uint256(-amount0_2) : uint256(-amount1_2);
        console.log("Swap 2: 20 USDe ->", wsxmrReceived / 1e8, "wsXMR");
        assertGt(wsxmrReceived, 0, "Swap 2 received zero wsXMR");

        // Sanity check: both swaps received non-trivial amounts
        assertGt(sdaiReceived, 0, "Swap 1 received zero USDe");
        assertGt(wsxmrReceived, 0, "Swap 2 received zero wsXMR");
    }

    // ========== TEST 4: Collect fees after swaps ==========

    function test_CollectFeesAfterSwaps() public {
        // 1. Setup LP vault with collateral
        vm.startPrank(lp);
        VaultFacet(address(hub)).createVault();
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);

        deal(USDE, lp, 1000 ether);
        IERC20(USDE).approve(address(hub), 1000 ether);
        VaultFacet(address(hub)).depositCollateral(500 ether); // covers 1 wsXMR (~$300) co-LP + buffer
        vm.stopPrank();

        // 2. Give user wsXMR directly (skip expensive mint cycle)
        deal(address(wsxmr), user, 2 * 1e8);

        // 3. Open Co-LP (smaller amount for higher tick range)
        uint256 wsxmrToDeposit = 1 * 1e8;
        vm.prank(user);
        wsxmr.approve(address(hub), type(uint256).max);
        uint256 tokenId = _openUserCoLP(wsxmrToDeposit, 1e18, block.timestamp + 1 hours);
        assertTrue(tokenId > 0, "Co-LP should return valid tokenId");

        // 4. Trade against the position to generate fees
        uint160 minSqrt = 4295128739 + 1;
        uint160 maxSqrt = 1461446703485210103287273052203988822378723970342 - 1;
        bool wsxmrIsToken0 = address(wsxmr) < USDE;

        deal(address(wsxmr), address(this), 1 * 1e8);
        deal(USDE, address(this), 1000 * 1e18);
        wsxmr.approve(poolAddr, type(uint256).max);
        IERC20(USDE).approve(poolAddr, type(uint256).max);

        IUniswapV3Pool(poolAddr).swap(address(this), wsxmrIsToken0, 0.2 * 1e8, wsxmrIsToken0 ? minSqrt : maxSqrt, "");
        IUniswapV3Pool(poolAddr).swap(address(this), !wsxmrIsToken0, 40 * 1e18, wsxmrIsToken0 ? maxSqrt : minSqrt, "");

        // 5. Collect fees (use .call() not staticcall for hub view functions due to EIP-1153 TSTORE)
        uint256 daiPendingBefore = _getPendingReturns(lp, address(stata));
        uint256 wsxmrPendingBefore = _getPendingReturns(user, address(wsxmr));

        vm.prank(user);
        CoLPFacet(address(hub)).collectCoLPFees(tokenId);

        uint256 daiPendingAfter = _getPendingReturns(lp, address(stata));
        uint256 wsxmrPendingAfter = _getPendingReturns(user, address(wsxmr));

        console.log("USDe fees collected:", (daiPendingAfter - daiPendingBefore) / 1e18);
        console.log("wsXMR fees collected:", (wsxmrPendingAfter - wsxmrPendingBefore) / 1e8);

        assertGt(daiPendingAfter, daiPendingBefore, "LP should have earned USDe fees");
        assertGt(wsxmrPendingAfter, wsxmrPendingBefore, "User should have earned wsXMR fees");
    }


    // ========== TEST: asset-leg principal unwind + 50/50 fees ==========

    function test_CoLPUnwindAssetLegPrincipalAndSharedFees() public {
        // 1. Setup LP vault with collateral
        vm.startPrank(lp);
        VaultFacet(address(hub)).createVault();
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);

        deal(USDE, lp, 1000 ether);
        IERC20(USDE).approve(address(hub), 1000 ether);
        VaultFacet(address(hub)).depositCollateral(500 ether);
        vm.stopPrank();

        // 2. Give user wsXMR directly and open a co-LP
        deal(address(wsxmr), user, 2 * 1e8);
        uint256 wsxmrToDeposit = 1 * 1e8;
        vm.prank(user);
        wsxmr.approve(address(hub), type(uint256).max);
        uint256 tokenId = _openUserCoLP(wsxmrToDeposit, 1e18, block.timestamp + 1 hours);
        assertTrue(tokenId > 0, "Co-LP should return valid tokenId");

        // 3. Trade in both directions so the position accrues both wsXMR and collateral fees
        uint160 minSqrt = 4295128739 + 1;
        uint160 maxSqrt = 1461446703485210103287273052203988822378723970342 - 1;
        bool wsxmrIsToken0 = address(wsxmr) < USDE;

        deal(address(wsxmr), address(this), 1 * 1e8);
        deal(USDE, address(this), 1000 * 1e18);
        wsxmr.approve(poolAddr, type(uint256).max);
        IERC20(USDE).approve(poolAddr, type(uint256).max);

        IUniswapV3Pool(poolAddr).swap(address(this), wsxmrIsToken0, 0.2 * 1e8, wsxmrIsToken0 ? minSqrt : maxSqrt, "");
        IUniswapV3Pool(poolAddr).swap(address(this), !wsxmrIsToken0, 40 * 1e18, wsxmrIsToken0 ? maxSqrt : minSqrt, "");

        // 4. Snapshot the principal composition and all accounting before unwind.
        //    Unwind must collect fees separately, split both fee tokens 50/50,
        //    then return principal along asset legs.
        (uint256 expectedCollateralPrincipal, uint256 expectedWsxmrPrincipal) = router.getPositionAmountsAtSpot(tokenId);
        assertGt(expectedCollateralPrincipal, 0, "test requires collateral principal");
        assertGt(expectedWsxmrPrincipal, 0, "test requires wsXMR principal");

        uint256 userCollBefore = _getPendingReturns(user, USDE);
        uint256 userWsxmrBefore = _getPendingReturns(user, address(wsxmr));
        uint256 lpCollBefore = _getPendingReturns(lp, USDE);
        uint256 lpWsxmrBefore = _getPendingReturns(lp, address(wsxmr));
        uint256 vaultSharesBefore = VaultFacet(address(hub)).getVault(lp).collateralShares;

        // The legacy direct hub views cannot be selector-upgraded in place on live
        // deployments; V2 views must remain available through fallback routing.
        (bool healthV2Ok,) = address(hub).call(abi.encodeWithSignature("getVaultHealthV2(address)", lp));
        (bool liquidatableV2Ok,) = address(hub).call(abi.encodeWithSignature("isVaultLiquidatableV2(address)", lp));
        assertTrue(healthV2Ok, "asset-leg health view must be registered");
        assertTrue(liquidatableV2Ok, "asset-leg liquidation view must be registered");

        vm.prank(user);
        CoLPFacet(address(hub)).unwindCoLP(tokenId, block.timestamp + 1 hours);

        uint256 userCollDelta = _getPendingReturns(user, USDE) - userCollBefore;
        uint256 userWsxmrDelta = _getPendingReturns(user, address(wsxmr)) - userWsxmrBefore;
        uint256 lpCollDelta = _getPendingReturns(lp, USDE) - lpCollBefore;
        uint256 lpWsxmrDelta = _getPendingReturns(lp, address(wsxmr)) - lpWsxmrBefore;
        uint256 vaultSharesDelta = VaultFacet(address(hub)).getVault(lp).collateralShares - vaultSharesBefore;

        // Collateral principal returns to vault collateralShares, not to the user.
        assertApproxEqAbs(
            vaultSharesDelta,
            expectedCollateralPrincipal,
            3,
            "vault should receive the collateral principal leg"
        );

        // User receives wsXMR principal plus their half of wsXMR fees; LP receives
        // only their half of wsXMR fees. Subtracting the fee halves isolates principal.
        assertGt(lpWsxmrDelta, 0, "LP should receive half of wsXMR fees");
        assertGt(userWsxmrDelta, expectedWsxmrPrincipal, "user should receive wsXMR principal plus fees");
        assertApproxEqAbs(
            userWsxmrDelta - lpWsxmrDelta,
            expectedWsxmrPrincipal,
            4,
            "user wsXMR advantage over LP should isolate the principal leg"
        );

        // Collateral fees are still shared 50/50 even though collateral principal
        // belongs to the vault. User/LP shares differ by at most one wei rounding.
        assertGt(userCollDelta, 0, "user should receive half of collateral fees");
        assertGt(lpCollDelta, 0, "LP should receive half of collateral fees");
        assertApproxEqAbs(userCollDelta, lpCollDelta, 1, "collateral fees must split 50/50");
        assertLt(userCollDelta, expectedCollateralPrincipal / 20, "user collateral delta must be fees, not principal");
    }

    // ========== TEST 5: Regression - Co-LP large liquidity does not overflow router math ==========
    function test_CoLPLargeLiquidityNoOverflow() public {
        // 1. Setup LP vault with significant collateral
        vm.startPrank(lp);
        VaultFacet(address(hub)).createVault();
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);

        deal(USDE, lp, 3000 ether);
        IERC20(USDE).approve(address(hub), 3000 ether);
        VaultFacet(address(hub)).depositCollateral(2500 ether); // covers 5 wsXMR (~$2100) value-matched leg + buffer
        vm.stopPrank();

        // 2. Give user wsXMR directly (skip mint cycle)
        deal(address(wsxmr), user, 10 * 1e8); // 10 wsXMR

        // 3. Open Co-LP with large amount to create substantial liquidity
        uint256 wsxmrToDeposit = 5 * 1e8; // 5 wsXMR
        vm.prank(user);
        wsxmr.approve(address(hub), type(uint256).max);
        uint256 tokenId = _openUserCoLP(wsxmrToDeposit, 1e18, block.timestamp + 1 hours);
        assertTrue(tokenId > 0, "Co-LP should return valid tokenId");

        console.log("Co-LP tokenId:", tokenId);
        console.log("Pool liquidity after Co-LP:", IUniswapV3Pool(poolAddr).liquidity());

        // 4. Regression: router.getPositionAmountsAtPrice must NOT overflow with large liquidity
        // The on-chain bug was: uint256(liq) * (1 << 96) * diff0 overflowed uint256
        // when liquidity was ~3.4e23. This test creates a position and verifies
        // the router can compute its value without reverting.
        (uint256 daiAmt, uint256 wsxmrAmt) = router.getPositionAmountsAtSpot(tokenId);
        console.log("Position sDAI value:", daiAmt);
        console.log("Position wsXMR value:", wsxmrAmt);
        // Values should be non-zero for an in-range position
        assertGt(daiAmt + wsxmrAmt, 0, "Position amounts should be non-zero");

        // 5. Regression: withdrawCollateral must work after Co-LP creation
        // The contract calls _getVaultPositionTotalsAtOracle which delegates to
        // the router's _getAmountsAtSqrtPrice. Prior to the fix this overflowed.
        uint256 withdrawShares = 1e15; // very small withdrawal
        vm.prank(lp);
        VaultFacet(address(hub)).withdrawCollateral(withdrawShares);
        console.log("Small collateral withdrawal succeeded after Co-LP");
    }

    // ========== TEST 6: On-chain co-LP request/fulfill/cancel invariants ==========

    function test_CoLPRequest_OnChainFulfillmentAndCancel() public {
        vm.startPrank(lp);
        VaultFacet(address(hub)).createVault();
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);
        deal(USDE, lp, 1000 ether);
        IERC20(USDE).approve(address(hub), 1000 ether);
        VaultFacet(address(hub)).depositCollateral(500 ether);
        vm.stopPrank();

        deal(address(wsxmr), user, 3 * 1e8);
        vm.prank(user);
        wsxmr.approve(address(hub), type(uint256).max);

        uint256 wsxmrAmount = 1 * 1e8;
        uint256 deadline = block.timestamp + 1 hours;
        (, int24 referenceTick,,,,,) = IUniswapV3Pool(poolAddr).slot0();
        uint256 collateralAmount = CoLPFacet(address(hub)).getCoLPQuoteCollateralAmount(wsxmrAmount, referenceTick);

        vm.prank(user);
        bytes32 reqId = CoLPFacet(address(hub)).requestCoLP(lp, wsxmrAmount, deadline);
        assertEq(wsxmr.balanceOf(user), 2 * 1e8, "requestCoLP must escrow user wsXMR");

        // Only the target LP vault may fulfill.
        vm.prank(user);
        vm.expectRevert(IErrors.Unauthorized.selector);
        CoLPFacet(address(hub)).fulfillCoLP(reqId, collateralAmount, referenceTick);

        // Even the LP cannot fulfill with mismatched legs.
        vm.prank(lp);
        vm.expectRevert(bytes4(keccak256("InvalidQuoteAmount()")));
        CoLPFacet(address(hub)).fulfillCoLP(reqId, collateralAmount * 2, referenceTick);

        // Execution spot must remain within ±100 ticks of referenceTick.
        vm.prank(lp);
        vm.expectRevert(bytes4(keccak256("SpotPriceDeviation()")));
        CoLPFacet(address(hub)).fulfillCoLP(reqId, collateralAmount, referenceTick + 201);

        // Valid LP fulfillment opens the position once and cannot be replayed.
        vm.prank(lp);
        uint256 tokenId = CoLPFacet(address(hub)).fulfillCoLP(reqId, collateralAmount, referenceTick);
        assertTrue(tokenId > 0, "valid LP fulfillment should open a position");
        assertEq(CoLPFacet(address(hub)).getCoLPRequest(reqId).tokenId, tokenId, "request must store tokenId");

        vm.prank(lp);
        vm.expectRevert(IErrors.InvalidStatus.selector);
        CoLPFacet(address(hub)).fulfillCoLP(reqId, collateralAmount, referenceTick);

        // User can cancel an unfulfilled request and reclaim escrowed wsXMR immediately.
        vm.prank(user);
        bytes32 reqId2 = CoLPFacet(address(hub)).requestCoLP(lp, wsxmrAmount, deadline);
        assertEq(wsxmr.balanceOf(user), 1 * 1e8, "second requestCoLP escrows wsXMR");
        vm.prank(user);
        CoLPFacet(address(hub)).cancelCoLPRequest(reqId2);
        assertEq(wsxmr.balanceOf(user), 2 * 1e8, "cancelCoLPRequest refunds escrowed wsXMR");
    }

    // ========== H-1 regression: co-LP collateral cannot back under-par burn insurance ==========
    function test_BurnLockRequiresSlashableParCollateral_AfterCoLP() public {
        vm.startPrank(lp);
        VaultFacet(address(hub)).createVault();
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);
        VaultFacet(address(hub)).setVaultMarketMetrics(0, 0);
        VaultFacet(address(hub)).setThreshold(630e18);
        deal(USDE, lp, 1200 ether);
        IERC20(USDE).approve(address(hub), 1200 ether);
        VaultFacet(address(hub)).depositCollateral(1200 ether);
        vm.stopPrank();

        // Create 1 wsXMR of real vault debt with valid compressed Ed25519 key fixtures.
        bytes32 mintSecret = bytes32(uint256(0x123456));
        (uint256 upx, uint256 upy) = Ed25519.scalarMultBase(uint256(mintSecret));
        bytes32 mintCommitment = keccak256(abi.encodePacked(upx, upy));
        bytes32 mintUserPub = bytes32(Ed25519.compressPoint(upx, upy));
        vm.prank(user);
        bytes32 mintReq = MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user, 1_000_000_000_000, mintCommitment, mintUserPub
        );

        bytes32 lpSecret = bytes32(uint256(0xcafe01));
        (uint256 lpx, uint256 lpy) = Ed25519.scalarMultBase(uint256(lpSecret));
        bytes32 lpPub = bytes32(Ed25519.compressPoint(lpx, lpy));
        bytes32 lpCommitment = keccak256(abi.encodePacked(lpx, lpy));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(mintReq, lpPub, lpPub, lpCommitment);
        vm.prank(lp);
        MintFacet(address(hub)).setMintReady(mintReq);
        vm.prank(user);
        MintFacet(address(hub)).revealSecret(mintReq, mintSecret);
        MintFacet(address(hub)).finalizeMint(mintReq);
        assertEq(wsxmr.balanceOf(user), 1e8, "zero-fee mint should issue 1 wsXMR");

        // A separate co-LP user deploys a large collateral leg while the original
        // minter retains the full 1 wsXMR debt claim. At the test pool price the
        // 1.4 wsXMR user leg pairs with ~588 collateral units, so only ~612 of
        // the vault's 1200 units remain hub-idle after deployment.
        address colpUser = makeAddr("colpUser");
        uint256 colpWsxmr = 14e7; // 1.4 wsXMR
        deal(address(wsxmr), colpUser, colpWsxmr);
        vm.prank(colpUser);
        wsxmr.approve(address(hub), type(uint256).max);
        uint256 deadline = block.timestamp + 1 hours;
        (, int24 referenceTick,,,,,) = IUniswapV3Pool(poolAddr).slot0();
        uint256 colpCollateral = CoLPFacet(address(hub)).getCoLPQuoteCollateralAmount(colpWsxmr, referenceTick);
        vm.prank(colpUser);
        bytes32 colpReq = CoLPFacet(address(hub)).requestCoLP(lp, colpWsxmr, deadline);
        vm.prank(lp);
        uint256 tokenId = CoLPFacet(address(hub)).fulfillCoLP(colpReq, colpCollateral, referenceTick);
        assertTrue(tokenId > 0, "co-LP should open");

        wsXmrStorage.Vault memory vault = VaultFacet(address(hub)).getVault(lp);
        uint256 idleCollateral = vault.collateralShares - vault.lockedCollateral;
        assertGt(vault.deployedCollateral, 0, "test requires deployed co-LP collateral");

        // The co-LP/withdrawal path must preserve both coverage and the 20% idle
        // redemption floor. With 1 wsXMR debt at threshold 630, required backing is
        // 630 units and the absolute idle floor is 126 normalized collateral units.
        uint256 minIdle = (1e8 * 630e18 / 1e8) * 2000 / 10000;
        assertGt(idleCollateral, minIdle, "test setup should start above the idle floor");
        vm.prank(lp);
        vm.expectRevert(IErrors.InsufficientCollateral.selector);
        VaultFacet(address(hub)).withdrawCollateral(idleCollateral - minIdle + 1);

        // Withdraw only to a level still covered with conservative co-LP credit but
        // below par redemption value. This isolates the burn-lock rule: hub-idle
        // collateral is under par even though the vault is not insolvent.
        uint256 targetIdle = 300e18;
        assertGt(idleCollateral, targetIdle, "test setup should start above target idle collateral");
        vm.prank(lp);
        VaultFacet(address(hub)).withdrawCollateral(idleCollateral - targetIdle);

        vault = VaultFacet(address(hub)).getVault(lp);
        idleCollateral = vault.collateralShares - vault.lockedCollateral;
        assertEq(idleCollateral, targetIdle, "withdrawal should stop at the target idle collateral");

        // Burning the full debt is NOT allowed while hub-idle collateral cannot
        // cover at least par. Deployed co-LP collateral backs solvency but is not
        // atomically slashable; permitting a partial-par reservation would let the
        // LP erase its debt while compensating the user only partially.
        uint256 burnAmount = wsxmr.balanceOf(user);
        assertEq(burnAmount, 1e8, "minter should still hold the full debt claim");
        vm.expectRevert(IErrors.InsufficientCollateral.selector);
        BurnFacet(address(hub)).calculateBurnCollateral(lp, burnAmount);

        bytes32 burnSecret = bytes32(uint256(0xbeef01));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnCommitment = keccak256(abi.encodePacked(bpx, bpy));
        bytes32 burnPub = bytes32(Ed25519.compressPoint(bpx, bpy));
        vm.prank(user);
        vm.expectRevert(IErrors.InsufficientCollateral.selector);
        BurnFacet(address(hub)).requestBurn(burnAmount, lp, user, burnCommitment, burnPub, burnPub);

        // Once the LP adds enough hub-idle collateral to cover par, the same
        // burn opens and the stored reservation is fully slashable.
        vm.startPrank(lp);
        deal(USDE, lp, 600 ether);
        IERC20(USDE).approve(address(hub), 600 ether);
        VaultFacet(address(hub)).depositCollateral(600 ether);
        vm.stopPrank();

        vault = VaultFacet(address(hub)).getVault(lp);
        idleCollateral = vault.collateralShares - vault.lockedCollateral;
        (uint256 baseLock, uint256 rewardLock) = BurnFacet(address(hub)).calculateBurnCollateral(lp, burnAmount);
        uint256 par = (burnAmount * vault.thresholdSharesPerWsxmr) / 1e8;
        assertGe(baseLock, par, "burn insurance must cover par redemption");
        assertLe(baseLock + rewardLock, idleCollateral, "burn lock must fit slashable idle collateral");

        vm.prank(user);
        bytes32 burnId = BurnFacet(address(hub)).requestBurn(burnAmount, lp, user, burnCommitment, burnPub, burnPub);
        wsXmrStorage.BurnRequest memory burnReq = BurnFacet(address(hub)).getBurnRequest(burnId);
        assertEq(uint256(burnReq.status), uint256(wsXmrStorage.BurnStatus.REQUESTED), "burn request should open");
        assertGe(burnReq.lockedCollateral, par, "stored burn reservation must cover par");
        assertLe(
            burnReq.lockedCollateral + burnReq.rewardCollateral,
            idleCollateral,
            "stored burn reservation must be covered by hub-idle collateral"
        );
    }

    // ========== Simplified canonical co-LP: no per-vault concentration cap ==========
    function test_CanonicalCoLP_NoPerVaultConcentrationCap() public {
        vm.startPrank(lp);
        VaultFacet(address(hub)).createVault();
        deal(USDE, lp, 500 ether);
        IERC20(USDE).approve(address(hub), 500 ether);
        VaultFacet(address(hub)).depositCollateral(500 ether);
        vm.stopPrank();

        address lp2 = makeAddr("lp2");
        vm.startPrank(lp2);
        VaultFacet(address(hub)).createVault();
        deal(USDE, lp2, 500 ether);
        IERC20(USDE).approve(address(hub), 500 ether);
        VaultFacet(address(hub)).depositCollateral(500 ether);
        vm.stopPrank();

        deal(address(wsxmr), user, 3 * 1e8);
        vm.prank(user);
        wsxmr.approve(address(hub), type(uint256).max);

        uint256 wsxmrAmount = 1e7; // 0.1 wsXMR
        uint256 deadline = block.timestamp + 1 hours;
        (, int24 referenceTick,,,,,) = IUniswapV3Pool(poolAddr).slot0();
        uint256 collateralAmount = CoLPFacet(address(hub)).getCoLPQuoteCollateralAmount(wsxmrAmount, referenceTick);

        vm.prank(user);
        bytes32 firstReq = CoLPFacet(address(hub)).requestCoLP(lp, wsxmrAmount, deadline);
        vm.prank(lp);
        uint256 firstTokenId = CoLPFacet(address(hub)).fulfillCoLP(firstReq, collateralAmount, referenceTick);
        assertTrue(firstTokenId > 0, "initial canonical co-LP should open");

        uint256 tracked = hub.vaultCoLPLiquidity(lp);
        assertGt(tracked, 0, "vault canonical co-LP liquidity must be tracked");
        uint256 canonicalBefore = hub.protocolCoLPLiquidity();

        // Configure the readability floor so the first vault is already half of it.
        // The simplified canonical model deliberately has no per-vault independence
        // cap: sybil vaults can fake independence, so security uses one uniform
        // circularity haircut instead. Additional same-vault canonical co-LP is allowed.
        hub.setEndogenousRiskConfig(poolAddr, tracked * 2);
        vm.prank(user);
        bytes32 sameVaultReq = CoLPFacet(address(hub)).requestCoLP(lp, wsxmrAmount, deadline);
        vm.prank(lp);
        uint256 sameVaultTokenId = CoLPFacet(address(hub)).fulfillCoLP(sameVaultReq, collateralAmount, referenceTick);
        assertTrue(sameVaultTokenId > 0, "same-vault canonical co-LP must not be concentration-capped");
        assertGt(hub.vaultCoLPLiquidity(lp), tracked, "same-vault canonical liquidity should increase");
        assertGt(hub.protocolCoLPLiquidity(), canonicalBefore, "aggregate canonical liquidity should increase");

        // A second independently collateralized vault can also add canonical liquidity.
        uint256 canonicalAfterSameVault = hub.protocolCoLPLiquidity();
        vm.prank(user);
        bytes32 secondReq = CoLPFacet(address(hub)).requestCoLP(lp2, wsxmrAmount, deadline);
        vm.prank(lp2);
        uint256 secondTokenId = CoLPFacet(address(hub)).fulfillCoLP(secondReq, collateralAmount, referenceTick);
        assertTrue(secondTokenId > 0, "independent vault should be able to add canonical liquidity");
        assertGt(hub.vaultCoLPLiquidity(lp2), 0, "second vault canonical liquidity tracked");
        assertGt(hub.protocolCoLPLiquidity(), canonicalAfterSameVault, "second vault increases aggregate canonical liquidity");
    }

    // Helper to get user's mint requests
    function _getUserMintRequests(address u) internal returns (bytes32[] memory) {
        (bool success, bytes memory result) =
            address(hub).call(abi.encodeWithSignature("getUserMintRequests(address)", u));
        require(success, "hub view call failed");
        return abi.decode(result, (bytes32[]));
    }

    function _getPendingReturns(address who, address token) internal returns (uint256) {
        (bool success, bytes memory result) =
            address(hub).call(abi.encodeWithSignature("getPendingReturns(address,address)", who, token));
        require(success, "hub view call failed");
        return abi.decode(result, (uint256));
    }

    // Uniswap V3 swap callback - pool calls this during swap to settle tokens
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        _settleSwap(amount0Delta, amount1Delta);
    }

    // HyperSwap V3 swap callback - same signature, different selector (0xfa85398b)
    function hyperswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        _settleSwap(amount0Delta, amount1Delta);
    }

    // PancakeSwap V3 swap callback - PCS pools call this during swap
    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        _settleSwap(amount0Delta, amount1Delta);
    }

    function _settleSwap(int256 amount0Delta, int256 amount1Delta) internal {
        if (amount0Delta > 0) {
            address token0 = IUniswapV3Pool(msg.sender).token0();
            IERC20(token0).transfer(msg.sender, uint256(amount0Delta));
        }
        if (amount1Delta > 0) {
            address token1 = IUniswapV3Pool(msg.sender).token1();
            IERC20(token1).transfer(msg.sender, uint256(amount1Delta));
        }
    }
}
