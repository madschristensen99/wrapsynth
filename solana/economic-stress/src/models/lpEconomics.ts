import { ProtocolModel } from './protocol.js';
import { wsolFloat, wsxmrFloat, xmrFloat } from './units.js';

export interface LpEconomicsReport {
  grossMintFeeRevenueUsd: number;
  grossMintFeeRevenueWsXmr: number;
  burnRewardExpenseUsd: number;
  coLpFeeIncomeUsdUpperBound: number;
  netOperatingRevenueUsd: number;
  operatingCostsUsd: number;
  capitalOpportunityCostUsd: number;
  estimatedSolanaTransactionCostUsd: number;
  moneroTransactionCostUsd: number;
  committedCapitalUsdInitial: number;
  returnOnCommittedCapital: number;
  maximumDrawdownNote: string;
  breakEvenDailyMintVolumeWsXmr: number | null;
  breakEvenMintFeeBpsAtObservedVolume: number | null;
  tokenAppreciationExcludedNote: string;
  methodology: string[];
}

/** Separate LP operating-income model. Token appreciation is explicitly not operating revenue. */
export function computeLpEconomics(protocol: ProtocolModel, days: number, solUsd: number, xmrUsd: number): LpEconomicsReport[] {
  return protocol.lps.map((lp, i) => {
    const v = protocol.vaults[i];
    const feeWs = wsxmrFloat(lp.mintFeeRevenueWsXmr);
    const grossFeesUsd = feeWs * xmrUsd;
    const burnRewardUsd = wsolFloat(lp.burnRewardsPaidCollateral) * solUsd;
    // Exact position-level fee checkpoints are not yet modeled. Use half of the
    // aggregate unclaimed input-fee ledgers as a clearly-labelled upper bound.
    const colpUpperUsd = (wsolFloat(protocol.internalMarket.collateralFeesUnclaimed) * solUsd + wsxmrFloat(protocol.internalMarket.wsxmrFeesUnclaimed) * xmrUsd) / 2;
    const opUsd = lp.operatingCostsUsd;
    const initialCommittedUsd = (wsolFloat(v.collateralAmount + v.deployedCollateral) * solUsd) + (xmrFloat(lp.xmrInventory) * xmrUsd);
    const opportunityUsd = initialCommittedUsd * (lp.config.capitalOpportunityCostAnnual ?? 0) * days / 365;
    const txCount = protocol.events.filter(e => ['mint_completed','burn_completed','internal_swap'].includes(String(e.type))).length;
    const solTxUsd = txCount * 0.00001 * solUsd; // conservative simple cost input; replace with measured devnet evidence
    const xmrTxUsd = protocol.events.filter(e => e.type === 'burn_completed').length * 0.03;
    const net = grossFeesUsd + colpUpperUsd - burnRewardUsd - opUsd - opportunityUsd - solTxUsd - xmrTxUsd;
    const dailyVolumeWs = Math.max(0, wsxmrFloat(protocol.redemptionMetrics.requested) / Math.max(days, 1e-9));
    const feeRate = Number(lp.config.mintFeeBps) / 10_000;
    const breakEvenDaily = grossFeesUsd > 0 && feeRate > 0 && dailyVolumeWs > 0
      ? (burnRewardUsd + opUsd + opportunityUsd + solTxUsd + xmrTxUsd - colpUpperUsd) / (xmrUsd * feeRate)
      : null;
    const breakEvenFeeBps = grossFeesUsd > 0 && dailyVolumeWs > 0
      ? ((burnRewardUsd + opUsd + opportunityUsd + solTxUsd + xmrTxUsd - colpUpperUsd) / (dailyVolumeWs * days * xmrUsd)) * 10_000
      : null;
    return {
      grossMintFeeRevenueUsd: grossFeesUsd,
      grossMintFeeRevenueWsXmr: feeWs,
      burnRewardExpenseUsd: burnRewardUsd,
      coLpFeeIncomeUsdUpperBound: colpUpperUsd,
      netOperatingRevenueUsd: net,
      operatingCostsUsd: opUsd,
      capitalOpportunityCostUsd: opportunityUsd,
      estimatedSolanaTransactionCostUsd: solTxUsd,
      moneroTransactionCostUsd: xmrTxUsd,
      committedCapitalUsdInitial: initialCommittedUsd,
      returnOnCommittedCapital: initialCommittedUsd > 0 ? net / initialCommittedUsd : NaN,
      maximumDrawdownNote: 'Not statistically meaningful for a single deterministic path; inspect timeseries and Monte Carlo worst paths.',
      breakEvenDailyMintVolumeWsXmr: breakEvenDaily,
      breakEvenMintFeeBpsAtObservedVolume: breakEvenFeeBps,
      tokenAppreciationExcludedNote: 'XMR/WSOL inventory appreciation is excluded from operating revenue and reported only as unrealized inventory PnL elsewhere.',
      methodology: [
        'co-LP fee income is an upper bound because exact per-position checkpointed indices are not yet implemented',
        'capital opportunity cost uses configured annual rate over simulation duration',
        'transaction cost placeholders must be replaced with localnet/devnet measured evidence before launch decisions',
        'short-duration returns are not annualized in this report',
      ],
    };
  }) as LpEconomicsReport[];
}
