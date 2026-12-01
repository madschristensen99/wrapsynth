#!/usr/bin/env node
/**
 * Resume an interrupted real-XMR burn rehearsal after the user-side script has
 * already broadcast requestBurn. Uses the persisted user state file and reads
 * HashProposed directly from the propose transaction receipt, avoiding broad
 * eth_getLogs scans on rate-limited public Base RPCs.
 *
 * Usage:
 *   BASE_DEPLOYMENT_MANIFEST=/path/to/base-alpha-deployment.json \
 *   node scripts/resumeRealBurn.base.js <requestId> [proposeTxHash]
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
process.env.MONERO_DAEMON_URLS = process.env.MONERO_DAEMON_URLS || 'http://xmr-node.cakewallet.com:18081';

const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { HUB_ADDRESS, WSXMR_ADDRESS, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

const BURN_STATUS = ['INVALID', 'REQUESTED', 'PROPOSED', 'COMMITTED', 'COMPLETED', 'SLASHED', 'CANCELLED'];
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
function scalarLeHex(secretBytes) {
    const n = BigInt(ethers.utils.hexlify(secretBytes)) % ED25519_L;
    return Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse().toString('hex');
}
function statePathFor(requestId) {
    return path.join(__dirname, '../../artifacts/live-test-logs', `real-burn-${requestId}.json`);
}
function saveState(state) {
    const file = statePathFor(state.requestId);
    fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return file;
}

async function main() {
    const requestId = process.argv[2];
    let proposeTxHash = process.argv[3] || null;
    if (!requestId) throw new Error('usage: node scripts/resumeRealBurn.base.js <requestId> [proposeTxHash]');
    if (!process.env.PRIVATE_KEY) throw new Error('PRIVATE_KEY environment variable not set');

    const stateFile = statePathFor(requestId);
    if (!fs.existsSync(stateFile)) throw new Error(`missing user state file: ${stateFile}`);
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    const hub = new ethers.Contract(HUB_ADDRESS, [
        'function confirmMoneroLock(bytes32 requestId) external',
        'function getBurnRequest(bytes32 requestId) external view returns (tuple(bytes32 requestId, address user, address lpVault, uint256 wsxmrAmount, uint256 xmrAmount, uint256 lockedCollateral, uint256 rewardCollateral, bytes32 secretHash, uint256 deadline, uint256 vaultLiquidationNonce, uint256 normalizedDebtAmount, uint8 status, address issuerVault, bytes32 userClaimCommitment, bytes32 userPublicKey, bytes32 userViewKey, uint256 thresholdAtRequest, bytes32 revealedSecret))',
        'event HashProposed(bytes32 indexed requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey)'
    ], wallet);
    const wsxmr = new ethers.Contract(WSXMR_ADDRESS, [
        'function balanceOf(address) view returns (uint256)',
        'function totalSupply() view returns (uint256)'
    ], provider);

    let req = await hub.getBurnRequest(requestId);
    if (Number(req.status) < 2) throw new Error(`burn is not proposed yet (status=${BURN_STATUS[Number(req.status)]})`);
    if (Number(req.status) >= 3) {
        console.log('burn is already committed/completed; status:', BURN_STATUS[Number(req.status)]);
    }

    if (!proposeTxHash) {
        // The LP daemon logs the exact hash, but when it is unavailable fall back
        // to a small reverse block scan using several well-separated windows.
        const filter = hub.filters.HashProposed(requestId);
        const latest = await provider.getBlockNumber();
        const from = latest - 3000;
        let foundEvent = null;
        for (let end = latest; end >= from && !foundEvent; end -= 50) {
            const start = Math.max(from, end - 49);
            try {
                const events = await hub.queryFilter(filter, start, end);
                if (events.length) foundEvent = events[events.length - 1];
            } catch (err) {
                console.log(`event scan ${start}-${end} failed: ${err.message}`);
            }
        }
        if (!foundEvent) throw new Error('HashProposed event not found; pass proposeTxHash explicitly');
        proposeTxHash = foundEvent.transactionHash;
    }

    const receipt = await provider.getTransactionReceipt(proposeTxHash);
    if (!receipt || receipt.status !== 1) throw new Error(`propose receipt missing/failed: ${proposeTxHash}`);
    const topic = ethers.utils.id('HashProposed(bytes32,bytes32,bytes32,bytes32)');
    const log = receipt.logs.find(l => l.topics[0] === topic && l.topics[1].toLowerCase() === requestId.toLowerCase());
    if (!log) throw new Error('HashProposed log not found in propose transaction receipt');
    const [, lpPublicSpendKey] = ethers.utils.defaultAbiCoder.decode(['bytes32', 'bytes32', 'bytes32'], log.data);

    const { computeBurnAddress } = await import('../../lp-server-js/moneroCrypto.js');
    const sharedAddress = state.sharedAddress || await computeBurnAddress(state.userPublicKey, state.userViewKey, lpPublicSpendKey);
    state.requestId = requestId;
    state.sharedAddress = sharedAddress;
    state.proposeTxHash = proposeTxHash;
    state.xmrAmount = req.xmrAmount.toString();
    saveState(state);
    console.log('shared address:', sharedAddress);
    console.log('expected XMR:', ethers.utils.formatUnits(req.xmrAmount, 12));

    const { scanDepositViaDaemon, scanMempoolViaDaemon, getDaemonHeight } = await import('../../lp-server-js/moneroWallet.js');
    const viewKeyLe = scalarLeHex(state.viewSecret);
    const scanDeadline = Date.now() + Number(process.env.REAL_BURN_SCAN_TIMEOUT_MS || 30 * 60 * 1000);
    const minConfs = Number(process.env.REAL_BURN_MIN_CONFIRMATIONS || 1);
    let found = null;
    let scanFrom = Math.max(0, (await getDaemonHeight()) - 20);

    while (Date.now() < scanDeadline) {
        const tip = await getDaemonHeight();
        try {
            const poolTxs = await scanMempoolViaDaemon(sharedAddress, viewKeyLe);
            for (const tx of poolTxs) {
                if (tx.amount != null) console.log(`mempool candidate tx=${tx.txid} amount=${tx.amount}`);
            }
        } catch (err) {
            if (!state.mempoolWarningPrinted) {
                console.log('mempool scan unavailable:', err.message);
                state.mempoolWarningPrinted = true;
                saveState(state);
            }
        }

        const txs = await scanDepositViaDaemon(sharedAddress, viewKeyLe, scanFrom, tip).catch(err => {
            console.log('scan error:', err.message);
            return [];
        });
        for (const tx of txs) {
            const amount = BigInt(tx.amount || 0);
            const expected = BigInt(req.xmrAmount.toString());
            const diff = amount > expected ? amount - expected : expected - amount;
            const diffBps = expected ? Number(diff * 10000n / expected) : 99999;
            const confirmations = tx.height > 0 && tip > tx.height ? tip - tx.height : 0;
            console.log(`candidate tx=${tx.txid} amount=${amount} height=${tx.height} confirmations=${confirmations}`);
            if (diffBps <= 300 && confirmations >= minConfs) { found = { ...tx, confirmations }; break; }
        }
        if (found) break;
        scanFrom = Math.max(scanFrom, tip - 10);
        await sleep(20000);
    }
    if (!found) throw new Error('timed out waiting for LP Monero transfer');
    state.moneroTxHash = found.txid;
    saveState(state);
    console.log('confirmed Monero tx:', found.txid);

    req = await hub.getBurnRequest(requestId);
    if (Number(req.status) === 2) {
        console.log('confirming Monero lock...');
        const confirmTx = await hub.confirmMoneroLock(requestId, { gasLimit: 500000 });
        await confirmTx.wait();
        state.confirmTx = confirmTx.hash;
        saveState(state);
        console.log('confirm tx:', confirmTx.hash, `${EXPLORER}/tx/${confirmTx.hash}`);
    }

    const settleDeadline = Date.now() + 10 * 60 * 1000;
    let status = Number((await hub.getBurnRequest(requestId)).status);
    while (status !== 4 && Date.now() < settleDeadline) {
        if (status === 5 || status === 6) throw new Error(`burn ended as ${BURN_STATUS[status]}`);
        await sleep(5000);
        status = Number((await hub.getBurnRequest(requestId)).status);
    }
    if (status !== 4) throw new Error('timed out waiting for burn settlement');
    state.completedAt = new Date().toISOString();
    saveState(state);

    console.log('\nREAL BURN COMPLETE');
    console.log('final wsXMR balance:', ethers.utils.formatUnits(await wsxmr.balanceOf(wallet.address), 8));
    console.log('total supply:', ethers.utils.formatUnits(await wsxmr.totalSupply(), 8));
}

main().catch(err => { console.error(err); process.exit(1); });
