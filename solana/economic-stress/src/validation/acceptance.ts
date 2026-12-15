import { SimulationResult } from '../types.js';

export interface AcceptanceResult {
  category: string;
  criterion: string;
  pass: boolean | null;
  actual: unknown;
  note?: string;
}

export function evaluateAcceptance(result: SimulationResult): AcceptanceResult[] {
  const s = result.summary as any;
  const out: AcceptanceResult[] = [];
  out.push({ category: 'mandatory-correctness', criterion: 'zero unexplained accounting discrepancies', pass: s.accountingInvariantFailures === 0, actual: s.accountingInvariantFailures });
  out.push({ category: 'mandatory-correctness', criterion: 'deterministic replay of identical seeds', pass: null, actual: 'checked separately by determinism test', note: 'run CLI twice with identical seed' });
  out.push({ category: 'normal-operation-research', criterion: 'zero realized user losses', pass: Number(s.realizedLossUsdFinal) === 0, actual: s.realizedLossUsdFinal });
  out.push({ category: 'normal-operation-research', criterion: 'no unresolved legitimate claims after deadlines', pass: Number(s.finalExpiredUnresolvedRedemptionsWsXmr ?? 0) === 0, actual: { expiredUnresolved: s.finalExpiredUnresolvedRedemptionsWsXmr ?? 0, openBacklog: s.finalOpenRedemptionBacklogWsXmr ?? s.finalUnresolvedRedemptionsWsXmr }, note: 'deadlines are modeled production timeout inputs' });
  out.push({ category: 'normal-operation-research', criterion: 'no unexplained persistent depeg', pass: Number(s.longestDepegBeyondThresholdSeconds) <= Number(result.config.risk.maximumDepegDurationMinutes) * 60, actual: s.longestDepegBeyondThresholdSeconds });
  out.push({ category: 'stress-research', criterion: 'loss within operator budget', pass: !s.lossBudgetExceeded, actual: { realizedLossUsd: s.realizedLossUsdFinal, budgetUsd: s.lossBudgetUsd }, note: 'research criterion, not a production guarantee' });
  return out;
}
