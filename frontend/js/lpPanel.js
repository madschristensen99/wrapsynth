// LP Operator Panel - Vault management for liquidity providers

import { CONTRACTS, ABIS, DECIMALS, getActiveChain } from './config.js?v=3.74';
import { readHub, readVaultHealth, writeHub, getUserAddress } from './viemClient.js?v=3.74';
import { formatUnits, parseUnits } from 'https://esm.sh/viem@2.7.0';

export class LPPanel {
    constructor() {
        this.userAddress = null;
        this.vault = null;
        this.isLP = false;
    }

    async init() {
        this.userAddress = getUserAddress();
        if (!this.userAddress) {
            throw new Error('Wallet not connected');
        }

        this.isLP = await readHub('hasActiveVault', [this.userAddress]);
        
        if (this.isLP) {
            await this.loadVaultData();
        }

        return this.isLP;
    }

    async loadVaultData() {
        this.vault = await readHub('getVault', [this.userAddress]);
        
        const health = await readVaultHealth(this.userAddress);
        const debt = await readHub('getVaultDebt', [this.userAddress]);
        
        return {
            vault: this.vault,
            health,
            debt
        };
    }

    async createVault() {
        const receipt = await writeHub('createVault', []);
        console.log('Vault created:', receipt.transactionHash);
        
        await this.init();
        return receipt;
    }

    async depositCollateral(amountXDAI) {
        const amount = parseUnits(amountXDAI.toString(), getActiveChain()?.collateral.decimals ?? 18);
        const receipt = await writeHub('depositCollateral', [amount]);
        console.log('Collateral deposited:', receipt.transactionHash);
        
        await this.loadVaultData();
        return receipt;
    }

    async withdrawCollateral(shares) {
        const receipt = await writeHub('withdrawCollateral', [shares]);
        console.log('Collateral withdrawn:', receipt.transactionHash);
        
        await this.loadVaultData();
        return receipt;
    }

    async setMintFee(feeBps) {
        const currentVault = await readHub('getVault', [this.userAddress]);
        const receipt = await writeHub('setVaultMarketMetrics', [
            feeBps,
            currentVault.burnRewardBps
        ]);
        console.log('Mint fee updated:', receipt.transactionHash);
        
        await this.loadVaultData();
        return receipt;
    }

    async setBurnReward(rewardBps) {
        const currentVault = await readHub('getVault', [this.userAddress]);
        const receipt = await writeHub('setVaultMarketMetrics', [
            currentVault.mintFeeBps,
            rewardBps
        ]);
        console.log('Burn reward updated:', receipt.transactionHash);
        
        await this.loadVaultData();
        return receipt;
    }

    async setGriefingDeposit(depositXDAI) {
        const deposit = parseUnits(depositXDAI.toString(), getActiveChain()?.nativeCurrency.decimals ?? 18);
        const receipt = await writeHub('setMintGriefingDeposit', [deposit]);
        console.log('Griefing deposit updated:', receipt.transactionHash);
        
        await this.loadVaultData();
        return receipt;
    }

    async setThreshold(thresholdHuman) {
        const t = parseUnits(thresholdHuman.toString(), 18);
        const receipt = await writeHub('setThreshold', [t]);
        console.log('Threshold updated:', receipt.transactionHash);

        await this.loadVaultData();
        return receipt;
    }

    async setMaxMintWsxmr(maxWsxmrHuman) {
        const w = parseUnits(maxWsxmrHuman.toString(), DECIMALS.wsXMR);
        const receipt = await writeHub('setMaxMintWsxmr', [w]);
        console.log('Max mint cap updated:', receipt.transactionHash);
        
        await this.loadVaultData();
        return receipt;
    }

    async getPendingMints() {
        return await readHub('getVaultPendingMints', [this.userAddress]);
    }

    async getPendingReturns(tokenAddress) {
        return await readHub('getPendingReturns', [this.userAddress, tokenAddress]);
    }

    async withdrawReturns(tokenAddress) {
        const receipt = await writeHub('withdrawReturns', [tokenAddress]);
        console.log('Returns withdrawn:', receipt.transactionHash);
        return receipt;
    }

    async deactivateVault() {
        const receipt = await writeHub('deactivateVault', []);
        console.log('Vault deactivated:', receipt.transactionHash);
        
        await this.init();
        return receipt;
    }

    formatVaultData() {
        if (!this.vault) return null;

        return {
            collateralShares: formatUnits(this.vault.collateralShares, 18),
            lockedCollateral: formatUnits(this.vault.lockedCollateral, 18),
            normalizedDebt: formatUnits(this.vault.normalizedDebt, DECIMALS.wsXMR),
            pendingDebt: formatUnits(this.vault.pendingDebt, DECIMALS.wsXMR),
            thresholdSharesPerWsxmr: formatUnits(this.vault.thresholdSharesPerWsxmr, 18),
            maxMintWsxmr: formatUnits(this.vault.maxMintWsxmr, DECIMALS.wsXMR),
            mintGriefingDeposit: formatUnits(this.vault.mintGriefingDeposit, DECIMALS.ETH),
            pendingMintCount: this.vault.pendingMintCount?.toString() || '0',
            mintFeeBps: this.vault.mintFeeBps,
            burnRewardBps: this.vault.burnRewardBps,
            minBurnAmount: formatUnits(this.vault.minBurnAmount, DECIMALS.wsXMR),
            active: this.vault.active
        };
    }
}

let lpPanelInstance = null;

export function getLPPanel() {
    if (!lpPanelInstance) {
        lpPanelInstance = new LPPanel();
    }
    return lpPanelInstance;
}
