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
 *   npm run deploy -- base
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
        collateralKey: 'cbbtc',
        // Mirrors contracts/BaseAddresses.sol — deploymentConfig.<chain>.js
        // reads these fields from the manifest.
        manifest: {
            cbbtc: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf',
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
        const re = new RegExp(`${label}:?\\s*([0-9]+)`);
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
        ed25519Helper: grab('Ed25519Helper deployed to'),
        pool: grab('Pool created') || grab('Pool already exists'),
        endogenousMinLiquidity: grabUint('Endogenous minimum liquidity'),
        minThreshold: grabUint('MIN_THRESHOLD'),
        kickBondMin: grabUint('KICK_BOND_MIN'),
    };

    // Also try the summary section
    if (!addr.wsXMR) addr.wsXMR = grab('wsXMR:');
    if (!addr.wsXmrHub) addr.wsXmrHub = grab('wsXmrHub:');
    if (!addr.liquidityRouter) addr.liquidityRouter = grab('LiquidityRouter:');
    if (!addr.VaultFacet) addr.VaultFacet = grab('VaultFacet:');
    if (!addr.MintFacet) addr.MintFacet = grab('MintFacet:');
    if (!addr.BurnFacet) addr.BurnFacet = grab('BurnFacet:');
    if (!addr.BurnSettlementFacet) addr.BurnSettlementFacet = grab('BurnSettlementFacet:');
    if (!addr.LiquidationAuctionFacet) addr.LiquidationAuctionFacet = grab('LiquidationAuction:');
    if (!addr.CoLPFacet) addr.CoLPFacet = grab('CoLPFacet:');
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
            windowsSeconds: [7200, 21600, 86400],
            mintRatioPercent: 150,
            liquidationRatioPercent: 120,
            coLPLiquidityTreatment: 'included-trusted-circular',
            currentLiquidityCap: true,
        },
        deploymentFloors: {
            minThreshold: addr.minThreshold || null,
            kickBondMin: addr.kickBondMin || null,
        },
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

        // ── Step 3: testFullCycleNow ──────────────────────────────────────────
        section('STEP 3: testFullCycleNow (mint + burn)');
        await runInherit('node', [`scripts/testFullCycleNow.${chain}.js`]);

        // ── Step 4: testCoLPNow ───────────────────────────────────────────────
        section('STEP 4: testCoLPNow (co-LP position)');
        await runInherit('node', [`scripts/testCoLPNow.${chain}.js`]);

        // ── Step 5: testPoolSwaps ─────────────────────────────────────────────
        section('STEP 5: testPoolSwaps (pool trading)');
        await runInherit('node', [`scripts/testPoolSwaps.${chain}.js`]);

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
main();
