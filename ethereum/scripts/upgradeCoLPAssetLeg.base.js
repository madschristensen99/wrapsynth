#!/usr/bin/env node
/**
 * Upgrade the live Base beta diamond to asset-leg co-LP principal semantics.
 *
 * Default mode is a dry run. Broadcast requires an explicit --broadcast flag:
 *   node scripts/upgradeCoLPAssetLeg.base.js --broadcast
 *
 * The script is resumable: deployment and selector-migration state is written to
 * ethereum/deployments/base-colp-asset-leg-upgrade.json after every broadcast step.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');

const REPO_ROOT = path.join(__dirname, '..', '..');
const ETH_ROOT = path.join(__dirname, '..');
const FRONTEND_MANIFEST = path.join(REPO_ROOT, 'frontend', 'deployment.base.json');
const ETH_MANIFEST = path.join(ETH_ROOT, 'deployments', 'base-deployment.json');
const STATE_PATH = process.env.UPGRADE_STATE_PATH
    ? path.resolve(process.env.UPGRADE_STATE_PATH)
    : path.join(ETH_ROOT, 'deployments', 'base-colp-asset-leg-upgrade.json');

const BROADCAST = process.argv.includes('--broadcast');
const RPC_URL = process.env.BASE_RPC_URL || process.env.RPC_URL || 'https://mainnet.base.org';

// Facets whose compiled logic depends on co-LP backing, unwind distribution, or
// liquidation settlement. Mint/Burn/OracleLP do not depend on the changed co-LP logic.
const FACET_NAMES = [
    'VaultFacet',
    'CoLPFacet',
    'CoLPRequestFacet',
    'CoLPPositionFacet',
    'VaultViewFacet',
    'LiquidationAuctionFacet',
    'LiquidationBackstopFacet',
    'LiquidationKickFacet',
];

const HUB_ABI = [
    'function deployer() view returns (address)',
    'function deployerOperationsLocked() view returns (bool)',
    'function facets(address) view returns (bool)',
    'function getFacetAddress(bytes4) view returns (address)',
    'function removeSelectors(bytes4[] selectors)',
    'function addFacet(address facet)',
    'function addSelectors(address facet, bytes4[] selectors)',
];

const SELECTORS_ABI = ['function selectors() pure returns (bytes4[])'];
const HEALTH_ABI = [
    'function getVaultHealthV2(address) view returns (uint256)',
    'function isVaultLiquidatableV2(address) view returns (bool)',
];

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, obj) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
    fs.renameSync(tmp, file);
}

function loadArtifact(name) {
    const artifactPath = path.join(ETH_ROOT, 'out', `${name}.sol`, `${name}.json`);
    if (!fs.existsSync(artifactPath)) {
        throw new Error(`Missing artifact ${artifactPath}; run forge build first`);
    }
    const artifact = readJson(artifactPath);
    if (!artifact.bytecode || !artifact.bytecode.object || artifact.bytecode.object.length <= 2) {
        throw new Error(`Artifact ${name} has no deployable bytecode`);
    }
    return artifact;
}

function eq(a, b) {
    return String(a).toLowerCase() === String(b).toLowerCase();
}

function loadState() {
    if (!fs.existsSync(STATE_PATH)) {
        return {
            network: 'base',
            createdAt: new Date().toISOString(),
            constructorArgs: null,
            deployments: {},
            migrations: {},
            transactions: {},
        };
    }
    return readJson(STATE_PATH);
}

function saveState(state) {
    writeJson(STATE_PATH, state);
}

async function waitAndSave(tx, state, key, extra) {
    console.log(`  broadcast ${key}: ${tx.hash}`);
    const receipt = await tx.wait(1);
    if (!receipt.status) throw new Error(`${key} transaction reverted: ${tx.hash}`);
    state.transactions[key] = Object.assign({ hash: tx.hash, blockNumber: receipt.blockNumber }, extra || {});
    saveState(state);
    console.log(`  confirmed ${key} in block ${receipt.blockNumber}`);
    return receipt;
}

async function deployFacet(name, artifact, args, signer, state) {
    if (state.deployments[name] && state.deployments[name].address) {
        const existing = state.deployments[name].address;
        const code = await signer.provider.getCode(existing);
        if (code && code !== '0x') {
            console.log(`${name}: reusing deployed facet ${existing}`);
            return existing;
        }
        console.log(`${name}: cached deployment ${existing} has no code; redeploying`);
    }

    const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode.object, signer);
    const deployTx = factory.getDeployTransaction(...args);
    const gas = await signer.estimateGas(deployTx);
    console.log(`${name}: deployment gas estimate ${gas.toString()}`);

    if (!BROADCAST) {
        console.log(`${name}: dry run — would deploy`);
        return null;
    }

    const contract = await factory.deploy(...args);
    console.log(`${name}: deployment tx ${contract.deployTransaction.hash}`);
    await contract.deployed();
    state.deployments[name] = {
        address: contract.address,
        txHash: contract.deployTransaction.hash,
        deployedAt: new Date().toISOString(),
    };
    saveState(state);
    console.log(`${name}: deployed at ${contract.address}`);
    return contract.address;
}

async function migrateFacet(name, oldAddress, newAddress, artifact, hub, signer, state) {
    const provider = signer.provider;
    const oldFacet = new ethers.Contract(oldAddress, SELECTORS_ABI, provider);
    const newFacet = new ethers.Contract(newAddress, SELECTORS_ABI, provider);
    const oldSelectors = await oldFacet.selectors();
    const newSelectors = await newFacet.selectors();

    const allRouted = await Promise.all(newSelectors.map(async (sel) => eq(await hub.getFacetAddress(sel), newAddress)));
    if (allRouted.every(Boolean)) {
        console.log(`${name}: selectors already route to ${newAddress}; skipping`);
        state.migrations[name] = {
            previous: oldAddress,
            current: newAddress,
            status: 'complete',
            completedAt: state.migrations[name] && state.migrations[name].completedAt || new Date().toISOString(),
        };
        saveState(state);
        return;
    }

    const staleSelectors = [];
    for (const sel of oldSelectors) {
        const routed = await hub.getFacetAddress(sel);
        if (eq(routed, oldAddress)) {
            staleSelectors.push(sel);
        }
    }

    console.log(`${name}: removing ${staleSelectors.length} stale selector(s), then registering ${newSelectors.length} new selector(s)`);
    if (!BROADCAST) {
        console.log(`${name}: dry run — would migrate selectors`);
        return;
    }

    if (staleSelectors.length > 0) {
        const removeTx = await hub.removeSelectors(staleSelectors);
        await waitAndSave(removeTx, state, `${name}.removeSelectors`, { facet: name });
    }

    const alreadyFacet = await hub.facets(newAddress);
    if (!alreadyFacet) {
        const addTx = await hub.addFacet(newAddress);
        await waitAndSave(addTx, state, `${name}.addFacet`, { facet: name });
    } else {
        // Resume path for a partially migrated facet: add only selectors not already
        // pointing at the new implementation.
        const missing = [];
        for (const sel of newSelectors) {
            if (!eq(await hub.getFacetAddress(sel), newAddress)) missing.push(sel);
        }
        if (missing.length > 0) {
            const addSelectorsTx = await hub.addSelectors(newAddress, missing);
            await waitAndSave(addSelectorsTx, state, `${name}.addSelectors`, { facet: name, count: missing.length });
        }
    }

    for (const sel of newSelectors) {
        const routed = await hub.getFacetAddress(sel);
        if (!eq(routed, newAddress)) {
            throw new Error(`${name}: selector ${sel} routes to ${routed}, expected ${newAddress}`);
        }
    }

    state.migrations[name] = {
        previous: oldAddress,
        current: newAddress,
        status: 'complete',
        completedAt: new Date().toISOString(),
    };
    saveState(state);
    console.log(`${name}: selector migration complete`);
}

function updateManifests(state, deployment) {
    const upgradeInfo = {
        semantics: 'asset-leg principal unwind; 50/50 both-token trading-fee split',
        upgradedAt: new Date().toISOString(),
        stateFile: path.basename(STATE_PATH),
        facets: {},
    };

    for (const name of FACET_NAMES) {
        const mig = state.migrations[name];
        if (!mig) continue;
        upgradeInfo.facets[name] = {
            previous: mig.previous,
            current: mig.current,
        };
    }

    for (const manifestPath of [FRONTEND_MANIFEST, ETH_MANIFEST]) {
        if (!fs.existsSync(manifestPath)) continue;
        const manifest = readJson(manifestPath);
        manifest.facets = manifest.facets || {};
        for (const name of FACET_NAMES) {
            if (state.migrations[name] && state.migrations[name].current) {
                manifest.facets[name] = state.migrations[name].current;
            }
        }
        manifest.coLPAssetLegUpgrade = upgradeInfo;
        manifest.adminControl = manifest.adminControl || deployment.adminControl;
        writeJson(manifestPath, manifest);
    }
}

async function main() {
    if (!process.env.PRIVATE_KEY) throw new Error('Missing PRIVATE_KEY');
    if (!fs.existsSync(FRONTEND_MANIFEST)) throw new Error(`Missing manifest ${FRONTEND_MANIFEST}`);
    const deployment = readJson(FRONTEND_MANIFEST);
    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const signer = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    const network = await provider.getNetwork();
    if (network.chainId !== 8453) throw new Error(`Wrong chain ${network.chainId}; expected Base 8453`);
    if (!eq(signer.address, deployment.deployer)) {
        throw new Error(`PRIVATE_KEY resolves to ${signer.address}, not deployment deployer ${deployment.deployer}`);
    }

    const hub = new ethers.Contract(deployment.wsXmrHub, HUB_ABI, signer);
    if (await hub.deployerOperationsLocked()) throw new Error('Deployer operations are locked; upgrade impossible');
    if (!eq(await hub.deployer(), deployment.deployer)) throw new Error('Hub deployer mismatch');

    const constructorArgs = [
        deployment.wsXMR,
        ethers.constants.AddressZero,
        ethers.BigNumber.from(deployment.deploymentFloors.minThreshold),
        ethers.BigNumber.from(deployment.deploymentFloors.kickBondMin),
    ];

    const state = loadState();
    state.network = 'base';
    state.hub = deployment.wsXmrHub;
    state.mode = BROADCAST ? 'broadcast' : 'dry-run';
    state.constructorArgs = constructorArgs.map((x) => x.toString());
    saveState(state);

    console.log(`Mode: ${BROADCAST ? 'BROADCAST' : 'DRY RUN'}`);
    console.log(`RPC: ${RPC_URL}`);
    console.log(`Hub: ${deployment.wsXmrHub}`);
    console.log(`Deployer: ${signer.address}`);

    for (const name of FACET_NAMES) {
        const artifact = loadArtifact(name);
        const newAddress = await deployFacet(name, artifact, constructorArgs, signer, state);
        if (!BROADCAST) continue;
        const oldAddress = deployment.facets[name];
        if (!oldAddress) throw new Error(`Manifest missing current facet address for ${name}`);
        await migrateFacet(name, oldAddress, newAddress, artifact, hub, signer, state);
    }

    if (BROADCAST) {
        const health = new ethers.Contract(deployment.wsXmrHub, HEALTH_ABI, provider);
        const ratio = await health.getVaultHealthV2(deployment.deployer);
        const liquidatable = await health.isVaultLiquidatableV2(deployment.deployer);
        console.log(`post-upgrade getVaultHealthV2(deployer): ${ratio.toString()}`);
        console.log(`post-upgrade isVaultLiquidatableV2(deployer): ${liquidatable}`);
        if (process.env.SKIP_MANIFEST_UPDATE === 'true') {
            console.log('SKIP_MANIFEST_UPDATE=true; manifests left unchanged');
        } else {
            updateManifests(state, deployment);
            console.log('Manifests updated');
        }
    } else {
        console.log('\nDry run complete. Re-run with --broadcast to deploy and migrate selectors.');
    }
}

main().catch((err) => {
    console.error(`UPGRADE FAILED: ${err.message}`);
    process.exit(1);
});
