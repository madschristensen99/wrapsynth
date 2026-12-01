#!/usr/bin/env node
/**
 * Manage oracle-eligible co-LP positions on Base.
 *
 * Usage:
 *   node scripts/manageOracleCoLP.base.js status TOKEN_ID
 *   CONFIRM_ORACLE_COLP_UNBOND=1 node scripts/manageOracleCoLP.base.js unbond TOKEN_ID
 *   node scripts/manageOracleCoLP.base.js unwind TOKEN_ID
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { HUB_ADDRESS, WSXMR_ADDRESS, COLLATERAL_ADDRESS, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

const UNBONDING_SECONDS = 259200;
const POSITION_TUPLE = 'tuple(address vaultOwner, address user, uint256 collateralOriginal, uint256 wsxmrOriginal, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 createdAt, bool oracleEligible, uint256 unbondingStart)';

async function main() {
    if (!process.env.PRIVATE_KEY) throw new Error('PRIVATE_KEY environment variable not set');
    const action = process.argv[2];
    const tokenId = process.argv[3];
    if (!['status', 'unbond', 'unwind'].includes(action) || !tokenId) {
        throw new Error('usage: manageOracleCoLP.base.js status|unbond|unwind TOKEN_ID');
    }

    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    const hubAbi = [
        `function getPositionMetadata(uint256 tokenId) external view returns (${POSITION_TUPLE})`,
        'function startCoLPOracleUnbonding(uint256 tokenId) external',
        'function unwindCoLP(uint256 tokenId, uint256 deadline) external',
        'function withdrawReturns(address token) external',
        'function getPendingReturns(address user, address token) external view returns (uint256)',
        'event OracleLPUnbondingStarted(uint256 indexed tokenId, address indexed owner, uint256 withdrawableAt)',
        'event CoLPUnwound(uint256 indexed tokenId, address indexed vault, address indexed user, uint256 daiReturned, uint256 wsxmrReturned, bool liquidationTriggered)',
    ];
    const hub = new ethers.Contract(HUB_ADDRESS, hubAbi, wallet);
    const meta = await hub.getPositionMetadata(tokenId);
    if (meta.vaultOwner === ethers.constants.AddressZero) throw new Error(`co-LP position ${tokenId} not found`);
    if (!meta.oracleEligible) throw new Error(`co-LP position ${tokenId} is not oracle-eligible`);

    console.log(`Oracle co-LP ${tokenId} — ${action}`);
    console.log('vault:', meta.vaultOwner);
    console.log('user:', meta.user);
    console.log('liquidity:', meta.liquidity.toString());
    console.log('original legs:', ethers.utils.formatEther(meta.collateralOriginal), 'normalized collateral /', ethers.utils.formatUnits(meta.wsxmrOriginal, 8), 'wsXMR');
    console.log('unbondingStart:', meta.unbondingStart.isZero() ? 'not started' : new Date(meta.unbondingStart.toNumber() * 1000).toISOString());
    if (!meta.unbondingStart.isZero()) {
        console.log('withdrawableAt:', new Date((meta.unbondingStart.toNumber() + UNBONDING_SECONDS) * 1000).toISOString());
    }
    if (meta.vaultOwner.toLowerCase() !== wallet.address.toLowerCase() && meta.user.toLowerCase() !== wallet.address.toLowerCase()) {
        throw new Error(`connected wallet ${wallet.address} is neither vault owner nor user`);
    }
    if (action === 'status') return;

    if (action === 'unbond' && process.env.CONFIRM_ORACLE_COLP_UNBOND !== '1') {
        throw new Error('Refusing to start the 72h oracle-co-LP exit without CONFIRM_ORACLE_COLP_UNBOND=1');
    }
    const latestBlock = await provider.getBlock('latest');
    const deadline = Number(latestBlock.timestamp) + 1800;
    const tx = action === 'unbond'
        ? await hub.startCoLPOracleUnbonding(tokenId, { gasLimit: 600000 })
        : await hub.unwindCoLP(tokenId, deadline, { gasLimit: 1800000 });
    console.log('tx:', tx.hash);
    console.log(`${EXPLORER}/tx/${tx.hash}`);
    const receipt = await tx.wait();
    for (const log of receipt.logs) {
        try {
            const parsed = hub.interface.parseLog(log);
            if (parsed.name === 'OracleLPUnbondingStarted') {
                console.log('unbonding started; withdrawable at:', new Date(parsed.args.withdrawableAt.toNumber() * 1000).toISOString());
            } else if (parsed.name === 'CoLPUnwound') {
                console.log('unwound:', ethers.utils.formatUnits(parsed.args.daiReturned, 6), 'USDC /', ethers.utils.formatUnits(parsed.args.wsxmrReturned, 8), 'wsXMR');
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
