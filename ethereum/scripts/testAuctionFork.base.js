#!/usr/bin/env node
/**
 * Fork-only liquidation/auction smoke test for the live Base deployment.
 *
 * This intentionally unwinds the operator's co-LP positions on the fork so the
 * bidder can acquire enough wsXMR to settle the vault debt, then performs:
 *   kick → time warp through grace/open-delay → whole-debt bid → settlement checks
 *
 * HARD GUARD: refuses non-local RPCs. Never run this against mainnet.
 *
 * Usage:
 *   anvil --fork-url https://base-rpc.publicnode.com --chain-id 8453 --port 18545
 *   BASE_RPC_URL=http://127.0.0.1:18545 ALLOW_FORK_AUCTION_TEST=1  *     AUCTION_TEST_EXTRA_WSXMR_SOURCES=<external-coLP-user>  *     node scripts/testAuctionFork.base.js
 *
 * AUCTION_TEST_SCAN_USERS=1 optionally discovers external users from recent
 * CoLPDeployed logs, but free Base RPCs often enforce tiny eth_getLogs ranges.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { HUB_ADDRESS, WSXMR_ADDRESS, COLLATERAL_ADDRESS, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

const VAULT_TUPLE =
    'tuple(address lpAddress, uint256 collateralShares, uint256 lockedCollateral, ' +
    'uint256 normalizedDebt, uint256 pendingDebt, uint256 thresholdSharesPerWsxmr, ' +
    'uint256 maxMintWsxmr, uint256 mintGriefingDeposit, uint16 mintFeeBps, ' +
    'uint16 burnRewardBps, uint256 liquidationNonce, uint256 mintNonce, ' +
    'uint256 minBurnAmount, bool active, uint256 deployedCollateral, ' +
    'uint256 deployedWsxmr, uint16 maxCoLPRangeBps, uint256 mintTimeoutBlocks, ' +
    'uint256 burnTimeoutBlocks, uint256 pendingMintCount, uint256 maxDebtWsxmr, ' +
    'uint256 interLPPayableTotal, uint256 interLPReceivableTotal)';
const POSITION_TUPLE = 'tuple(address vaultOwner, address user, uint256 collateralOriginal, uint256 wsxmrOriginal, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 createdAt, bool oracleEligible, uint256 unbondingStart)';
const USDC_WHALE = '0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb'; // large Morpho/USDC holder; fork impersonation only

function fmtWsxmr(x) { return ethers.utils.formatUnits(x, 8); }
function fmtUsdc(x) { return ethers.utils.formatUnits(x, 6); }

async function main() {
    if (!process.env.PRIVATE_KEY) throw new Error('PRIVATE_KEY environment variable not set');
    if (process.env.ALLOW_FORK_AUCTION_TEST !== '1') throw new Error('set ALLOW_FORK_AUCTION_TEST=1 for the fork test');
    if (!/127\.0\.0\.1|localhost/.test(RPC_URL)) throw new Error(`refusing non-local RPC ${RPC_URL}`);

    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

    // Anvil can forward a just-broadcast transaction receipt lookup to the fork
    // upstream before the local block is visible. Public archive endpoints often
    // reject that with 403/429, so retry locally instead of treating it as fatal.
    async function waitTx(tx) {
        for (let attempt = 0; attempt < 80; attempt++) {
            try {
                const receipt = await provider.getTransactionReceipt(tx.hash);
                if (receipt) {
                    if (receipt.status === 0) throw new Error(`transaction reverted: ${tx.hash}`);
                    return receipt;
                }
            } catch (err) {
                if (attempt >= 79) throw err;
            }
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        throw new Error(`transaction receipt not found: ${tx.hash}`);
    }

    const hubAbi = [
        `function getVault(address lpAddress) external view returns (${VAULT_TUPLE})`,
        'function globalDebtIndex() external view returns (uint256)',
        'function getUserPositions(address user) external view returns (uint256[])',
        `function getPositionMetadata(uint256 tokenId) external view returns (${POSITION_TUPLE})`,
        'function unwindCoLP(uint256 tokenId, uint256 deadline) external',
        'function withdrawReturns(address token) external',
        'function getPendingReturns(address user, address token) external view returns (uint256)',
        'function auctionState(address lpVault) external view returns (bool active, uint8 phase, uint256 xBps, uint256 offeredCollateral, uint256 bond, address kicker, uint256 auctionEnd, bool frozen)',
        'function kick(address lpVault) external',
        'function bid(address lpVault) external',
        'function openAuction(address lpVault) external',
        'function kickBondMin() external view returns (uint256)',
        'event CoLPDeployed(address indexed vault, address indexed user, uint256 indexed tokenId, uint256 collateralAmount, uint256 wsxmrAmount, uint16 rangeBps)',
        'event KickStarted(address indexed vault, address indexed kicker, uint256 bond, uint256 auctionEnd)',
        'event AuctionOpened(address indexed vault, uint256 offeredCollateral)',
        'event AuctionSettled(address indexed vault, address indexed bidder, uint256 debtCleared, uint256 clearingXBps, uint256 bidderCollateral, uint256 kickerPayout, bool wrongfulKick)',
    ];
    const erc20Abi = [
        'function balanceOf(address) external view returns (uint256)',
        'function allowance(address owner, address spender) external view returns (uint256)',
        'function approve(address spender, uint256 amount) external returns (bool)',
        'function transfer(address to, uint256 amount) external returns (bool)',
    ];
    const hub = new ethers.Contract(HUB_ADDRESS, hubAbi, wallet);
    const wsxmr = new ethers.Contract(WSXMR_ADDRESS, erc20Abi, wallet);
    const usdc = new ethers.Contract(COLLATERAL_ADDRESS, erc20Abi, wallet);

    console.log('Fork liquidation/auction smoke — Base');
    console.log('wallet/vault/kicker/bidder:', wallet.address);
    const vault0 = await hub.getVault(wallet.address);
    if (!vault0.active) throw new Error('operator vault not active on fork');
    const index0 = await hub.globalDebtIndex();
    const debt0 = vault0.normalizedDebt.mul(index0).div(ethers.utils.parseEther('1'));
    if (debt0.isZero()) throw new Error('operator vault has no debt on fork; nothing to auction');
    console.log('initial debt:', fmtWsxmr(debt0), 'wsXMR');

    // Bond funding. The kick bond is intentionally significant; borrow it from
    // a USDC whale by impersonation on the local fork only.
    const whaleFunding = ethers.utils.parseUnits('60', 6);
    if ((await usdc.balanceOf(wallet.address)).lt(whaleFunding)) {
        await provider.send('anvil_setBalance', [USDC_WHALE, '0x2386f26fc10000']); // 0.01 ETH for fork gas
        await provider.send('anvil_impersonateAccount', [USDC_WHALE]);
        const whale = provider.getSigner(USDC_WHALE);
        const whaleUsdc = new ethers.Contract(COLLATERAL_ADDRESS, erc20Abi, whale);
        const whaleBalance = await whaleUsdc.balanceOf(USDC_WHALE);
        if (whaleBalance.lt(whaleFunding)) throw new Error('fork USDC whale has insufficient balance');
        const fundTx = await whaleUsdc.transfer(wallet.address, whaleFunding);
        await waitTx(fundTx);
        await provider.send('anvil_stopImpersonatingAccount', [USDC_WHALE]);
        console.log('fork whale-funded USDC for kick bond:', fmtUsdc(whaleFunding));
    }

    // Discover external co-LP users from historical deployment events. On the
    // fork we may impersonate them solely to unwind/return their wsXMR leg to
    // the test bidder; this is impossible on mainnet and is why the script is
    // hard-guarded to local RPCs.
    const currentBlock = await provider.getBlockNumber();
    const scanFrom = Math.max(0, currentBlock - parseInt(process.env.AUCTION_TEST_SCAN_BLOCKS || '15000', 10));
    const externalUsers = new Set((process.env.AUCTION_TEST_EXTRA_WSXMR_SOURCES || '')
        .split(',').map(x => x.trim()).filter(Boolean).map(x => ethers.utils.getAddress(x)));
    // Optional backwards scan. It is disabled by default because free Base RPCs
    // severely limit eth_getLogs ranges; operators can instead pass
    // AUCTION_TEST_EXTRA_WSXMR_SOURCES for known live co-LP users.
    if (process.env.AUCTION_TEST_SCAN_USERS === '1') {
        for (let end = currentBlock; end > scanFrom; end -= 4000) {
            const start = Math.max(scanFrom, end - 3999);
            const events = await hub.queryFilter(hub.filters.CoLPDeployed(wallet.address), start, end);
            for (const event of events) {
                const user = event.args.user;
                if (user.toLowerCase() !== wallet.address.toLowerCase()) externalUsers.add(ethers.utils.getAddress(user));
            }
        }
    }

    async function drainExternalWsxmr(user) {
        await provider.send('anvil_setBalance', [user, '0x2386f26fc10000']);
        await provider.send('anvil_impersonateAccount', [user]);
        const signer = provider.getSigner(user);
        const userHub = new ethers.Contract(HUB_ADDRESS, hubAbi, signer);
        const userWsxmr = new ethers.Contract(WSXMR_ADDRESS, erc20Abi, signer);
        const userPositions = await userHub.getUserPositions(user);
        for (const tokenIdBn of userPositions) {
            const tokenId = tokenIdBn.toString();
            const meta = await userHub.getPositionMetadata(tokenId);
            if (meta.vaultOwner.toLowerCase() !== wallet.address.toLowerCase() || meta.oracleEligible) continue;
            const latest = await provider.getBlock('latest');
            const tx = await userHub.unwindCoLP(tokenId, Number(latest.timestamp) + 1800, { gasLimit: 1800000 });
            console.log(`  external unwind ${tokenId} from ${user}:`, tx.hash);
            await waitTx(tx);
        }
        const pending = await userHub.getPendingReturns(user, WSXMR_ADDRESS);
        if (pending.gt(0)) {
            const tx = await userHub.withdrawReturns(WSXMR_ADDRESS, { gasLimit: 300000 });
            await waitTx(tx);
        }
        const balance = await userWsxmr.balanceOf(user);
        if (balance.gt(0)) {
            const tx = await userWsxmr.transfer(wallet.address, balance);
            console.log(`  external wsXMR transfer from ${user}:`, tx.hash, fmtWsxmr(balance));
            await waitTx(tx);
        }
        await provider.send('anvil_stopImpersonatingAccount', [user]);
    }

    // Unwind normal co-LP positions before the kick so the vault's wsXMR share
    // burns down debt and the user share becomes available for the auction bid.
    const positions = await hub.getUserPositions(wallet.address);
    console.log('co-LP positions to unwind on fork:', positions.map(x => x.toString()).join(',') || '(none)');
    for (const tokenIdBn of positions) {
        const tokenId = tokenIdBn.toString();
        const meta = await hub.getPositionMetadata(tokenId);
        if (meta.oracleEligible) {
            console.log(`  skipping oracle-eligible position ${tokenId} (requires unbonding)`);
            continue;
        }
        const latest = await provider.getBlock('latest');
        const tx = await hub.unwindCoLP(tokenId, Number(latest.timestamp) + 1800, { gasLimit: 1800000 });
        console.log(`  unwind ${tokenId}:`, tx.hash);
        await waitTx(tx);
    }
    for (const [token, label, decimals] of [[WSXMR_ADDRESS, 'wsXMR', 8], [COLLATERAL_ADDRESS, 'USDC', 6]]) {
        const pending = await hub.getPendingReturns(wallet.address, token);
        if (pending.gt(0)) {
            const tx = await hub.withdrawReturns(token, { gasLimit: 300000 });
            console.log(`  withdraw pending ${label}:`, tx.hash);
            await waitTx(tx);
        }
    }

    for (const user of externalUsers) {
        await drainExternalWsxmr(user);
    }

    const vault1 = await hub.getVault(wallet.address);
    const index1 = await hub.globalDebtIndex();
    const debt1 = vault1.normalizedDebt.mul(index1).div(ethers.utils.parseEther('1'));
    const wsxmrBalance1 = await wsxmr.balanceOf(wallet.address);
    console.log('post-unwind debt:', fmtWsxmr(debt1), 'wsXMR');
    console.log('post-unwind bidder wsXMR:', fmtWsxmr(wsxmrBalance1));
    if (debt1.isZero()) throw new Error('debt unexpectedly zero after unwind — auction precondition absent');
    if (wsxmrBalance1.lt(debt1)) {
        // A small residual shortage is expected even after unwinding every live
        // co-LP position: position composition/rounding means not all debt units
        // are sitting liquid in the test wallets. On the fork only, emulate a
        // competitive bidder buying that residual supply by writing the ERC-20
        // balance mapping directly (OpenZeppelin ERC20 _balances is slot 0).
        const balanceSlot = ethers.utils.keccak256(
            ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [wallet.address, 0])
        );
        await provider.send('anvil_setStorageAt', [
            WSXMR_ADDRESS,
            balanceSlot,
            ethers.utils.hexZeroPad(debt1.toHexString(), 32),
        ]);
        const toppedUp = await wsxmr.balanceOf(wallet.address);
        console.log('fork storage top-up for residual bidder shortage:', fmtWsxmr(debt1.sub(wsxmrBalance1)), 'wsXMR');
        console.log('post-top-up bidder wsXMR:', fmtWsxmr(toppedUp));
        if (toppedUp.lt(debt1)) {
            throw new Error(`fork storage top-up failed: have ${fmtWsxmr(toppedUp)}, need ${fmtWsxmr(debt1)}`);
        }
    }

    const allowance = await usdc.allowance(wallet.address, HUB_ADDRESS);
    if (allowance.lt(ethers.utils.parseUnits('50', 6))) {
        const approveTx = await usdc.approve(HUB_ADDRESS, ethers.constants.MaxUint256);
        console.log('bond approve tx:', approveTx.hash);
        await waitTx(approveTx);
    }

    const kickTx = await hub.kick(wallet.address, { gasLimit: 1200000 });
    console.log('kick tx:', kickTx.hash);
    const kickReceipt = await waitTx(kickTx);
    let bond = null;
    for (const log of kickReceipt.logs) {
        try {
            const parsed = hub.interface.parseLog(log);
            if (parsed.name === 'KickStarted') bond = parsed.args.bond;
        } catch (_) { /* unrelated */ }
    }
    console.log('kick bond normalized:', bond ? ethers.utils.formatEther(bond) : 'unknown');

    const waitAfterOpenSeconds = parseInt(process.env.AUCTION_TEST_X_WAIT_SECONDS || '43200', 10);
    const totalWarp = 3600 + 1800 + waitAfterOpenSeconds + 10;
    await provider.send('evm_increaseTime', [totalWarp]);
    await provider.send('evm_mine', []);
    console.log(`warped ${totalWarp}s into the auction`);

    const openTx = await hub.openAuction(wallet.address, { gasLimit: 1800000 });
    console.log('openAuction tx:', openTx.hash);
    await waitTx(openTx);

    const stateBefore = await hub.auctionState(wallet.address);
    console.log('auction state before bid:', {
        active: stateBefore.active,
        phase: Number(stateBefore.phase),
        xBps: stateBefore.xBps.toString(),
        offeredCollateral: ethers.utils.formatEther(stateBefore.offeredCollateral),
    });
    if (!stateBefore.active || Number(stateBefore.phase) !== 2) throw new Error('auction is not ACTIVE after time warp');

    const bidTx = await hub.bid(wallet.address, { gasLimit: 2500000 });
    console.log('bid tx:', bidTx.hash);
    console.log(`${EXPLORER}/tx/${bidTx.hash} (fork hash)`);
    const bidReceipt = await waitTx(bidTx);

    let settled = null;
    for (const log of bidReceipt.logs) {
        try {
            const parsed = hub.interface.parseLog(log);
            if (parsed.name === 'AuctionSettled') settled = parsed.args;
        } catch (_) { /* unrelated */ }
    }
    if (!settled) throw new Error('AuctionSettled event not found');
    console.log('AuctionSettled:');
    console.log('  debtCleared:', fmtWsxmr(settled.debtCleared), 'wsXMR');
    console.log('  clearingXBps:', settled.clearingXBps.toString());
    console.log('  bidderCollateral:', fmtUsdc(settled.bidderCollateral), 'USDC');
    console.log('  kickerPayout:', fmtUsdc(settled.kickerPayout), 'USDC');
    console.log('  wrongfulKick:', settled.wrongfulKick);

    const vaultAfter = await hub.getVault(wallet.address);
    const stateAfter = await hub.auctionState(wallet.address);
    const indexAfter = await hub.globalDebtIndex();
    const debtAfter = vaultAfter.normalizedDebt.mul(indexAfter).div(ethers.utils.parseEther('1'));
    console.log('final debt:', fmtWsxmr(debtAfter), 'wsXMR');
    console.log('final auction active:', stateAfter.active, 'frozen:', stateAfter.frozen);
    if (!debtAfter.isZero()) throw new Error('vault debt was not fully cleared');
    if (stateAfter.active || stateAfter.frozen) throw new Error('auction did not resolve cleanly');
    console.log('FORK AUCTION SMOKE PASSED');
}

main().catch(err => { console.error(err); process.exit(1); });
