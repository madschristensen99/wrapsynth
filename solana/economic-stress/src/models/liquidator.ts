import { wsolFloat, wsxmrFloat } from './units.js';

export class LiquidatorAgent {
  bids = 0;
  skippedNoFunding = 0;
  skippedUnprofitable = 0;
  collateralAcquired = 0n;
  debtRetired = 0n;

  constructor(public readonly id: string, public readonly config: { initialWsol: string; initialWsXmr: string; minProfitBps: number; reactionSeconds: number; maxVaultDebtWsXmr: string }) {}

  report(wsol: bigint, wsxmr: bigint): Record<string, unknown> {
    return {
      inventoryWsol: wsolFloat(wsol),
      inventoryWsXmr: wsxmrFloat(wsxmr),
      bids: this.bids,
      skippedNoFunding: this.skippedNoFunding,
      skippedUnprofitable: this.skippedUnprofitable,
      collateralAcquiredSol: wsolFloat(this.collateralAcquired),
      debtRetiredWsXmr: wsxmrFloat(this.debtRetired),
    };
  }
}
