import fs from 'node:fs';
import path from 'node:path';
import { SimulationResult } from '../types.js';

function fmt(x: unknown, digits = 4): string {
  if (x == null) return 'n/a';
  const n = Number(x);
  if (!Number.isFinite(n)) return String(x);
  if (Math.abs(n) >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return n.toFixed(digits).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
}

export function scenarioMarkdown(result: SimulationResult): string {
  const s = result.summary as Record<string, unknown>;
  const cfg = result.config;
  const lines: string[] = [];
  lines.push(`# Economic stress result — ${result.scenarioId}`);
  lines.push('');
  lines.push(`- Run ID: \`${result.runId}\``);
  lines.push(`- Profile: \`${result.profile}\``);
  lines.push(`- Seed: ${result.seed}`);
  lines.push(`- Duration: ${(result.durationSeconds / 86400).toFixed(2)} days`);
  lines.push(`- Model version: ${(result.manifest as any).modelVersion}`);
  lines.push(`- Git commit: \`${(result.manifest as any).gitCommit}\``);
  lines.push(`- Program ID: \`${(result.manifest as any).programId}\``);
  lines.push(`- Program binary SHA256: \`${(result.manifest as any).programBinarySha256}\``);
  lines.push('');
  lines.push('## Executive summary');
  lines.push('');
  lines.push(`- Accounting invariant status: **${s.scenarioStatus}** (${s.accountingInvariantFailures} failures)`);
  lines.push(`- Initial outstanding supply: ${cfg.liquidityProvider.initialDebtWsXmr} wsXMR per vault`);
  lines.push(`- Worst economic coverage: ${fmt(s.minimumEconomicCoverage)}`);
  lines.push(`- Worst protocol-reported coverage: ${fmt(s.minimumProtocolCoverage)}`);
  lines.push(`- Worst realized loss: $${fmt(s.realizedLossUsdFinal, 2)}`);
  lines.push(`- Worst unrealized shortfall: $${fmt(s.worstUnrealizedShortfallUsd, 2)}`);
  lines.push(`- Largest redemption backlog: ${fmt(s.maximumRedemptionBacklogWsXmr)} wsXMR`);
  lines.push(`- Unmet redemption demand: ${fmt(s.maximumUnmetRedemptionDemandWsXmr)} wsXMR`);
  lines.push(`- Maximum internal depeg: ${fmt(s.maximumInternalDepegBps, 1)} bps`);
  lines.push(`- Longest depeg beyond threshold: ${fmt(Number(s.longestDepegBeyondThresholdSeconds) / 60, 1)} minutes`);
  lines.push(`- Auctions opened/settled: ${s.auctionsOpened}/${s.auctionsSettled}`);
  lines.push('');
  lines.push('## Quantitative observations');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|---|---:|');
  for (const key of Object.keys(s).sort()) {
    if (typeof s[key] === 'number' || typeof s[key] === 'boolean' || s[key] == null) lines.push(`| ${key} | ${fmt(s[key])} |`);
  }
  lines.push('');
  lines.push('## Capital and actor state');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(result.actors, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('## Model limitations and assumptions');
  lines.push('');
  for (const [k, v] of Object.entries(result.assumptions)) lines.push(`- **${k}**: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  lines.push('- Synthetic path frequencies are conditional on model assumptions and are not calibrated real-world probabilities.');
  lines.push('- Economic solvency (external reference valuation) is reported separately from protocol-reported solvency.');
  lines.push('');
  lines.push('## Risk classification');
  lines.push('');
  if (Number(s.accountingInvariantFailures) > 0) lines.push('- **Accounting failure** — invariant violations are present; inspect invariant-results.json.');
  if (Number(s.minimumEconomicCoverage) < 1) lines.push('- **Economic solvency risk** — external-market debt value exceeded modeled realizable backing.');
  if (Number(s.maximumRedemptionBacklogWsXmr) > 0 || Number(s.maximumUnmetRedemptionDemandWsXmr) > 0) lines.push('- **Liquidity risk** — redemption demand was delayed, rejected or left unmet.');
  if ((result.events as any[]).some(e => e.type === 'keeper_inventory_exhausted')) lines.push('- **Operational dependency** — peg keeper inventory exhaustion occurred.');
  lines.push('- **Model uncertainty** — co-LP unwind value split, exact bucket-boundary oracle behavior and cross-chain timing remain differential-validation items.');
  lines.push('');
  return lines.join('\n') + '\n';
}

export function comparisonMarkdown(results: SimulationResult[], title = 'Economic stress comparison'): string {
  const lines = [`# ${title}`, ''];
  lines.push('| Scenario | Profile | Min economic coverage | Min protocol coverage | User loss USD | Max backlog wsXMR | Max depeg bps | Status |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---|');
  for (const r of results) {
    const s = r.summary as any;
    lines.push(`| ${r.scenarioId} | ${r.profile} | ${fmt(s.minimumEconomicCoverage)} | ${fmt(s.minimumProtocolCoverage)} | ${fmt(s.realizedLossUsdFinal, 2)} | ${fmt(s.maximumRedemptionBacklogWsXmr)} | ${fmt(s.maximumInternalDepegBps, 1)} | ${s.scenarioStatus} |`);
  }
  lines.push('');
  lines.push('Do not interpret the best tested configuration as safe; results are conditional on the documented model assumptions.');
  return lines.join('\n') + '\n';
}

export function writeText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
