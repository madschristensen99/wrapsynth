#!/usr/bin/env node
/**
 * Real-XMR mint rehearsal on Base mainnet.
 *
 * Unlike testFullCycleNow.base.js this script does not impersonate the LP side:
 * it initiates as the user, waits for the VPS LP daemon to provide keys, sends
 * real XMR through monero-wallet-rpc, waits for the daemon to setMintReady,
 * then reveals/finalizes as the user.
 *
 * Requires an SSH tunnel or local wallet RPC at MONERO_WALLET_RPC_URL.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { HUB_ADDRESS, WSXMR_ADDRESS, ED25519_HELPER, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

const MINT_STATUS = ['NONE', 'PENDING', 'KEY_PROVIDED', 'READY', 'SECRET_REVEALED', 'COMPLETED', 'CANCELLED'];

async function walletRpc(method, params = {}) {
    const url = process.env.MONERO_WALLET_RPC_URL || 'http://127.0.0.1:18082/json_rpc';
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
    });
    const json = await res.json();
    if (json.error) throw new Error(`${method}: ${json.error.message}`);
    return json.result;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function saveState(state) {
    const dir = path.join(__dirname, '../../artifacts/live-test-logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `real-mint-${state.requestId || 'pending'}.json`);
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
        'function initiateMint(address lpVault, address initiator, uint256 wsxmrAmount, bytes32 claimCommitment, bytes32 userPublicKey) external payable returns (bytes32)',
        'function revealSecret(bytes32 requestId, bytes32 secret) external',
        'function finalizeMint(bytes32 requestId) external',
        'function lpPublicKeys(bytes32 requestId) external view returns (bytes32)',
        'function lpPublicViewKeys(bytes32 requestId) external view returns (bytes32)',
        'function getMintRequest(bytes32 requestId) external view returns (tuple(bytes32 requestId, address initiator, address recipient, address lpVault, uint256 xmrAmount, uint256 wsxmrAmount, uint256 feeAmount, bytes32 claimCommitment, bytes32 userPublicKey, uint256 timeout, uint256 griefingDeposit, uint256 normalizedDebtAmount, uint256 vaultMintNonce, bytes32 lpCommitment, bytes32 revealedSecret, uint8 status, uint256 lockedCollateral, uint256 thresholdAtReady))',
        'function getMintCapacity(address lpVault) external view returns (uint256)',
        'function getVault(address lpAddress) external view returns (tuple(address lpAddress, uint256 collateralShares, uint256 lockedCollateral, uint256 normalizedDebt, uint256 pendingDebt, uint256 thresholdSharesPerWsxmr, uint256 maxMintWsxmr, uint256 mintGriefingDeposit, uint16 mintFeeBps, uint16 burnRewardBps, uint256 liquidationNonce, uint256 mintNonce, uint256 minBurnAmount, bool active, uint256 deployedCollateral, uint256 deployedWsxmr, uint16 maxCoLPRangeBps, uint256 mintTimeoutBlocks, uint256 burnTimeoutBlocks, uint256 pendingMintCount, uint256 maxDebtWsxmr, uint256 interLPPayableTotal, uint256 interLPReceivableTotal))'
    ];
    const erc20Abi = ['function balanceOf(address) external view returns (uint256)', 'function decimals() external view returns (uint8)'];
    const ed25519HelperAbi = [
        'function computeCommitment(bytes32 secret) external view returns (bytes32)',
        'function scalarMultBase(uint256 scalar) external view returns (uint256 x, uint256 y)',
        'function compressPublicKey(uint256 px, uint256 py) external pure returns (uint256)'
    ];

    const hub = new ethers.Contract(HUB_ADDRESS, hubAbi, wallet);
    const wsxmr = new ethers.Contract(WSXMR_ADDRESS, erc20Abi, wallet);
    const ed25519Helper = new ethers.Contract(ED25519_HELPER, ed25519HelperAbi, provider);

    const xmrAmount = ethers.BigNumber.from(process.env.TEST_REAL_XMR_AMOUNT || '500000000'); // 0.0005 XMR default
    const expectedWsXmr = xmrAmount.div(10000);
    const vault = await hub.getVault(wallet.address);
    const capacity = await hub.getMintCapacity(wallet.address);
    console.log('Real XMR mint rehearsal — Base');
    console.log('Wallet/LP vault:', wallet.address);
    console.log('Requested XMR:', ethers.utils.formatUnits(xmrAmount, 12), 'expected wsXMR:', ethers.utils.formatUnits(expectedWsXmr, 8));
    console.log('Vault mint capacity:', ethers.utils.formatUnits(capacity, 8), 'wsXMR');
    if (capacity.lt(expectedWsXmr)) throw new Error('Insufficient vault mint capacity for requested amount');

    const secret = ethers.utils.randomBytes(32);
    const claimCommitment = await ed25519Helper.computeCommitment(secret);
    const [userPubX, userPubY] = await ed25519Helper.scalarMultBase(ethers.BigNumber.from(secret));
    const compressed = await ed25519Helper.compressPublicKey(userPubX, userPubY);
    const userPublicKey = ethers.utils.hexZeroPad(compressed.toHexString(), 32);
    const griefingDeposit = vault.mintGriefingDeposit;

    console.log('\nStep 1: initiateMint');
    const mintTx = await hub.initiateMint(wallet.address, wallet.address, xmrAmount, claimCommitment, userPublicKey, {
        value: griefingDeposit,
        gasLimit: 800000,
    });
    const mintReceipt = await mintTx.wait();
    const requestId = mintReceipt.logs[0].topics[1];
    const state = {
        requestId,
        secret: ethers.utils.hexlify(secret),
        userPublicKey,
        xmrAmount: xmrAmount.toString(),
        mintTx: mintTx.hash,
        createdAt: new Date().toISOString(),
    };
    console.log('  tx:', mintTx.hash);
    console.log('  request:', requestId);
    console.log('  state file:', saveState(state));

    console.log('\nStep 2: waiting for LP daemon to provide keys');
    const zero = ethers.constants.HashZero;
    let lpSpend = zero;
    let lpView = zero;
    const keyDeadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < keyDeadline) {
        [lpSpend, lpView] = await Promise.all([hub.lpPublicKeys(requestId), hub.lpPublicViewKeys(requestId)]);
        if (lpSpend !== zero && lpView !== zero) break;
        await sleep(5000);
    }
    if (lpSpend === zero || lpView === zero) throw new Error('LP daemon did not provide keys within 5 minutes');
    console.log('  LP keys present on-chain');

    const { computeDepositAddress } = await import('../../lp-server-js/moneroCrypto.js');
    const depositAddress = await computeDepositAddress(userPublicKey, lpSpend, lpView);
    state.depositAddress = depositAddress;
    saveState(state);
    console.log('  deposit address:', depositAddress);

    console.log('\nStep 3: sending real XMR through monero-wallet-rpc');
    const balance = await walletRpc('get_balance');
    console.log('  wallet balance before:', balance.balance / 1e12, 'XMR; unlocked:', balance.unlocked_balance / 1e12);
    if (ethers.BigNumber.from(balance.unlocked_balance.toString()).lt(xmrAmount)) {
        throw new Error('Unlocked Monero wallet balance is below the mint amount plus fee');
    }
    const transfer = await walletRpc('transfer', {
        destinations: [{ amount: Number(xmrAmount.toString()), address: depositAddress }],
        priority: Number(process.env.MONERO_TRANSFER_PRIORITY || 1),
        get_tx_key: true,
    });
    state.moneroTxHash = transfer.tx_hash;
    state.moneroTxKey = transfer.tx_key;
    saveState(state);
    console.log('  Monero tx:', transfer.tx_hash);
    console.log('  fee:', (transfer.fee / 1e12).toFixed(12), 'XMR');

    console.log('\nStep 4: waiting for LP daemon deposit scan + setMintReady');
    console.log('  This normally takes at least 10 Monero confirmations (~20 minutes).');
    const readyDeadline = Date.now() + Number(process.env.REAL_MINT_READY_TIMEOUT_MS || 50 * 60 * 1000);
    let status = 0;
    let lastLog = '';
    while (Date.now() < readyDeadline) {
        const req = await hub.getMintRequest(requestId);
        status = Number(req.status);
        const line = `${new Date().toISOString()} status=${MINT_STATUS[status] || status}`;
        if (line !== lastLog) { console.log(' ', line); lastLog = line; }
        if (status === 3 || status === 4 || status === 5) break;
        if (status === 6) throw new Error('Mint was cancelled before READY');
        await sleep(30000);
    }
    if (status < 3) throw new Error('Timed out waiting for READY');

    if (status === 3) {
        console.log('\nStep 5: reveal user secret');
        const revealTx = await hub.revealSecret(requestId, secret, { gasLimit: 800000 });
        await revealTx.wait();
        state.revealTx = revealTx.hash;
        saveState(state);
        console.log('  tx:', revealTx.hash);
    }

    console.log('\nStep 6: finalize mint');
    const finalizeTx = await hub.finalizeMint(requestId, { gasLimit: 800000 });
    await finalizeTx.wait();
    state.finalizeTx = finalizeTx.hash;
    state.completedAt = new Date().toISOString();
    saveState(state);
    console.log('  tx:', finalizeTx.hash);

    const decimals = await wsxmr.decimals();
    console.log('\nREAL MINT COMPLETE');
    console.log('  wsXMR balance:', ethers.utils.formatUnits(await wsxmr.balanceOf(wallet.address), decimals));
    console.log('  explorer:', EXPLORER + '/tx/' + finalizeTx.hash);
}

main().catch(err => { console.error(err); process.exit(1); });
