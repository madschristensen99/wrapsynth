#!/usr/bin/env node
/**
 * Deploy-only entry point: deploys contracts and writes deployment manifests.
 *
 * This deliberately does NOT run mint/burn/co-LP/pool-swap live-test scripts.
 * Those scripts move real funds and may mint test wsXMR on mainnet deployments;
 * run them only explicitly via scripts/deployAndTestAll.js on a disposable beta.
 *
 * Usage:
 *   node scripts/deployOnly.js base|bnb|robinhood|ethereum
 *   npm run deploy -- base
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
require('dotenv').config();

const {
    CHAINS,
    runCmd,
    parseAddresses,
    writeDeployment,
    log,
    section,
} = require('./deployAndTestAll.js');

async function main() {
    const chain = (process.argv[2] || '').toLowerCase();
    if (!CHAINS[chain]) {
        log('Usage: node scripts/deployOnly.js base|bnb|robinhood|ethereum', 'red');
        process.exit(1);
    }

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
        log('Set it deliberately, or set ALLOW_ENDOGENOUS_DISABLED=true only for a deliberate floor-only deployment.', 'yellow');
        process.exit(1);
    }
    const endogenousEnabled = process.env.ENDOGENOUS_MIN_LIQUIDITY && process.env.ENDOGENOUS_MIN_LIQUIDITY !== '0';
    if (endogenousEnabled && !process.env.ENDOGENOUS_MIN_DEPTH_VALUE && process.env.ALLOW_ENDOGENOUS_ZERO_DEPTH !== 'true') {
        log('Missing env var: ENDOGENOUS_MIN_DEPTH_VALUE', 'red');
        log('Raw Uniswap liquidity units are width-dependent and cheap to spoof with narrow positions.', 'yellow');
        log('Set a normalized-collateral-denominated oracle-security floor, or set ALLOW_ENDOGENOUS_ZERO_DEPTH=true only for a deliberate test deployment.', 'yellow');
        process.exit(1);
    }

    log('\n' + '█'.repeat(70), 'bright');
    log(`  WRAPSYNTH — DEPLOY ONLY (${chain.toUpperCase()})`, 'bright');
    log('█'.repeat(70) + '\n', 'bright');
    log(`✓ Environment OK (rpc: ${rpcUrl})`, 'green');
    log('✓ Live test scripts are NOT run by this entry point', 'green');

    section(`STEP 1: Deploy contracts to ${chain}`);
    const forgeOutput = await runCmd('forge', [
        'script', `script/${CHAINS[chain].script}`,
        '--rpc-url', rpcUrl,
        '--broadcast', '--slow',
    ]);

    section('STEP 2: Update deployment manifest');
    const addr = parseAddresses(forgeOutput);
    const optionalKeys = new Set(['ed25519Helper', 'wsXMRCreate2Deployer', 'wsXMRVanitySalt']);
    const missingAddr = Object.entries(addr)
        .filter(([k, v]) => !v && (!optionalKeys.has(k) || (k === 'ed25519Helper' && chain === 'ethereum')))
        .map(([k]) => k);
    if (missingAddr.length) {
        log(`⚠️  Could not parse: ${missingAddr.join(', ')}`, 'yellow');
        log('  Refusing to write an incomplete deployment manifest', 'red');
        process.exit(1);
    }
    writeDeployment(chain, addr);

    section('DEPLOY ONLY COMPLETE');
    log('✓ Manifest written; no user-facing live test transactions were sent', 'green');
}

main().catch((err) => {
    section('FAILED');
    log(`Error: ${err.message}`, 'red');
    process.exit(1);
});
