#!/usr/bin/env node
/**
 * Test FULL mint and burn cycle on Base mainnet.
 * Vault setup (USDC collateral) -> mint wsXMR -> burn wsXMR.
 * All transactions hit the live deployment — visible on BaseScan.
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

    console.log('Testing FULL Mint and Burn Cycle — Base (oracle-free)');
    console.log('=========================================');
    console.log('Wallet:', wallet.address);
    console.log('Hub:', HUB_ADDRESS);
    console.log('');

    const hubAbi = [
        'function createVault() external',
        'function depositCollateral(uint256 amount) external',
        'function hasActiveVault(address lpAddress) external view returns (bool)',
        `function getVault(address lpAddress) external view returns (${VAULT_TUPLE})`,
        'function setThreshold(uint256 newThreshold) external',
        'function setMaxMintWsxmr(uint256 newMax) external',
        'function setMaxDebtWsxmr(uint256 newMax) external',
        'function setMinBurnAmount(uint256 minAmount) external',
        'function setMintGriefingDeposit(uint256 deposit) external',
        'function setVaultMarketMetrics(uint16 mintFeeBps, uint16 burnRewardBps) external',
        'function setMaxCoLPRange(uint16 newMaxBps) external',
        'function initiateMint(address lpVault, address initiator, uint256 wsxmrAmount, bytes32 claimCommitment, bytes32 userPublicKey) external payable returns (bytes32)',
        'function provideLPKey(bytes32 requestId, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey, bytes32 lpCommitment) external',
        'function setMintReady(bytes32 requestId) external',
        'function revealSecret(bytes32 requestId, bytes32 secret) external',
        'function finalizeMint(bytes32 requestId) external',
        'function requestBurn(uint256 wsxmrAmount, address lpVault, address burnRecipient, bytes32 claimCommitment, bytes32 userPublicKey, bytes32 userViewKey) external returns (bytes32)',
        'function proposeHash(bytes32 requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey) external',
        'function confirmMoneroLock(bytes32 requestId) external',
        'function finalizeBurn(bytes32 requestId, bytes32 secret) external'
    ];

    const erc20Abi = [
        'function balanceOf(address) external view returns (uint256)',
        'function approve(address spender, uint256 amount) external returns (bool)',
        'function decimals() external view returns (uint8)',
        'function symbol() external view returns (string)',
        'function totalSupply() external view returns (uint256)'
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

    // --- STEP 0: Vault ---
    const hasVault = await hub.hasActiveVault(wallet.address);
    const collateralAmount = ethers.utils.parseUnits(process.env.TEST_COLLATERAL_DEPOSIT_USDC || '40', 6);

    if (!hasVault) {
        console.log('Step 0: Creating Vault + depositing USDC collateral');
        await (await hub.createVault()).wait();
        console.log('  Vault created');
    } else {
        console.log('  Vault already exists');
    }

    const maxMint = ethers.BigNumber.from(process.env.TEST_MAX_MINT_WSXMR || '100000000'); // 1 wsXMR per mint
    const maxDebt = ethers.BigNumber.from(process.env.TEST_MAX_DEBT_WSXMR || '100000000'); // 1 wsXMR total debt
    const griefing = ethers.utils.parseEther(process.env.TEST_MINT_GRIEFING_ETH || '0.0002');
    await (await hub.setThreshold(THRESHOLD)).wait();
    await (await hub.setMaxMintWsxmr(maxMint)).wait();
    await (await hub.setMaxDebtWsxmr(maxDebt)).wait();
    await (await hub.setMinBurnAmount(0)).wait();
    await (await hub.setMintGriefingDeposit(griefing)).wait();
    await (await hub.setVaultMarketMetrics(50, 30)).wait(); // 0.5% mint fee, 0.3% burn reward
    await (await hub.setMaxCoLPRange(2500)).wait();
    console.log('  Vault configured (960 floor, 1 wsXMR caps, 0.5% mint fee, 0.3% burn reward, 2500bps co-LP range)');

    const vault = await hub.getVault(wallet.address);
    console.log('  Collateral (normalized):', ethers.utils.formatEther(vault.collateralShares));
    if (vault.collateralShares.eq(0)) {
        const usdcBalance = await usdc.balanceOf(wallet.address);
        console.log('  Wallet USDC:', ethers.utils.formatUnits(usdcBalance, 6));
        if (usdcBalance.eq(0)) {
            console.error('  No USDC for collateral deposit — fund the wallet first');
            process.exit(1);
        }
        const depositAmt = usdcBalance.lt(collateralAmount) ? usdcBalance : collateralAmount;
        await (await usdc.approve(HUB_ADDRESS, depositAmt)).wait();
        await (await hub.depositCollateral(depositAmt)).wait();
        console.log('  Deposited', ethers.utils.formatUnits(depositAmt, 6), 'USDC');
    }
    console.log('');

    // --- STEP 1: MINT ---
    console.log('Step 1: MINT — initiate');
    const xmrAmount = ethers.BigNumber.from(process.env.TEST_XMR_AMOUNT || '200000000'); // default 0.0002 XMR -> 20000 wsXMR units
    const expectedWsXmr = xmrAmount.div(10000);
    console.log('  Expected wsXMR:', ethers.utils.formatUnits(expectedWsXmr, 8));

    const secret = ethers.utils.randomBytes(32);
    const claimCommitment = await ed25519Helper.computeCommitment(secret);
    const [userPubX, userPubY] = await ed25519Helper.scalarMultBase(ethers.BigNumber.from(secret));
    const compressed = await ed25519Helper.compressPublicKey(userPubX, userPubY);
    const userPublicKey = ethers.utils.hexZeroPad(compressed.toHexString(), 32);
    const griefingDeposit = griefing;

    const mintTx = await hub.initiateMint(
        wallet.address, wallet.address, xmrAmount, claimCommitment, userPublicKey,
        { value: griefingDeposit, gasLimit: 800000 }
    );
    const mintReceipt = await mintTx.wait();
    const requestId = mintReceipt.logs[0].topics[1];
    console.log('  Mint initiated:', mintTx.hash);
    console.log('  Request ID:', requestId);
    console.log('');

    console.log('Step 2: MINT — LP provides public key');

    const lpSecret = ethers.utils.randomBytes(32);
    const [lpPubX, lpPubY] = await ed25519Helper.scalarMultBase(ethers.BigNumber.from(lpSecret));
    const compressedLp = await ed25519Helper.compressPublicKey(lpPubX, lpPubY);
    const lpPublicKey = ethers.utils.hexZeroPad(compressedLp.toHexString(), 32);
    const lpCommitment = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['uint256', 'uint256'], [lpPubX, lpPubY]));

    await (await hub.provideLPKey(requestId, lpPublicKey, lpPublicKey, lpCommitment)).wait();
    console.log('  LP key provided');
    await (await hub.setMintReady(requestId)).wait();
    console.log('  Mint marked ready');
    console.log('');

    console.log('Step 3: MINT — reveal + finalize');
    await (await hub.revealSecret(requestId, secret, { gasLimit: 800000 })).wait();
    console.log('  Secret revealed');
    const finalizeTx = await hub.finalizeMint(requestId, { gasLimit: 800000 });
    const finalizeReceipt = await finalizeTx.wait();
    console.log('  Mint finalized:', finalizeTx.hash, 'gas:', finalizeReceipt.gasUsed.toString());

    const decimals = await wsxmr.decimals();
    const wsxmrBalance = await wsxmr.balanceOf(wallet.address);
    const expectedAfterFee = expectedWsXmr.sub(expectedWsXmr.mul(50).div(10000));
    console.log('  wsXMR balance:', ethers.utils.formatUnits(wsxmrBalance, decimals),
        '(expected ~', ethers.utils.formatUnits(expectedAfterFee, decimals), 'after 0.5% fee)');
    console.log('');

    // --- STEP 4: BURN ---
    // Burn half the balance so the live smoke test leaves supply/debt behind
    // for the subsequent co-LP and pool-swap checks.
    console.log('Step 4: BURN — request');
    const burnAmount = wsxmrBalance.div(2);
    await (await wsxmr.approve(HUB_ADDRESS, burnAmount)).wait();

    const dummyCommitment = ethers.utils.id('test-burn');
    const burnRequestId = await hub.callStatic.requestBurn(
        burnAmount, wallet.address, wallet.address, dummyCommitment, ethers.utils.id('pub'), ethers.utils.id('view')
    );
    const burnTx = await hub.requestBurn(
        burnAmount, wallet.address, wallet.address, dummyCommitment, ethers.utils.id('pub'), ethers.utils.id('view')
    );
    await burnTx.wait();
    console.log('  Burn requested:', burnTx.hash);
    console.log('  Request ID:', burnRequestId);
    console.log('  Amount:', ethers.utils.formatUnits(burnAmount, decimals), 'wsXMR');
    console.log('');

    console.log('Step 5: BURN — LP proposes secret hash');
    const burnSecret = ethers.utils.randomBytes(32);
    const secretHash = await ed25519Helper.computeCommitment(burnSecret);
    const [burnLpPubX, burnLpPubY] = await ed25519Helper.scalarMultBase(ethers.BigNumber.from(burnSecret));
    const compressedBurnLp = await ed25519Helper.compressPublicKey(burnLpPubX, burnLpPubY);
    const burnLpSpendKey = ethers.utils.hexZeroPad(compressedBurnLp.toHexString(), 32);
    const burnLpViewKey = burnLpSpendKey;

    await (await hub.proposeHash(burnRequestId, secretHash, burnLpSpendKey, burnLpViewKey)).wait();
    console.log('  Secret hash proposed');
    console.log('');

    console.log('Step 6: BURN — user confirms Monero lock (simulated)');
    await (await hub.confirmMoneroLock(burnRequestId, { gasLimit: 500000 })).wait();
    console.log('  Monero lock confirmed');
    console.log('');

    console.log('Step 7: BURN — LP finalizes');
    const finalizeBurnTx = await hub.finalizeBurn(burnRequestId, burnSecret, { gasLimit: 800000 });
    const finalizeBurnReceipt = await finalizeBurnTx.wait();
    console.log('  Burn finalized:', finalizeBurnTx.hash, 'gas:', finalizeBurnReceipt.gasUsed.toString());

    const finalBalance = await wsxmr.balanceOf(wallet.address);
    const totalSupply = await wsxmr.totalSupply();
    console.log('  Final wsXMR balance:', ethers.utils.formatUnits(finalBalance, decimals));
    console.log('  Total supply:', ethers.utils.formatUnits(totalSupply, decimals));
    console.log('');

    console.log('FULL CYCLE COMPLETE');
    console.log(EXPLORER + '/address/' + wallet.address);
}

main().catch(err => { console.error(err); process.exit(1); });
