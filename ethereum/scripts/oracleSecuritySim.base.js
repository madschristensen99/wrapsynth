#!/usr/bin/env node
/**
 * Endogenous oracle-security simulator/monitor for the Base deployment.
 *
 * Examples:
 *   node scripts/oracleSecuritySim.base.js --live
 *   node scripts/oracleSecuritySim.base.js --price 390 --debt 0.065 --static-floor 1000 \
 *     --dol-usdc 100 --dol-wsxmr 0.2564
 *
 * Values are intentionally normalized-collateral-unit approximations. For USDC,
 * normalized units map 1:1 to nominal USD. The simulator mirrors the contract's
 * directional haircuts and co-LP caps; full-range liquidity conversion is only
 * the documented rough sqrt(rawCollateral * rawWsxmr) estimate.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { ethers } = require('ethers');
const { HUB_ADDRESS, POOL_ADDRESS, RPC_URL } = require('./deploymentConfig.base');

const BPS = 10000n;
const DEFAULT_MODEL = {
    stress: 4142n,                    // sqrt(2)-1
    honestDirect: 8000n,
    dolWsxmrWeight: 9000n,
    coLPCollateralWeight: 3000n,
    coLPWsxmrWeight: 5000n,
    mintSecurityMultiple: 1000n,
    fullSecurityMultiple: 1500n,
    vaultSecurityMultiple: 1000n,
    excessSecurityMultiple: 2500n,
};
const COLP_MAX_SHARE = 4000n;
const MINT_RECOVERY_SECONDS = 7200;
const FULL_RECOVERY_SECONDS = 43200;
const FULL_MATURITY_SECONDS = 129600;

function args() {
    const out = {};
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i++) {
        if (!argv[i].startsWith('--')) continue;
        const key = argv[i].slice(2);
        if (argv[i + 1] && !argv[i + 1].startsWith('--')) out[key] = argv[++i];
        else out[key] = true;
    }
    return out;
}

function parse18(value, fallback = '0') {
    return BigInt(ethers.utils.parseUnits(String(value ?? fallback), 18).toString());
}
function parseWsxmr(value, fallback = '0') {
    return BigInt(ethers.utils.parseUnits(String(value ?? fallback), 8).toString());
}
function bigIntish(value) {
    return BigInt(value?.toString?.() || '0');
}
function format18(value) {
    return Number(ethers.utils.formatEther(value)).toLocaleString(undefined, { maximumFractionDigits: 6 });
}
function pct(part, whole) {
    part = bigIntish(part);
    whole = bigIntish(whole);
    if (whole === 0n) return 'n/a';
    return `${(Number((part * 1000000n) / whole) / 10000).toFixed(4)}%`;
}
function sqrtBigInt(value) {
    if (value < 2n) return value;
    let x0 = value / 2n + 1n;
    let x1 = (x0 + value / x0) / 2n;
    while (x1 < x0) { x0 = x1; x1 = (x0 + value / x0) / 2n; }
    return x0;
}
function duration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return h ? `${h}h ${m}m` : `${m}m ${Math.floor(seconds % 60)}s`;
}

function mulBps(value, bps) {
    return (value * bps) / BPS;
}

function simulate({
    price18,
    debtWsxmr,
    pendingWsxmr,
    staticFloor,
    dolCollateralValue,
    dolWsxmrAmount,
    coLPCollateralValue = 0n,
    coLPWsxmrAmount = 0n,
    vaultDebtValue = 0n,
    vaultExcessValue = 0n,
    model = DEFAULT_MODEL,
}) {
    const dolWsxmrValue = (dolWsxmrAmount * price18) / 100000000n;
    const coLPWsxmrValue = (coLPWsxmrAmount * price18) / 100000000n;

    let directEffCollateral = mulBps(dolCollateralValue, model.honestDirect);
    let directEffWsxmr = mulBps(mulBps(dolWsxmrValue, model.honestDirect), model.dolWsxmrWeight);
    let coLPEffCollateral = mulBps(mulBps(coLPCollateralValue, model.honestDirect), model.coLPCollateralWeight);
    let coLPEffWsxmr = mulBps(mulBps(coLPWsxmrValue, model.honestDirect), model.coLPWsxmrWeight);

    const complementary = BPS - COLP_MAX_SHARE;
    const maxCoLPCollateral = (directEffCollateral * COLP_MAX_SHARE) / complementary;
    const maxCoLPWsxmr = (directEffWsxmr * COLP_MAX_SHARE) / complementary;
    const coLPCollateralCapped = coLPEffCollateral > maxCoLPCollateral;
    const coLPWsxmrCapped = coLPEffWsxmr > maxCoLPWsxmr;
    if (coLPCollateralCapped) coLPEffCollateral = maxCoLPCollateral;
    if (coLPWsxmrCapped) coLPEffWsxmr = maxCoLPWsxmr;

    const effectiveCollateral = directEffCollateral + coLPEffCollateral;
    const effectiveWsxmr = directEffWsxmr + coLPEffWsxmr;
    const upwardSecurity = mulBps(effectiveCollateral, model.stress);
    const downwardSecurity = mulBps(effectiveWsxmr, model.stress);
    const systemSecurity = upwardSecurity < downwardSecurity ? upwardSecurity : downwardSecurity;

    const systemDebtValue = ((debtWsxmr + pendingWsxmr) * price18) / 100000000n;
    const debtMintRequirement = mulBps(systemDebtValue, model.mintSecurityMultiple);
    const debtFullRequirement = mulBps(systemDebtValue, model.fullSecurityMultiple);
    const mintRequirement = staticFloor > debtMintRequirement ? staticFloor : debtMintRequirement;
    const fullRequirement = staticFloor > debtFullRequirement ? staticFloor : debtFullRequirement;
    const vaultDebtRequirement = mulBps(vaultDebtValue, model.vaultSecurityMultiple);
    const vaultExcessRequirement = mulBps(vaultExcessValue, model.excessSecurityMultiple);
    const vaultLiquidationRequirement = vaultDebtRequirement > vaultExcessRequirement
        ? vaultDebtRequirement
        : vaultExcessRequirement;

    // Balanced direct-oracle-liquidity estimate from the active model weights.
    // For collateral-side value C, upward security is:
    //   C × honestDirect × stress / 1e8
    // and downward security is:
    //   C × honestDirect × dolWsxmrWeight × stress / 1e12.
    // Use the weaker directional coefficient, scaled here by 1e12.
    const upCoefficientScaled = model.honestDirect * model.stress * 10000n;
    const downCoefficientScaled = model.honestDirect * model.dolWsxmrWeight * model.stress;
    const balancedCoefficientScaled = upCoefficientScaled < downCoefficientScaled ? upCoefficientScaled : downCoefficientScaled;
    const mintBalancedSide = balancedCoefficientScaled === 0n ? 0n : (mintRequirement * 1000000000000n) / balancedCoefficientScaled;
    const fullBalancedSide = balancedCoefficientScaled === 0n ? 0n : (fullRequirement * 1000000000000n) / balancedCoefficientScaled;

    return {
        dolWsxmrValue,
        coLPWsxmrValue,
        directEffCollateral,
        directEffWsxmr,
        coLPEffCollateral,
        coLPEffWsxmr,
        coLPCollateralCapped,
        coLPWsxmrCapped,
        upwardSecurity,
        downwardSecurity,
        systemSecurity,
        systemDebtValue,
        mintRequirement,
        fullRequirement,
        vaultDebtRequirement,
        vaultExcessRequirement,
        vaultLiquidationRequirement,
        vaultLiquidationPass: systemSecurity > 0n && systemSecurity >= vaultLiquidationRequirement,
        mintPass: systemSecurity > 0n && systemSecurity >= mintRequirement,
        fullPass: systemSecurity > 0n && systemSecurity >= fullRequirement,
        mintBalancedSide,
        fullBalancedSide,
    };
}

async function liveState() {
    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    const hubAbi = [
        'function getEndogenousRisk() external view returns (tuple(bool active, bool liquidationActive, uint8 confidence, uint256 shortPrice, uint256 mediumPrice, uint256 longPrice, uint256 mintThreshold, uint256 liquidationThreshold, uint256 harmonicLiquidity, uint256 oracleSecuritySystem, uint256 upwardOracleSecuritySystem, uint256 downwardOracleSecuritySystem, uint256 mintSecurityRequirement, uint256 fullSecurityRequirement, uint256 divergenceBps))',
        'function globalTotalDebt() external view returns (uint256)',
        'function globalPendingMintWsxmr() external view returns (uint256)',
        'function endogenousMinDepthValue() external view returns (uint256)',
        'function endogenousMinLiquidity() external view returns (uint256)',
        'function directOracleLiquidityTotal() external view returns (uint256)',
        'function coLPOracleLiquidityTotal() external view returns (uint256)',
        'function mintRecoveryStartedAt() external view returns (uint256)',
        'function fullRecoveryStartedAt() external view returns (uint256)',
        'function oracleSecuritySince() external view returns (uint256)',
        'function getOracleSecurityModel() external view returns (uint256 assumedHonestDirectBps, uint256 dolWsxmrWeightBps, uint256 coLPCollateralWeightBps, uint256 coLPWsxmrWeightBps, uint256 oracleStressRatioBps, uint256 oracleStressSqrtMinusOneBps, uint256 mintSecurityMultipleBps, uint256 fullSecurityMultipleBps, uint256 vaultSecurityMultipleBps, uint256 excessSecurityMultipleBps)',
    ];
    const poolAbi = [
        'function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)',
        'function observations(uint256) external view returns (uint32 blockTimestamp, int56 tickCumulative, uint160 secondsPerLiquidityCumulativeX128, bool initialized)',
    ];
    const hub = new ethers.Contract(HUB_ADDRESS, hubAbi, provider);
    const pool = new ethers.Contract(POOL_ADDRESS, poolAbi, provider);
    const [risk, debt, pending, floor, liquidityFloor, dolL, coLPL, mintStart, fullStart, securitySince, block] = await Promise.all([
        hub.getEndogenousRisk(), hub.globalTotalDebt(), hub.globalPendingMintWsxmr(),
        hub.endogenousMinDepthValue(), hub.endogenousMinLiquidity(),
        hub.directOracleLiquidityTotal(), hub.coLPOracleLiquidityTotal(),
        hub.mintRecoveryStartedAt(), hub.fullRecoveryStartedAt(), hub.oracleSecuritySince(),
        provider.getBlock('latest'),
    ]);
    let model = DEFAULT_MODEL;
    try {
        const modelRaw = await hub.getOracleSecurityModel();
        model = {
            stress: bigIntish(modelRaw.oracleStressSqrtMinusOneBps),
            honestDirect: bigIntish(modelRaw.assumedHonestDirectBps),
            dolWsxmrWeight: bigIntish(modelRaw.dolWsxmrWeightBps),
            coLPCollateralWeight: bigIntish(modelRaw.coLPCollateralWeightBps),
            coLPWsxmrWeight: bigIntish(modelRaw.coLPWsxmrWeightBps),
            mintSecurityMultiple: bigIntish(modelRaw.mintSecurityMultipleBps),
            fullSecurityMultiple: bigIntish(modelRaw.fullSecurityMultipleBps),
            vaultSecurityMultiple: bigIntish(modelRaw.vaultSecurityMultipleBps),
            excessSecurityMultiple: bigIntish(modelRaw.excessSecurityMultipleBps),
        };
    } catch (_) {
        // Alpha deployments predate getOracleSecurityModel(); keep the simulator usable against them.
    }

    let poolAge = 0;
    try {
        const slot0 = await pool.slot0();
        const cardinality = Number(slot0.observationCardinality);
        if (cardinality > 0) {
            const oldestIndex = (Number(slot0.observationIndex) + 1) % cardinality;
            let obs = await pool.observations(oldestIndex);
            if (!obs.initialized || Number(obs.blockTimestamp) === 0) obs = await pool.observations(0);
            if (obs.initialized && Number(obs.blockTimestamp) > 0) {
                poolAge = Math.max(0, Number(block.timestamp) - Number(obs.blockTimestamp));
            }
        }
    } catch (_) { /* age unavailable */ }

    return { risk, debt, pending, floor, liquidityFloor, dolL, coLPL, mintStart, fullStart, securitySince, now: Number(block.timestamp), poolAge, model };
}

async function main() {
    const a = args();
    let live = null;
    if (a.live) live = await liveState();

    const price18 = a.price
        ? parse18(a.price)
        : live?.risk?.mediumPrice?.gt(0) ? bigIntish(live.risk.mediumPrice) : parse18(process.env.SIM_PRICE_USDC || '390');
    const debtWsxmr = a.debt !== undefined ? parseWsxmr(a.debt) : live?.debt ? bigIntish(live.debt) : parseWsxmr(process.env.SIM_DEBT_WSXMR || '0');
    const pendingWsxmr = a.pending !== undefined ? parseWsxmr(a.pending) : live?.pending ? bigIntish(live.pending) : parseWsxmr(process.env.SIM_PENDING_WSXMR || '0');
    const staticFloor = a['static-floor'] !== undefined
        ? parse18(a['static-floor'])
        : live?.floor ? bigIntish(live.floor) : parse18(process.env.SIM_STATIC_FLOOR || '1000');

    const dolWsxmrAmount = parseWsxmr(a['dol-wsxmr'] || process.env.SIM_DOL_WSXMR || '0');
    const defaultDolCollateral = (dolWsxmrAmount * price18) / 100000000n;
    const dolCollateralValue = a['dol-usdc'] !== undefined
        ? parse18(a['dol-usdc'])
        : defaultDolCollateral;
    const coLPWsxmrAmount = parseWsxmr(a['colp-wsxmr'] || process.env.SIM_COLP_WSXMR || '0');
    const defaultCoLPCollateral = (coLPWsxmrAmount * price18) / 100000000n;
    const coLPCollateralValue = a['colp-usdc'] !== undefined
        ? parse18(a['colp-usdc'])
        : defaultCoLPCollateral;

    const vaultDebtValue = parse18(a['vault-debt-value'] || process.env.SIM_VAULT_DEBT_VALUE || '0');
    const vaultExcessValue = parse18(a['vault-excess-value'] || process.env.SIM_VAULT_EXCESS_VALUE || '0');

    const sim = simulate({
        price18, debtWsxmr, pendingWsxmr, staticFloor,
        dolCollateralValue, dolWsxmrAmount, coLPCollateralValue, coLPWsxmrAmount,
        vaultDebtValue, vaultExcessValue,
        model: live?.model || DEFAULT_MODEL,
    });

    console.log('Oracle security simulation — Base');
    console.log('price input:', format18(price18), 'normalized collateral/wsXMR');
    console.log('system debt:', ethers.utils.formatUnits(debtWsxmr, 8), 'wsXMR + pending', ethers.utils.formatUnits(pendingWsxmr, 8));
    console.log('static floor:', format18(staticFloor));
    console.log('');
    console.log('Input oracle liquidity:');
    console.log('  direct collateral-side value:', format18(dolCollateralValue));
    console.log('  direct wsXMR-side value:', format18(sim.dolWsxmrValue), `(${ethers.utils.formatUnits(dolWsxmrAmount, 8)} wsXMR)`);
    console.log('  co-LP collateral-side value:', format18(coLPCollateralValue));
    console.log('  co-LP wsXMR-side value:', format18(sim.coLPWsxmrValue), `(${ethers.utils.formatUnits(coLPWsxmrAmount, 8)} wsXMR)`);
    console.log('');
    console.log('Weighted security:');
    console.log('  upward:', format18(sim.upwardSecurity));
    console.log('  downward:', format18(sim.downwardSecurity));
    console.log('  system:', format18(sim.systemSecurity));
    if (sim.coLPCollateralCapped) console.log('  note: co-LP collateral leg hit the 40% circularity cap');
    if (sim.coLPWsxmrCapped) console.log('  note: co-LP wsXMR leg hit the 40% circularity cap');
    console.log('');
    console.log('Requirements:');
    console.log('  mint:', format18(sim.mintRequirement), `progress ${pct(sim.systemSecurity, sim.mintRequirement)}`, sim.mintPass ? 'PASS' : 'FAIL');
    console.log('  full:', format18(sim.fullRequirement), `progress ${pct(sim.systemSecurity, sim.fullRequirement)}`, sim.fullPass ? 'PASS' : 'FAIL');
    if (vaultDebtValue > 0n || vaultExcessValue > 0n) {
        console.log('  vault liquidation:', format18(sim.vaultLiquidationRequirement), `progress ${pct(sim.systemSecurity, sim.vaultLiquidationRequirement)}`, sim.vaultLiquidationPass ? 'PASS' : 'FAIL');
        console.log('    debt component:', format18(sim.vaultDebtRequirement), 'excess-equity component:', format18(sim.vaultExcessRequirement));
    }
    console.log('  debt value:', format18(sim.systemDebtValue));
    console.log('');
    console.log('Balanced direct-oracle-liquidity estimate:');
    console.log('  collateral-side value for mint requirement:', format18(sim.mintBalancedSide));
    console.log('  collateral-side value for full requirement:', format18(sim.fullBalancedSide));
    console.log('  total two-sided DOL for full requirement: ~', format18(sim.fullBalancedSide * 2n));

    const rawCollateral = parse18(a['dol-usdc'] || '0');
    if (rawCollateral > 0n && dolWsxmrAmount > 0n) {
        const rawUsdc = ethers.utils.parseUnits(a['dol-usdc'], 6);
        const roughLiquidity = sqrtBigInt(bigIntish(rawUsdc) * dolWsxmrAmount);
        console.log('  rough full-range liquidity units for direct input:', roughLiquidity.toString());
        if (live?.liquidityFloor) console.log('  raw liquidity-floor coverage:', pct(roughLiquidity, live.liquidityFloor));
    }

    if (live) {
        const confidenceNames = ['DISABLED', 'BOOTSTRAP', 'MINT_ACTIVE', 'FULL_ACTIVE', 'DEGRADED'];
        console.log('');
        console.log('Live chain state:');
        console.log('  confidence:', confidenceNames[Number(live.risk.confidence)] || String(live.risk.confidence));
        console.log('  active:', live.risk.active, 'liquidationActive:', live.risk.liquidationActive);
        console.log('  harmonicLiquidity:', live.risk.harmonicLiquidity.toString(), '/', live.liquidityFloor.toString(), `(${pct(live.risk.harmonicLiquidity, live.liquidityFloor)})`);
        console.log('  window prices short/medium/long:', format18(live.risk.shortPrice), '/', format18(live.risk.mediumPrice), '/', format18(live.risk.longPrice));
        console.log('  oracleSecuritySystem:', format18(live.risk.oracleSecuritySystem));
        console.log('  mint/full requirement:', format18(live.risk.mintSecurityRequirement), '/', format18(live.risk.fullSecurityRequirement));
        console.log('  directOracleLiquidityTotal:', live.dolL.toString());
        console.log('  coLPOracleLiquidityTotal:', live.coLPL.toString());
        console.log('  pool observation age:', duration(live.poolAge), '/', duration(FULL_MATURITY_SECONDS));

        const now = live.now;
        const mintStart = Number(live.mintStart.toString());
        const fullStart = Number(live.fullStart.toString());
        const securitySince = Number(live.securitySince.toString());
        console.log('  mint recovery:', mintStart ? `${duration(Math.min(MINT_RECOVERY_SECONDS, now - mintStart))}/${duration(MINT_RECOVERY_SECONDS)} elapsed` : 'not started');
        console.log('  full recovery:', fullStart ? `${duration(Math.min(FULL_RECOVERY_SECONDS, now - fullStart))}/${duration(FULL_RECOVERY_SECONDS)} elapsed` : 'not started');
        console.log('  security maturity:', securitySince ? `${duration(Math.min(FULL_MATURITY_SECONDS, now - securitySince))}/${duration(FULL_MATURITY_SECONDS)} elapsed` : 'not started');
    }
}

main().catch(err => { console.error(err); process.exit(1); });
