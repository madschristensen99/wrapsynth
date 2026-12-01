// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {BaseTestBase} from "./BaseTestBase.sol";
import {BaseAddresses} from "../contracts/BaseAddresses.sol";
import {MockEndogenousPool} from "../contracts/mocks/MockEndogenousPool.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {stdStorage, StdStorage} from "forge-std/StdStorage.sol";

/// @notice Edge-case coverage for the endogenous risk engine that the mock-free
///         tests don't exercise: the weighted oracle-security floor, USDC decimal
///         scaling exactness, oracle cardinality gating, and missing-window failure.
/// @dev Uses native 6-decimal USDC collateral so the normalization path matches
///      the actual Base beta deployment.
contract BaseEndogenousDepthFloorTest is BaseTestBase {
    using stdStorage for StdStorage;

    MockEndogenousPool internal riskPool;

    uint32 internal SHORT;
    uint32 internal MEDIUM;
    uint32 internal LONG;

    function _resolveUnderlying() internal override returns (address) {
        return BaseAddresses.USDC;
    }

    function setUp() public override {
        super.setUp();
        riskPool = new MockEndogenousPool();
        SHORT = uint32(hub.TWAP_SHORT_WINDOW());
        MEDIUM = uint32(hub.TWAP_MEDIUM_WINDOW());
        LONG = uint32(hub.TWAP_LONG_WINDOW());
    }

    function _setAllSamples(int24 tick, uint128 liquidity) internal {
        riskPool.setSample(SHORT, tick, liquidity);
        riskPool.setSample(MEDIUM, tick, liquidity);
        riskPool.setSample(LONG, tick, liquidity);
    }

    function _seedOracleSecurityCheckpoints() internal {
        // The simplified oracle has one continuity checkpoint. Seed it older than
        // both the recovery and pool-maturity requirements so unit tests can isolate
        // current security/price behavior without multi-hour warps.
        stdstore.target(address(hub)).sig("oracleSecuritySince()")
            .checked_write(block.timestamp - hub.ACTIVATION_MATURITY_SECONDS() - 1);
    }

    function _seedOracleSecurity() internal {
        stdstore.target(address(hub)).sig("directOracleLiquidityTotal()").checked_write(uint256(1e16));
        _seedOracleSecurityCheckpoints();
    }

    function _activate(int24 tick, uint128 liquidity, uint256 minLiquidity) internal {
        _setAllSamples(tick, liquidity);
        hub.setEndogenousRiskConfig(address(riskPool), minLiquidity);
        _seedOracleSecurity();
    }

    function _highTick(int24 baseTick) internal view returns (int24) {
        int24 delta = address(wsxmr) < USDE ? int24(500) : int24(-500);
        return baseTick + delta;
    }

    // ========== USDC DECIMAL SCALING EXACTNESS ==========

    /// @notice At tick 0 one raw wsXMR quotes exactly one raw unit of collateral.
    ///         With 6-decimal USDC that means 1 wsXMR (1e8 raw) = 100 USDC exactly,
    ///         i.e. 1e20 normalized units per 1e8 wsXMR — NOT the 1e18 an 8-decimal
    ///         collateral would produce. If collateralScale were wrong for USDC this
    ///         test fails by a factor of 100 while every cbBTC test stays green.
    function test_USDC_TickZeroPriceUsesExact6DecimalScale() public {
        _activate(0, 1000, 1000);
        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertTrue(risk.active, "engine must activate for exact-math check");
        (uint256 shortPrice, uint256 mediumPrice, uint256 longPrice) = hub.getOraclePrices();
        assertEq(shortPrice, 1e20, "USDC tick-0 price must be exactly 1e20 normalized units");
        assertEq(mediumPrice, 1e20, "USDC tick-0 price must be exactly 1e20 normalized units");
        assertEq(longPrice, 1e20, "USDC tick-0 price must be exactly 1e20 normalized units");
        assertEq(risk.mintThreshold, 1.5e20, "mint threshold must be exactly 150% of the USDC-scaled price");
        assertEq(
            risk.liquidationThreshold, 1.2e20, "liquidation threshold must be exactly 120% of the USDC-scaled price"
        );
    }

    // ========== ORACLE-SECURITY FLOOR ==========

    /// @notice With no static depth floor configured, positive oracle-eligible
    ///         security and sustained recovery evidence are sufficient at zero debt.
    function test_DepthFloorDisabledByDefault() public {
        _activate(0, 1000, 1000);
        assertEq(hub.endogenousMinDepthValue(), 0, "test setup must leave depth floor unset");
        assertTrue(hub.getEndogenousRisk().active, "zero depth floor must not gate activation");
    }

    /// @notice With a depth floor configured, raw liquidity alone is not enough:
    ///         without oracle-eligible liquidity the engine must not activate.
    function test_DepthFloorBlocksActivationWithEmptyPool() public {
        _setAllSamples(0, 1000);
        hub.setEndogenousRiskConfig(address(riskPool), 1000);
        _seedOracleSecurityCheckpoints();
        hub.setEndogenousMinDepthValue(1e18);
        assertFalse(hub.getEndogenousRisk().active, "empty oracle-security set must fail the depth floor");
    }

    /// @notice Exact boundary: activation requires measured directional oracle
    ///         security greater than or equal to endogenousMinDepthValue.
    function test_DepthFloorBoundaryExact() public {
        _activate(0, 1000, 1000);

        uint256 security = hub.getEndogenousRisk().oracleSecuritySystem;
        assertGt(security, 0, "seeded direct oracle liquidity must produce positive security");

        hub.setEndogenousMinDepthValue(security + 1);
        assertFalse(hub.getEndogenousRisk().active, "floor one above security must stay inactive");

        hub.setEndogenousMinDepthValue(security);
        _seedOracleSecurityCheckpoints();
        assertTrue(hub.getEndogenousRisk().active, "floor exactly at security must activate");
    }

    /// @notice The wsXMR side of oracle security must be valued at the WEAKEST
    ///         multi-window price. An attacker pumping only the short window must
    ///         not be able to inflate counted security past the floor.
    function test_DepthFloorValuesWsxmrAtWeakestWindow() public {
        int24 baseTick = 0;
        int24 highTick = _highTick(baseTick);

        _activate(baseTick, 1000, 1000);
        uint256 baseSecurity = hub.getEndogenousRisk().oracleSecuritySystem;
        assertGt(baseSecurity, 0, "test requires positive base security");

        riskPool.setSample(SHORT, highTick, 1000);
        riskPool.setSample(MEDIUM, baseTick, 1000);
        riskPool.setSample(LONG, baseTick, 1000);

        assertEq(
            hub.getEndogenousRisk().oracleSecuritySystem,
            baseSecurity,
            "short-window pump must not inflate counted oracle security"
        );

        hub.setEndogenousMinDepthValue(baseSecurity + 1);
        assertFalse(hub.getEndogenousRisk().active, "short-window pump must not satisfy the floor");

        // Control: once the higher price is sustained across every window it is
        // the honest weakest price, and the same floor passes.
        _setAllSamples(highTick, 1000);
        _seedOracleSecurityCheckpoints();
        assertTrue(hub.getEndogenousRisk().active, "sustained price must count toward security honestly");
    }

    // ========== ORACLE HEALTH GATING ==========

    /// @notice Fewer oracle observations than MIN_TWAP_CARDINALITY must fail
    ///         closed even when every other activation requirement is met.
    function test_CardinalityBelowMinimumFailsClosed() public {
        _activate(0, 1000, 1000);
        assertTrue(hub.getEndogenousRisk().active, "control: cardinality 256 activates");

        riskPool.setCardinality(256 - 1);
        assertFalse(hub.getEndogenousRisk().active, "cardinality below minimum must fail closed");
    }

    /// @notice If the long window observation is unavailable the engine must stay
    ///         inactive even when short and medium windows report ample depth.
    ///         This is the bootstrap-period behavior: a pool younger than
    ///         TWAP_LONG_WINDOW cannot activate minting/liquidation.
    function test_MissingLongWindowSampleFailsClosed() public {
        riskPool.setSample(SHORT, 0, 1000);
        riskPool.setSample(MEDIUM, 0, 1000);
        // LONG deliberately unset — mock observe() reverts for the missing window.
        hub.setEndogenousRiskConfig(address(riskPool), 1000);
        _seedOracleSecurity();
        assertFalse(hub.getEndogenousRisk().active, "missing long window must fail closed");
    }

    /// @notice A pool reporting zero active liquidity must not activate even
    ///         with otherwise perfect time-weighted samples.
    function test_ZeroCurrentLiquidityFailsClosed() public {
        _activate(0, 1000, 1000);
        riskPool.setCurrentLiquidity(0);
        assertFalse(hub.getEndogenousRisk().active, "zero current liquidity must fail closed");
    }

    // ========== BETA SECURITY-MODEL FEASIBILITY ==========

    /// @notice Regression test for the alpha activation impossibility: when the
    ///         full wsXMR supply is locked as balanced canonical liquidity,
    ///         measured security must be able to satisfy the debt-scaled activation
    ///         requirement. The alpha model required 150–250% of gross debt while
    ///         even perfect full-range liquidity yields only a fraction of debt
    ///         value in mechanical manipulation cost.
    function test_BetaSecurityModelAllowsFullSupplyCanonicalActivation() public {
        _setAllSamples(0, 1000);
        hub.setEndogenousRiskConfig(address(riskPool), 1000);

        // At USDC tick 0, 1 wsXMR (1e8 raw) and 100 USDC (1e8 raw) form a
        // balanced full-range position with L = 1e8. Seed exactly that much DOL
        // and exactly 1 wsXMR of system debt.
        stdstore.target(address(hub)).sig("directOracleLiquidityTotal()").checked_write(uint256(1e8));
        stdstore.target(address(hub)).sig("globalTotalDebt()").checked_write(uint256(1e8));
        hub.setEndogenousMinDepthValue(0);
        _seedOracleSecurityCheckpoints();

        wsXmrStorage.EndogenousRisk memory risk = hub.getEndogenousRisk();
        assertGt(risk.oracleSecuritySystem, 0, "seeded DOL must produce positive security");
        assertGe(
            risk.oracleSecuritySystem,
            risk.securityRequirement,
            "full-supply balanced canonical liquidity must satisfy the beta activation requirement"
        );
        assertTrue(risk.active, "feasible beta security must activate mint confidence");
        assertTrue(risk.liquidationActive, "feasible beta security must activate liquidation confidence");
    }

    /// @notice The security model is tunable during the admin-upgradable beta but
    ///         remains frozen once deployer powers are locked.
    function test_OracleSecurityModelTuningLocksWithDeployer() public {
        (uint256 haircut,,,,,) = hub.getOracleSecurityModel();
        assertEq(haircut, 5000, "constructor must initialize beta canonical haircut");

        hub.setOracleSecurityModel(6000, 20000, 4142, 900, 900, 2400);
        (uint256 tuned,,,,,) = hub.getOracleSecurityModel();
        assertEq(tuned, 6000, "pre-lock tuning must update the model");

        // The stress sqrt input must exactly match sqrt(stressRatio)-1.
        vm.expectRevert();
        hub.setOracleSecurityModel(6000, 20000, 4143, 900, 900, 2400);

        vm.prank(user);
        vm.expectRevert();
        hub.setOracleSecurityModel(6000, 20000, 4142, 900, 900, 2400);

        hub.lockDeployer();
        vm.expectRevert();
        hub.setOracleSecurityModel(6000, 20000, 4142, 900, 900, 2400);
    }
}
