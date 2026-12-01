// Protocol Stats - Calculate real-time protocol metrics

import { getPublicClient, getContractEventsChunked, readHub } from './viemClient.js?v=3.66';
import { CONTRACTS, getActiveChain, getDeployment } from './config.js?v=3.66';
import { fetchDisplayPrices } from './prices.js?v=3.66';
import { formatUnits } from 'https://esm.sh/viem@2.7.0';

// Correct inline event definitions matching the deployed contract ABI
const MINT_INITIATED_EVENT = {
    anonymous: false,
    inputs: [
        { indexed: true, internalType: 'bytes32', name: 'requestId', type: 'bytes32' },
        { indexed: true, internalType: 'address', name: 'initiator', type: 'address' },
        { indexed: true, internalType: 'address', name: 'recipient', type: 'address' },
        { indexed: false, internalType: 'address', name: 'lpVault', type: 'address' },
        { indexed: false, internalType: 'uint256', name: 'xmrAmount', type: 'uint256' },
        { indexed: false, internalType: 'uint256', name: 'wsxmrAmount', type: 'uint256' },
        { indexed: false, internalType: 'uint256', name: 'feeAmount', type: 'uint256' },
        { indexed: false, internalType: 'bytes32', name: 'claimCommitment', type: 'bytes32' },
        { indexed: false, internalType: 'bytes32', name: 'userPublicKey', type: 'bytes32' },
        { indexed: false, internalType: 'uint256', name: 'timeout', type: 'uint256' }
    ],
    name: 'MintInitiated',
    type: 'event'
};

const MAX_BLOCK_RANGE = 10000n; // Conservative limit to avoid RPC errors

// Deploy block comes from the active chain's manifest (written by the
// deploy script as deployedAtBlock); 0n scans from genesis when absent.
function deploymentBlock() {
    const D = getDeployment(getActiveChain()?.key);
    return BigInt(D?.deployedAtBlock ?? 0);
}

export async function updateProtocolStats() {
    updateEndogenousRiskUI().catch(err => console.warn('[Risk UI] update failed:', err));
    try {
        const publicClient = getPublicClient();
        const currentBlock = await publicClient.getBlockNumber();
        const deployBlock = deploymentBlock();
        const fromBlock = currentBlock - MAX_BLOCK_RANGE > deployBlock
            ? currentBlock - MAX_BLOCK_RANGE
            : deployBlock;

        // Fetch mint events (chunked — public RPCs cap eth_getLogs ranges)
        const mintEvents = await getContractEventsChunked({
            address: CONTRACTS.hub,
            abi: [MINT_INITIATED_EVENT],
            eventName: 'MintInitiated',
            fromBlock,
            toBlock: 'latest'
        }).catch(err => {
            console.warn('[Protocol Stats] Mint events fetch failed:', err);
            return [];
        });

        // Total Minted Ever: sum of all wsxmrAmount from mints (do NOT subtract burns)
        let totalMinted = 0;
        for (const event of mintEvents) {
            const wsxmrAmount = event.args?.wsxmrAmount || 0n;
            totalMinted += Number(wsxmrAmount) / 1e8;
        }

        // Fetch all vault data in one pass: collateral, debt, and fee settings
        const {
            collateralRatio,
            avgMintFee,
            avgBurnReward
        } = await fetchVaultAggregates();

        updateStatsUI(totalMinted, collateralRatio, avgMintFee, avgBurnReward);
    } catch (error) {
        console.error('Error updating protocol stats:', error);
    }
}

async function fetchVaultAggregates() {
    // Gather vault addresses
    const vaultAddresses = [];
    try {
        const vaultCount = await readHub('getVaultCount');
        // Fetch all vault addresses in parallel
        const addrResults = await Promise.all(
            Array.from({ length: Number(vaultCount) }, (_, i) =>
                readHub('vaultList', [BigInt(i)]).catch(() => null)
            )
        );
        for (const addr of addrResults) {
            if (addr) vaultAddresses.push(addr);
        }
    } catch (e) {
        console.warn('[Protocol Stats] getVaultCount failed, using fallback');
    }

    if (vaultAddresses.length === 0 && CONTRACTS.defaultLpVault) {
        vaultAddresses.push(CONTRACTS.defaultLpVault);
    }

    // Display-only market prices — the aggregate ratio below is display-only USD context, not the
    // endogenous collateral-unit trigger used by the protocol.
    const live = await fetchDisplayPrices().catch(() => null);
    const xmrPrice = live?.xmr ?? 0;
    const collateralPrice = live?.coll ?? 0;

    // Fetch all vault data + debts in parallel
    const vaultResults = await Promise.all(
        vaultAddresses.map(lpAddress =>
            Promise.all([
                readHub('getVault', [lpAddress]).catch(e => {
                    console.warn(`[Protocol Stats] Failed to fetch vault ${lpAddress}:`, e);
                    return null;
                }),
                readHub('getVaultDebt', [lpAddress]).catch(e => {
                    console.warn(`[Protocol Stats] Failed to fetch debt ${lpAddress}:`, e);
                    return null;
                }),
            ])
        )
    );

    // Sum across all active vaults
    let totalCollateral = 0n;
    let totalDebt = 0n;
    let totalMintFeeBps = 0;
    let totalBurnRewardBps = 0;
    let activeCount = 0;

    for (const [vault, vaultDebt] of vaultResults) {
        if (!vault || !vault.active) continue;
        totalCollateral += BigInt(vault.collateralShares.toString());
        if (vaultDebt !== null) totalDebt += BigInt(vaultDebt.toString());
        totalMintFeeBps += Number(vault.mintFeeBps);
        totalBurnRewardBps += Number(vault.burnRewardBps);
        activeCount++;
    }

    // Collateral is held as raw tokens — collateralShares is normalized
    // 18-dec, so /1e18 is the human collateral amount on every chain.
    const collateralValueUsd = collateralPrice > 0
        ? Number(formatUnits(totalCollateral, 18)) * collateralPrice
        : 0;
    const debtValueUsd = Number(formatUnits(totalDebt, 8)) * xmrPrice;
    const collateralRatio = debtValueUsd > 0 ? (collateralValueUsd / debtValueUsd) * 100 : 0;

    // Fee/reward rates directly from vault settings (bps / 100 = percent)
    const avgMintFee = activeCount > 0 ? totalMintFeeBps / activeCount / 100 : 0;
    const avgBurnReward = activeCount > 0 ? totalBurnRewardBps / activeCount / 100 : 0;

    console.log('[Protocol Stats]', {
        activeVaults: activeCount,
        collateralRatio: Math.round(collateralRatio) + '%',
        avgMintFee: avgMintFee.toFixed(2) + '%',
        avgBurnReward: avgBurnReward.toFixed(2) + '%'
    });

    return { collateralRatio, avgMintFee, avgBurnReward };
}

function updateStatsUI(totalMinted, collateralRatio, avgMintFee, avgBurnReward) {
    const totalMintedEl = document.getElementById('total-minted');
    const collateralRatioEl = document.getElementById('collateral-ratio-stat');
    const avgMintFeeEl = document.getElementById('avg-mint-fee');
    const avgBurnRewardEl = document.getElementById('avg-burn-reward');

    if (totalMintedEl) {
        totalMintedEl.textContent = `${totalMinted.toFixed(6)} wsXMR`;
    }

    if (collateralRatioEl) {
        if (collateralRatio > 0) {
            collateralRatioEl.textContent = `${Math.round(collateralRatio)}%`;

            if (collateralRatio >= 200) {
                collateralRatioEl.style.color = '#22c55e'; // Green
            } else if (collateralRatio >= 150) {
                collateralRatioEl.style.color = '#fb923c'; // Orange
            } else {
                collateralRatioEl.style.color = '#ef4444'; // Red
            }
        } else {
            collateralRatioEl.textContent = '—';
            collateralRatioEl.style.color = 'var(--muted)';
        }
    }

    if (avgMintFeeEl) {
        avgMintFeeEl.textContent = `${avgMintFee.toFixed(2)}%`;
    }

    if (avgBurnRewardEl) {
        avgBurnRewardEl.textContent = `${avgBurnReward.toFixed(2)}%`;
    }
}


function compactNumber(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
    if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(2)}K`;
    return n.toFixed(n >= 10 ? 1 : 2);
}

function thresholdX(value) {
    if (!value) return '—';
    const n = Number(formatUnits(BigInt(value.toString()), 18));
    if (!Number.isFinite(n) || n <= 0) return '—';
    return `${n.toFixed(2)}×`;
}

export async function updateEndogenousRiskUI() {
    const modeEl = document.getElementById('risk-mode');
    if (!modeEl) return;
    const detailEl = document.getElementById('risk-mode-detail');
    const liquidityEl = document.getElementById('risk-liquidity');
    const mintEl = document.getElementById('risk-mint-threshold');
    const liquidationEl = document.getElementById('risk-liquidation-threshold');

    try {
        const [risk, coLPLiquidity, minimumLiquidity] = await Promise.all([
            readHub('getEndogenousRisk'),
            readHub('protocolCoLPLiquidity').catch(() => 0n),
            readHub('endogenousMinLiquidity').catch(() => 0n)
        ]);

        const active = Boolean(risk.active);
        modeEl.textContent = active ? 'Endogenous active' : 'Floor-only';
        modeEl.style.color = active ? '#22c55e' : '#fb923c';
        liquidityEl.textContent = active ? compactNumber(risk.harmonicLiquidity) : 'below floor';
        mintEl.textContent = active ? thresholdX(risk.mintThreshold) : 'static floor';
        liquidationEl.textContent = active ? thresholdX(risk.liquidationThreshold) : 'bonded challenge';

        const short = thresholdX(risk.shortPrice);
        const medium = thresholdX(risk.mediumPrice);
        const long = thresholdX(risk.longPrice);
        const coLP = compactNumber(coLPLiquidity || 0n);
        const minimum = compactNumber(minimumLiquidity || 0n);
        const security = compactNumber(risk.oracleSecuritySystem || 0n);
        const securityRequirement = compactNumber(risk.fullSecurityRequirement || risk.mintSecurityRequirement || 0n);
        detailEl.textContent = active
            ? `TWAP windows ${short}/${medium}/${long}; oracle security ${security}/${securityRequirement}; tracked co-LP ${coLP}`
            : `market pricing inactive until readability and oracle-security floors pass (raw liquidity floor ${minimum})`;
        detailEl.title = "Prices are collateral units per wsXMR across short/medium/long windows. Raw pool liquidity is only a readability floor; activation also requires weighted oracle security from direct oracle LP and discounted eligible co-LP. Instant-exit/concentrated co-LP receives no oracle-security credit, and a vault's own co-LP is excluded when judging that vault. Current active liquidity caps historical samples so withdrawn depth cannot activate the engine. The pool oracle only gates risk creation and liquidation triggers; auctions execute collateral settlement.";
    } catch (err) {
        modeEl.textContent = 'Unavailable';
        modeEl.style.color = 'var(--muted)';
        liquidityEl.textContent = '—';
        mintEl.textContent = '—';
        liquidationEl.textContent = '—';
        detailEl.textContent = 'risk oracle views unavailable on this deployment';
        throw err;
    }
}
