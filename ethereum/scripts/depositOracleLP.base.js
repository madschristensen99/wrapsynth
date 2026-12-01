#!/usr/bin/env node
/**
 * Deposit direct oracle liquidity (DOL) into the Base wsXMR/USDC pool.
 *
 * This is externally owned, protocol-mediated, full-range oracle liquidity.
 * Exit requires startOracleLPUnbonding plus the immutable 72h unbonding delay.
 * Because this intentionally locks funds, mainnet execution requires:
 *
 *   CONFIRM_ORACLE_LP=1 ORACLE_LP_USDC=25 ORACLE_LP_WSXMR=0.006 node scripts/depositOracleLP.base.js
 *
 * Legs do not need to match the pool ratio exactly; mintFullRangePosition
 * consumes what the pool needs and refunds unused remnants atomically.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { HUB_ADDRESS, WSXMR_ADDRESS, COLLATERAL_ADDRESS, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

const RISK_TUPLE =
    'tuple(bool active, bool liquidationActive, uint8 confidence, uint256 shortPrice, ' +
    'uint256 mediumPrice, uint256 longPrice, uint256 mintThreshold, uint256 liquidationThreshold, ' +
    'uint256 harmonicLiquidity, uint256 oracleSecuritySystem, uint256 upwardOracleSecuritySystem, ' +
    'uint256 downwardOracleSecuritySystem, uint256 mintSecurityRequirement, ' +
    'uint256 fullSecurityRequirement, uint256 divergenceBps)';

function parseRequiredAmount(envName, decimals) {
    const raw = process.env[envName];
    if (!raw) throw new Error(`${envName} is required`);
    const amount = ethers.utils.parseUnits(raw, decimals);
    if (amount.lte(0)) throw new Error(`${envName} must be positive`);
    return amount;
}

async function main() {
    if (!process.env.PRIVATE_KEY) throw new Error('PRIVATE_KEY environment variable not set');
    if (process.env.CONFIRM_ORACLE_LP !== '1') {
        throw new Error('Refusing to lock oracle liquidity without CONFIRM_ORACLE_LP=1');
    }

    const collateralAmount = parseRequiredAmount('ORACLE_LP_USDC', 6);
    const wsxmrAmount = parseRequiredAmount('ORACLE_LP_WSXMR', 8);
    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    const latestBlock = await provider.getBlock('latest');
    const deadline = Number(latestBlock.timestamp) + parseInt(process.env.ORACLE_LP_DEADLINE_SECONDS || '1800', 10);

    const hubAbi = [
        `function depositOracleLP(uint256 collateralAmount, uint256 wsxmrAmount, uint256 deadline) external returns (uint256 tokenId)`,
        'function directOracleLiquidityTotal() external view returns (uint256)',
        `function getEndogenousRisk() external view returns (${RISK_TUPLE})`,
        'event OracleLPDeposited(uint256 indexed tokenId, address indexed owner, uint128 liquidity, uint256 collateralAmount, uint256 wsxmrAmount)',
    ];
    const erc20Abi = [
        'function balanceOf(address) external view returns (uint256)',
        'function allowance(address owner, address spender) external view returns (uint256)',
        'function approve(address spender, uint256 amount) external returns (bool)',
    ];

    const hub = new ethers.Contract(HUB_ADDRESS, hubAbi, wallet);
    const collateral = new ethers.Contract(COLLATERAL_ADDRESS, erc20Abi, wallet);
    const wsxmr = new ethers.Contract(WSXMR_ADDRESS, erc20Abi, wallet);

    console.log('Direct oracle LP deposit — Base');
    console.log('Owner:', wallet.address);
    console.log('Hub:', HUB_ADDRESS);
    console.log('Collateral leg:', ethers.utils.formatUnits(collateralAmount, 6), 'USDC');
    console.log('wsXMR leg:', ethers.utils.formatUnits(wsxmrAmount, 8), 'wsXMR');
    console.log('Deadline:', new Date(deadline * 1000).toISOString());
    console.log('Warning: exit requires startOracleLPUnbonding + 72h.');

    const [collateralBalance, wsxmrBalance] = await Promise.all([
        collateral.balanceOf(wallet.address),
        wsxmr.balanceOf(wallet.address),
    ]);
    if (collateralBalance.lt(collateralAmount)) {
        throw new Error(`Insufficient USDC: need ${ethers.utils.formatUnits(collateralAmount, 6)}, have ${ethers.utils.formatUnits(collateralBalance, 6)}`);
    }
    if (wsxmrBalance.lt(wsxmrAmount)) {
        throw new Error(`Insufficient wsXMR: need ${ethers.utils.formatUnits(wsxmrAmount, 8)}, have ${ethers.utils.formatUnits(wsxmrBalance, 8)}`);
    }

    const collateralAllowance = await collateral.allowance(wallet.address, HUB_ADDRESS);
    if (collateralAllowance.lt(collateralAmount)) {
        const tx = await collateral.approve(HUB_ADDRESS, collateralAmount);
        console.log('USDC approve tx:', tx.hash);
        await tx.wait();
    }
    const wsxmrAllowance = await wsxmr.allowance(wallet.address, HUB_ADDRESS);
    if (wsxmrAllowance.lt(wsxmrAmount)) {
        const tx = await wsxmr.approve(HUB_ADDRESS, wsxmrAmount);
        console.log('wsXMR approve tx:', tx.hash);
        await tx.wait();
    }

    const tx = await hub.depositOracleLP(collateralAmount, wsxmrAmount, deadline, { gasLimit: 1800000 });
    console.log('depositOracleLP tx:', tx.hash);
    console.log(`${EXPLORER}/tx/${tx.hash}`);
    const receipt = await tx.wait();

    let deposited = null;
    for (const log of receipt.logs) {
        try {
            const parsed = hub.interface.parseLog(log);
            if (parsed.name === 'OracleLPDeposited') {
                deposited = parsed.args;
                break;
            }
        } catch (_) { /* unrelated log */ }
    }

    if (deposited) {
        console.log('OracleLPDeposited:');
        console.log('  tokenId:', deposited.tokenId.toString());
        console.log('  liquidity:', deposited.liquidity.toString());
        console.log('  collateral consumed:', ethers.utils.formatUnits(deposited.collateralAmount, 6), 'USDC');
        console.log('  wsXMR consumed:', ethers.utils.formatUnits(deposited.wsxmrAmount, 8), 'wsXMR');
    } else {
        console.warn('OracleLPDeposited event not found in receipt — inspect the transaction manually');
    }

    const [totalLiquidity, risk, finalCollateralBalance, finalWsxmrBalance] = await Promise.all([
        hub.directOracleLiquidityTotal(),
        hub.getEndogenousRisk(),
        collateral.balanceOf(wallet.address),
        wsxmr.balanceOf(wallet.address),
    ]);
    console.log('directOracleLiquidityTotal:', totalLiquidity.toString());
    console.log('oracleSecuritySystem:', ethers.utils.formatEther(risk.oracleSecuritySystem), 'normalized collateral units');
    console.log('mintSecurityRequirement:', ethers.utils.formatEther(risk.mintSecurityRequirement));
    console.log('fullSecurityRequirement:', ethers.utils.formatEther(risk.fullSecurityRequirement));
    console.log('confidence:', risk.confidence, '(0=DISABLED, 1=BOOTSTRAP, 2=MINT_ACTIVE, 3=FULL_ACTIVE, 4=DEGRADED)');
    console.log('Final balances:', ethers.utils.formatUnits(finalCollateralBalance, 6), 'USDC,', ethers.utils.formatUnits(finalWsxmrBalance, 8), 'wsXMR');
}

main().catch(err => { console.error(err); process.exit(1); });
