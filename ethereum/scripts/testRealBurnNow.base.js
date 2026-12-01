#!/usr/bin/env node
/**
 * Real-XMR burn rehearsal on Base mainnet.
 *
 * The VPS LP daemon proposes burn keys and sends real XMR. This script acts as
 * the user: requests the burn, independently scans the shared Monero output,
 * confirms the lock, then waits for daemon settlement.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
process.env.MONERO_DAEMON_URLS = process.env.MONERO_DAEMON_URLS || 'http://xmr-node.cakewallet.com:18081';

const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { HUB_ADDRESS, WSXMR_ADDRESS, ED25519_HELPER, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

const BURN_STATUS = ['INVALID', 'REQUESTED', 'PROPOSED', 'COMMITTED', 'COMPLETED', 'SLASHED', 'CANCELLED'];
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function scalarLeHex(secretBytes) {
    const n = BigInt(ethers.utils.hexlify(secretBytes)) % ED25519_L;
    return Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse().toString('hex');
}
function saveState(state) {
    const dir = path.join(__dirname, '../../artifacts/live-test-logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `real-burn-${state.requestId || 'pending'}.json`);
    fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return file;
}

async function main() {
    if (!process.env.PRIVATE_KEY) throw new Error('PRIVATE_KEY environment variable not set');
    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

    const hubAbi = [
        'function requestBurn(uint256 wsxmrAmount, address lpVault, address burnRecipient, bytes32 claimCommitment, bytes32 userPublicKey, bytes32 userViewKey) external returns (bytes32)',
        'function confirmMoneroLock(bytes32 requestId) external',
        'function getBurnRequest(bytes32 requestId) external view returns (tuple(bytes32 requestId, address user, address lpVault, uint256 wsxmrAmount, uint256 xmrAmount, uint256 lockedCollateral, uint256 rewardCollateral, bytes32 secretHash, uint256 deadline, uint256 vaultLiquidationNonce, uint256 normalizedDebtAmount, uint8 status, address issuerVault, bytes32 userClaimCommitment, bytes32 userPublicKey, bytes32 userViewKey, uint256 thresholdAtRequest, bytes32 revealedSecret))',
        'event HashProposed(bytes32 indexed requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey)'
    ];
    const erc20Abi = [
        'function balanceOf(address) external view returns (uint256)',
        'function approve(address spender, uint256 amount) external returns (bool)',
        'function totalSupply() external view returns (uint256)'
    ];
    const ed25519HelperAbi = [
        'function computeCommitment(bytes32 secret) external view returns (bytes32)',
        'function scalarMultBase(uint256 scalar) external view returns (uint256 x, uint256 y)',
        'function compressPublicKey(uint256 px, uint256 py) external pure returns (uint256)'
    ];

    const hub = new ethers.Contract(HUB_ADDRESS, hubAbi, wallet);
    const wsxmr = new ethers.Contract(WSXMR_ADDRESS, erc20Abi, wallet);
    const ed25519Helper = new ethers.Contract(ED25519_HELPER, ed25519HelperAbi, provider);

    const burnAmount = ethers.BigNumber.from(process.env.TEST_REAL_BURN_WSXMR || '25000'); // raw wsXMR units, default 0.00025
    const balance = await wsxmr.balanceOf(wallet.address);
    console.log('Real XMR burn rehearsal — Base');
    console.log('Wallet:', wallet.address);
    console.log('wsXMR balance:', ethers.utils.formatUnits(balance, 8), 'burn amount:', ethers.utils.formatUnits(burnAmount, 8));
    if (balance.lt(burnAmount)) throw new Error('Insufficient wsXMR balance for requested burn');

    const userSecret = ethers.utils.randomBytes(32);
    const viewSecret = ethers.utils.randomBytes(32);
    const commitment = await ed25519Helper.computeCommitment(userSecret);
    const [spendX, spendY] = await ed25519Helper.scalarMultBase(ethers.BigNumber.from(userSecret));
    const spendCompressed = await ed25519Helper.compressPublicKey(spendX, spendY);
    const userPublicKey = ethers.utils.hexZeroPad(spendCompressed.toHexString(), 32);
    const [viewX, viewY] = await ed25519Helper.scalarMultBase(ethers.BigNumber.from(viewSecret));
    const viewCompressed = await ed25519Helper.compressPublicKey(viewX, viewY);
    const userViewKey = ethers.utils.hexZeroPad(viewCompressed.toHexString(), 32);

    console.log('\nStep 1: requestBurn');
    await (await wsxmr.approve(HUB_ADDRESS, burnAmount, { gasLimit: 100000 })).wait();
    const requestId = await hub.callStatic.requestBurn(burnAmount, wallet.address, wallet.address, commitment, userPublicKey, userViewKey);
    const requestTx = await hub.requestBurn(burnAmount, wallet.address, wallet.address, commitment, userPublicKey, userViewKey, { gasLimit: 800000 });
    const requestReceipt = await requestTx.wait();
    const state = {
        requestId,
        userSecret: ethers.utils.hexlify(userSecret),
        viewSecret: ethers.utils.hexlify(viewSecret),
        userPublicKey,
        userViewKey,
        burnAmount: burnAmount.toString(),
        requestTx: requestTx.hash,
        createdAt: new Date().toISOString(),
    };
    console.log('  tx:', requestTx.hash);
    console.log('  request:', requestId);
    console.log('  state file:', saveState(state));

    console.log('\nStep 2: waiting for LP daemon proposeHash');
    let req = await hub.getBurnRequest(requestId);
    const proposeDeadline = Date.now() + Number(process.env.REAL_BURN_PROPOSE_TIMEOUT_MS || 15 * 60 * 1000);
    while (Number(req.status) < 2 && Date.now() < proposeDeadline) {
        await sleep(5000);
        req = await hub.getBurnRequest(requestId);
    }
    if (Number(req.status) < 2) throw new Error('LP daemon did not propose burn within the configured timeout');
    console.log('  status:', BURN_STATUS[Number(req.status)]);

    // Query backwards in small chunks. A single requestBlock→latest getLogs call
    // intermittently times out on public Base RPCs even when the range is small.
    const filter = hub.filters.HashProposed(requestId);
    const latestBlock = await provider.getBlockNumber();
    let events = [];
    for (let end = latestBlock; end >= requestReceipt.blockNumber && !events.length; end -= 400) {
        const start = Math.max(requestReceipt.blockNumber, end - 399);
        try {
            events = await hub.queryFilter(filter, start, end);
        } catch (err) {
            console.log(`  event scan ${start}-${end} error: ${err.message}`);
        }
    }
    if (!events.length) throw new Error('HashProposed event not found');
    const lpPublicSpendKey = events[events.length - 1].args.lpPublicSpendKey;
    const { computeBurnAddress } = await import('../../lp-server-js/moneroCrypto.js');
    const sharedAddress = await computeBurnAddress(userPublicKey, userViewKey, lpPublicSpendKey);
    state.sharedAddress = sharedAddress;
    state.xmrAmount = req.xmrAmount.toString();
    saveState(state);
    console.log('  shared address:', sharedAddress);
    console.log('  expected XMR:', ethers.utils.formatUnits(req.xmrAmount, 12));

    console.log('\nStep 3: scanning Monero for LP transfer');
    const { scanDepositViaDaemon, getDaemonHeight } = await import('../../lp-server-js/moneroWallet.js');
    const viewKeyLe = scalarLeHex(viewSecret);
    const minConfs = Number(process.env.REAL_BURN_MIN_CONFIRMATIONS || 1);
    const scanDeadline = Date.now() + Number(process.env.REAL_BURN_SCAN_TIMEOUT_MS || 30 * 60 * 1000);
    let found = null;
    let scanFrom = Math.max(0, (await getDaemonHeight()) - 30);
    while (Date.now() < scanDeadline) {
        const tip = await getDaemonHeight();
        const txs = await scanDepositViaDaemon(sharedAddress, viewKeyLe, scanFrom, tip).catch(err => {
            console.log('  scan error:', err.message);
            return [];
        });
        for (const tx of txs) {
            const amount = BigInt(tx.amount || 0);
            const expected = BigInt(req.xmrAmount.toString());
            const diff = amount > expected ? amount - expected : expected - amount;
            const diffBps = expected ? Number(diff * 10000n / expected) : 99999;
            const confirmations = tx.height > 0 && tip > tx.height ? tip - tx.height : 0;
            if (diffBps <= 300) {
                console.log(`  candidate tx=${tx.txid} amount=${amount} height=${tx.height} confirmations=${confirmations}`);
                if (confirmations >= minConfs) { found = { ...tx, confirmations }; break; }
            }
        }
        if (found) break;
        scanFrom = Math.max(scanFrom, tip - 10);
        await sleep(30000);
    }
    if (!found) throw new Error('Timed out waiting for LP Monero transfer');
    state.moneroTxHash = found.txid;
    saveState(state);
    console.log('  confirmed Monero tx:', found.txid);

    console.log('\nStep 4: confirmMoneroLock');
    const confirmTx = await hub.confirmMoneroLock(requestId, { gasLimit: 500000 });
    await confirmTx.wait();
    state.confirmTx = confirmTx.hash;
    saveState(state);
    console.log('  tx:', confirmTx.hash);

    console.log('\nStep 5: waiting for LP daemon settlement');
    const settleDeadline = Date.now() + 8 * 60 * 1000;
    let status = Number((await hub.getBurnRequest(requestId)).status);
    while (status !== 4 && Date.now() < settleDeadline) {
        if (status === 5 || status === 6) throw new Error(`Burn ended as ${BURN_STATUS[status]}`);
        await sleep(5000);
        status = Number((await hub.getBurnRequest(requestId)).status);
    }
    if (status !== 4) throw new Error('Timed out waiting for burn settlement');
    state.completedAt = new Date().toISOString();
    saveState(state);

    console.log('\nREAL BURN COMPLETE');
    console.log('  final wsXMR balance:', ethers.utils.formatUnits(await wsxmr.balanceOf(wallet.address), 8));
    console.log('  total supply:', ethers.utils.formatUnits(await wsxmr.totalSupply(), 8));
    console.log('  explorer:', EXPLORER + '/tx/' + confirmTx.hash);
}

main().catch(err => { console.error(err); process.exit(1); });
