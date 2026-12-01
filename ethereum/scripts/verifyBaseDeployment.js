#!/usr/bin/env node
/**
 * Verify the active Base deployment on BaseScan and update the deployment
 * manifests when all submissions pass.
 *
 * Usage:
 *   cd ethereum
 *   node scripts/verifyBaseDeployment.js
 *   node scripts/verifyBaseDeployment.js VaultFacet MintFacet   # subset
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { ethers } = require('ethers');

const root = path.join(__dirname, '..');
const deploymentPath = path.join(root, 'deployments', 'base-deployment.json');
const frontendPath = path.join(__dirname, '..', '..', 'frontend', 'deployment.base.json');
const deployment = JSON.parse(fs.readFileSync(deploymentPath, 'utf8'));

const ZERO = ethers.constants.AddressZero;
const minThreshold = deployment.deploymentFloors.minThreshold;
const kickBondMin = deployment.deploymentFloors.kickBondMin;
const coreArgs = ethers.utils.defaultAbiCoder.encode(
    ['address', 'address', 'uint256', 'uint256'],
    [deployment.wsXMR, ZERO, minThreshold, kickBondMin]
);
const routerArgs = ethers.utils.defaultAbiCoder.encode(
    ['address', 'address', 'address', 'address', 'address'],
    [deployment.wsXmrHub, deployment.uniV3NFPM, deployment.usdc, deployment.wsXMR, deployment.pool]
);
const wsxmrArgs = ethers.utils.defaultAbiCoder.encode(['address'], [deployment.deployer]);

const facetContracts = [
    ['VaultFacet', 'contracts/facets/VaultFacet.sol:VaultFacet'],
    ['MintFacet', 'contracts/facets/MintFacet.sol:MintFacet'],
    ['BurnFacet', 'contracts/facets/BurnFacet.sol:BurnFacet'],
    ['BurnSettlementFacet', 'contracts/facets/BurnSettlementFacet.sol:BurnSettlementFacet'],
    ['LiquidationAuctionFacet', 'contracts/facets/LiquidationAuctionFacet.sol:LiquidationAuctionFacet'],
    ['CoLPFacet', 'contracts/facets/CoLPFacet.sol:CoLPFacet'],
    ['OracleLPFacet', 'contracts/facets/OracleLPFacet.sol:OracleLPFacet'],
    ['VaultViewFacet', 'contracts/facets/VaultViewFacet.sol:VaultViewFacet'],
    ['MintViewFacet', 'contracts/facets/MintViewFacet.sol:MintViewFacet'],
    ['CoLPPositionFacet', 'contracts/facets/CoLPPositionFacet.sol:CoLPPositionFacet'],
    ['CoLPRequestFacet', 'contracts/facets/CoLPRequestFacet.sol:CoLPRequestFacet'],
    ['LiquidationBackstopFacet', 'contracts/facets/LiquidationBackstopFacet.sol:LiquidationBackstopFacet'],
    ['LiquidationKickFacet', 'contracts/facets/LiquidationKickFacet.sol:LiquidationKickFacet'],
];

const contracts = [
    ['wsXMRCreate2Deployer', deployment.wsXMRCreate2?.deployer, 'contracts/Create2Deployer.sol:Create2Deployer', '0x'],
    ['wsXMR', deployment.wsXMR, 'contracts/wsXMR.sol:wsXMR', wsxmrArgs],
    ['wsXmrHub', deployment.wsXmrHub, 'contracts/core/wsXmrHub.sol:wsXmrHub', coreArgs],
    ...facetContracts.map(([name, source]) => [name, deployment.facets?.[name], source, coreArgs]),
    ['liquidityRouter', deployment.liquidityRouter, 'contracts/router/wsXMRLiquidityRouter.sol:wsXMRLiquidityRouter', routerArgs],
];

const requested = process.argv.slice(2);
const selected = requested.length
    ? contracts.filter(([name]) => requested.includes(name))
    : contracts;

function runVerify(name, address, source, constructorArgs) {
    if (!address) return { name, ok: false, output: 'missing address in manifest' };
    const args = [
        'verify-contract', address, source,
        '--chain', 'base',
        '--constructor-args', constructorArgs,
        '--watch', '--retries', '5', '--delay', '8',
    ];
    if (process.env.BASESCAN_API_KEY) args.push('--etherscan-api-key', process.env.BASESCAN_API_KEY);
    const res = spawnSync('forge', args, {
        cwd: root,
        encoding: 'utf8',
        env: process.env,
        maxBuffer: 16 * 1024 * 1024,
    });
    const output = `${res.stdout || ''}${res.stderr || ''}`;
    const ok = res.status === 0 && (
        output.includes('Contract successfully verified')
        || output.includes('is already verified')
        || output.includes('Pass - Verified')
    );
    return { name, ok, output, status: res.status };
}

(async () => {
    console.log(`Verifying ${selected.length} Base deployment contract(s)...`);
    const results = [];
    for (const [name, address, source, constructorArgs] of selected) {
        process.stdout.write(`\n== ${name} ${address || ''}\n`);
        const result = runVerify(name, address, source, constructorArgs);
        results.push(result);
        const lines = result.output.trim().split('\n');
        for (const line of lines.slice(-10)) console.log(line);
        if (!result.ok) console.error(`verification incomplete for ${name}`);
        await new Promise(resolve => setTimeout(resolve, 1500));
    }

    const failed = results.filter(r => !r.ok);
    if (failed.length === 0) {
        deployment.verification = {
            status: 'verified',
            verifiedContracts: contracts.map(([name]) => name),
            verifiedAt: new Date().toISOString(),
        };
        const json = JSON.stringify(deployment, null, 2) + '\n';
        fs.writeFileSync(deploymentPath, json);
        try { fs.writeFileSync(frontendPath, json); } catch (_) { /* frontend mirror optional */ }
        console.log('\nAll selected contracts verified; manifest verification status updated.');
        return;
    }

    console.error(`\n${failed.length}/${results.length} verification(s) incomplete: ${failed.map(f => f.name).join(', ')}`);
    process.exit(1);
})().catch(err => { console.error(err); process.exit(1); });
