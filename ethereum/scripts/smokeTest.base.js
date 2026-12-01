#!/usr/bin/env node
/**
 * Post-deploy smoke test for the Base beta deployment.
 *
 * Read-only by default: validates the manifest against the same rules the
 * frontend and LP daemon enforce, plus on-chain wiring (collateral scale,
 * facet registration, pool state, endogenous config, deployer lock state).
 *
 * With SMOKE_WRITE=true it additionally performs a tiny real write cycle:
 * create vault (if missing) -> deposit 1 USDC -> withdraw 1 USDC. This
 * validates the write path end-to-end for a few cents of gas.
 *
 * Deliberately out of scope: mint/burn. Those need the LP daemon and real XMR
 * movement — run them manually as the final beta gate (see printed checklist).
 *
 * Usage:
 *   node scripts/smokeTest.base.js
 *   SMOKE_WRITE=true PRIVATE_KEY=... node scripts/smokeTest.base.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
require('dotenv').config();
const { ethers } = require('ethers');
const {
    HUB_ADDRESS, WSXMR_ADDRESS, LIQUIDITY_ROUTER, POOL_ADDRESS,
    COLLATERAL_ADDRESS, RPC_URL,
} = require('./deploymentConfig.base');
const deployment = require('../deployments/base-deployment.json');

const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
let failures = 0;
let warnings = 0;

function pass(msg) { console.log(`  ✓ ${msg}`); }
function fail(msg) { failures++; console.log(`  ✗ FAIL: ${msg}`); }
function warn(msg) { warnings++; console.log(`  ⚠ ${msg}`); }
function section(msg) { console.log(`\n== ${msg}`); }

async function main() {
    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);

    section('1. Manifest validation (same rules as frontend + LP daemon)');
    if (deployment.riskModel === 'endogenous-multi-window-twap-gated-cdp') {
        pass('riskModel is the hardened endogenous-CDP deployment');
    } else {
        fail(`riskModel '${deployment.riskModel}' — stale or wrong deployment, frontend/LP will refuse it`);
    }
    const requiredFacets = [
        'VaultFacet', 'MintFacet', 'BurnFacet', 'BurnSettlementFacet',
        'LiquidationAuctionFacet', 'CoLPFacet', 'OracleLPFacet', 'VaultViewFacet',
        'MintViewFacet', 'CoLPPositionFacet', 'CoLPRequestFacet',
        'LiquidationBackstopFacet', 'LiquidationKickFacet'
    ];
    for (const f of requiredFacets) {
        const addr = deployment.facets && deployment.facets[f];
        if (addr && addr !== ethers.constants.AddressZero) pass(`manifest has ${f}`);
        else fail(`manifest missing ${f}`);
    }
    if ((deployment.collateralAddress || '').toLowerCase() === USDC_BASE.toLowerCase()) {
        pass('collateralAddress is native Base USDC');
    } else {
        fail(`collateralAddress ${deployment.collateralAddress} — expected USDC ${USDC_BASE}`);
    }

    section('2. Hub wiring');
    const hub = new ethers.Contract(HUB_ADDRESS, [
        'function collateralToken() view returns (address)',
        'function collateralScale() view returns (uint256)',
        'function deployerOperationsLocked() view returns (bool)',
        'function endogenousRiskPool() view returns (address)',
        'function endogenousMinLiquidity() view returns (uint256)',
        'function endogenousMinDepthValue() view returns (uint256)',
        'function minThreshold() view returns (uint256)',
        'function getEndogenousRisk() view returns (tuple(bool active, bool liquidationActive, uint8 confidence, uint256 shortPrice, uint256 mediumPrice, uint256 longPrice, uint256 mintThreshold, uint256 liquidationThreshold, uint256 harmonicLiquidity, uint256 oracleSecuritySystem, uint256 upwardOracleSecuritySystem, uint256 downwardOracleSecuritySystem, uint256 mintSecurityRequirement, uint256 fullSecurityRequirement, uint256 divergenceBps))',
        'function getVaultCount() view returns (uint256)',
        'function liquidityRouter() view returns (address)',
    ], provider);
    try {
        const ct = await hub.collateralToken();
        ct.toLowerCase() === USDC_BASE.toLowerCase() ? pass('hub collateralToken is USDC') : fail(`hub collateralToken ${ct}`);
        const scale = await hub.collateralScale();
        scale.eq(ethers.BigNumber.from(10).pow(12)) ? pass('collateralScale = 1e12 (6-decimal USDC)') : fail(`collateralScale ${scale}`);
        const router = await hub.liquidityRouter();
        router.toLowerCase() === LIQUIDITY_ROUTER.toLowerCase() ? pass('liquidity router wired') : fail(`router mismatch: ${router}`);
    } catch (e) {
        fail(`hub view calls failed: ${e.message} — contract may be wrong version`);
    }

    section('3. Endogenous engine config');
    try {
        const riskPool = await hub.endogenousRiskPool();
        const minLiq = await hub.endogenousMinLiquidity();
        const minDepth = await hub.endogenousMinDepthValue();
        if (riskPool === ethers.constants.AddressZero) fail('endogenous risk pool not configured');
        else if (riskPool.toLowerCase() !== POOL_ADDRESS.toLowerCase()) warn(`endogenous pool ${riskPool} differs from manifest pool ${POOL_ADDRESS}`);
        else pass('endogenous risk pool = wsXMR/USDC pool');
        minLiq.isZero() ? fail('endogenousMinLiquidity is zero') : pass(`endogenousMinLiquidity = ${minLiq}`);
        minDepth.isZero() ? fail('endogenousMinDepthValue is zero — spoofable activation!') : pass(`endogenousMinDepthValue = $${ethers.utils.formatUnits(minDepth, 18)}`);
        const risk = await hub.getEndogenousRisk();
        if (!risk.active) pass('risk engine inactive as expected at launch (24h bootstrap + depth required)');
        else warn('risk engine already ACTIVE — unexpected for a fresh deploy, verify pool history');
    } catch (e) {
        fail(`endogenous config read failed: ${e.message}`);
    }

    section('4. Pool state');
    const pool = new ethers.Contract(POOL_ADDRESS, [
        'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)',
        'function liquidity() view returns (uint128)',
        'function token0() view returns (address)',
        'function token1() view returns (address)',
        'function fee() view returns (uint24)',
    ], provider);
    try {
        const [sqrtPrice, tick, , cardinality] = await pool.slot0();
        sqrtPrice.isZero() ? fail('pool not initialized (sqrtPrice = 0)') : pass(`pool initialized at tick ${tick}`);
        const fee = await pool.fee();
        fee === 3000 ? pass('pool fee tier 3000') : warn(`pool fee ${fee} — expected 3000`);
        const liq = await pool.liquidity();
        liq.isZero() ? warn('pool has no active liquidity yet — seed before announcing') : pass(`pool active liquidity ${liq}`);
        if (cardinality < 256) warn(`oracle cardinality ${cardinality} < 256 — grows naturally with pool activity, engine stays inactive until then`);
        const t0 = await pool.token0(); const t1 = await pool.token1();
        const tokens = [t0.toLowerCase(), t1.toLowerCase()];
        (tokens.includes(WSXMR_ADDRESS.toLowerCase()) && tokens.includes(USDC_BASE.toLowerCase()))
            ? pass('pool tokens are wsXMR/USDC')
            : fail(`pool tokens ${t0}/${t1}`);
    } catch (e) {
        fail(`pool reads failed: ${e.message}`);
    }

    section('5. Beta posture');
    try {
        const locked = await hub.deployerOperationsLocked();
        if (locked) warn('deployer LOCKED — correct for production, but you cannot iterate during beta');
        else pass('deployer unlocked (SKIP_FINAL_LOCK beta mode) — disclose admin-upgradability to users');
        const vaults = await hub.getVaultCount();
        vaults.isZero() ? warn('no vaults yet — create yours and set maxMintWsxmr/maxDebtWsxmr caps before announcing') : pass(`${vaults} vault(s) registered`);
    } catch (e) {
        fail(`posture reads failed: ${e.message}`);
    }

    if (process.env.SMOKE_WRITE === 'true') {
        section('6. Write-path smoke test (tiny USDC deposit/withdraw)');
        if (!process.env.PRIVATE_KEY) {
            fail('SMOKE_WRITE=true but PRIVATE_KEY missing');
        } else {
            const w = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
            const usdc = new ethers.Contract(USDC_BASE, [
                'function balanceOf(address) view returns (uint256)',
                'function approve(address,uint256)',
            ], w);
            const hubW = new ethers.Contract(HUB_ADDRESS, [
                'function createVault() external',
                'function depositCollateral(uint256) external',
                'function withdrawCollateral(uint256) external',
                'function getVault(address) view returns (tuple(address lpAddress, uint256 collateralShares, uint256 lockedCollateral, uint256 normalizedDebt, uint256 pendingDebt, uint256 thresholdSharesPerWsxmr, uint256 maxMintWsxmr, uint256 mintGriefingDeposit, uint16 mintFeeBps, uint16 burnRewardBps, uint256 liquidationNonce, uint256 mintNonce, uint256 minBurnAmount, bool active, uint256 deployedCollateral, uint256 deployedWsxmr, uint16 maxCoLPRangeBps, uint256 mintTimeoutBlocks, uint256 burnTimeoutBlocks, uint256 pendingMintCount, uint256 maxDebtWsxmr, uint256 interLPPayableTotal, uint256 interLPReceivableTotal))',
            ], w);
            try {
                const bal = await usdc.balanceOf(w.address);
                if (bal.isZero()) {
                    warn(`wallet ${w.address} has no USDC — skipping write test`);
                } else {
                    const writeAmount = bal.lt(ethers.BigNumber.from(100000)) ? bal : ethers.BigNumber.from(100000);
                    const fee = {
                        maxFeePerGas: ethers.utils.parseUnits('0.02', 'gwei'),
                        maxPriorityFeePerGas: ethers.utils.parseUnits('0.001', 'gwei'),
                    };
                    const v = await hubW.getVault(w.address);
                    if (v.lpAddress === ethers.constants.AddressZero) {
                        await (await hubW.createVault({ gasLimit: 500000, ...fee })).wait();
                        pass('vault created');
                    } else {
                        pass('vault already exists');
                    }
                    const before = await hubW.getVault(w.address);
                    await (await usdc.approve(HUB_ADDRESS, writeAmount, fee)).wait();
                    await (await hubW.depositCollateral(writeAmount, { gasLimit: 500000, ...fee })).wait();
                    const after = await hubW.getVault(w.address);
                    const depositedShares = after.collateralShares.sub(before.collateralShares);
                    const expectedShares = writeAmount.mul(ethers.BigNumber.from(10).pow(12));
                    depositedShares.gte(expectedShares)
                        ? pass(`deposit normalized correctly (${ethers.utils.formatUnits(writeAmount, 6)} USDC)`)
                        : fail(`shares after deposit: ${depositedShares}, expected at least ${expectedShares}`);
                    await (await hubW.withdrawCollateral(depositedShares, { gasLimit: 500000, ...fee })).wait();
                    pass('withdrew deposit — write path OK');
                }
            } catch (e) {
                fail(`write smoke test failed: ${e.message}`);
            }
        }
    }

    section('RESULT');
    console.log(`  ${failures} failure(s), ${warnings} warning(s)`);
    if (failures === 0) {
        console.log('\n  Deployment smoke test PASSED. Remaining manual beta gates:');
        console.log('  1. Create/configure your LP vault: setMaxMintWsxmr + setMaxDebtWsxmr caps (small!)');
        console.log('  2. Start the LP daemon on the VPS with AUTO_PROCESS_BURNS=true, local monerod, funded XMR wallet');
        console.log('  3. Self-test with tiny amounts: one full mint (XMR in), one full burn (XMR out), one co-LP open/unwind');
        console.log('  4. Seed initial pool liquidity near real XMR market price');
        console.log('  5. Only then announce — with beta disclosure: admin-upgradable, capped, single-LP');
    }
    process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
