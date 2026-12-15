import fs from 'node:fs';
import path from 'node:path';
import { SimulationResult } from '../types.js';
import { writeJson } from './json.js';
import { writeCsv } from './csv.js';
import { scenarioMarkdown, comparisonMarkdown, writeText } from './markdown.js';
import { evaluateAcceptance } from '../validation/acceptance.js';

export function writeRunArtifacts(result: SimulationResult, root = path.resolve('results')): string {
  const dir = path.join(root, result.runId);
  fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
  writeJson(path.join(dir, 'manifest.json'), result.manifest);
  writeJson(path.join(dir, 'configuration.json'), result.config);
  writeJson(path.join(dir, 'assumptions.json'), result.assumptions);
  writeJson(path.join(dir, 'summary.json'), result.summary);
  writeJson(path.join(dir, 'accounting.json'), result.accounting);
  writeJson(path.join(dir, 'invariant-results.json'), result.invariantViolations);
  writeJson(path.join(dir, 'acceptance-results.json'), evaluateAcceptance(result));
  writeJson(path.join(dir, 'events.json'), result.events);
  writeJson(path.join(dir, 'model-validation.json'), {
    status: 'PARTIAL',
    validated: ['integer constant-product swap formula', 'par collateral arithmetic', 'integer ledger conservation'],
    unvalidated: ['exact bucket boundary oracle parity', 'production co-LP unwind value split', 'interactive Monero timing', 'auction keeper operational latency'],
    note: 'No simulator fidelity is claimed for unvalidated components.',
  });
  writeCsv(path.join(dir, 'timeseries.csv'), result.timeseries as unknown as Array<Record<string, unknown>>);
  writeCsv(path.join(dir, 'scenarios.csv'), [{ scenario: result.scenarioId, profile: result.profile, seed: result.seed, ...(result.summary as Record<string, unknown>) }]);
  writeCsv(path.join(dir, 'vaults.csv'), (result.accounting as any).vaults.map((v: any) => v));
  const actorRows: Array<Record<string, unknown>> = [];
  for (const [group, rows] of Object.entries(result.actors)) for (const row of rows as any[]) actorRows.push({ group, ...row });
  writeCsv(path.join(dir, 'actors.csv'), actorRows);
  writeText(path.join(dir, 'summary.md'), scenarioMarkdown(result));
  writeJson(path.join(dir, 'worst-paths.json'), result.worstPath ?? { note: 'single deterministic path; Monte Carlo worst paths are stored by monte-carlo command' });
  return dir;
}

export function writeComparisonArtifacts(results: SimulationResult[], runId: string, root = path.resolve('results')): string {
  const dir = path.join(root, runId);
  fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
  writeJson(path.join(dir, 'summary.json'), results.map(r => ({ scenarioId: r.scenarioId, profile: r.profile, seed: r.seed, ...r.summary })));
  writeCsv(path.join(dir, 'scenarios.csv'), results.map(r => ({ scenarioId: r.scenarioId, profile: r.profile, seed: r.seed, ...(r.summary as Record<string, unknown>) })) as Array<Record<string, unknown>>);
  writeText(path.join(dir, 'summary.md'), comparisonMarkdown(results));
  writeJson(path.join(dir, 'manifest.json'), results[0]?.manifest ?? {});
  writeJson(path.join(dir, 'invariant-results.json'), results.flatMap(r => r.invariantViolations.map(v => ({ scenarioId: r.scenarioId, ...v }))));
  return dir;
}
