import { StressConfig } from '../types.js';

/** Convert selected public snapshot values into an offline config seed. Hidden inventory must be explicit. */
export function configFromSnapshot(base: StressConfig, snapshot: Record<string, unknown>, assumptions: { keeperWsol?: string; keeperWsXmr?: string; lpXmr?: string }): StressConfig {
  const c = JSON.parse(JSON.stringify(base)) as StressConfig;
  c.metadata = { ...(c.metadata ?? {}), initializedFromDevnetSnapshot: true, snapshotSlot: snapshot.slot, snapshotProgramId: snapshot.programId };
  if (!assumptions.keeperWsol || !assumptions.keeperWsXmr || !assumptions.lpXmr) {
    throw new Error('snapshot initialization requires explicit assumptions for hidden keeper WSOL/wsXMR and LP native-XMR inventory');
  }
  c.keeper.initialWsol = assumptions.keeperWsol;
  c.keeper.initialWsXmr = assumptions.keeperWsXmr;
  c.liquidityProvider.initialXmrInventory = assumptions.lpXmr;
  return c;
}
