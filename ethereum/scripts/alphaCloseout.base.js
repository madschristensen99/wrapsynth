#!/usr/bin/env node
/**
 * Alpha closeout helper for the current Base deployment.
 *
 * Default mode is a read-only status/plan. Transactions require BOTH:
 *   --execute
 *   ALLOW_ALPHA_CLOSEOUT=1
 *
 * Stages:
 *   --pause               set bootstrap debt caps to zero (stops new fallback mints)
 *   --unwind              unwind the alpha co-LP token IDs below
 *   --withdraw-returns    withdraw deployer pendingReturns for USDC/wsXMR
 *   --withdraw-collateral withdraw only collateral above the static-floor debt requirement
 *
 * This script does not execute real-XMR burns. After unwinding, use
 * testRealBurnNow.base.js with TEST_REAL_BURN_WSXMR for operator-controlled wsXMR.
 * External-user pendingReturns must be withdrawn/burned by that user.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const alphaDeployment = require('../deployments/base-alpha-deployment.json');
const { RPC_URL, EXPLORER } = require('./deploymentConfig.base');

// Snapshot the alpha addresses explicitly. The active base-deployment.json will
// be overwritten by the replacement beta, while closeout must keep targeting the
// alpha contracts even after that migration begins.
const HUB_ADDRESS = process.env.ALPHA_HUB_ADDRESS || alphaDeployment.wsXmrHub;
const WSXMR_ADDRESS = process.env.ALPHA_WSXMR_ADDRESS || alphaDeployment.wsXMR;
const COLLATERAL_ADDRESS = process.env.ALPHA_COLLATERAL_ADDRESS || alphaDeployment.collateralAddress;

const DEFAULT_POSITIONS = [6710694, 6713955, 6713879];
const EXTERNAL_USERS = ['0xDFdC570ec0586D5c00735a2277c21Dcc254B3917'];

const VAULT_TUPLE =
    'tuple(address lpAddress,uint256 collateralShares,uint256 lockedCollateral,' +
    'uint256 normalizedDebt,uint256 pendingDebt,uint256 thresholdSharesPerWsxmr,' +
    'uint256 maxMintWsxmr,uint256 mintGriefingDeposit,uint16 mintFeeBps,' +
    'uint16 burnRewardBps,uint256 liquidationNonce,uint256 mintNonce,' +
    'uint256 minBurnAmount,bool active,uint256 deployedCollateral,' +
    'uint256 deployedWsxmr,uint16 maxCoLPRangeBps,uint256 mintTimeoutBlocks,' +
    'uint256 burnTimeoutBlocks,uint256 pendingMintCount,uint256 maxDebtWsxmr,' +
    'uint256 interLPPayableTotal,uint256 interLPReceivableTotal)';

const HUB_ABI = [
    `function getVault(address) view returns (${VAULT_TUPLE})`,
    'function getPositionMetadata(uint256) view returns (tuple(address vaultOwner,address user,uint256 collateralOriginal,uint256 wsxmrOriginal,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256 createdAt,bool oracleEligible,uint256 unbondingStart))',
    'function getPendingReturns(address user, address token) view returns (uint256)',
    'function globalTotalDebt() view returns (uint256)',
    'function globalPendingMintWsxmr() view returns (uint256)',
    'function bootstrapGlobalDebtCap() view returns (uint256)',
    'function bootstrapVaultDebtCap() view returns (uint256)',
    'function deployerOperationsLocked() view returns (bool)',
    'function minThreshold() view returns (uint256)',
    'function setBootstrapDebtCaps(uint256 globalDebtCap, uint256 vaultDebtCap) external',
    'function unwindCoLP(uint256 tokenId, uint256 deadline) external',
    'function withdrawReturns(address token) external',
    'function withdrawCollateral(uint256 shares) external',
    'function deactivateVault() external',
];
const ERC20_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function totalSupply() view returns (uint256)',
];

function args() {
    const out = new Set(process.argv.slice(2));
    return {
        execute: out.has('--execute'),
        pause: out.has('--pause'),
        unwind: out.has('--unwind'),
        withdrawReturns: out.has('--withdraw-returns'),
        withdrawCollateral: out.has('--withdraw-collateral'),
        deactivate: out.has('--deactivate'),
        status: out.has('--status') || !out.has('--execute'),
    };
}
function fmtColl(x) { return Number(ethers.utils.formatEther(x)).toLocaleString(undefined, { maximumFractionDigits: 6 }); }
function fmtWsxmr(x) { return Number(ethers.utils.formatUnits(x, 8)).toLocaleString(undefined, { maximumFractionDigits: 8 }); }
function positionsFromEnv() {
    if (!process.env.ALPHA_COLP_TOKEN_IDS) return DEFAULT_POSITIONS;
    return process.env.ALPHA_COLP_TOKEN_IDS.split(',').map(x => Number(x.trim())).filter(Number.isFinite);
}
function requiredStaticCollateral(debtWsxmr, threshold) {
    return debtWsxmr.mul(threshold).div(100000000);
}
async function sendAndWait(txPromise, label) {
    const tx = await txPromise;
    console.log(`  ${label}: ${tx.hash}`);
    console.log(`    ${EXPLORER}/tx/${tx.hash}`);
    const receipt = await tx.wait();
    console.log(`    confirmed in block ${receipt.blockNumber}`);
    return receipt;
}

async function printStatus(hub, wsxmr, usdc, wallet, positionIds) {
    const [vault, debt, pending, supply, walletWsxmr, walletUsdc, minThreshold, bootGlobal, bootVault, locked] = await Promise.all([
        hub.getVault(wallet.address),
        hub.globalTotalDebt(),
        hub.globalPendingMintWsxmr(),
        wsxmr.totalSupply(),
        wsxmr.balanceOf(wallet.address),
        usdc.balanceOf(wallet.address),
        hub.minThreshold(),
        hub.bootstrapGlobalDebtCap(),
        hub.bootstrapVaultDebtCap(),
        hub.deployerOperationsLocked(),
    ]);
    const required = requiredStaticCollateral(debt, minThreshold);
    const free = vault.collateralShares.sub(vault.lockedCollateral);
    const headroom = free.gt(required) ? free.sub(required) : ethers.constants.Zero;

    console.log('\nAlpha status');
    console.log('  hub:', HUB_ADDRESS);
    console.log('  deployer/vault:', wallet.address);
    console.log('  supply/debt/pending:', fmtWsxmr(supply), '/', fmtWsxmr(debt), '/', fmtWsxmr(pending), 'wsXMR');
    console.log('  bootstrap caps:', fmtWsxmr(bootGlobal), '/', fmtWsxmr(bootVault), 'wsXMR', bootGlobal.isZero() ? '(minting paused)' : '(minting open)');
    console.log('  deployer locked:', locked);
    console.log('  vault free collateral:', fmtColl(free), 'USDC-equivalent');
    console.log('  vault deployed collateral:', fmtColl(vault.deployedCollateral), 'USDC-equivalent');
    console.log('  vault deployed wsXMR:', fmtWsxmr(vault.deployedWsxmr), 'wsXMR');
    console.log('  static-floor requirement:', fmtColl(required), 'USDC-equivalent');
    console.log('  estimated withdrawable headroom:', fmtColl(headroom), 'USDC-equivalent');
    console.log('  wallet balances:', fmtWsxmr(walletWsxmr), 'wsXMR,', ethers.utils.formatUnits(walletUsdc, 6), 'USDC');

    console.log('\n  co-LP positions:');
    for (const tokenId of positionIds) {
        try {
            const p = await hub.getPositionMetadata(tokenId);
            if (p.vaultOwner === ethers.constants.AddressZero) {
                console.log(`    ${tokenId}: closed/missing`);
                continue;
            }
            console.log(
                `    ${tokenId}: vault=${p.vaultOwner} user=${p.user} ` +
                `collateral=${fmtColl(p.collateralOriginal)} wsXMR=${fmtWsxmr(p.wsxmrOriginal)} ` +
                `liquidity=${p.liquidity.toString()} oracle=${p.oracleEligible}`
            );
        } catch (err) {
            console.log(`    ${tokenId}: unavailable (${err.reason || err.message})`);
        }
    }

    console.log('\n  pending returns:');
    const deployerPendingColl = await hub.getPendingReturns(wallet.address, COLLATERAL_ADDRESS);
    const deployerPendingWsxmr = await hub.getPendingReturns(wallet.address, WSXMR_ADDRESS);
    console.log(`    deployer: ${fmtColl(deployerPendingColl)} USDC-equivalent, ${fmtWsxmr(deployerPendingWsxmr)} wsXMR`);
    for (const user of EXTERNAL_USERS) {
        try {
            const pc = await hub.getPendingReturns(user, COLLATERAL_ADDRESS);
            const pw = await hub.getPendingReturns(user, WSXMR_ADDRESS);
            console.log(`    external ${user}: ${fmtColl(pc)} USDC-equivalent, ${fmtWsxmr(pw)} wsXMR`);
        } catch (err) {
            console.log(`    external ${user}: unavailable (${err.reason || err.message})`);
        }
    }

    return { vault, debt, pending, supply, required, free, headroom };
}

async function main() {
    const a = args();
    if (!process.env.PRIVATE_KEY) throw new Error('PRIVATE_KEY environment variable not set');
    if (a.execute && process.env.ALLOW_ALPHA_CLOSEOUT !== '1') {
        throw new Error('Refusing transactions: set ALLOW_ALPHA_CLOSEOUT=1 as well as --execute');
    }

    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    const hub = new ethers.Contract(HUB_ADDRESS, HUB_ABI, wallet);
    const wsxmr = new ethers.Contract(WSXMR_ADDRESS, ERC20_ABI, wallet);
    const usdc = new ethers.Contract(COLLATERAL_ADDRESS, ERC20_ABI, wallet);
    const positionIds = positionsFromEnv();

    console.log('Alpha closeout helper —', a.execute ? 'EXECUTE MODE' : 'READ-ONLY PLAN');
    console.log('signer:', wallet.address);
    const state = await printStatus(hub, wsxmr, usdc, wallet, positionIds);

    if (!a.execute) {
        console.log('\nPlanned transaction stages when explicitly enabled:');
        console.log('  1. --pause: setBootstrapDebtCaps(0,0)');
        console.log('  2. --unwind: unwind token IDs', positionIds.join(', '));
        console.log('  3. --withdraw-returns: claim deployer pendingReturns');
        console.log('  4. burn operator-controlled wsXMR through the real-XMR burn flow');
        console.log('  5. --withdraw-collateral: withdraw only static-floor headroom');
        console.log('  6. --deactivate: deactivate the empty vault once debt/collateral/positions are zero');
        console.log('\nCloseout constraints:');
        console.log('  - unwinding co-LP burns only the vault half of returned wsXMR; user halves go to pendingReturns');
        console.log('  - external-user wsXMR cannot be force-burned; full closure needs that user to burn, or residual backing must remain/abandoned');
        console.log('  - do not execute any stage until the replacement beta is deployed and the owner explicitly confirms closeout');
        return;
    }

    const latest = await provider.getBlock('latest');
    if (a.pause) {
        console.log('\nStage: pause bootstrap minting');
        await sendAndWait(hub.setBootstrapDebtCaps(0, 0, { gasLimit: 250000 }), 'setBootstrapDebtCaps(0,0)');
    }

    if (a.unwind) {
        console.log('\nStage: unwind alpha co-LP positions');
        for (const tokenId of positionIds) {
            const p = await hub.getPositionMetadata(tokenId).catch(() => null);
            if (!p || p.vaultOwner === ethers.constants.AddressZero) {
                console.log(`  ${tokenId}: already closed/missing — skipping`);
                continue;
            }
            await sendAndWait(
                hub.unwindCoLP(tokenId, latest.timestamp + 1800, { gasLimit: 1800000 }),
                `unwindCoLP(${tokenId})`
            );
        }
    }

    if (a.withdrawReturns) {
        console.log('\nStage: withdraw deployer pending returns');
        for (const [token, label] of [[COLLATERAL_ADDRESS, 'USDC'], [WSXMR_ADDRESS, 'wsXMR']]) {
            const amount = await hub.getPendingReturns(wallet.address, token);
            if (amount.gt(0)) {
                await sendAndWait(hub.withdrawReturns(token, { gasLimit: 350000 }), `withdrawReturns(${label})`);
            } else {
                console.log(`  no pending ${label}`);
            }
        }
    }

    if (a.withdrawCollateral) {
        console.log('\nStage: withdraw collateral headroom');
        const current = await printStatus(hub, wsxmr, usdc, wallet, positionIds);
        // Keep a 1% buffer inside the vault. Rounding in normalized/raw USDC
        // conversion and late debt-index accrual otherwise makes exact-headroom
        // withdrawals brittle.
        const amount = current.headroom.mul(99).div(100);
        if (amount.lte(0)) {
            console.log('  no safe collateral headroom to withdraw');
        } else {
            await sendAndWait(hub.withdrawCollateral(amount, { gasLimit: 500000 }), `withdrawCollateral(${fmtColl(amount)})`);
        }
    }

    if (a.deactivate) {
        console.log('\nStage: deactivate empty alpha vault');
        await sendAndWait(hub.deactivateVault({ gasLimit: 250000 }), 'deactivateVault()');
    }

    console.log('\nFinal status after requested stages:');
    await printStatus(hub, wsxmr, usdc, wallet, positionIds);
}

main().catch(err => { console.error(err); process.exit(1); });
