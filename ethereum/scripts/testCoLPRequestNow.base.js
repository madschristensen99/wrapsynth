#!/usr/bin/env node
/**
 * Live event-driven co-LP request rehearsal on Base mainnet.
 *
 * Uses a secondary throwaway user key so the flow exercises the real production
 * path: user escrows wsXMR with requestCoLP, the VPS LP daemon detects the
 * CoLPRequested event, fulfills it with vault collateral, then the user unwinds.
 * The generated key is persisted only in artifacts/live-test-logs for recovery.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { HUB_ADDRESS, WSXMR_ADDRESS, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function stateFile(key) {
    const dir = path.join(__dirname, '../../artifacts/live-test-logs');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, key);
}
function loadOrCreateUserKey() {
    const file = stateFile('colp-request-test-user.json');
    if (fs.existsSync(file)) {
        return JSON.parse(fs.readFileSync(file, 'utf8')).privateKey;
    }
    const privateKey = ethers.Wallet.createRandom().privateKey;
    fs.writeFileSync(file, JSON.stringify({ privateKey, createdAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return privateKey;
}

async function main() {
    if (!process.env.PRIVATE_KEY) throw new Error('PRIVATE_KEY environment variable not set');
    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const operator = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    const user = new ethers.Wallet(loadOrCreateUserKey(), provider);

    const wsxmrAmount = ethers.BigNumber.from(process.env.TEST_COLP_REQUEST_WSXMR_RAW || '20000'); // 0.0002 wsXMR
    const deadline = Math.floor(Date.now() / 1000) + Number(process.env.TEST_COLP_REQUEST_DEADLINE_SECONDS || '3600');
    const keepOpen = process.env.KEEP_OPEN === '1';

    console.log('Event-driven co-LP request rehearsal — Base');
    console.log('operator/LP vault:', operator.address);
    console.log('test user:', user.address);
    console.log('request amount:', ethers.utils.formatUnits(wsxmrAmount, 8), 'wsXMR');

    const hubOperator = new ethers.Contract(HUB_ADDRESS, [
        'function requestCoLP(address lpVault, uint256 wsxmrAmount, uint256 deadline) external returns (bytes32)',
        'function getCoLPRequest(bytes32 requestId) external view returns (tuple(bytes32 requestId, address lpVault, address user, uint256 wsxmrAmount, uint256 deadline, uint256 tokenId, uint8 status, bool oracleEligible))',
        'function unwindCoLP(uint256 tokenId, uint256 deadline) external',
        'function getPendingReturns(address user, address token) external view returns (uint256)',
        'function withdrawReturns(address token) external',
        'event CoLPRequested(bytes32 indexed requestId, address indexed lpVault, address indexed user, uint256 wsxmrAmount, uint256 deadline)'
    ], operator);
    const hubUser = hubOperator.connect(user);
    const wsxmrOperator = new ethers.Contract(WSXMR_ADDRESS, [
        'function balanceOf(address) external view returns (uint256)',
        'function transfer(address,uint256) external returns (bool)',
        'function approve(address,uint256) external returns (bool)'
    ], operator);
    const wsxmrUser = wsxmrOperator.connect(user);

    const minEth = ethers.utils.parseEther(process.env.TEST_COLP_USER_MIN_ETH || '0.00005');
    const targetEth = ethers.utils.parseEther(process.env.TEST_COLP_USER_TARGET_ETH || '0.00012');
    const userEth = await provider.getBalance(user.address);
    if (userEth.lt(minEth)) {
        const topUp = targetEth.sub(userEth);
        const tx = await operator.sendTransaction({ to: user.address, value: topUp });
        await tx.wait();
        console.log('funded test user gas:', tx.hash, ethers.utils.formatEther(topUp), 'ETH');
    }

    const userWsxmr = await wsxmrOperator.balanceOf(user.address);
    if (userWsxmr.lt(wsxmrAmount)) {
        const needed = wsxmrAmount.sub(userWsxmr);
        const operatorBalance = await wsxmrOperator.balanceOf(operator.address);
        if (operatorBalance.lt(needed)) throw new Error('operator has insufficient liquid wsXMR for request test');
        const tx = await wsxmrOperator.transfer(user.address, needed);
        await tx.wait();
        console.log('funded test user wsXMR:', tx.hash, ethers.utils.formatUnits(needed, 8));
    }

    console.log('\nStep 1: user requestCoLP');
    await (await wsxmrUser.approve(HUB_ADDRESS, wsxmrAmount, { gasLimit: 100000 })).wait();
    const requestId = await hubUser.callStatic.requestCoLP(operator.address, wsxmrAmount, deadline);
    const requestTx = await hubUser.requestCoLP(operator.address, wsxmrAmount, deadline, { gasLimit: 500000 });
    const requestReceipt = await requestTx.wait();
    let confirmedRequestId = requestId;
    for (const log of requestReceipt.logs) {
        try {
            const parsed = hubUser.interface.parseLog(log);
            if (parsed.name === 'CoLPRequested') {
                confirmedRequestId = parsed.args.requestId;
                break;
            }
        } catch {}
    }
    console.log('  tx:', requestTx.hash);
    console.log('  request:', confirmedRequestId);
    console.log('  explorer:', EXPLORER + '/tx/' + requestTx.hash);

    console.log('\nStep 2: waiting for VPS LP daemon fulfillment');
    let req;
    const timeoutAt = Date.now() + Number(process.env.TEST_COLP_FULFILL_TIMEOUT_MS || '480000');
    while (Date.now() < timeoutAt) {
        req = await hubOperator.getCoLPRequest(confirmedRequestId);
        if (Number(req.status) === 2 && !ethers.BigNumber.from(req.tokenId).isZero()) break;
        if (Number(req.status) === 3) throw new Error('co-LP request was cancelled');
        await sleep(15000);
    }
    if (!req || Number(req.status) !== 2) throw new Error('LP daemon did not fulfill co-LP request within timeout');
    const tokenId = ethers.BigNumber.from(req.tokenId);
    console.log('  fulfilled tokenId:', tokenId.toString());

    const statePath = stateFile(`colp-request-${confirmedRequestId}.json`);
    fs.writeFileSync(statePath, JSON.stringify({
        requestId: confirmedRequestId,
        tokenId: tokenId.toString(),
        user: user.address,
        operator: operator.address,
        wsxmrAmount: wsxmrAmount.toString(),
        requestTx: requestTx.hash,
        completedAt: new Date().toISOString(),
    }, null, 2), { mode: 0o600 });
    console.log('  state:', statePath);

    if (keepOpen) {
        console.log('\nKEEP_OPEN=1 — leaving requested co-LP position live');
        return;
    }

    console.log('\nStep 3: user unwindCoLP');
    const unwindTx = await hubUser.unwindCoLP(tokenId, deadline, { gasLimit: 1800000 });
    await unwindTx.wait();
    console.log('  tx:', unwindTx.hash);
    console.log('  explorer:', EXPLORER + '/tx/' + unwindTx.hash);

    const pending = await hubOperator.getPendingReturns(user.address, WSXMR_ADDRESS);
    console.log('  user pending wsXMR returns:', ethers.utils.formatUnits(pending, 8));
    if (pending.gt(0)) {
        await (await hubUser.withdrawReturns(WSXMR_ADDRESS, { gasLimit: 300000 })).wait();
        console.log('  user withdrew pending wsXMR');
    }

    const finalUserWsxmr = await wsxmrOperator.balanceOf(user.address);
    if (finalUserWsxmr.gt(0)) {
        const returnTx = await wsxmrUser.transfer(operator.address, finalUserWsxmr, { gasLimit: 120000 });
        await returnTx.wait();
        console.log('  returned user wsXMR to operator:', returnTx.hash, ethers.utils.formatUnits(finalUserWsxmr, 8));
    }

    console.log('\nEvent-driven co-LP request rehearsal complete');
}

main().catch(err => { console.error(err); process.exit(1); });
