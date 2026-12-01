// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {BaseTestBase} from "./BaseTestBase.sol";
import {BaseAddresses} from "../contracts/BaseAddresses.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {SwapHelper} from "../contracts/test/SwapHelper.sol";
import {OracleLPFacet} from "../contracts/facets/OracleLPFacet.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniswapV3Pool} from "../contracts/interfaces/external/IUniswapV3Pool.sol";

/// @notice Direct-pool liquidity provider for oracle aging tests. Holds its own
///         token balances and pays the mint callback directly.
contract PoolMintHelper {
    function mint(address pool, int24 tickLower, int24 tickUpper, uint128 liquidity) external {
        IUniswapV3Pool(pool).mint(address(this), tickLower, tickUpper, liquidity, "");
    }

    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external {
        if (amount0Owed > 0) {
            IERC20(IUniswapV3Pool(msg.sender).token0()).transfer(msg.sender, amount0Owed);
        }
        if (amount1Owed > 0) {
            IERC20(IUniswapV3Pool(msg.sender).token1()).transfer(msg.sender, amount1Owed);
        }
    }
}

/// @notice End-to-end TWAP tests against the REAL Uniswap V3 pool oracle on a
///         Base fork — no mock samples. The pool is initialized at $420 XMR / $1
///         USDC, seeded with real liquidity, and aged with vm.warp plus dust
///         alternating swaps so the on-chain oracle accumulates genuine
///         observations. These tests validate the integration surface the mock
///         suite cannot: observe() decoding, tick-cumulative math, oracle
///         cardinality growth, window availability across pool age, and the
///         6-decimal USDC price normalization end to end.
contract BaseUSDCRealPoolTwapTest is BaseTestBase {
    PoolMintHelper internal minter;
    SwapHelper internal swapper;

    uint128 internal constant SEED_LIQUIDITY = 1e10;
    int24 internal constant RANGE_LO = -60000; // multiple of the fee-3000 tick spacing (60)
    int24 internal constant RANGE_HI = 60000;

    function _resolveUnderlying() internal override returns (address) {
        return BaseAddresses.USDC;
    }

    function setUp() public override {
        super.setUp();
        minter = new PoolMintHelper();
        swapper = new SwapHelper();
    }

    // ========== HELPERS ==========

    /// @dev Initialize at $420 XMR / $1 USDC, grow oracle capacity, and seed a
    ///      wide in-range position so liquidity is active at the current tick.
    function _initAndSeedPool() internal returns (uint128 activeLiquidity) {
        _initializePoolAt(420e18, 1e18);
        IUniswapV3Pool(pool).increaseObservationCardinalityNext(300);

        deal(USDE, address(minter), 1e12); // $1M USDC — far more than the position needs
        deal(address(wsxmr), address(minter), 1e12); // 10k wsXMR
        minter.mint(pool, RANGE_LO, RANGE_HI, SEED_LIQUIDITY);

        activeLiquidity = IUniswapV3Pool(pool).liquidity();
        require(activeLiquidity > 0, "seeded position must be in range");
    }

    /// @dev Age the pool oracle by writing one observation per step. Uses tiny
    ///      in-range liquidity mints rather than swaps: Uniswap V3 only writes an
    ///      oracle observation inside swap() when the tick CHANGES, whereas
    ///      mint/burn of an in-range position writes unconditionally. Minting
    ///      keeps the price exactly constant while forcing the oracle to record
    ///      each new timestamp. The added liquidity (1000 x iterations out of a
    ///      1e10 base) is negligible.
    function _agePool(uint256 iterations, uint256 stepSeconds) internal {
        deal(USDE, address(minter), 1e12);
        deal(address(wsxmr), address(minter), 1e12);
        // NOTE: time must be tracked in a local accumulator. On this foundry
        // fork setup, re-reading block.timestamp inside the loop can return the
        // fork-pinned timestamp, so vm.warp(block.timestamp + step) does not
        // accumulate across iterations.
        uint256 ts = block.timestamp;
        for (uint256 i = 0; i < iterations; i++) {
            ts += stepSeconds;
            vm.warp(ts);
            minter.mint(pool, RANGE_LO, RANGE_HI, 1000);
        }
    }

    /// @dev Deposit externally funded full-range oracle liquidity. Ordinary pool
    ///      liquidity receives zero oracle-security credit, so direct oracle LP is
    ///      required before activation can be tested end to end.
    function _seedDirectOracleLP() internal {
        uint256 collateralLeg = 42e9; // 42,000 USDC raw (6 decimals)
        uint256 wsxmrLeg = 1e9; // 10 wsXMR raw (8 decimals)
        deal(USDE, address(this), collateralLeg);
        deal(address(wsxmr), address(this), wsxmrLeg);
        IERC20(USDE).approve(address(hub), collateralLeg);
        IERC20(address(wsxmr)).approve(address(hub), wsxmrLeg);
        OracleLPFacet(address(hub)).depositOracleLP(collateralLeg, wsxmrLeg, block.timestamp + 1 hours);
    }

    /// @dev Start mint-strength security continuity after the pool has long-window
    ///      history, then age that checkpoint and write one current observation.
    function _matureOracleSecurity() internal {
        hub.pokeOracleSecurity();
        vm.warp(block.timestamp + hub.ACTIVATION_RECOVERY_SECONDS() + 1);
        minter.mint(pool, RANGE_LO, RANGE_HI, 1000);
    }

    function _assertNear(uint256 actual, uint256 expected, uint256 toleranceBps, string memory what) internal {
        uint256 diff = actual > expected ? actual - expected : expected - actual;
        assertLe(diff * 10000, expected * toleranceBps, what);
    }

    // ========== TESTS ==========

    /// @notice Bootstrap period: a pool with enough cardinality and enough history
    ///         for the short/medium windows but younger than TWAP_LONG_WINDOW must
    ///         fail closed. This is the exact situation at beta launch day one.
    function test_RealPool_BootstrapPeriodFailsClosed() public {
        uint128 activeLiquidity = _initAndSeedPool();
        _seedDirectOracleLP();
        hub.setEndogenousRiskConfig(pool, uint256(activeLiquidity) / 2);

        // Age ~20.2h in 280-second steps: 260 observations (> MIN_TWAP_CARDINALITY 256),
        // covering the 2h and 6h windows but NOT the 24h long window.
        _agePool(260, 280);

        (,,, uint16 cardinality,,,) = IUniswapV3Pool(pool).slot0();
        assertGe(cardinality, 64, "test must satisfy the cardinality gate to isolate window availability");

        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertFalse(risk.active, "pool younger than the long window must fail closed");

        // Control: continue aging past the 24h long window. The SAME pool with the
        // SAME liquidity and direct oracle LP must now activate — proving the
        // bootstrap failure above was specifically the missing long-window history.
        _agePool(60, 360); // +21600s -> 94400s total pool age
        _matureOracleSecurity();
        risk = hub.getEndogenousRisk();
        assertTrue(risk.active, "same pool must activate once long-window history exists");
        (,, uint256 bootstrapLongPrice) = hub.getOraclePrices();
        _assertNear(bootstrapLongPrice, 420e18, 500, "long window price must reflect real USDC scaling");
    }

    /// @notice After 25h of real oracle history the engine must activate, and the
    ///         reported price must be ~420e18 normalized USDC units per wsXMR —
    ///         validating the 6-decimal collateral scaling through the real tick
    ///         math, not just the mock. mint/liquidation thresholds must derive
    ///         from those prices with exact internal consistency.
    function test_RealPool_ActivatesWithCorrectDollarScaledPrice() public {
        uint128 activeLiquidity = _initAndSeedPool();
        _seedDirectOracleLP();
        hub.setEndogenousRiskConfig(pool, uint256(activeLiquidity));

        // Inactive before aging: no usable window history at all.
        assertFalse(hub.getEndogenousRisk().active, "fresh pool must be inactive");

        // 260 x 6 minutes = 93600s > 86400s long window and >256 observations.
        _agePool(260, 360);
        _matureOracleSecurity();

        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertTrue(risk.active, "aged pool with sustained depth must activate");

        // $420 XMR / $1 USDC -> 420e18 normalized USDC per 1 wsXMR, within 5%
        // (tick rounding plus dust-swap drift).
        (uint256 shortPrice, uint256 mediumPrice, uint256 longPrice) = hub.getOraclePrices();
        _assertNear(shortPrice, 420e18, 500, "short window price must reflect real USDC scaling");
        _assertNear(mediumPrice, 420e18, 500, "medium window price must reflect real USDC scaling");
        _assertNear(longPrice, 420e18, 500, "long window price must reflect real USDC scaling");

        // At a constant price all windows agree, so thresholds derive exactly.
        uint256 expectedMint = (longPrice * 150 + 99) / 100;
        uint256 expectedLiq = (longPrice * 120) / 100;
        assertEq(risk.mintThreshold, expectedMint, "mint threshold must be exactly 150% of max window price");
        assertEq(
            risk.liquidationThreshold, expectedLiq, "liquidation threshold must be exactly 120% of min window price"
        );
        assertGe(risk.harmonicLiquidity, uint256(activeLiquidity) / 2, "harmonic liquidity must track the seeded depth");
    }

    /// @notice The activation floor boundary is exact on a real pool: floor equal
    ///         to the measured harmonic liquidity activates, floor one above does not.
    function test_RealPool_ActivationFloorBoundary() public {
        uint128 activeLiquidity = _initAndSeedPool();
        _seedDirectOracleLP();
        _agePool(260, 360);

        // Measure the real harmonic liquidity first with a permissive floor.
        hub.setEndogenousRiskConfig(pool, 1);
        _matureOracleSecurity();
        wsXmrStorage.EndogenousRisk memory probe = hub.getEndogenousRisk();
        assertTrue(probe.active, "permissive floor must activate after aging");
        uint256 harmonic = probe.harmonicLiquidity;
        assertGt(harmonic, uint256(activeLiquidity) / 2, "harmonic liquidity must track seeded depth");

        hub.setEndogenousRiskConfig(pool, harmonic + 1);
        assertFalse(hub.getEndogenousRisk().active, "floor one above harmonic liquidity must stay inactive");

        hub.setEndogenousRiskConfig(pool, harmonic);
        _matureOracleSecurity();
        assertTrue(hub.getEndogenousRisk().active, "floor exactly at harmonic liquidity must activate");
    }

    /// @notice Real-pool manipulation asymmetry: pump the price ~2x after aging,
    ///         then continue aging just past the short window. The short window
    ///         must move substantially while the long window lags — and the
    ///         engine must use the maximum for minting, the minimum for liquidation.
    function test_RealPool_ShortWindowPumpDivergesFromLongWindows() public {
        uint128 activeLiquidity = _initAndSeedPool();
        _seedDirectOracleLP();
        hub.setEndogenousRiskConfig(pool, uint256(activeLiquidity) / 2);
        _agePool(260, 360);
        _matureOracleSecurity();

        wsXmrStorage.EndogenousRisk memory before = hub.getEndogenousRisk();
        assertTrue(before.active, "pool must activate before manipulation phase");

        // Pump: buy wsXMR with a large collateral input, raising collateral-per-wsXMR.
        bool wsxmrIsToken0 = address(wsxmr) < USDE;
        bool zeroForOnePump = !wsxmrIsToken0; // input the USDC side, output wsXMR
        deal(USDE, address(this), 2e11); // $200k against ~shallow seeded depth
        deal(address(wsxmr), address(this), 2e11);
        IERC20(USDE).approve(address(swapper), type(uint256).max);
        IERC20(address(wsxmr)).approve(address(swapper), type(uint256).max);

        (, int24 tickBefore,,,,,) = IUniswapV3Pool(pool).slot0();
        // Repeated pumps until the tick has moved at least ~1.5x worth (4000+ ticks).
        for (uint256 i = 0; i < 30; i++) {
            swapper.swap(pool, address(this), zeroForOnePump, 2e10, 0);
            (, int24 tickNow,,,,,) = IUniswapV3Pool(pool).slot0();
            int24 moved = tickNow - tickBefore;
            if (!wsxmrIsToken0) moved = -moved; // normalize so positive = wsXMR price up
            // NOTE: direction of tick-vs-price depends on token ordering; the
            // window-price assertions below are what actually matter.
            if (moved > 4000 || moved < -4000) break;
        }

        // Age just past the short window (7200s) so it is fully post-pump while
        // the medium/long windows still mostly reflect the pre-pump price.
        _agePool(8, 1000); // 8000s > 7200s short window

        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertFalse(risk.active, "large window divergence must fail closed after manipulation");
        assertTrue(
            risk.confidence == wsXmrStorage.OracleConfidence.DEGRADED,
            "large window divergence must trip the oracle degradation breaker"
        );

        // Windows must genuinely diverge on the real oracle: the short window
        // reacts, the long window lags. A ~2x pump fully inside the short window
        // but only ~9% of the long window must produce a large spread.
        (uint256 shortPrice, uint256 mediumPrice, uint256 longPrice) = hub.getOraclePrices();
        uint256 maxPrice = shortPrice > mediumPrice ? shortPrice : mediumPrice;
        if (longPrice > maxPrice) maxPrice = longPrice;
        uint256 minPrice = shortPrice < mediumPrice ? shortPrice : mediumPrice;
        if (longPrice < minPrice) minPrice = longPrice;

        assertGt(maxPrice * 100, minPrice * 115, "pump must create >15% divergence across windows on the real oracle");

        // Directional proof: the pump RAISED collateral-per-wsXMR, so the window
        // ordering must be strictly short > medium > long — the short window is
        // fully post-pump, the medium window is ~37% post-pump, the long ~9%.
        assertGt(shortPrice, mediumPrice, "short window must react fastest to the pump");
        assertGt(mediumPrice, longPrice, "medium window must react before the long window");
        assertGt(shortPrice * 100, longPrice * 130, "pump magnitude must exceed 30% spot-vs-long spread");

        // Exact internal consistency: mint uses the maximum, liquidation the minimum.
        assertEq(risk.mintThreshold, (maxPrice * 150 + 99) / 100, "mint threshold must use the highest window");
        assertEq(risk.liquidationThreshold, (minPrice * 120) / 100, "liquidation threshold must use the weakest window");
    }
}
