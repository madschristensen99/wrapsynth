/**
 * Install dynamic EIP-1559 fees on an ethers v5 provider.
 *
 * ethers v5 defaults maxPriorityFeePerGas to 1.5 gwei. That is harmless on
 * Ethereum mainnet but needlessly expensive on Base, where the executable
 * priority fee is usually a small fraction of a cent. The override keeps the
 * max fee responsive to the current base fee while using a small configurable
 * priority fee.
 *
 * Env:
 *   EVM_PRIORITY_FEE_GWEI — default 0.001
 */
const { ethers } = require('ethers');

function installDynamicFeeOverrides(provider) {
    const priority = ethers.utils.parseUnits(process.env.EVM_PRIORITY_FEE_GWEI || '0.001', 'gwei');
    const originalGetFeeData = provider.getFeeData.bind(provider);
    provider.getFeeData = async function getFeeData() {
        const feeData = await originalGetFeeData();
        const block = await provider.getBlock('latest');
        const baseFee = block.baseFeePerGas || feeData.gasPrice || priority;
        return {
            ...feeData,
            maxFeePerGas: baseFee.mul(2).add(priority),
            maxPriorityFeePerGas: priority,
        };
    };
}

module.exports = { installDynamicFeeOverrides };
