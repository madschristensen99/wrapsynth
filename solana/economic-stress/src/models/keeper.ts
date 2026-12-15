import { KeeperConfig } from '../types.js';
import { wsolFloat, wsxmrFloat } from './units.js';

export class KeeperAgent {
  exhaustionEvents = 0;
  lastTradeTime = -Infinity;
  realizedSpreadCollateral = 0n;
  trades = 0;
  unavailableSeconds = 0;

  constructor(public readonly id: string, public readonly config: KeeperConfig) {}

  isAvailable(now: number): boolean {
    if (!this.config.enabled) return false;
    if (this.config.outageFromSeconds != null && now >= this.config.outageFromSeconds) {
      if (this.config.outageUntilSeconds == null || now < this.config.outageUntilSeconds) return false;
    }
    return true;
  }

  tick(now: number, dt: number): void {
    if (!this.isAvailable(now)) this.unavailableSeconds += dt;
  }

  report(wsol: bigint, wsxmr: bigint): Record<string, unknown> {
    return {
      enabled: this.config.enabled,
      reactionSeconds: this.config.reactionSeconds,
      inventoryWsol: wsolFloat(wsol),
      inventoryWsXmr: wsxmrFloat(wsxmr),
      exhaustionEvents: this.exhaustionEvents,
      trades: this.trades,
      unavailableSeconds: this.unavailableSeconds,
    };
  }
}
