#!/usr/bin/env node
/**
 * Test swaps on the live wsXMR/USDC Uniswap V3 pool (Base).
 * Routes through Uniswap SwapRouter02 — the same path real users take.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { ethers } = require('ethers');
const { installDynamicFeeOverrides } = require('./evmFeeOverrides');
const { WSXMR_ADDRESS, COLLATERAL_ADDRESS, POOL_ADDRESS, UNI_SWAP_ROUTER, POOL_FEE, RPC_URL, EXPLORER } = require('./deploymentConfig.base');

async function main() {
    if (!process.env.PRIVATE_KEY) {
        console.error('PRIVATE_KEY not set');
        process.exit(1);
    }

    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    installDynamicFeeOverrides(provider);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    console.log('Pool Swap Test — Base (via Uniswap SwapRouter02)');
    console.log('Wallet:', wallet.address);
    console.log('');

    const poolAbi = [
        'function slot0() external view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)',
        'function liquidity() external view returns (uint128)',
        'function token0() external view returns (address)',
        'function token1() external view returns (address)'
    ];
    const erc20Abi = [
        'function balanceOf(address) external view returns (uint256)',
        'function approve(address spender, uint256 amount) external returns (bool)',
        'function allowance(address owner, address spender) external view returns (uint256)',
        'function decimals() external view returns (uint8)',
        'function symbol() external view returns (string)'
    ];
    // SwapRouter02 exactInputSingle — 7-field struct, no deadline field
    const routerAbi = [
        'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) external payable returns (uint256 amountOut)'
    ];

    const pool = new ethers.Contract(POOL_ADDRESS, poolAbi, provider);
    const usdc = new ethers.Contract(COLLATERAL_ADDRESS, erc20Abi, wallet);
    const wsxmr = new ethers.Contract(WSXMR_ADDRESS, erc20Abi, wallet);
    const router = new ethers.Contract(UNI_SWAP_ROUTER, routerAbi, wallet);

    const slot0 = await pool.slot0();
    const liquidity = await pool.liquidity();
    const token0 = await pool.token0();
    const token1 = await pool.token1();

    console.log('Pool:', POOL_ADDRESS, '(fee', POOL_FEE + ')');
    console.log('  tick:', slot0.tick);
    console.log('  liquidity:', liquidity.toString());
    console.log('  token0:', token0, '| token1:', token1);
    console.log('  Router:', UNI_SWAP_ROUTER);
    console.log('');

    const wsxmrBal = await wsxmr.balanceOf(wallet.address);
    const usdcBal = await usdc.balanceOf(wallet.address);
    const wsxmrDec = await wsxmr.decimals();
    const usdcDec = await usdc.decimals();
    console.log('Wallet:  wsXMR', ethers.utils.formatUnits(wsxmrBal, wsxmrDec), '| USDC', ethers.utils.formatUnits(usdcBal, usdcDec));
    console.log('');

    const MIN_LIQ = ethers.BigNumber.from('1000000');
    if (liquidity.lt(MIN_LIQ)) {
        console.log('WARNING: pool liquidity is very low — swaps will move price heavily or revert.\n');
    }

    // --- Swap 1: wsXMR -> USDC ---
    if (wsxmrBal.gt(1000)) {
        const amountIn = ethers.BigNumber.from(process.env.TEST_SWAP_WSXMR_IN_RAW || '1000'); // default 0.00001 wsXMR
        console.log('Swap 1: wsXMR -> USDC, amount in:', ethers.utils.formatUnits(amountIn, wsxmrDec));
        const allowance = await wsxmr.allowance(wallet.address, UNI_SWAP_ROUTER);
        if (allowance.lt(amountIn)) {
            await (await wsxmr.approve(UNI_SWAP_ROUTER, ethers.constants.MaxUint256)).wait();
            console.log('  Approved router for wsXMR');
        }
        const usdcBefore = await usdc.balanceOf(wallet.address);
        const tx = await router.exactInputSingle({
            tokenIn: WSXMR_ADDRESS,
            tokenOut: COLLATERAL_ADDRESS,
            fee: POOL_FEE,
            recipient: wallet.address,
            amountIn,
            amountOutMinimum: 0,
            sqrtPriceLimitX96: 0
        }, { gasLimit: 1200000 });
        await tx.wait();
        const usdcAfter = await usdc.balanceOf(wallet.address);
        console.log('  TX:', tx.hash);
        console.log('  ' + EXPLORER + '/tx/' + tx.hash);
        console.log('  USDC received:', ethers.utils.formatUnits(usdcAfter.sub(usdcBefore), usdcDec));
        console.log('');
    } else {
        console.log('Skip swap 1: not enough wsXMR\n');
    }

    // --- Swap 2: USDC -> wsXMR ---
    const usdcBal2 = await usdc.balanceOf(wallet.address);
    const usdcIn = ethers.utils.parseUnits(process.env.TEST_SWAP_USDC_IN || '0.4', usdcDec);
    if (usdcBal2.gte(usdcIn)) {
        console.log('Swap 2: USDC -> wsXMR, amount in:', ethers.utils.formatUnits(usdcIn, usdcDec));
        const allowance = await usdc.allowance(wallet.address, UNI_SWAP_ROUTER);
        if (allowance.lt(usdcIn)) {
            await (await usdc.approve(UNI_SWAP_ROUTER, ethers.constants.MaxUint256)).wait();
            console.log('  Approved router for USDC');
        }
        const wsxmrBefore = await wsxmr.balanceOf(wallet.address);
        const tx = await router.exactInputSingle({
            tokenIn: COLLATERAL_ADDRESS,
            tokenOut: WSXMR_ADDRESS,
            fee: POOL_FEE,
            recipient: wallet.address,
            amountIn: usdcIn,
            amountOutMinimum: 0,
            sqrtPriceLimitX96: 0
        }, { gasLimit: 1200000 });
        await tx.wait();
        const wsxmrAfter = await wsxmr.balanceOf(wallet.address);
        console.log('  TX:', tx.hash);
        console.log('  ' + EXPLORER + '/tx/' + tx.hash);
        console.log('  wsXMR received:', ethers.utils.formatUnits(wsxmrAfter.sub(wsxmrBefore), wsxmrDec));
        console.log('');
    } else {
        console.log('Skip swap 2: not enough USDC\n');
    }

    console.log('Pool swap test complete');
}

main().catch(err => { console.error(err); process.exit(1); });
