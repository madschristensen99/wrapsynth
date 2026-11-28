// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

/// @notice Configurable V3-oracle mock used to test the endogenous market-risk
///         engine without needing to age a real AMM pool for twenty-four hours.
contract MockEndogenousPool {
    mapping(uint32 => int24) public sampleTicks;
    mapping(uint32 => uint128) public sampleLiquidity;
    uint128 public currentLiquidity;
    uint16 public cardinality = 64;

    function setSample(uint32 window, int24 tick, uint128 sampleLiq) external {
        sampleTicks[window] = tick;
        sampleLiquidity[window] = sampleLiq;
        if (sampleLiq > currentLiquidity) currentLiquidity = sampleLiq;
    }

    function setCurrentLiquidity(uint128 newLiquidity) external {
        currentLiquidity = newLiquidity;
    }

    function liquidity() external view returns (uint128) {
        return currentLiquidity;
    }

    function setCardinality(uint16 next) external {
        cardinality = next;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint32, bool) {
        return (0, 0, 0, cardinality, cardinality, 0, true);
    }

    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s)
    {
        require(secondsAgos.length == 2 && secondsAgos[1] == 0, "bad query");
        uint32 window = secondsAgos[0];
        uint128 sampleLiq = sampleLiquidity[window];
        require(sampleLiq > 0, "missing sample");

        tickCumulatives = new int56[](2);
        secondsPerLiquidityCumulativeX128s = new uint160[](2);

        tickCumulatives[0] = 0;
        tickCumulatives[1] = int56(sampleTicks[window]) * int56(uint56(window));

        secondsPerLiquidityCumulativeX128s[0] = 0;
        secondsPerLiquidityCumulativeX128s[1] = uint160((uint256(window) << 128) / sampleLiq);
    }
}
