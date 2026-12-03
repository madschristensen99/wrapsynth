// Dashboard - Global stats and vault health monitoring

import { CONTRACTS, ABIS, DECIMALS, getActiveChain } from './config.js?v=3.74';
import { readHub, readVaultHealth, readWsxmr, getUserAddress } from './viemClient.js?v=3.74';
import { fetchDisplayPrices } from './prices.js?v=3.74';
import { formatUnits } from 'https://esm.sh/viem@2.7.0';

export class Dashboard {
    constructor() {
        this.userAddress = null;
        this.globalStats = null;
        this.vaults = [];
        this.userPositions = {
            mints: [],
            burns: []
        };
    }

    async init() {
        this.userAddress = getUserAddress();
        await this.loadGlobalStats();
        await this.loadVaults();
        
        if (this.userAddress) {
            await this.loadUserPositions();
        }
    }

    async loadGlobalStats() {
        try {
            const totalSupply = await readWsxmr('totalSupply', []);
            // Display-only market prices — protocol risk uses endogenous pool pricing.
            const prices = await fetchDisplayPrices();
            const vaultCount = await readHub('getVaultCount', []);

            this.globalStats = {
                totalSupply: formatUnits(totalSupply, DECIMALS.wsXMR),
                xmrPrice: prices?.xmr ?? null,
                collateralPrice: prices?.coll ?? null,
                vaultCount: Number(vaultCount),
                tvl: 0
            };

            return this.globalStats;
        } catch (error) {
            console.error('Error loading global stats:', error);
            return null;
        }
    }

    async loadVaults() {
        try {
            const vaultCount = await readHub('getVaultCount', []);
            const vaults = [];

            for (let i = 0; i < Number(vaultCount); i++) {
                const lpAddress = await readHub('vaultList', [BigInt(i)]);
                const vault = await readHub('getVault', [lpAddress]);
                const health = await readVaultHealth(lpAddress);
                const debt = await readHub('getVaultDebt', [lpAddress]);

                vaults.push({
                    lpAddress,
                    // normalized 18-dec units — /1e18 renders human collateral
                    collateralShares: formatUnits(vault.collateralShares, 18),
                    lockedCollateral: formatUnits(vault.lockedCollateral, 18),
                    debt: formatUnits(debt, DECIMALS.wsXMR),
                    health: formatUnits(health, 16),
                    mintFeeBps: vault.mintFeeBps,
                    burnRewardBps: vault.burnRewardBps,
                    active: vault.active
                });
            }

            this.vaults = vaults;
            return vaults;
        } catch (error) {
            console.error('Error loading vaults:', error);
            return [];
        }
    }

    async loadUserPositions() {
        if (!this.userAddress) return;

        try {
            const mintRequestIds = await readHub('getUserMintRequests', [this.userAddress]);
            const burnRequestIds = await readHub('getUserBurnRequests', [this.userAddress]);

            const mints = [];
            for (const requestId of mintRequestIds) {
                try {
                    const request = await readHub('getMintRequest', [requestId]);
                    mints.push({
                        requestId,
                        lpVault: request.lpVault,
                        xmrAmount: formatUnits(request.xmrAmount, DECIMALS.XMR),
                        wsxmrAmount: formatUnits(request.wsxmrAmount, DECIMALS.wsXMR),
                        status: request.status,
                        timeout: new Date(Number(request.timeout) * 1000)
                    });
                } catch (error) {
                    console.warn('Error loading mint request:', requestId, error);
                }
            }

            const burns = [];
            for (const requestId of burnRequestIds) {
                try {
                    const request = await readHub('getBurnRequest', [requestId]);
                    burns.push({
                        requestId,
                        lpVault: request.lpVault,
                        wsxmrAmount: formatUnits(request.wsxmrAmount, DECIMALS.wsXMR),
                        xmrAmount: formatUnits(request.xmrAmount, DECIMALS.XMR),
                        status: request.status,
                        deadline: new Date(Number(request.deadline) * 1000)
                    });
                } catch (error) {
                    console.warn('Error loading burn request:', requestId, error);
                }
            }

            this.userPositions = { mints, burns };
            return this.userPositions;
        } catch (error) {
            console.error('Error loading user positions:', error);
            return { mints: [], burns: [] };
        }
    }

    async refreshPrices() {
        const prices = await fetchDisplayPrices();
        if (this.globalStats && prices) {
            this.globalStats.xmrPrice = prices.xmr;
            this.globalStats.collateralPrice = prices.coll;
        }
        return prices ? { xmrPrice: prices.xmr, collateralPrice: prices.coll } : null;
    }

    getHealthColor(healthRatio) {
        const health = parseFloat(healthRatio);
        if (health >= 200) return 'green';
        if (health >= 150) return 'yellow';
        if (health >= 120) return 'orange';
        return 'red';
    }

    getStatusText(statusCode) {
        const statuses = {
            0: 'Pending',
            1: 'Ready',
            2: 'Finalized',
            3: 'Cancelled',
            4: 'Committed',
            5: 'Slashed'
        };
        return statuses[statusCode] || 'Unknown';
    }
}

let dashboardInstance = null;

export function getDashboard() {
    if (!dashboardInstance) {
        dashboardInstance = new Dashboard();
    }
    return dashboardInstance;
}
