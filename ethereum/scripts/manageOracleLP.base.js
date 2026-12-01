#!/usr/bin/env node
/**
 * Manage direct oracle-liquidity positions on Base.
 *
 * Usage:
 *   node scripts/manageOracleLP.base.js status TOKEN_ID
 *   CONFIRM_ORACLE_LP_UNBOND=1 node scripts/manageOracleLP.base.js unbond TOKEN_ID
 *   node scripts/manageOracleLP.base.js collect TOKEN_ID
 *   node scripts/manageOracleLP.base.js withdraw TOKEN_ID
 *
 * withdraw automatically withdraws queued returns for collateral and wsXMR
 * after the position drain queues them.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { HUB_ADDRESS, WSXMR_ADDRESS, COLLATERAL_ADDRESS, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

const UNBONDING_SECONDS = 259200;
const POSITION_TUPLE = 'tuple(address owner, uint128 liquidity, uint256 collateralOriginal, uint256 wsxmrOriginal, int24 tickLower, int24 tickUpper, uint256 createdAt, uint256 unbondingStart)';

async function main() {
    if (!process.env.PRIVATE_KEY) throw new Error('PRIVATE_KEY environment variable not set');
    const action = process.argv[2];
    const tokenId = process.argv[3];
    if (!['status', 'unbond', 'collect', 'withdraw'].includes(action) || !tokenId) {
        throw new Error('usage: manageOracleLP.base.js status|unbond|collect|withdraw TOKEN_ID');
    }

    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    const hubAbi = [
        `function getOracleLPPosition(uint256 tokenId) external view returns (${POSITION_TUPLE})`,
        'function startOracleLPUnbonding(uint256 tokenId) external',
        'function withdrawOracleLP(uint256 tokenId, uint256 deadline) external',
        'function collectOracleLPFees(uint256 tokenId) external',
        'function withdrawReturns(address token) external',
        'function getPendingReturns(address user, address token) external view returns (uint256)',
        'event OracleLPUnbondingStarted(uint256 indexed tokenId, address indexed owner, uint256 withdrawableAt)',
        'event OracleLPWithdrawn(uint256 indexed tokenId, address indexed owner, uint128 liquidity, uint256 collateralReturned, uint256 wsxmrReturned)',
        'event OracleLPFeesCollected(uint256 indexed tokenId, address indexed owner, uint256 collateralFees, uint256 wsxmrFees)',
    ];
    const hub = new ethers.Contract(HUB_ADDRESS, hubAbi, wallet);
    const position = await hub.getOracleLPPosition(tokenId);
    if (position.owner === ethers.constants.AddressZero) throw new Error(`oracle LP position ${tokenId} not found`);

    console.log(`Oracle LP ${tokenId} — ${action}`);
    console.log('owner:', position.owner);
    console.log('liquidity:', position.liquidity.toString());
    console.log('original legs:', ethers.utils.formatUnits(position.collateralOriginal, 6), 'USDC /', ethers.utils.formatUnits(position.wsxmrOriginal, 8), 'wsXMR');
    console.log('createdAt:', new Date(position.createdAt.toNumber() * 1000).toISOString());
    console.log('unbondingStart:', position.unbondingStart.isZero() ? 'not started' : new Date(position.unbondingStart.toNumber() * 1000).toISOString());
    if (!position.unbondingStart.isZero()) {
        const withdrawableAt = position.unbondingStart.toNumber() + UNBONDING_SECONDS;
        console.log('withdrawableAt:', new Date(withdrawableAt * 1000).toISOString());
    }
    if (position.owner.toLowerCase() !== wallet.address.toLowerCase()) {
        throw new Error(`connected wallet ${wallet.address} is not the position owner`);
    }
    if (action === 'status') return;

    const latestBlock = await provider.getBlock('latest');
    const deadline = Number(latestBlock.timestamp) + 1800;
    let tx;
    if (action === 'unbond') {
        if (process.env.CONFIRM_ORACLE_LP_UNBOND !== '1') {
            throw new Error('Refusing to start the 72h oracle-LP exit without CONFIRM_ORACLE_LP_UNBOND=1');
        }
        tx = await hub.startOracleLPUnbonding(tokenId, { gasLimit: 500000 });
    } else if (action === 'collect') {
        tx = await hub.collectOracleLPFees(tokenId, { gasLimit: 800000 });
    } else {
        tx = await hub.withdrawOracleLP(tokenId, deadline, { gasLimit: 1800000 });
    }
    console.log('tx:', tx.hash);
    console.log(`${EXPLORER}/tx/${tx.hash}`);
    const receipt = await tx.wait();

    for (const log of receipt.logs) {
        try {
            const parsed = hub.interface.parseLog(log);
            if (parsed.name === 'OracleLPUnbondingStarted') {
                console.log('unbonding started; withdrawable at:', new Date(parsed.args.withdrawableAt.toNumber() * 1000).toISOString());
            } else if (parsed.name === 'OracleLPWithdrawn') {
                console.log('withdrawn:', ethers.utils.formatUnits(parsed.args.collateralReturned, 6), 'USDC /', ethers.utils.formatUnits(parsed.args.wsxmrReturned, 8), 'wsXMR');
            } else if (parsed.name === 'OracleLPFeesCollected') {
                console.log('fees collected:', ethers.utils.formatUnits(parsed.args.collateralFees, 6), 'USDC /', ethers.utils.formatUnits(parsed.args.wsxmrFees, 8), 'wsXMR');
            }
        } catch (_) { /* unrelated log */ }
    }

    for (const [token, label, decimals] of [[COLLATERAL_ADDRESS, 'USDC', 6], [WSXMR_ADDRESS, 'wsXMR', 8]]) {
        const pending = await hub.getPendingReturns(wallet.address, token);
        if (pending.gt(0)) {
            const withdrawTx = await hub.withdrawReturns(token, { gasLimit: 300000 });
            console.log(`withdrawReturns ${label}:`, withdrawTx.hash);
            await withdrawTx.wait();
            console.log(`  withdrew ${ethers.utils.formatUnits(pending, decimals)} ${label}`);
        }
    }
}

main().catch(err => { console.error(err); process.exit(1); });
