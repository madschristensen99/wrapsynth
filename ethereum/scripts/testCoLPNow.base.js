#!/usr/bin/env node
/**
 * Test Co-LP positions on Base mainnet.
 * Opens a real co-LP position against the wsXMR/USDC pool and unwinds it.
 *
 * Oracle-free: no price pushes anywhere. The vault's declared
 * thresholdSharesPerWsxmr is the mint bound and par-settlement rate.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { HUB_ADDRESS, WSXMR_ADDRESS, COLLATERAL_ADDRESS, ED25519_HELPER, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

// Vault threshold: normalized collateral (18-dec) per 1e8 wsXMR.
// Conservative deployment floor: 960 USDC per wsXMR (normalized units).
const THRESHOLD = ethers.utils.parseUnits(process.env.TEST_VAULT_THRESHOLD || '960', 18);

const VAULT_TUPLE =
    'tuple(address lpAddress, uint256 collateralShares, uint256 lockedCollateral, ' +
    'uint256 normalizedDebt, uint256 pendingDebt, uint256 thresholdSharesPerWsxmr, ' +
    'uint256 maxMintWsxmr, uint256 mintGriefingDeposit, uint16 mintFeeBps, ' +
    'uint16 burnRewardBps, uint256 liquidationNonce, uint256 mintNonce, ' +
    'uint256 minBurnAmount, bool active, uint256 deployedCollateral, ' +
    'uint256 deployedWsxmr, uint16 maxCoLPRangeBps, uint256 mintTimeoutBlocks, ' +
    'uint256 burnTimeoutBlocks, uint256 pendingMintCount, uint256 maxDebtWsxmr, ' +
    'uint256 interLPPayableTotal, uint256 interLPReceivableTotal)';

async function main() {
    if (!process.env.PRIVATE_KEY) {
        console.error('PRIVATE_KEY environment variable not set');
        process.exit(1);
    }

    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

    console.log('Co-LP Test — Base (oracle-free)');
    console.log('=================');
    console.log('Wallet:', wallet.address);
    console.log('');

    const hubAbi = [
        'function createVault() external',
        'function depositCollateral(uint256 amount) external',
        'function hasActiveVault(address lpAddress) external view returns (bool)',
        `function getVault(address lpAddress) external view returns (${VAULT_TUPLE})`,
        'function setThreshold(uint256) external',
        'function setMaxMintWsxmr(uint256) external',
        'function setMaxDebtWsxmr(uint256) external',
        'function setMinBurnAmount(uint256) external',
        'function setMintGriefingDeposit(uint256) external',
        'function setVaultMarketMetrics(uint16, uint16) external',
        'function setMaxCoLPRange(uint16) external',
        'function userOpenCoLP(address lpVault, uint256 wsxmrAmount, uint256 collateralAmount, uint256 deadline) external returns (uint256 tokenId)',
        'function userOpenOracleCoLP(address lpVault, uint256 wsxmrAmount, uint256 collateralAmount, uint256 deadline) external returns (uint256 tokenId)',
        'function unwindCoLP(uint256 tokenId, uint256 deadline) external',
        'function collectCoLPFees(uint256 tokenId) external',
        'function getCoLPCapacity(address lpVault) external view returns (uint256)',
        'function liquidityRouter() external view returns (address)',
        'function getPendingReturns(address user, address token) external view returns (uint256)',
        'function withdrawReturns(address token) external',
        'function initiateMint(address lpVault, address initiator, uint256 wsxmrAmount, bytes32 claimCommitment, bytes32 userPublicKey) external payable returns (bytes32)',
        'function provideLPKey(bytes32 requestId, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey, bytes32 lpCommitment) external',
        'function setMintReady(bytes32 requestId) external',
        'function revealSecret(bytes32 requestId, bytes32 secret) external',
        'function finalizeMint(bytes32 requestId) external',
        'event CoLPDeployed(address indexed vault, address indexed user, uint256 indexed tokenId, uint256 collateralAmount, uint256 wsxmrAmount, uint16 rangeBps)',
        'event CoLPUnwound(uint256 indexed tokenId, address indexed vault, address indexed user, uint256 daiReturned, uint256 wsxmrReturned, bool liquidationTriggered)'
    ];

    const erc20Abi = [
        'function balanceOf(address) external view returns (uint256)',
        'function approve(address spender, uint256 amount) external returns (bool)',
        'function decimals() external view returns (uint8)'
    ];

    const ed25519HelperAbi = [
        'function computeCommitment(bytes32 secret) external view returns (bytes32)',
        'function scalarMultBase(uint256 scalar) external view returns (uint256 x, uint256 y)',
        'function compressPublicKey(uint256 px, uint256 py) external pure returns (uint256)'
    ];

    const hub = new ethers.Contract(HUB_ADDRESS, hubAbi, wallet);
    const wsxmr = new ethers.Contract(WSXMR_ADDRESS, erc20Abi, wallet);
    const usdc = new ethers.Contract(COLLATERAL_ADDRESS, erc20Abi, wallet);
    const ed25519Helper = new ethers.Contract(ED25519_HELPER, ed25519HelperAbi, provider);

    console.log('Hub liquidityRouter:', await hub.liquidityRouter());

    // --- Vault ---
    if (!(await hub.hasActiveVault(wallet.address))) {
        console.log('Creating vault...');
        await (await hub.createVault()).wait();
        console.log('Vault created');
    } else {
        console.log('Vault exists');
    }
    const maxMint = ethers.BigNumber.from(process.env.TEST_MAX_MINT_WSXMR || '100000000');
    const maxDebt = ethers.BigNumber.from(process.env.TEST_MAX_DEBT_WSXMR || '100000000');
    const griefing = ethers.utils.parseEther(process.env.TEST_MINT_GRIEFING_ETH || '0.0002');
    await (await hub.setThreshold(THRESHOLD)).wait();
    await (await hub.setMaxMintWsxmr(maxMint)).wait();
    await (await hub.setMaxDebtWsxmr(maxDebt)).wait();
    await (await hub.setMinBurnAmount(0)).wait();
    await (await hub.setMintGriefingDeposit(griefing)).wait();
    await (await hub.setVaultMarketMetrics(50, 30)).wait();
    await (await hub.setMaxCoLPRange(2500)).wait();
    console.log('Vault configured (960 floor, 1 wsXMR caps)');

    const vault = await hub.getVault(wallet.address);
    const idle = vault.collateralShares.gt(vault.lockedCollateral)
        ? vault.collateralShares.sub(vault.lockedCollateral) : ethers.BigNumber.from(0);
    console.log('  Vault idle collateral (normalized):', ethers.utils.formatEther(idle));

    // idle is normalized 18-dec; deposits are raw USDC (6-dec, scale 1e12).
    const wantRaw = ethers.utils.parseUnits(process.env.TEST_VAULT_TARGET_COLLATERAL_USDC || '40', 6);
    const wantNorm = wantRaw.mul(ethers.BigNumber.from(10).pow(12));
    if (idle.lt(wantNorm)) {
        const deficitNorm = wantNorm.sub(idle);
        const deficitRaw = deficitNorm.add(ethers.BigNumber.from(10).pow(12).sub(1)).div(ethers.BigNumber.from(10).pow(12));
        const usdcBalance = await usdc.balanceOf(wallet.address);
        const depositRaw = usdcBalance.lt(deficitRaw) ? usdcBalance : deficitRaw;
        if (depositRaw.gt(0)) {
            await (await usdc.approve(HUB_ADDRESS, depositRaw)).wait();
            await (await hub.depositCollateral(depositRaw, { gasLimit: 500000 })).wait();
            console.log('  Deposited', ethers.utils.formatUnits(depositRaw, 6), 'USDC');
        }
        if (depositRaw.lt(deficitRaw)) {
            throw new Error(`Insufficient USDC for target collateral deficit: need ${ethers.utils.formatUnits(deficitRaw, 6)}, have ${ethers.utils.formatUnits(usdcBalance, 6)}`);
        }
    }

    // --- Mint wsXMR if needed ---
    let wsxmrBalance = await wsxmr.balanceOf(wallet.address);
    console.log('  wsXMR balance:', ethers.utils.formatUnits(wsxmrBalance, 8));
    if (wsxmrBalance.lt(ethers.BigNumber.from(process.env.TEST_COLP_MINT_BELOW || '5000'))) {
        if (process.env.ALLOW_SIMULATED_MINT !== '1') {
            throw new Error('Insufficient wsXMR. Run the real-XMR mint first; simulated LP-side minting is only for fork rehearsals with ALLOW_SIMULATED_MINT=1');
        }
        console.log('Step 1: Mint wsXMR for co-LP');
        const secret = ethers.utils.randomBytes(32);
        const commitment = await ed25519Helper.computeCommitment(secret);
        const [userPubX, userPubY] = await ed25519Helper.scalarMultBase(ethers.BigNumber.from(secret));
        const compressed = await ed25519Helper.compressPublicKey(userPubX, userPubY);
        const userPublicKey = ethers.utils.hexZeroPad(compressed.toHexString(), 32);
        const xmrAmount = ethers.BigNumber.from(process.env.TEST_COLP_XMR_AMOUNT || '100000000'); // default -> 10000 wsXMR units
        const griefingDeposit = griefing;

        const mintTx = await hub.initiateMint(wallet.address, wallet.address, xmrAmount, commitment, userPublicKey, { value: griefingDeposit, gasLimit: 800000 });
        const mintReceipt = await mintTx.wait();
        const requestId = mintReceipt.logs[0].topics[1];
        console.log('  Mint initiated:', mintTx.hash);

        const lpSecret = ethers.utils.randomBytes(32);
        const [lpPubX, lpPubY] = await ed25519Helper.scalarMultBase(ethers.BigNumber.from(lpSecret));
        const compressedLp = await ed25519Helper.compressPublicKey(lpPubX, lpPubY);
        const lpPublicKey = ethers.utils.hexZeroPad(compressedLp.toHexString(), 32);
        const lpCommitment = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['uint256', 'uint256'], [lpPubX, lpPubY]));
        await (await hub.provideLPKey(requestId, lpPublicKey, lpPublicKey, lpCommitment, { gasLimit: 1000000 })).wait();
        await (await hub.setMintReady(requestId, { gasLimit: 900000 })).wait();
        await (await hub.revealSecret(requestId, secret, { gasLimit: 800000 })).wait();
        await (await hub.finalizeMint(requestId, { gasLimit: 800000 })).wait();

        wsxmrBalance = await wsxmr.balanceOf(wallet.address);
        console.log('  Minted:', ethers.utils.formatUnits(wsxmrBalance, 8), 'wsXMR\n');
    } else {
        console.log('Step 1: already have wsXMR\n');
    }

    // --- Step 2: Open co-LP ---
    const oracleEligible = process.env.ORACLE_COLP === '1';
    if (oracleEligible && process.env.KEEP_OPEN !== '1') {
        throw new Error('ORACLE_COLP=1 creates unbonding-delayed liquidity and cannot be immediately unwound; use KEEP_OPEN=1');
    }
    console.log(oracleEligible ? 'Step 2: Open oracle-eligible full-range co-LP position' : 'Step 2: Open co-LP position');
    const configuredWsxmr = process.env.TEST_COLP_WSXMR
        ? ethers.utils.parseUnits(process.env.TEST_COLP_WSXMR, 8)
        : wsxmrBalance;
    if (configuredWsxmr.gt(wsxmrBalance)) {
        throw new Error(`Insufficient wsXMR for configured co-LP size: need ${ethers.utils.formatUnits(configuredWsxmr, 8)}, have ${ethers.utils.formatUnits(wsxmrBalance, 8)}`);
    }
    const wsxmrToDeposit = configuredWsxmr;
    console.log('  Depositing', ethers.utils.formatUnits(wsxmrToDeposit, 8), 'wsXMR');
    if (wsxmrToDeposit.eq(0)) {
        console.error('  wsXMR deposit is 0 — aborting');
        process.exit(1);
    }

    // Collateral leg sized generously against the wsXMR leg — the pool's
    // spot decides the actual deployment ratio.
    const collateralForCoLP = ethers.utils.parseUnits(process.env.TEST_COLP_USDC || '0.05', 6); // default 0.05 USDC

    await (await wsxmr.approve(HUB_ADDRESS, wsxmrToDeposit)).wait();

    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const coLPTx = oracleEligible
        ? await hub.userOpenOracleCoLP(wallet.address, wsxmrToDeposit, collateralForCoLP, deadline, { gasLimit: 1800000 })
        : await hub.userOpenCoLP(wallet.address, wsxmrToDeposit, collateralForCoLP, deadline, { gasLimit: 1800000 });
    const coLPReceipt = await coLPTx.wait();
    console.log('  Co-LP TX:', coLPTx.hash);

    let tokenId = null;
    for (const log of coLPReceipt.logs) {
        try {
            const parsed = hub.interface.parseLog(log);
            if (parsed.name === 'CoLPDeployed') { tokenId = parsed.args.tokenId; break; }
        } catch (e) {}
    }
    console.log('  Position tokenId:', tokenId ? tokenId.toString() : 'unknown');
    console.log('  ' + EXPLORER + '/tx/' + coLPTx.hash);

    const vaultAfter = await hub.getVault(wallet.address);
    console.log('  deployedCollateral (normalized):', ethers.utils.formatEther(vaultAfter.deployedCollateral));
    console.log('  deployedWsxmr:', ethers.utils.formatUnits(vaultAfter.deployedWsxmr, 8));
    console.log('');

    if (process.env.KEEP_OPEN === '1') {
        console.log('Step 3: KEEP_OPEN=1 — leaving position live to seed pool liquidity');
        const pendingKeepOpenWsxmr = await hub.getPendingReturns(wallet.address, WSXMR_ADDRESS);
        console.log('  Pending unused wsXMR returns:', ethers.utils.formatUnits(pendingKeepOpenWsxmr, 8));
        if (pendingKeepOpenWsxmr.gt(0)) {
            await (await hub.withdrawReturns(WSXMR_ADDRESS, { gasLimit: 300000 })).wait();
            console.log('  Withdrawn unused wsXMR returns');
        }
        console.log('  Liquid wsXMR balance:', ethers.utils.formatUnits(await wsxmr.balanceOf(wallet.address), 8));
        console.log('\nCo-LP test complete — ' + EXPLORER + '/address/' + wallet.address);
        return;
    }

    // --- Step 3: Unwind ---
    console.log('Step 3: Unwind co-LP');
    const unwindTx = await hub.unwindCoLP(tokenId, deadline, { gasLimit: 1800000 });
    await unwindTx.wait();
    console.log('  Unwind TX:', unwindTx.hash);
    console.log('  ' + EXPLORER + '/tx/' + unwindTx.hash);

    const pendingWsxmr = await hub.getPendingReturns(wallet.address, WSXMR_ADDRESS);
    console.log('  Pending wsXMR returns:', ethers.utils.formatUnits(pendingWsxmr, 8));
    if (pendingWsxmr.gt(0)) {
        await (await hub.withdrawReturns(WSXMR_ADDRESS, { gasLimit: 300000 })).wait();
        console.log('  Withdrawn');
    }

    console.log('  Final wsXMR balance:', ethers.utils.formatUnits(await wsxmr.balanceOf(wallet.address), 8));
    console.log('\nCo-LP test complete — ' + EXPLORER + '/address/' + wallet.address);
}

main().catch(err => { console.error(err); process.exit(1); });
