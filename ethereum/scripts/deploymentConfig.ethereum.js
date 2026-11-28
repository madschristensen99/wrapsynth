const fs = require('fs');
const path = require('path');

// Ethereum mainnet deployment manifest (written by scripts/deployAndTestAll.js)
const deploymentPath = path.join(__dirname, '../deployments/ethereum-deployment.json');
const deployment = JSON.parse(fs.readFileSync(deploymentPath, 'utf8'));

module.exports = {
    HUB_ADDRESS: deployment.wsXmrHub,
    WSXMR_ADDRESS: deployment.wsXMR,
    LIQUIDITY_ROUTER: deployment.liquidityRouter,
    POOL_ADDRESS: deployment.pool,
    // Collateral is raw DAI — no share adapter, no yield layer.
    DAI_ADDRESS: deployment.dai,
    QQQB_ADDRESS: deployment.dai,                // legacy script alias for the collateral token
    WETH_ADDRESS: deployment.weth,
    USDC_ADDRESS: deployment.usdc,
    ED25519_HELPER: process.env.ED25519_HELPER || deployment.ed25519Helper,
    UNI_V3_FACTORY: deployment.uniV3Factory,
    UNI_V3_POSITION_MANAGER: deployment.uniV3NFPM,
    UNI_SWAP_ROUTER: deployment.uniSwapRouter,
    UNI_V3_QUOTER_V2: deployment.uniV3QuoterV2,
    POOL_FEE: 500,                               // wsXMR/DAI V3 fee tier
    RPC_URL: process.env.ETH_RPC_URL || 'https://ethereum-rpc.publicnode.com',
    EXPLORER: 'https://etherscan.io',
};
