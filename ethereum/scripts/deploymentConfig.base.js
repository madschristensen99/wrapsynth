const fs = require('fs');
const path = require('path');

// Base deployment manifest (mirrors frontend/deployment.base.json)
const deploymentPath = process.env.BASE_DEPLOYMENT_MANIFEST
    ? path.resolve(process.env.BASE_DEPLOYMENT_MANIFEST)
    : path.join(__dirname, '../deployments/base-deployment.json');
const deployment = JSON.parse(fs.readFileSync(deploymentPath, 'utf8'));
// Prefer the explicit collateral written by new deploys. Legacy Base manifests
// predate USDC and used cbBTC, so do not silently reinterpret them as USDC.
const collateral = deployment.collateralAddress || deployment.collateral || deployment.cbbtc;

module.exports = {
    HUB_ADDRESS: deployment.wsXmrHub,
    WSXMR_ADDRESS: deployment.wsXMR,
    LIQUIDITY_ROUTER: deployment.liquidityRouter,
    POOL_ADDRESS: deployment.pool,
    // Collateral is raw native USDC — no share adapter, no stata layer.
    COLLATERAL_ADDRESS: collateral,
    // Legacy export name retained only for older operational scripts.
    QQQB_ADDRESS: collateral,
    WETH_ADDRESS: deployment.weth,
    USDC_ADDRESS: deployment.usdc,
    ED25519_HELPER: process.env.ED25519_HELPER || '0xA1b9115450c3e3dCAD11c04Cf9Bf4092335B3A64',
    UNI_V3_FACTORY: deployment.uniV3Factory,
    UNI_V3_POSITION_MANAGER: deployment.uniV3NFPM,
    UNI_SWAP_ROUTER: deployment.uniSwapRouter,
    UNI_V3_QUOTER_V2: deployment.uniV3QuoterV2,
    SWAP_HELPER: process.env.SWAP_HELPER || '0x313166bb40927D94e969c51Af227bc22F30df6D2',
    POOL_FEE: 3000,                                 // wsXMR/USDC UniV3 fee tier
    RPC_URL: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
    EXPLORER: 'https://basescan.org',
};
