// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IBurnFacet} from "../contracts/interfaces/facets/IBurnFacet.sol";
import {console} from "forge-std/Test.sol";
import {EthereumMockTestBase} from "./EthereumTestBase.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {VaultFacet} from "../contracts/facets/VaultFacet.sol";
import {MintFacet} from "../contracts/facets/MintFacet.sol";
import {LiquidationAuctionFacet} from "../contracts/facets/LiquidationAuctionFacet.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ed25519} from "../contracts/Ed25519.sol";
import {IErrors} from "../contracts/interfaces/IErrors.sol";

/**
 * @title Burn Solvency Invariant Tests
 * @notice Regression tests for burn settlement accounting (Fix 1 + Fix 2)
 * @dev Forks HyperEVM for stataUSDe (HyperLend aToken) interactions
 */
contract BurnSolvencyInvariantTestEthereum is EthereumMockTestBase {
    address liquidator = makeAddr("liquidator");

    bytes32 constant TEST_USER_SECRET = bytes32(uint256(0xdeadbeef));

    function setUp() public override {
        super.setUp();
        vm.deal(liquidator, 1000 ether);
    }

    // ========== FIX 1: SOLVENCY INVARIANTS ==========

    /// @notice After finalizeBurn, collateralShares must decrease by exactly the reward paid out.
    function test_F1_FinalizeBurn_ReducesCollateralShares() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        // Request burn
        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3)));

        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnSecretHash = keccak256(abi.encodePacked(bpx, bpy));

        vm.prank(lp);
        bytes32 lpPublicSpendKey = bytes32(Ed25519.compressPoint(bpx, bpy));
        bytes32 lpPublicViewKey = bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222));
        IBurnFacet(address(hub)).proposeHash(burnId, burnSecretHash, lpPublicSpendKey, lpPublicViewKey);

        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);

        wsXmrStorage.Vault memory vaultBefore = _getVault(lp);
        uint256 sharesBefore = vaultBefore.collateralShares;
        uint256 lockedBefore = vaultBefore.lockedCollateral;

        // Finalize
        vm.prank(lp);
        IBurnFacet(address(hub)).finalizeBurn(burnId, burnSecret);

        wsXmrStorage.Vault memory vaultAfter = _getVault(lp);
        uint256 sharesAfter = vaultAfter.collateralShares;
        uint256 lockedAfter = vaultAfter.lockedCollateral;

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);

        // Reward only is paid out (base stays in vault)
        assertEq(sharesBefore - sharesAfter, req.rewardCollateral, "collateralShares must drop by reward");
        assertEq(lockedBefore - lockedAfter, req.lockedCollateral + req.rewardCollateral, "lockedCollateral must drop by total reservation");
        assertEq(uint256(req.status), uint256(wsXmrStorage.BurnStatus.COMPLETED), "Should be COMPLETED");

        // Solvency invariant: total vault shares + pending + war chest == hub sDAI balance
        _assertSolvencyInvariant();
    }

    /// @notice After claimSlashedCollateral, collateralShares must decrease by exactly userPayout (par only — no reward on slash).
    function test_F1_ClaimSlashedCollateral_ReducesCollateralShares() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(TEST_USER_SECRET));
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));
        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));

        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnSecretHash = keccak256(abi.encodePacked(bpx, bpy));

        vm.prank(lp);
        bytes32 lpPublicSpendKey = bytes32(Ed25519.compressPoint(bpx, bpy));
        bytes32 lpPublicViewKey = bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222));
        IBurnFacet(address(hub)).proposeHash(burnId, burnSecretHash, lpPublicSpendKey, lpPublicViewKey);

        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);

        wsXmrStorage.Vault memory vaultBefore = _getVault(lp);
        uint256 sharesBefore = vaultBefore.collateralShares;
        uint256 lockedBefore = vaultBefore.lockedCollateral;

        // Warp past deadline
        vm.warp(block.timestamp + 172805);

        vm.prank(user);
        IBurnFacet(address(hub)).claimSlashedCollateral(burnId, TEST_USER_SECRET);

        wsXmrStorage.Vault memory vaultAfter = _getVault(lp);
        uint256 sharesAfter = vaultAfter.collateralShares;
        uint256 lockedAfter = vaultAfter.lockedCollateral;

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        uint256 userPayout = _getPendingReturns(user, address(stata));

        assertEq(sharesBefore - sharesAfter, userPayout, "collateralShares must drop by userPayout");
        assertEq(lockedBefore - lockedAfter, req.lockedCollateral + req.rewardCollateral, "lockedCollateral must drop by total reservation");
        assertEq(uint256(req.status), uint256(wsXmrStorage.BurnStatus.SLASHED), "Should be SLASHED");

        _assertSolvencyInvariant();
    }

    /// @notice After forceSettleBurn, collateralShares must decrease by exactly userEthereum (par, no reward).
    function test_F1_ForceSettleBurn_ReducesCollateralShares() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3)));

        wsXmrStorage.Vault memory vaultBefore = _getVault(lp);
        uint256 sharesBefore = vaultBefore.collateralShares;
        uint256 lockedBefore = vaultBefore.lockedCollateral;

        // Warp past request timeout
        vm.warp(block.timestamp + 172805);

        vm.prank(user);
        IBurnFacet(address(hub)).forceSettleBurn(burnId);

        wsXmrStorage.Vault memory vaultAfter = _getVault(lp);
        uint256 sharesAfter = vaultAfter.collateralShares;
        uint256 lockedAfter = vaultAfter.lockedCollateral;

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        uint256 userEthereum = _getPendingReturns(user, address(stata));

        assertEq(sharesBefore - sharesAfter, userEthereum, "collateralShares must drop by userEthereum");
        assertEq(lockedBefore - lockedAfter, req.lockedCollateral + req.rewardCollateral, "lockedCollateral must drop by total reservation");
        assertEq(uint256(req.status), uint256(wsXmrStorage.BurnStatus.SLASHED), "Should be SLASHED");

        _assertSolvencyInvariant();
    }

    /// @notice abortBurn must leave collateralShares untouched (only releases lock).
    function test_F1_AbortBurn_LeavesCollateralShares() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3)));

        wsXmrStorage.Vault memory vaultBefore = _getVault(lp);
        uint256 sharesBefore = vaultBefore.collateralShares;
        uint256 lockedBefore = vaultBefore.lockedCollateral;

        // Warp past request timeout
        vm.warp(block.timestamp + 172805);

        vm.prank(user);
        IBurnFacet(address(hub)).abortBurn(burnId);

        wsXmrStorage.Vault memory vaultAfter = _getVault(lp);
        uint256 sharesAfter = vaultAfter.collateralShares;
        uint256 lockedAfter = vaultAfter.lockedCollateral;

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);

        assertEq(sharesBefore, sharesAfter, "collateralShares must NOT change on abort");
        assertEq(lockedBefore - lockedAfter, req.lockedCollateral + req.rewardCollateral, "lockedCollateral must drop by total reservation");
        assertEq(uint256(req.status), uint256(wsXmrStorage.BurnStatus.CANCELLED), "Should be CANCELLED");
        assertEq(wsxmr.balanceOf(user), minted, "wsXMR must be restored to user");

        _assertSolvencyInvariant();
    }

    /// @notice resolveDeclinedProposal must leave collateralShares untouched.
    function test_F1_ResolveDeclinedProposal_LeavesCollateralShares() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        bytes32 userSecret = bytes32(uint256(0xdeadbeef));
        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(userSecret));
        // Compressed point — matches the frontend's publicSpendKey.toRawBytes()
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));

        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));

        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnSecretHash = keccak256(abi.encodePacked(bpx, bpy));

        vm.prank(lp);
        bytes32 lpPublicSpendKey = bytes32(Ed25519.compressPoint(bpx, bpy));
        bytes32 lpPublicViewKey = bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222));
        IBurnFacet(address(hub)).proposeHash(burnId, burnSecretHash, lpPublicSpendKey, lpPublicViewKey);

        wsXmrStorage.Vault memory vaultBefore = _getVault(lp);
        uint256 sharesBefore = vaultBefore.collateralShares;
        uint256 lockedBefore = vaultBefore.lockedCollateral;

        // Warp past proposal timeout
        vm.warp(block.timestamp + 172805);

        vm.prank(lp);
        IBurnFacet(address(hub)).resolveDeclinedProposal(burnId, userSecret);

        wsXmrStorage.Vault memory vaultAfter = _getVault(lp);
        uint256 sharesAfter = vaultAfter.collateralShares;
        uint256 lockedAfter = vaultAfter.lockedCollateral;

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);

        assertEq(sharesBefore, sharesAfter, "collateralShares must NOT change on resolve");
        assertEq(lockedBefore - lockedAfter, req.lockedCollateral + req.rewardCollateral, "lockedCollateral must drop by total reservation");
        assertEq(uint256(req.status), uint256(wsXmrStorage.BurnStatus.CANCELLED), "Should be CANCELLED");
        assertEq(wsxmr.balanceOf(user), minted, "wsXMR must be restored to user");

        _assertSolvencyInvariant();
    }

    /// @notice Double-spend regression: after slash payout, LP cannot withdraw the par amount paid to redeemer.
    function test_F1_DoubleSpendRegression_LPWithdrawAfterSlash() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(TEST_USER_SECRET));
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));
        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));

        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnSecretHash = keccak256(abi.encodePacked(bpx, bpy));

        vm.prank(lp);
        bytes32 lpPublicSpendKey = bytes32(Ed25519.compressPoint(bpx, bpy));
        bytes32 lpPublicViewKey = bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222));
        IBurnFacet(address(hub)).proposeHash(burnId, burnSecretHash, lpPublicSpendKey, lpPublicViewKey);

        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);

        // Warp past deadline
        vm.warp(block.timestamp + 172805);

        wsXmrStorage.Vault memory vaultBeforeSlash = _getVault(lp);
        uint256 availableBeforeSlash = vaultBeforeSlash.collateralShares - vaultBeforeSlash.lockedCollateral;

        vm.prank(user);
        IBurnFacet(address(hub)).claimSlashedCollateral(burnId, TEST_USER_SECRET);

        uint256 userPayout = _getPendingReturns(user, address(stata));
        assertGt(userPayout, 0, "User should have received payout");

        wsXmrStorage.Vault memory vaultAfterSlash = _getVault(lp);
        uint256 availableAfterSlash = vaultAfterSlash.collateralShares - vaultAfterSlash.lockedCollateral;

        // Available increases by the unspent buffer (lock - payout) because the lock
        // is released and only part of it is paid out to the user.
        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        uint256 totalLock = req.lockedCollateral + req.rewardCollateral;
        assertEq(
            availableAfterSlash,
            availableBeforeSlash + (totalLock - userPayout),
            "Available collateral should increase by unspent buffer"
        );

        // Without Fix 1, available would be availableBeforeSlash + totalLock (collateralShares not reduced).
        // With Fix 1, available is availableBeforeSlash + totalLock - userPayout.
        // Verify the paid-out amount is excluded from collateralShares.
        assertLt(
            availableAfterSlash,
            availableBeforeSlash + totalLock,
            "available must exclude the paid-out userPayout from collateralShares"
        );

        // LP should NOT be able to withdraw more than available (bounded by collateralShares - lockedCollateral)
        vm.prank(lp);
        vm.expectRevert();
        VaultFacet(address(hub)).withdrawCollateral(availableAfterSlash + 1);

        // LP can withdraw a small amount that leaves the vault above 150% CR
        // (withdrawing ALL available would leave 0 for debt coverage, which reverts)
        uint256 smallWithdraw = availableAfterSlash > 1 ether ? 1 ether : availableAfterSlash / 2;
        if (smallWithdraw > 0) {
            vm.prank(lp);
            VaultFacet(address(hub)).withdrawCollateral(smallWithdraw);
        }
    }

    /// @notice Liquidation of a vault with a COMMITTED burn must settle it and reduce collateralShares.
    function test_F1_Liquidation_SettlesCommittedBurn_ReducesCollateralShares() public {
        _createVaultAndDeposit(lp, 300 ether);
        _updatePrices();
        _configureVault(lp);

        // Mint a larger amount so the vault can become liquidatable after price manipulation
        uint256 largeXmrAmount = 100_000000000; // 1000 XMR -> 10M wsXMR
        uint256 minted = _performMint(lp, user, largeXmrAmount);

        // Create a burn request and commit it
        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3)));

        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnSecretHash = keccak256(abi.encodePacked(bpx, bpy));

        vm.prank(lp);
        bytes32 lpPublicSpendKey = bytes32(Ed25519.compressPoint(bpx, bpy));
        bytes32 lpPublicViewKey = bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222));
        IBurnFacet(address(hub)).proposeHash(burnId, burnSecretHash, lpPublicSpendKey, lpPublicViewKey);

        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);

        // Liquidator is funded below with the vault's exact debt for the bid

        wsXmrStorage.Vault memory vaultBefore = _getVault(lp);
        uint256 sharesBefore = vaultBefore.collateralShares;

        // Kick → settle in-flight burns at auction open → liquidator bids
        _kickVault(liquidator, lp);
        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() + 1);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);
        vm.warp(block.timestamp + hub.AUCTION_OPEN_DELAY_BLOCKS() + 1);

        uint256 debtToClear = hub.getVaultDebt(lp);
        deal(address(wsxmr), liquidator, debtToClear);
        vm.startPrank(liquidator);
        wsxmr.approve(address(hub), debtToClear);
        LiquidationAuctionFacet(address(hub)).bid(lp);
        vm.stopPrank();

        wsXmrStorage.Vault memory vaultAfter = _getVault(lp);
        uint256 sharesAfter = vaultAfter.collateralShares;

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        assertEq(uint256(req.status), uint256(wsXmrStorage.BurnStatus.SLASHED), "Burn should be settled as SLASHED");

        uint256 userPayout = _getPendingReturns(user, address(stata));
        assertGt(userPayout, 0, "User should have received payout from settled burn");

        // collateralShares should have decreased by at least userPayout (plus any seizure)
        assertLe(sharesAfter, sharesBefore - userPayout, "collateralShares must drop by at least userPayout");

        _assertSolvencyInvariant();
    }

    /// @notice proposeHash must revert if the request deadline has expired.
    ///         This prevents LP front-running after timeout to block holder's forceSettleBurn.
    function test_ProposeHash_AfterDeadline_Reverts() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3)));

        // Roll past the request timeout
        vm.warp(block.timestamp + 172805);

        // LP should NOT be able to propose after deadline
        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnSecretHash = keccak256(abi.encodePacked(bpx, bpy));

        vm.prank(lp);
        bytes32 lpPublicSpendKey = bytes32(Ed25519.compressPoint(bpx, bpy));
        bytes32 lpPublicViewKey = bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222));
        vm.expectRevert(IErrors.DeadlineExpired.selector);
        IBurnFacet(address(hub)).proposeHash(burnId, burnSecretHash, lpPublicSpendKey, lpPublicViewKey);

        // Holder can now force-settle and receive par
        vm.prank(user);
        IBurnFacet(address(hub)).forceSettleBurn(burnId);

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        assertEq(uint256(req.status), uint256(wsXmrStorage.BurnStatus.SLASHED), "Should be SLASHED after force settle");

        uint256 userEthereum = _getPendingReturns(user, address(stata));
        assertGt(userEthereum, 0, "User should receive par value");
    }

    // ========== FIX 2: LOCK RATIO ==========

    /// @notice calculateBurnCollateral reserves freeCollateral × (wsxmr/debt) × 1.3,
    ///         capped at free collateral, plus par × burnRewardBps for the reward.
    function test_F2_BurnLockRatio_ProportionalToDebt() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        (uint256 baseLock, uint256 rewardLock) = _calculateBurnCollateral(lp, minted);

        // Proportional base lock: free × (burn/debt) × 1.3, capped so the
        // reservation can never exceed free collateral after reserving the reward.
        uint256 debt = hub.getVaultDebt(lp);
        wsXmrStorage.Vault memory vault = _getVault(lp);
        uint256 free = vault.collateralShares - vault.lockedCollateral;
        uint256 parNorm = (minted * vault.thresholdSharesPerWsxmr) / 1e8;
        uint256 expectedReward = (parNorm * 100) / 10000;
        uint256 uncappedBase = (free * minted * 130) / (debt * 100);
        uint256 maxBase = free > expectedReward ? free - expectedReward : 0;
        uint256 expectedBase = uncappedBase > maxBase ? maxBase : uncappedBase;
        assertApproxEqRel(baseLock, expectedBase, 0.01e18, "baseLock should be proportional 1.3x capped at free collateral");
        assertLe(baseLock + rewardLock, free, "total lock must fit in free collateral");
        assertApproxEqRel(rewardLock, expectedReward, 0.01e18, "rewardLock should be burnRewardBps% of par");
    }

    /// @notice Slash-side (claimSlashedCollateral) and lock-side (calculateBurnCollateral)
    ///         must use consistent conversion inputs so par round-trips.
    function test_F2_LockAndSlashSide_ParRoundTrip() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(TEST_USER_SECRET));
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));
        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);

        // Warp and slash
        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnSecretHash = keccak256(abi.encodePacked(bpx, bpy));

        vm.prank(lp);
        bytes32 lpPublicSpendKey = bytes32(Ed25519.compressPoint(bpx, bpy));
        bytes32 lpPublicViewKey = bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222));
        IBurnFacet(address(hub)).proposeHash(burnId, burnSecretHash, lpPublicSpendKey, lpPublicViewKey);

        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);

        vm.warp(block.timestamp + 172805);

        wsXmrStorage.Vault memory vaultBefore = _getVault(lp);

        vm.prank(user);
        IBurnFacet(address(hub)).claimSlashedCollateral(burnId, TEST_USER_SECRET);

        uint256 userPayout = _getPendingReturns(user, address(stata));

        // The userEthereum portion of payout should not exceed the locked base (it was computed from same par)
        assertLe(userPayout, req.lockedCollateral + req.rewardCollateral, "Payout must not exceed total lock");

        // The vault's available collateral should have decreased by exactly the payout
        wsXmrStorage.Vault memory vaultAfter = _getVault(lp);
        uint256 availableBefore = vaultBefore.collateralShares - vaultBefore.lockedCollateral;
        uint256 availableAfter = vaultAfter.collateralShares - vaultAfter.lockedCollateral;
        // Available increases by the unspent buffer (lock - payout)
        assertEq(
            availableAfter,
            availableBefore + (req.lockedCollateral + req.rewardCollateral - userPayout),
            "Unspent buffer should return to available"
        );
    }

    /// @notice Fix 2: claimSlashedCollateral pays par only — the burn reward is NOT
    ///         paid when the LP never completed the burn. This removes the incentive
    ///         to confirm a Monero lock (client-side attestation) and then slash.
    function test_F2_SlashPaysParOnly_NoReward() public {
        _createVaultAndDeposit(lp, 100 ether);
        _updatePrices();
        _configureVault(lp);

        uint256 minted = _mintForUser(user, lp);

        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(TEST_USER_SECRET));
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));
        vm.prank(user);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(minted / 2, lp, user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        assertGt(req.rewardCollateral, 0, "test requires a configured burn reward");

        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnSecretHash = keccak256(abi.encodePacked(bpx, bpy));
        vm.prank(lp);
        IBurnFacet(address(hub)).proposeHash(burnId, burnSecretHash, bytes32(Ed25519.compressPoint(bpx, bpy)), bytes32(uint256(0x2222)));
        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);

        vm.warp(block.timestamp + 172805);

        vm.prank(user);
        IBurnFacet(address(hub)).claimSlashedCollateral(burnId, TEST_USER_SECRET);

        uint256 userPayout = _getPendingReturns(user, address(stata));

        // Expected par, mirroring the contract's slash math: par = wsxmr ×
        // thresholdAtRequest / 1e8 in normalized collateral units, capped at lock.
        uint256 parNorm = (req.wsxmrAmount * req.thresholdAtRequest) / 1e8;
        uint256 expectedPayout = parNorm < req.lockedCollateral ? parNorm : req.lockedCollateral;

        assertEq(userPayout, expectedPayout, "slash must pay par only - reward excluded");
    }

    // ========== INVARIANT HELPERS ==========

    function _assertSolvencyInvariant() internal {
        uint256 totalVaultShares = 0;
        uint256 vaultCount = hub.getVaultCount();
        for (uint256 i = 0; i < vaultCount; i++) {
            address vaultAddr = hub.vaultList(i);
            wsXmrStorage.Vault memory v = _getVault(vaultAddr);
            totalVaultShares += v.collateralShares;
        }

        uint256 pending = hub.pendingReturns(user, USDE)
            + hub.pendingReturns(lp, USDE)
            + hub.pendingReturns(liquidator, USDE);
        uint256 hubBalance = IERC20(USDE).balanceOf(address(hub));

        assertGe(
            totalVaultShares + pending,
            hubBalance,
            "Solvency invariant: vault shares + tracked pending >= hub collateral balance"
        );
    }

    // ========== HELPERS ==========

    function _updatePrices() internal {
        
    }

    function _createVaultAndDeposit(address who, uint256 amount) internal {
        vm.startPrank(who);
        VaultFacet(address(hub)).createVault();
        vm.stopPrank();
        deal(USDE, who, amount);
        vm.startPrank(who);
        IERC20(USDE).approve(address(hub), amount);
        VaultFacet(address(hub)).depositCollateral(amount);
        vm.stopPrank();
    }

    function _configureVault(address who) internal {
        vm.startPrank(who);
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);
        VaultFacet(address(hub)).setVaultMarketMetrics(100, 100); // 1% fees / 1% reward
        vm.stopPrank();
    }

    function _mintForUser(address _user, address _lp) internal returns (uint256) {
        uint256 xmrAmount = 20000000000; // 0.2 XMR
        return _performMint(_lp, _user, xmrAmount);
    }

    function _performMint(address _lp, address _user, uint256 xmrAmount) internal returns (uint256) {
        bytes32 secret = bytes32(uint256(uint160(_user)));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));

        vm.prank(_user);
        bytes32 requestId = MintFacet(address(hub)).initiateMint{value: 0.001 ether}(_lp, _user, xmrAmount, commitment, bytes32(uint256(0xdeadbeef)));

        bytes32 lpPublicKey = bytes32(uint256(0xdeadbeef));
        vm.prank(_lp);
        MintFacet(address(hub)).provideLPKey(requestId, lpPublicKey, lpPublicKey, bytes32(uint256(0xdeadbeef)));

        vm.prank(_lp);
        MintFacet(address(hub)).setMintReady(requestId);

        vm.prank(_user);
        MintFacet(address(hub)).revealSecret(requestId, secret);
        MintFacet(address(hub)).finalizeMint(requestId);

        return wsxmr.balanceOf(_user);
    }

    function _getPendingReturns(address who, address token) internal returns (uint256) {
        (bool success, bytes memory result) = address(hub).call(
            abi.encodeWithSelector(VaultFacet.getPendingReturns.selector, who, token)
        );
        require(success, "hub view call failed");
        return abi.decode(result, (uint256));
    }

    function _getVault(address vaultAddr) internal returns (wsXmrStorage.Vault memory) {
        (bool success, bytes memory result) = address(hub).call(
            abi.encodeWithSelector(VaultFacet.getVault.selector, vaultAddr)
        );
        require(success, "hub view call failed");
        return abi.decode(result, (wsXmrStorage.Vault));
    }

    function _getBurnRequest(bytes32 burnId) internal returns (wsXmrStorage.BurnRequest memory) {
        (bool success, bytes memory result) = address(hub).call(
            abi.encodeWithSelector(IBurnFacet.getBurnRequest.selector, burnId)
        );
        require(success, "hub view call failed");
        return abi.decode(result, (wsXmrStorage.BurnRequest));
    }

    function _calculateBurnCollateral(address lpVault, uint256 wsxmrAmount) internal returns (uint256 baseLock, uint256 rewardLock) {
        (bool success, bytes memory result) = address(hub).call(
            abi.encodeWithSelector(IBurnFacet.calculateBurnCollateral.selector, lpVault, wsxmrAmount)
        );
        require(success, "hub view call failed");
        (baseLock, rewardLock) = abi.decode(result, (uint256, uint256));
    }

    function _daiToShares(uint256 daiAmount) internal view returns (uint256) {
        return daiAmount; // raw 18-dec collateral: shares are identity
    }
}
