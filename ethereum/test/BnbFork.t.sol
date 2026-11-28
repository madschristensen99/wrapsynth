// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IBurnFacet} from "../contracts/interfaces/facets/IBurnFacet.sol";
import {console} from "forge-std/Test.sol";
import {BnbTestBase} from "./BnbTestBase.sol";
import {wsXmrHub} from "../contracts/core/wsXmrHub.sol";
import {VaultFacet} from "../contracts/facets/VaultFacet.sol";
import {CoLPFacet} from "../contracts/facets/CoLPFacet.sol";
import {MintFacet} from "../contracts/facets/MintFacet.sol";
import {wsXMR} from "../contracts/wsXMR.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ed25519} from "../contracts/Ed25519.sol";
import {BnbAddresses} from "../contracts/BnbAddresses.sol";

/**
 * @title BnbForkTest
 * @notice BNB Chain fork tests: deployment wiring, raw QQQB collateral,
 *         vault lifecycle, full mint cycle, burn request, and a co-LP
 *         position minted on real PancakeSwap V3.
 *         Oracle-free: thresholds are the declared par/capacity rate.
 */
contract BnbForkTest is BnbTestBase {

    bytes32 public testSecret = bytes32(uint256(0x1234567890abcdef));

    /// @dev Test collateral quantity: 50 QQQB ~ $36k
    uint256 constant TEST_DEPOSIT = 50e18;

    function setUp() public override {
        super.setUp();
        console.log("=== BNB FORK DEPLOYMENT ===");
        console.log("wsXmrHub:", address(hub));
        console.log("collateral (QQQB):", USDE);
        console.log("wsXMR/QQQB pool:", pool);
    }

    // ========== DEPLOYMENT ==========

    function testDeployment() public view {
        assertTrue(hub.facets(address(vaultFacet)), "vaultFacet not registered");
        assertTrue(hub.facets(address(liquidationAuctionFacet)), "auctionFacet not registered");
        assertTrue(hub.facets(address(coLPFacet)), "coLPFacet not registered");
        assertEq(hub.collateralToken(), USDE, "collateralToken");
        assertEq(hub.collateralScale(), 1, "QQQB is 18-dec: scale = 1");
        assertEq(router.POOL_FEE(), BnbAddresses.WSXMR_POOL_FEE, "router fee");
        assertEq(router.TICK_SPACING(), BnbAddresses.WSXMR_TICK_SPACING, "router spacing");
    }

    // ========== VAULT LIFECYCLE ==========

    /// @notice QQQB is 18-decimal and held raw; the vault's normalized
    ///         collateralShares equal the deposit.
    function testVaultDepositWithdraw() public {
        _lpVaultWithCollateral(lp, TEST_DEPOSIT);

        assertEq(
            IERC20(USDE).balanceOf(address(hub)),
            TEST_DEPOSIT,
            "hub should hold raw QQQB"
        );

        // No debt → health is max
        assertEq(hub.getVaultHealth(lp), type(uint256).max, "empty vault health should be max");

        // Withdraw everything
        uint256 balBefore = IERC20(BnbAddresses.QQQB).balanceOf(lp);
        vm.prank(lp);
        VaultFacet(address(hub)).withdrawCollateral(TEST_DEPOSIT);
        assertEq(IERC20(BnbAddresses.QQQB).balanceOf(lp), balBefore + TEST_DEPOSIT, "QQQB not returned");
    }

    /// @notice Mint capacity derives from the vault's declared threshold, not
    ///         any external price. At the minThreshold floor, 50 QQQB of free
    ///         collateral yields ~23.8 wsXMR of capacity.
    function testMintCapacityUsesThreshold() public {
        _lpVaultWithCollateral(lp, TEST_DEPOSIT); // 50e18 normalized
        uint256 cap = hub.getMintCapacity(lp);
        assertGt(cap, 0, "capacity should be nonzero");

        // cap = freeNorm * 1e8 * 100 / (T * (100+110)) = 50e18*1e8*100/(1e18*210)
        //     ≈ 23.8e8 wsXMR
        assertLt(cap, 1000e8, "capacity absurdly large");
        assertGt(cap, 1e8, "capacity too small");
    }

    // ========== FULL MINT CYCLE ==========

    function testFullMintCycle() public returns (bytes32 requestId) {
        _lpVaultWithCollateral(lp, TEST_DEPOSIT);
        _configureVaultForMint();
        return _performMint();
    }

    function _performMint() internal returns (bytes32 requestId) {

        uint256 xmrAmount = 50000000000; // 0.5 XMR atomic units

        // Ed25519 commitment like E2EFullCycle
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(testSecret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));
        bytes32 userPublicKey = bytes32(Ed25519.compressPoint(px, py));

        vm.prank(user);
        requestId = MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user, xmrAmount, commitment, userPublicKey
        );

        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(
            requestId,
            bytes32(uint256(0xdeadbeef)),
            bytes32(uint256(0xdeadbeef)),
            bytes32(uint256(0xdeadbeef))
        );

        vm.prank(lp);
        MintFacet(address(hub)).setMintReady(requestId);

        vm.prank(user);
        MintFacet(address(hub)).revealSecret(requestId, testSecret);
        MintFacet(address(hub)).finalizeMint(requestId);

        uint256 minted = wsxmr.balanceOf(user);
        assertEq(minted, xmrAmount / 1e4, "minted wsXMR mismatch");
        console.log("Minted wsXMR:", minted);
    }

    // ========== BURN REQUEST ==========

    function testBurnRequestAndAbort() public {
        _lpVaultWithCollateral(lp, TEST_DEPOSIT);
        _configureVaultForMint();
        _performMint();

        uint256 burnAmount = wsxmr.balanceOf(user) / 2;

        vm.startPrank(user);
        wsxmr.approve(address(hub), burnAmount);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(
            burnAmount,
            lp,
            user,
            bytes32(uint256(0xcafe)),
            bytes32(uint256(0xbeef)),
            bytes32(uint256(0xfeed))
        );
        vm.stopPrank();

        assertEq(wsxmr.balanceOf(user), burnAmount, "wsXMR should be burned/locked at request");

        // User aborts after the request deadline passes
        (,,,,,,,, uint256 deadline,,,,,,,,,) = hub.burnRequests(burnId);
        vm.warp(deadline + 1);
        vm.prank(user);
        IBurnFacet(address(hub)).abortBurn(burnId);

        assertEq(wsxmr.balanceOf(user), burnAmount * 2, "abortBurn should restore wsXMR");
    }

    // ========== CO-LP ON REAL PANCAKESWAP V3 ==========

    /// @notice Opens a co-LP position pairing user wsXMR with vault QQQB
    ///         collateral on real PCS V3 — exercises the NFPM ABI path.
    function testCoLPOnPancakeSwap() public {
        _lpVaultWithCollateral(lp, TEST_DEPOSIT);
        _configureVaultForMint();
        _performMint();
        _initializePool();

        uint256 amount = wsxmr.balanceOf(user) / 2;
        // getCoLPCapacity is a facet view — hub fallback TSTOREs, so it must
        // be reached via a non-static low-level call
        (bool capOk, bytes memory capData) = address(hub).call(
            abi.encodeWithSignature("getCoLPCapacity(address)", lp)
        );
        require(capOk, "getCoLPCapacity failed");
        uint256 cap = abi.decode(capData, (uint256));
        assertGt(cap, 0, "no co-LP capacity");
        if (amount > cap) amount = cap / 2;

        vm.startPrank(user);
        wsxmr.approve(address(hub), amount);
        uint256 tokenId = CoLPFacet(address(hub)).userOpenCoLP(lp, amount, 1e17, block.timestamp + 1 hours);
        vm.stopPrank();

        assertGt(tokenId, 0, "no NFT position minted");
        console.log("PCS V3 position tokenId:", tokenId);
    }

    // ========== INTERNALS ==========

    function _configureVaultForMint() internal {
        vm.startPrank(lp);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);
        vm.stopPrank();
    }
}
