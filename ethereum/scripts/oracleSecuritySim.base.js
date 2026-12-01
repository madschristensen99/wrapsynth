#!/usr/bin/env node
/**
 * Simplified endogenous oracle-security simulator/monitor for the Base deployment.
 *
 * Examples:
 *   node scripts/oracleSecuritySim.base.js --live
 *   node scripts/oracleSecuritySim.base.js --price 390 --debt 0.065 --static-floor 1000 \
 *     --canonical-usdc 100 --canonical-wsxmr 0.2564
 *
 * Values are normalized-collateral-unit approximations. For USDC, normalized
 * units map 1:1 to nominal USD. The simulator mirrors the simplified contract
 * model: one uniform canonical-liquidity class, one circularity haircut, and a
 * directional full-range manipulation-cost proxy.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { ethers } = require('ethers');
const { HUB_ADDRESS, POOL_ADDRESS, RPC_URL } = require('./deploymentConfig.base');

const BPS = 10000n;
const DEFAULT_MODEL = {
    haircut: 5000n,
    stress: 4142n, // sqrt(2)-1
    activationSecurityMultiple: 1000n,
    vaultSecurityMultiple: 1000n,
    excessSecurityMultiple: 2500n,
};
const ACTIVATION_RECOVERY_SECONDS = 43200;
const ACTIVATION_MATURITY_SECONDS = 129600;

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
function bigIntish(value) { return BigInt(value?.toString?.() || '0'); }
function format18(value) {
    return Number(ethers.utils.formatEther(value)).toLocaleString(undefined, { maximumFractionDigits: 6 });
}
function pct(part, whole) {
    part = bigIntish(part); whole = bigIntish(whole);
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
function mulBps(value, bps) { return (value * bps) / BPS; }

function simulate({
    price18,
    debtWsxmr,
    pendingWsxmr,
    staticFloor,
    canonicalCollateralValue,
    canonicalWsxmrAmount,
    vaultDebtValue = 0n,
    vaultExcessValue = 0n,
    model = DEFAULT_MODEL,
}) {
    const canonicalWsxmrValue = (canonicalWsxmrAmount * price18) / 100000000n;
    const effectiveCollateral = mulBps(canonicalCollateralValue, model.haircut);
    const effectiveWsxmr = mulBps(canonicalWsxmrValue, model.haircut);
    const upwardSecurity = mulBps(effectiveCollateral, model.stress);
    const downwardSecurity = mulBps(effectiveWsxmr, model.stress);
    const systemSecurity = upwardSecurity < downwardSecurity ? upwardSecurity : downwardSecurity;

    const systemDebtValue = ((debtWsxmr + pendingWsxmr) * price18) / 100000000n;
    const debtActivationRequirement = mulBps(systemDebtValue, model.activationSecurityMultiple);
    const activationRequirement = staticFloor > debtActivationRequirement ? staticFloor : debtActivationRequirement;

    const vaultDebtRequirement = mulBps(vaultDebtValue, model.vaultSecurityMultiple);
    const vaultExcessRequirement = mulBps(vaultExcessValue, model.excessSecurityMultiple);
    const vaultLiquidationRequirement = vaultDebtRequirement > vaultExcessRequirement
        ? vaultDebtRequirement
        : vaultExcessRequirement;

    // For a balanced two-sided canonical position with value C on each side:
    // security = C × haircut × stress / 1e8. This is a planning approximation;
    // the contract derives exact full-range token amounts at current spot.
    const coefficient = model.haircut * model.stress;
    const balancedSideForActivation = coefficient === 0n
        ? 0n
        : (activationRequirement * 100000000n) / coefficient;

    return {
        canonicalWsxmrValue,
        effectiveCollateral,
        effectiveWsxmr,
        upwardSecurity,
        downwardSecurity,
        systemSecurity,
        systemDebtValue,
        activationRequirement,
        activationPass: systemSecurity > 0n && systemSecurity >= activationRequirement,
        vaultDebtRequirement,
        vaultExcessRequirement,
        vaultLiquidationRequirement,
        // Wrongful liquidation primarily needs upward manipulation resistance.
        vaultLiquidationPass: upwardSecurity > 0n && upwardSecurity >= vaultLiquidationRequirement,
        balancedSideForActivation,
    };
}

async function liveState() {
    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    const hubAbi = [
        'function getEndogenousRisk() external view returns (tuple(bool active, bool liquidationActive, uint8 confidence, uint256 mintThreshold, uint256 liquidationThreshold, uint256 harmonicLiquidity, uint256 oracleSecuritySystem, uint256 canonicalLiquidity, uint256 securityRequirement, uint256 divergenceBps))',
        'function getOraclePrices() external view returns (uint256 shortPrice, uint256 mediumPrice, uint256 longPrice)',
        'function globalTotalDebt() external view returns (uint256)',
        'function globalPendingMintWsxmr() external view returns (uint256)',
        'function endogenousMinDepthValue() external view returns (uint256)',
        'function endogenousMinLiquidity() external view returns (uint256)',
        'function protocolCoLPLiquidity() external view returns (uint256)',
        'function directOracleLiquidityTotal() external view returns (uint256)',
        'function oracleSecuritySince() external view returns (uint256)',
        'function getOracleSecurityModel() external view returns (uint256 canonicalLiquidityHaircutBps, uint256 oracleStressRatioBps, uint256 oracleStressSqrtMinusOneBps, uint256 activationSecurityMultipleBps, uint256 vaultSecurityMultipleBps, uint256 excessSecurityMultipleBps)',
    ];
    const poolAbi = [
        'function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)',
        'function observations(uint256) external view returns (uint32 blockTimestamp, int56 tickCumulative, uint160 secondsPerLiquidityCumulativeX128, bool initialized)',
    ];
    const hub = new ethers.Contract(HUB_ADDRESS, hubAbi, provider);
    const pool = new ethers.Contract(POOL_ADDRESS, poolAbi, provider);
    const [risk, prices, debt, pending, floor, liquidityFloor, protocolCoLPL, directL, securitySince, block] = await Promise.all([
        hub.getEndogenousRisk(), hub.getOraclePrices(), hub.globalTotalDebt(), hub.globalPendingMintWsxmr(),
        hub.endogenousMinDepthValue(), hub.endogenousMinLiquidity(),
        hub.protocolCoLPLiquidity(), hub.directOracleLiquidityTotal(), hub.oracleSecuritySince(),
        provider.getBlock('latest'),
    ]);
    let model = DEFAULT_MODEL;
    try {
        const modelRaw = await hub.getOracleSecurityModel();
        model = {
            haircut: bigIntish(modelRaw.canonicalLiquidityHaircutBps),
            stress: bigIntish(modelRaw.oracleStressSqrtMinusOneBps),
            activationSecurityMultiple: bigIntish(modelRaw.activationSecurityMultipleBps),
            vaultSecurityMultiple: bigIntish(modelRaw.vaultSecurityMultipleBps),
            excessSecurityMultiple: bigIntish(modelRaw.excessSecurityMultipleBps),
        };
    } catch (_) { /* keep defaults for pre-tunable deployments */ }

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

    return { risk, prices, debt, pending, floor, liquidityFloor, protocolCoLPL, directL, securitySince, now: Number(block.timestamp), poolAge, model };
}

async function main() {
    const a = args();
    let live = null;
    if (a.live) live = await liveState();

    const mediumPrice = live?.prices?.mediumPrice || live?.prices?.[1];
    const price18 = a.price
        ? parse18(a.price)
        : mediumPrice && bigIntish(mediumPrice) > 0n ? bigIntish(mediumPrice) : parse18(process.env.SIM_PRICE_USDC || '390');
    const debtWsxmr = a.debt !== undefined ? parseWsxmr(a.debt) : live?.debt ? bigIntish(live.debt) : parseWsxmr(process.env.SIM_DEBT_WSXMR || '0');
    const pendingWsxmr = a.pending !== undefined ? parseWsxmr(a.pending) : live?.pending ? bigIntish(live.pending) : parseWsxmr(process.env.SIM_PENDING_WSXMR || '0');
    const staticFloor = a['static-floor'] !== undefined
        ? parse18(a['static-floor'])
        : live?.floor ? bigIntish(live.floor) : parse18(process.env.SIM_STATIC_FLOOR || '1000');

    // Canonical inputs are uniform. Legacy --dol-* and --colp-* inputs are still
    // accepted and summed so older operational notes remain usable.
    const canonicalWsxmrAmount =
        parseWsxmr(a['canonical-wsxmr'] || process.env.SIM_CANONICAL_WSXMR || '0') +
        parseWsxmr(a['dol-wsxmr'] || process.env.SIM_DOL_WSXMR || '0') +
        parseWsxmr(a['colp-wsxmr'] || process.env.SIM_COLP_WSXMR || '0');
    const balancedCollateralDefault = (canonicalWsxmrAmount * price18) / 100000000n;
    let canonicalCollateralValue = balancedCollateralDefault;
    if (a['canonical-usdc'] !== undefined || process.env.SIM_CANONICAL_USDC) {
        canonicalCollateralValue = parse18(a['canonical-usdc'] || process.env.SIM_CANONICAL_USDC);
    } else if (a['dol-usdc'] !== undefined || a['colp-usdc'] !== undefined) {
        canonicalCollateralValue = parse18(a['dol-usdc'] || '0') + parse18(a['colp-usdc'] || '0');
    }

    const vaultDebtValue = parse18(a['vault-debt-value'] || process.env.SIM_VAULT_DEBT_VALUE || '0');
    const vaultExcessValue = parse18(a['vault-excess-value'] || process.env.SIM_VAULT_EXCESS_VALUE || '0');

    const sim = simulate({
        price18, debtWsxmr, pendingWsxmr, staticFloor,
        canonicalCollateralValue, canonicalWsxmrAmount,
        vaultDebtValue, vaultExcessValue,
        model: live?.model || DEFAULT_MODEL,
    });

    console.log('Simplified oracle security simulation — Base');
    console.log('price input:', format18(price18), 'normalized collateral/wsXMR');
    console.log('system debt:', ethers.utils.formatUnits(debtWsxmr, 8), 'wsXMR + pending', ethers.utils.formatUnits(pendingWsxmr, 8));
    console.log('static floor:', format18(staticFloor));
    console.log('');
    console.log('Input canonical liquidity:');
    console.log('  collateral-side value:', format18(canonicalCollateralValue));
    console.log('  wsXMR-side value:', format18(sim.canonicalWsxmrValue), `(${ethers.utils.formatUnits(canonicalWsxmrAmount, 8)} wsXMR)`);
    console.log('');
    console.log('Directional manipulation-cost security:');
    console.log('  upward:', format18(sim.upwardSecurity));
    console.log('  downward:', format18(sim.downwardSecurity));
    console.log('  system/weaker direction:', format18(sim.systemSecurity));
    console.log('');
    console.log('Requirements:');
    console.log('  activation:', format18(sim.activationRequirement), `progress ${pct(sim.systemSecurity, sim.activationRequirement)}`, sim.activationPass ? 'PASS' : 'FAIL');
    if (vaultDebtValue > 0n || vaultExcessValue > 0n) {
        console.log('  vault liquidation:', format18(sim.vaultLiquidationRequirement), `upward progress ${pct(sim.upwardSecurity, sim.vaultLiquidationRequirement)}`, sim.vaultLiquidationPass ? 'PASS' : 'FAIL');
        console.log('    debt component:', format18(sim.vaultDebtRequirement), 'excess-equity component:', format18(sim.vaultExcessRequirement));
    }
    console.log('  debt value:', format18(sim.systemDebtValue));
    console.log('');
    console.log('Balanced canonical-liquidity estimate:');
    console.log('  value needed on EACH side for activation:', format18(sim.balancedSideForActivation));
    console.log('  total two-sided value for activation: ~', format18(sim.balancedSideForActivation * 2n));

    if (canonicalCollateralValue > 0n && canonicalWsxmrAmount > 0n) {
        const rawUsdc = ethers.utils.parseUnits(ethers.utils.formatEther(canonicalCollateralValue), 6);
        const roughLiquidity = sqrtBigInt(bigIntish(rawUsdc) * canonicalWsxmrAmount);
        console.log('  rough full-range liquidity units for input:', roughLiquidity.toString());
        if (live?.liquidityFloor) console.log('  raw liquidity-floor coverage:', pct(roughLiquidity, live.liquidityFloor));
    }

    if (live) {
        const confidenceNames = ['DISABLED', 'BOOTSTRAP', 'ACTIVE', 'DEGRADED'];
        const [shortPrice, mediumPriceLive, longPrice] = live.prices;
        console.log('');
        console.log('Live chain state:');
        console.log('  confidence:', confidenceNames[Number(live.risk.confidence)] || String(live.risk.confidence));
        console.log('  active:', live.risk.active, 'liquidationActive:', live.risk.liquidationActive);
        console.log('  harmonicLiquidity:', live.risk.harmonicLiquidity.toString(), '/', live.liquidityFloor.toString(), `(${pct(live.risk.harmonicLiquidity, live.liquidityFloor)})`);
        console.log('  window prices short/medium/long:', format18(shortPrice), '/', format18(mediumPriceLive), '/', format18(longPrice));
        console.log('  oracleSecuritySystem:', format18(live.risk.oracleSecuritySystem));
        console.log('  activation requirement:', format18(live.risk.securityRequirement));
        console.log('  canonicalLiquidity:', live.risk.canonicalLiquidity.toString());
        console.log('  protocolCoLPLiquidity:', live.protocolCoLPL.toString());
        console.log('  directOracleLiquidityTotal:', live.directL.toString());
        console.log('  pool observation age:', duration(live.poolAge), '/', duration(ACTIVATION_MATURITY_SECONDS));
        const securitySince = Number(live.securitySince.toString());
        console.log('  security continuity:', securitySince ? `${duration(Math.min(ACTIVATION_RECOVERY_SECONDS, live.now - securitySince))}/${duration(ACTIVATION_RECOVERY_SECONDS)} elapsed` : 'not started');
    }
}

main().catch(err => { console.error(err); process.exit(1); });
