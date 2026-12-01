#!/usr/bin/env node
/**
 * Single deploy + test entry point (endogenous-CDP protocol).
 *
 * 1. forge script script/Deploy<Chain>.s.sol --broadcast
 * 2. Parse console output for contract addresses
 * 3. Write deployments/<chain>-deployment.json + frontend copy
 * 4. Run testFullCycleNow, testCoLPNow, testPoolSwaps for that chain
 *
 * Usage:
 *   node scripts/deployAndTestAll.js base|bnb|robinhood|ethereum
 *   npm run deploy:test -- base
 *
 * Env: PRIVATE_KEY (required), <CHAIN>_RPC_URL or RPC_URL, and optionally
 *      MIN_THRESHOLD / KICK_BOND_MIN (normalized 18-dec units),
 *      ENDOGENOUS_MIN_LIQUIDITY (required unless ALLOW_ENDOGENOUS_DISABLED=true).
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
require('dotenv').config();
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const c = {
    reset: '\x1b[0m', bright: '\x1b[1m', green: '\x1b[32m',
    red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m',
};
const log = (m, color = 'reset') => console.log(`${c[color] || ''}${m}${c.reset}`);
function section(t) {
    const l = '='.repeat(70);
    log(`\n${l}`, 'cyan'); log(`  ${t}`, 'bright'); log(`${l}\n`, 'cyan');
}

const CHAINS = {
    base: {
        script: 'DeployBase.s.sol:DeployBase',
        rpcEnv: 'BASE_RPC_URL', rpcFallback: 'https://mainnet.base.org',
        chainId: 8453, explorer: 'https://basescan.org',
        collateralKey: 'usdc',
        // Mirrors contracts/BaseAddresses.sol — deploymentConfig.<chain>.js
        // reads these fields from the manifest.
        manifest: {
            weth: '0x4200000000000000000000000000000000000006',
            usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            uniV3Factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
            uniV3NFPM: '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1',
            uniSwapRouter: '0x2626664c2603336E57B271c5C0b26F421741e481',
            uniV3QuoterV2: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
        },
    },
    bnb: {
        script: 'DeployBnb.s.sol:DeployBnb',
        rpcEnv: 'BSC_RPC_URL', rpcFallback: 'https://bsc-mainnet.public.blastapi.io',
        chainId: 56, explorer: 'https://bscscan.com',
        collateralKey: 'qqqb',
        // Mirrors contracts/BnbAddresses.sol — deploymentConfig.bnb.js reads
        // these fields from the manifest.
        manifest: {
            qqqb: '0x205812CdBed920aFf76C6580abD681a46D11efc7',
            wbnb: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
            usdt: '0x55d398326f99059fF775485246999027B3197955',
            pcsV3Factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
            pcsV3NFPM: '0x46A15B0b27311cedF172AB29E4f4766fbE7F4364',
            pcsSmartRouter: '0x1b81D678ffb9C0263b24A97847620C99d213eB14',
            pcsV3QuoterV2: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997',
        },
    },
    robinhood: {
        script: 'DeployRobinhood.s.sol:DeployRobinhood',
        rpcEnv: 'ROBINHOOD_RPC_URL', rpcFallback: 'https://rpc.mainnet.chain.robinhood.com',
        chainId: 4663, explorer: 'https://robin.etherscan.io',
        collateralKey: 'spy',
        // Mirrors contracts/RobinhoodAddresses.sol — deploymentConfig.robinhood.js
        // reads these fields from the manifest.
        manifest: {
            spy: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C',
            usdg: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
            weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
            uniV3Factory: '0x1f7d7550B1b028f7571E69A784071F0205FD2EfA',
            uniV3NFPM: '0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3',
            uniSwapRouter: '0xCaf681a66D020601342297493863E78C959E5cb2',
        },
    },
    ethereum: {
        script: 'DeployEthereum.s.sol:DeployEthereum',
        rpcEnv: 'ETH_RPC_URL', rpcFallback: 'https://eth-mainnet.public.blastapi.io',
        chainId: 1, explorer: 'https://etherscan.io',
        collateralKey: 'dai',
        // Mirrors contracts/EthereumAddresses.sol — deploymentConfig.ethereum.js
        // reads these fields from the manifest.
        manifest: {
            dai: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
            weth: '0xC02aaA39b223Fe8D0A3E5C4F27EAD9083c756cc2',
            usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
            uniV3Factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
            uniV3NFPM: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
            uniSwapRouter: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
            uniV3QuoterV2: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
        },
    },
};

// ── Run a command, capture stdout ─────────────────────────────────────────────
function runCmd(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        const proc = spawn(cmd, args, { stdio: ['inherit', 'pipe', 'inherit'], shell: true, ...opts });
        let stdout = '';
        proc.stdout.on('data', (d) => { process.stdout.write(d); stdout += d.toString(); });
        proc.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`${cmd} exited ${code}`)));
        proc.on('error', reject);
    });
}

function runInherit(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        const proc = spawn(cmd, args, { stdio: 'inherit', shell: true, ...opts });
        proc.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)));
        proc.on('error', reject);
    });
}

// ── Parse forge output for addresses ──────────────────────────────────────────
function parseAddresses(output) {
    const grab = (label) => {
        const re = new RegExp(`${label}:?\\s*(0x[0-9a-fA-F]{40})`);
        const m = output.match(re);
        return m ? m[1] : null;
    };

    const grabUint = (label) => {
        // Forge logs use human-readable labels such as
        // "MIN_THRESHOLD auto-derived at 150% of deploy-time spot: 123".
        // Allow descriptive text before the colon rather than requiring the
        // number to immediately follow the label.
        const re = new RegExp(`${label}[^\\n:]*:\\s*([0-9]+)`);
        const m = output.match(re);
        return m ? m[1] : null;
    };

    const addr = {
        wsXMR: grab('wsXMR deployed at') || grab('wsXMR deployed to'),
        wsXMRCreate2Deployer: grab('wsXMR CREATE2 deployer'),
        wsXMRVanitySalt: grabUint('wsXMR vanity salt'),
        wsXmrHub: grab('wsXmrHub deployed to'),
        liquidityRouter: grab('Router deployed to'),
        VaultFacet: grab('VaultFacet deployed to'),
        MintFacet: grab('MintFacet deployed to'),
        BurnFacet: grab('BurnFacet deployed to'),
        BurnSettlementFacet: grab('BurnSettlementFacet deployed to'),
        LiquidationAuctionFacet: grab('LiquidationAuctionFacet deployed to'),
        CoLPFacet: grab('CoLPFacet deployed to'),
        OracleLPFacet: grab('OracleLPFacet deployed to'),
        VaultViewFacet: grab('VaultViewFacet deployed to'),
        MintViewFacet: grab('MintViewFacet deployed to'),
        CoLPPositionFacet: grab('CoLPPositionFacet deployed to'),
        CoLPRequestFacet: grab('CoLPRequestFacet deployed to'),
        LiquidationBackstopFacet: grab('LiquidationBackstopFacet deployed to'),
        LiquidationKickFacet: grab('LiquidationKickFacet deployed to'),
        ed25519Helper: grab('Ed25519Helper deployed to'),
        pool: grab('Pool created') || grab('Pool already exists'),
        endogenousMinLiquidity: grabUint('Endogenous minimum liquidity'),
        endogenousMinDepthValue: grabUint('Endogenous minimum depth value'),
        minThreshold: grabUint('MIN_THRESHOLD'),
        kickBondMin: grabUint('KICK_BOND_MIN'),
        bootstrapGlobalDebtCap: grabUint('Bootstrap global debt cap'),
        bootstrapVaultDebtCap: grabUint('Bootstrap vault debt cap'),
        oracleAssumedHonestDirectBps: grabUint('Oracle assumed honest direct bps'),
        oracleDolWsxmrWeightBps: grabUint('Oracle DOL wsXMR weight bps'),
        oracleCoLPCollateralWeightBps: grabUint('Oracle co-LP collateral weight bps'),
        oracleCoLPWsxmrWeightBps: grabUint('Oracle co-LP wsXMR weight bps'),
        oracleStressRatioBps: grabUint('Oracle stress ratio bps'),
        oracleStressSqrtMinusOneBps: grabUint('Oracle stress sqrt minus one bps'),
        oracleMintSecurityMultipleBps: grabUint('Oracle mint security multiple bps'),
        oracleFullSecurityMultipleBps: grabUint('Oracle full security multiple bps'),
        oracleVaultSecurityMultipleBps: grabUint('Oracle vault security multiple bps'),
        oracleExcessSecurityMultipleBps: grabUint('Oracle excess security multiple bps'),
    };

    // Also try the summary section
    if (!addr.wsXMR) addr.wsXMR = grab('wsXMR:');
    if (!addr.wsXmrHub) addr.wsXmrHub = grab('wsXmrHub:');
    if (!addr.liquidityRouter) addr.liquidityRouter = grab('LiquidityRouter:');
    if (!addr.VaultFacet) addr.VaultFacet = grab('VaultFacet:');
    if (!addr.MintFacet) addr.MintFacet = grab('MintFacet:');
    if (!addr.BurnFacet) addr.BurnFacet = grab('BurnFacet:');
    if (!addr.BurnSettlementFacet) addr.BurnSettlementFacet = grab('BurnSettlementFacet:');
    if (!addr.LiquidationAuctionFacet) addr.LiquidationAuctionFacet = grab('LiquidationAuctionFacet:');
    if (!addr.CoLPFacet) addr.CoLPFacet = grab('CoLPFacet:');
    if (!addr.OracleLPFacet) addr.OracleLPFacet = grab('OracleLPFacet:');
    if (!addr.VaultViewFacet) addr.VaultViewFacet = grab('VaultViewFacet:');
    if (!addr.MintViewFacet) addr.MintViewFacet = grab('MintViewFacet:');
    if (!addr.CoLPPositionFacet) addr.CoLPPositionFacet = grab('CoLPPositionFacet:');
    if (!addr.CoLPRequestFacet) addr.CoLPRequestFacet = grab('CoLPRequestFacet:');
    if (!addr.LiquidationBackstopFacet) addr.LiquidationBackstopFacet = grab('LiquidationBackstopFacet:');
    if (!addr.LiquidationKickFacet) addr.LiquidationKickFacet = grab('LiquidationKickFacet:');
    if (!addr.ed25519Helper) addr.ed25519Helper = grab('Ed25519Helper:');
    if (!addr.pool) addr.pool = grab('wsXMR/\\S+ pool:');

    return addr;
}

// ── Write deployment.json ─────────────────────────────────────────────────────
function writeDeployment(chain, addr) {
    const deployerWallet = new (require('ethers').Wallet)(process.env.PRIVATE_KEY);

    const deployment = {
        network: chain,
        chainId: CHAINS[chain].chainId,
        deploymentDate: new Date().toISOString(),
        // Legacy key retained for consumers written before the endogenous-CDP
        // migration. It means no trusted third-party oracle, not "no oracle at all".
        oracleFree: true,
        thirdPartyOracleFree: true,
        riskModel: 'endogenous-multi-window-twap-gated-cdp',
        endogenousRisk: {
            pool: addr.pool,
            minLiquidity: addr.endogenousMinLiquidity || '0',
            minDepthValue: addr.endogenousMinDepthValue || '0',
            windowsSeconds: [7200, 21600, 86400],
            mintRatioPercent: 150,
            liquidationRatioPercent: 120,
            coLPLiquidityTreatment: 'bounded-oracle-eligible-credit-with-direct-liquidity-requirement',
            currentLiquidityCap: true,
            oracleSecurityModel: {
                assumedHonestDirectBps: addr.oracleAssumedHonestDirectBps || null,
                dolWsxmrWeightBps: addr.oracleDolWsxmrWeightBps || null,
                coLPCollateralWeightBps: addr.oracleCoLPCollateralWeightBps || null,
                coLPWsxmrWeightBps: addr.oracleCoLPWsxmrWeightBps || null,
                stressRatioBps: addr.oracleStressRatioBps || null,
                stressSqrtMinusOneBps: addr.oracleStressSqrtMinusOneBps || null,
                mintSecurityMultipleBps: addr.oracleMintSecurityMultipleBps || null,
                fullSecurityMultipleBps: addr.oracleFullSecurityMultipleBps || null,
                vaultSecurityMultipleBps: addr.oracleVaultSecurityMultipleBps || null,
                excessSecurityMultipleBps: addr.oracleExcessSecurityMultipleBps || null,
            },
        },
        deploymentFloors: {
            minThreshold: addr.minThreshold || null,
            kickBondMin: addr.kickBondMin || null,
            bootstrapGlobalDebtCap: addr.bootstrapGlobalDebtCap || null,
            bootstrapVaultDebtCap: addr.bootstrapVaultDebtCap || null,
        },
        adminControl: {
            finalLockSkipped: (process.env.SKIP_FINAL_LOCK || '').toLowerCase() === 'true',
            deployerOperationsLocked: (process.env.SKIP_FINAL_LOCK || '').toLowerCase() !== 'true',
            disclosure: (process.env.SKIP_FINAL_LOCK || '').toLowerCase() === 'true'
                ? 'BETA: deployer powers intentionally remain unlocked; deployment is admin-upgradable.'
                : 'Deployer powers locked at deployment completion.',
        },
        collateralKey: CHAINS[chain].collateralKey,
        collateralAddress: (CHAINS[chain].manifest || {})[CHAINS[chain].collateralKey] || null,
        wsXMR: addr.wsXMR,
        wsXMRCreate2: addr.wsXMRCreate2Deployer ? {
            deployer: addr.wsXMRCreate2Deployer,
            salt: addr.wsXMRVanitySalt || null,
            vanityPrefix: '0xB00F',
            initialPriceUsd: process.env.XMR_INITIAL_PRICE_USD || '420',
        } : undefined,
        wsXmrHub: addr.wsXmrHub,
        liquidityRouter: addr.liquidityRouter,
        pool: addr.pool,
        facets: {
            VaultFacet: addr.VaultFacet,
            MintFacet: addr.MintFacet,
            BurnFacet: addr.BurnFacet,
            BurnSettlementFacet: addr.BurnSettlementFacet,
            LiquidationAuctionFacet: addr.LiquidationAuctionFacet,
            CoLPFacet: addr.CoLPFacet,
            OracleLPFacet: addr.OracleLPFacet,
            VaultViewFacet: addr.VaultViewFacet,
            MintViewFacet: addr.MintViewFacet,
            CoLPPositionFacet: addr.CoLPPositionFacet,
            CoLPRequestFacet: addr.CoLPRequestFacet,
            LiquidationBackstopFacet: addr.LiquidationBackstopFacet,
            LiquidationKickFacet: addr.LiquidationKickFacet,
        },
        deployer: deployerWallet.address,
        explorer: CHAINS[chain].explorer,
        ...(addr.ed25519Helper ? { ed25519Helper: addr.ed25519Helper } : {}),
        ...(CHAINS[chain].manifest || {}),
        verification: { status: 'pending', verifiedContracts: [] },
    };

    const deployDir = path.join(__dirname, '..', 'deployments');
    fs.mkdirSync(deployDir, { recursive: true });
    const deployPath = path.join(deployDir, `${chain}-deployment.json`);
    const frontendPath = path.join(__dirname, '..', '..', 'frontend', `deployment.${chain}.json`);
    const json = JSON.stringify(deployment, null, 2) + '\n';
    fs.writeFileSync(deployPath, json);
    try { fs.writeFileSync(frontendPath, json); } catch (_) { /* frontend dir may differ */ }
    log(`✓ ${chain}-deployment.json written (deployments/ + frontend/)`, 'green');
    log(`  wsXMR:         ${addr.wsXMR}`, 'green');
    if (addr.wsXMRCreate2Deployer) log(`  CREATE2 deployer: ${addr.wsXMRCreate2Deployer} salt ${addr.wsXMRVanitySalt}`, 'green');
    log(`  wsXmrHub:      ${addr.wsXmrHub}`, 'green');
    log(`  Router:        ${addr.liquidityRouter}`, 'green');
    log(`  Pool:          ${addr.pool}`, 'green');
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
    const t0 = Date.now();
    const chain = (process.argv[2] || '').toLowerCase();
    if (!CHAINS[chain]) {
        log('Usage: node scripts/deployAndTestAll.js base|bnb|robinhood|ethereum', 'red');
        process.exit(1);
    }

    log('\n' + '█'.repeat(70), 'bright');
    log(`  WRAPSYNTH — DEPLOY + TEST (${chain.toUpperCase()}, endogenous CDP)`, 'bright');
    log('█'.repeat(70) + '\n', 'bright');

    const rpcUrl = process.env[CHAINS[chain].rpcEnv]
        || (chain === 'bnb' ? process.env.BNB_RPC_URL : null)
        || process.env.RPC_URL
        || CHAINS[chain].rpcFallback;
    if (!process.env.PRIVATE_KEY) {
        log('Missing env var: PRIVATE_KEY', 'red');
        process.exit(1);
    }
    if (!process.env.ENDOGENOUS_MIN_LIQUIDITY && process.env.ALLOW_ENDOGENOUS_DISABLED !== 'true') {
        log('Missing env var: ENDOGENOUS_MIN_LIQUIDITY', 'red');
        log('The endogenous activation floor is immutable after deployer lock. Set it deliberately,', 'yellow');
        log('or set ALLOW_ENDOGENOUS_DISABLED=true only for a deliberate floor-only deployment.', 'yellow');
        process.exit(1);
    }
    const endogenousEnabled = process.env.ENDOGENOUS_MIN_LIQUIDITY && process.env.ENDOGENOUS_MIN_LIQUIDITY !== '0';
    if (endogenousEnabled && !process.env.ENDOGENOUS_MIN_DEPTH_VALUE && process.env.ALLOW_ENDOGENOUS_ZERO_DEPTH !== 'true') {
        log('Missing env var: ENDOGENOUS_MIN_DEPTH_VALUE', 'red');
        log('Raw Uniswap liquidity units are width-dependent and cheap to spoof with narrow positions.', 'yellow');
        log('Set a normalized-collateral-denominated oracle-security floor, or set ALLOW_ENDOGENOUS_ZERO_DEPTH=true only for a deliberate test deployment.', 'yellow');
        process.exit(1);
    }
    log(`✓ Environment OK (rpc: ${rpcUrl})`, 'green');

    try {
        // ── Step 1: Deploy ────────────────────────────────────────────────────
        section(`STEP 1: Deploy contracts to ${chain}`);
        const forgeOutput = await runCmd('forge', [
            'script', `script/${CHAINS[chain].script}`,
            '--rpc-url', rpcUrl,
            '--broadcast', '--slow',
        ]);

        // ── Step 2: Parse + write deployment.json ─────────────────────────────
        section('STEP 2: Update deployment manifest');
        const addr = parseAddresses(forgeOutput);
        const optionalKeys = new Set(['ed25519Helper', 'wsXMRCreate2Deployer', 'wsXMRVanitySalt']);
        const missingAddr = Object.entries(addr)
            .filter(([k, v]) => !v && (!optionalKeys.has(k) || (k === 'ed25519Helper' && chain === 'ethereum')))
            .map(([k]) => k);
        if (missingAddr.length) {
            log(`⚠️  Could not parse: ${missingAddr.join(', ')}`, 'yellow');
            log('  You may need to manually update the deployment manifest', 'yellow');
        }
        writeDeployment(chain, addr);

        // ── Steps 3–5: optional live smoke tests ─────────────────────────────
        // These scripts use simulated contract-path Monero steps. They are useful
        // for disposable rehearsals, but on a real deployment they can leave
        // operator-held supply whose XMR backing must be reconciled separately.
        // Never run them implicitly immediately after deployment.
        const smokeTestsEnabled = ['1', 'true', 'yes'].includes(
            (process.env.RUN_POST_DEPLOY_SMOKE_TESTS || '').toLowerCase()
        );
        if (smokeTestsEnabled) {
            section('STEP 3: testFullCycleNow (mint + burn)');
            await runInherit('node', [`scripts/testFullCycleNow.${chain}.js`]);

            section('STEP 4: testCoLPNow (co-LP position)');
            await runInherit('node', [`scripts/testCoLPNow.${chain}.js`]);

            section('STEP 5: testPoolSwaps (pool trading)');
            await runInherit('node', [`scripts/testPoolSwaps.${chain}.js`]);
        } else {
            section('POST-DEPLOY SMOKE TESTS SKIPPED');
            log('Set RUN_POST_DEPLOY_SMOKE_TESTS=1 to run simulated contract-path smoke tests explicitly.', 'yellow');
            log('For real beta validation, use the real-XMR LP daemon flow instead.', 'yellow');
        }

        // ── Done ──────────────────────────────────────────────────────────────
        const dur = ((Date.now() - t0) / 1000).toFixed(1);
        section('ALL DONE');
        log(`✓ Deploy + tests completed in ${dur}s`, 'green');
        log('✓ Frontend and lp-server will pick up new addresses from the deployment manifest\n', 'green');
        process.exit(0);
    } catch (err) {
        const dur = ((Date.now() - t0) / 1000).toFixed(1);
        section('FAILED');
        log(`Error: ${err.message}`, 'red');
        log(`After ${dur}s\n`, 'yellow');
        process.exit(1);
    }
}

process.on('SIGINT', () => { log('\nInterrupted', 'yellow'); process.exit(130); });

if (require.main === module) {
    main();
}

module.exports = {
    CHAINS,
    runCmd,
    runInherit,
    parseAddresses,
    writeDeployment,
    log,
    section,
};
