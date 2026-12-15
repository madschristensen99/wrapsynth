import { LiquidityProviderConfig } from '../types.js';
import { wsolFloat, wsxmrFloat, xmrFloat } from './units.js';

export class LiquidityProviderAgent {
  xmrInventory: bigint;
  collateralTopUpRemaining: bigint;
  operatingCostsUsd = 0;
  mintFeeRevenueWsXmr = 0n;
  burnRewardsPaidCollateral = 0n;
  coLpFeeIncomeCollateral = 0n;
  coLpFeeIncomeWsXmr = 0n;
  unavailableSeconds = 0;
  forcedLossesCollateral = 0n;

  constructor(public readonly id: string, public readonly config: LiquidityProviderConfig, initialXmrInventory: bigint, initialTopUp: bigint) {
    this.xmrInventory = initialXmrInventory;
    this.collateralTopUpRemaining = initialTopUp;
  }

  isAvailable(now: number): boolean {
    if (this.config.availability === 'permanently-unavailable') return false;
    if (this.config.availability === 'temporarily-unavailable') {
      const from = this.config.unavailableFromSeconds ?? 0;
      const until = this.config.unavailableUntilSeconds ?? Infinity;
      return !(now >= from && now < until);
    }
    return true;
  }

  tick(now: number, dt: number): void {
    if (!this.isAvailable(now)) this.unavailableSeconds += dt;
    this.operatingCostsUsd += (this.config.operatingCostUsdPerDay ?? 0) * dt / 86400;
  }

  report(capitalCommittedSol: number, days: number): Record<string, unknown> {
    const grossRevenueWsXmr = wsxmrFloat(this.mintFeeRevenueWsXmr);
    const burnCostSol = wsolFloat(this.burnRewardsPaidCollateral);
    const opCost = this.operatingCostsUsd;
    const opportunityCost = capitalCommittedSol * (this.config.capitalOpportunityCostAnnual ?? 0) * days / 365;
    return {
      availability: this.config.availability,
      xmrInventoryRemaining: xmrFloat(this.xmrInventory),
      unavailableSeconds: this.unavailableSeconds,
      grossMintFeeRevenueWsXmr: grossRevenueWsXmr,
      burnRewardsPaidSol: burnCostSol,
      coLpFeeIncomeSol: wsolFloat(this.coLpFeeIncomeCollateral),
      coLpFeeIncomeWsXmr: wsxmrFloat(this.coLpFeeIncomeWsXmr),
      operatingCostsUsd: opCost,
      opportunityCostSolEquivalent: opportunityCost,
      forcedLossesSol: wsolFloat(this.forcedLossesCollateral),
    };
  }
}
