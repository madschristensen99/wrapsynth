#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, validateConfig, deepClone } from './config.js';
import { runSimulation } from './engine/simulation.js';
import { writeRunArtifacts, writeComparisonArtifacts } from './reports/writer.js';
import { canonicalScenarioCatalog, smokeScenarioCatalog, baselineScenario, solCrashScenario, xmrRallyScenario, combinedShockScenario, bankRunScenario, liquidityWithdrawalScenario, keeperInventoryScenario, keeperOutageScenario, lpOutageScenario, auctionStressScenario, oracleLifecycleScenario, prolongedBearScenario, correlatedFailureScenario } from './scenarios/catalog.js';
import { runMathematicalFixtures } from './validation/fixtures.js';
import { evaluateAcceptance } from './validation/acceptance.js';
import { writeJson, readJson } from './reports/json.js';
import { runMonteCarlo, sweepParameter } from './analysis.js';
import { parseHistoricalCsv, worstRelativeMovement } from './scenarios/historical.js';
import { runLocalnetDifferential } from './adapters/localnet.js';
import { devnetSnapshot, devnetPreflight } from './adapters/devnet.js';
import { writeText } from './reports/markdown.js';
import { StressConfig, ScenarioDefinition } from './types.js';

function args(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[key] = argv[++i];
      else flags[key] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

function repoRoot(): string { return path.resolve(process.cwd(), '..', '..'); }
function cfgPath(name: string): string { return path.resolve(process.cwd(), 'configs', name.endsWith('.json') ? name : `${name}.json`); }
function loadBase(flags: Record<string, string | boolean>): StressConfig {
  const file = String(flags.config ?? (flags.profile ? cfgPath(String(flags.profile)) : cfgPath('beta-static')));
  const cfg = loadConfig(file);
  if (flags.seed != null) cfg.seed = Number(flags.seed);
  if (flags.days != null) cfg.durationDays = Number(flags.days);
  if (flags['observation-seconds'] != null) cfg.priceObservationSeconds = Number(flags['observation-seconds']);
  return validateConfig(cfg);
}
function runId(prefix: string): string { return `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}`; }
function applyScenario(base: StressConfig, scenario: ScenarioDefinition): StressConfig {
  const c = scenario.apply(deepClone(base));
  c.scenario = { ...(c.scenario ?? {}), ...c.scenario, id: scenario.id, title: scenario.title, assumptions: scenario.description };
  return validateConfig(c);
}
function selectScenario(name: string): ScenarioDefinition {
  const n = name.toLowerCase();
  const exact = canonicalScenarioCatalog().find(s => s.id.toLowerCase() === n);
  if (exact) return exact;
  if (n === 'baseline' || n === 'stable-baseline') return baselineScenario();
  if (n === 'sol-crash') return solCrashScenario(0.3, 3600);
  if (n === 'xmr-rally') return xmrRallyScenario(0.5, 3600);
  if (n === 'combined-shock') return combinedShockScenario(0.45, 0.3, 3600);
  if (n === 'bank-run') return bankRunScenario(0.3, 7200);
  if (n === 'liquidity-withdrawal') return liquidityWithdrawalScenario(0.5);
  if (n === 'keeper-inventory') return keeperInventoryScenario(0.25);
  if (n === 'keeper-outage') return keeperOutageScenario(900, true);
  if (n === 'lp-outage') return lpOutageScenario(86400);
  if (n === 'auction-stress') return auctionStressScenario();
  if (n === 'oracle-lifecycle' || n === 'oracle-transition') return oracleLifecycleScenario();
  if (n === 'prolonged-bear-market') return prolongedBearScenario(90);
  if (n === 'correlated-failure') return correlatedFailureScenario('moderate');
  throw new Error(`unknown scenario '${name}'. Use a catalog id or a named deterministic scenario`);
}
function printJson(x: unknown): void { console.log(JSON.stringify(x, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2)); }

async function main(): Promise<void> {
  const { positional, flags } = args(process.argv.slice(2));
  const command = positional[0];
  if (!command || flags.help) {
    console.log('WrapSynth economic stress CLI\n\nCommands: baseline, all, suite, scenario, monte-carlo, sweep, historical, replay, localnet, devnet-snapshot, devnet-preflight, devnet-observe, report, fixtures\n\nSimulation is offline by default. There is no mainnet execution mode. Devnet transaction execution requires an isolated manifest, explicit --execute and --spending-budget-sol.\n');
    return;
  }
  if (command === 'fixtures') {
    const rows = runMathematicalFixtures(); printJson(rows);
    if (rows.some(r => !r.pass)) process.exitCode = 1;
    return;
  }
  if (command === 'baseline') {
    const cfg = applyScenario(loadBase(flags), baselineScenario());
    const result = runSimulation(cfg, { scenarioId: 'baseline', runId: runId('baseline') });
    const dir = writeRunArtifacts(result);
    printJson({ status: result.summary.scenarioStatus, dir, summary: result.summary, acceptance: evaluateAcceptance(result) });
    return;
  }
  if (command === 'scenario') {
    const name = String(flags.scenario ?? positional[1] ?? 'baseline');
    const base = loadBase(flags);
    const scenario = selectScenario(name);
    if (!scenario.profiles.includes(base.profile)) throw new Error(`scenario ${scenario.id} does not apply to profile ${base.profile}; applicable: ${scenario.profiles.join(', ')}`);
    const result = runSimulation(applyScenario(base, scenario), { scenarioId: scenario.id, runId: runId(scenario.id) });
    const dir = writeRunArtifacts(result);
    printJson({ status: result.summary.scenarioStatus, dir, summary: result.summary, acceptance: evaluateAcceptance(result) });
    return;
  }
  if (command === 'all' || command === 'suite') {
    const base = loadBase(flags);
    const full = flags.full === true || flags.full === 'true';
    let catalog = (command === 'all' && !full ? smokeScenarioCatalog() : canonicalScenarioCatalog()).filter(s => s.profiles.includes(base.profile));
    if (flags.limit != null) catalog = catalog.slice(0, Number(flags.limit));
    if (!catalog.length) throw new Error(`no scenarios apply to profile ${base.profile}`);
    const results = [];
    const suiteId = runId(command === 'all' ? 'suite-all' : `suite-${base.profile}`);
    let index = 0;
    for (const scenario of catalog) {
      index++;
      try {
        const result = runSimulation(applyScenario(base, scenario), { scenarioId: scenario.id, runId: `${suiteId}-${String(index).padStart(3, '0')}` });
        results.push(result); writeRunArtifacts(result);
        console.error(`[${index}/${catalog.length}] ${scenario.id}: ${result.summary.scenarioStatus}`);
      } catch (e) { console.error(`[${index}/${catalog.length}] ${scenario.id}: INVALID ${(e as Error).message}`); }
    }
    const dir = writeComparisonArtifacts(results, suiteId);
    printJson({ status: results.some(r => (r.summary as any).accountingInvariantFailures) ? 'ACCOUNTING_FAILURE' : 'COMPLETED', dir, scenarios: results.length, comparison: `${dir}/summary.md` });
    return;
  }
  if (command === 'compare-profiles') {
    // Scenario 11: identical seed/market path where configurations permit it.
    // Hypothetical variants are explicitly labeled; scaling of initial supply is
    // used only to keep the same total collateral capital internally consistent.
    const seedBase = loadBase(flags);
    const scenario = selectScenario(String(flags.scenario ?? 'combined-shock'));
    const variants: Array<{ label: string; config: StressConfig; note: string }> = [];
    const staticCfg = deepClone(seedBase); staticCfg.profile = 'beta-static'; staticCfg.protocol.oracleEnabled = false;
    const oracleCfg = deepClone(seedBase); oracleCfg.profile = 'oracle-active'; oracleCfg.protocol.oracleEnabled = true;
    variants.push({ label: 'static-beta', config: validateConfig(staticCfg), note: 'same initial capital and seed' });
    variants.push({ label: 'oracle-active', config: validateConfig(oracleCfg), note: 'same initial capital and seed; oracle activation still requires maturity/floors' });
    for (const floor of [15, 18, 20, 24]) {
      const h = deepClone(seedBase); h.profile = 'hypothetical'; h.protocol.hypothetical = true; h.protocol.collateralFloorSolPerXmr = floor; h.protocol.label = `hypothetical-${floor}-sol-floor`;
      variants.push({ label: `hypothetical-floor-${floor}`, config: validateConfig(h), note: 'hypothetical floor with unchanged initial capital; this is intentionally capital-inefficient and may be infeasible for new mints' });
    }
    const cap = deepClone(seedBase); cap.profile = 'hypothetical'; cap.protocol.hypothetical = true; cap.protocol.globalDebtCapWsXmr = String(Number(cap.protocol.globalDebtCapWsXmr) / 2); cap.protocol.vaultDebtCapWsXmr = String(Number(cap.protocol.vaultDebtCapWsXmr) / 2); cap.protocol.label = 'hypothetical-half-debt-cap';
    variants.push({ label: 'hypothetical-half-debt-cap', config: validateConfig(cap), note: 'hypothetical reduced cap; initial debt remains unchanged if within cap, otherwise the run is invalid rather than silently repaired' });
    const results = [];
    const id = runId('profile-comparison');
    for (const v of variants) {
      if (!scenario.profiles.includes(v.config.profile) && v.config.profile !== 'hypothetical') continue;
      try {
        const r = runSimulation(applyScenario(v.config, scenario), { scenarioId: `${scenario.id}-${v.label}`, runId: `${id}-${v.label}` });
        (r.assumptions as any).profileComparisonNote = v.note;
        results.push(r); writeRunArtifacts(r);
      } catch (e) { console.error(`${v.label}: INVALID ${(e as Error).message}`); }
    }
    const dir = writeComparisonArtifacts(results, id);
    printJson({ status: 'COMPLETED', dir, scenario: scenario.id, variants: results.length, warning: 'Hypothetical variants are marked and must not be interpreted as production parameter recommendations.' });
    return;
  }
  if (command === 'monte-carlo') {
    if (!flags.config && !flags.profile) flags.config = cfgPath('monte-carlo');
    const base = loadBase(flags);
    const paths = Number(flags.paths ?? 100);
    if (!Number.isInteger(paths) || paths <= 0) throw new Error('--paths must be a positive integer');
    if (paths > 100000) throw new Error('--paths above 100000 is not supported by this execution profile');
    const mc = runMonteCarlo(base, { paths, seed: Number(flags.seed ?? base.seed), saveWorst: Number(flags['save-worst'] ?? 5) });
    const id = runId(`monte-carlo-${paths}`);
    const dir = path.resolve('results', id);
    fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
    writeJson(path.join(dir, 'configuration.json'), base);
    writeJson(path.join(dir, 'summary.json'), mc.aggregate);
    writeJson(path.join(dir, 'worst-paths.json'), mc.worst.map(r => ({ seed: r.seed, summary: r.summary, config: r.config, events: r.events.slice(-100) })));
    writeJson(path.join(dir, 'manifest.json'), mc.worst[0]?.manifest ?? {});
    writeText(path.join(dir, 'summary.md'), `# Monte Carlo economic stress\n\n\`\`\`json\n${JSON.stringify(mc.aggregate, null, 2)}\n\`\`\`\n`);
    printJson({ status: mc.invalid.length ? 'COMPLETED_WITH_INVALID_PATHS' : 'COMPLETED', dir, aggregate: mc.aggregate });
    return;
  }
  if (command === 'sweep') {
    const parameter = String(flags.parameter ?? positional[1] ?? '');
    const base = loadBase(flags);
    const rows = sweepParameter(base, parameter);
    const results = [];
    const id = runId(`sweep-${parameter}`);
    for (const row of rows) {
      try {
        const r = runSimulation(row.config, { scenarioId: `sweep-${parameter}-${row.label}`, runId: `${id}-${row.label}` });
        results.push(r); writeRunArtifacts(r);
      } catch (e) { console.error(`sweep ${row.label}: INVALID ${(e as Error).message}`); }
    }
    const dir = writeComparisonArtifacts(results, id);
    printJson({ status: 'COMPLETED', dir, parameter, configurations: rows.length, executed: results.length });
    return;
  }
  if (command === 'historical') {
    const input = String(flags.input ?? '');
    if (!input) throw new Error('--input fixtures/historical/prices.csv is required');
    const { rows, quality } = parseHistoricalCsv(input);
    const base = loadBase(flags);
    base.durationDays = Math.max(1 / 24, (rows[rows.length - 1].timestamp - rows[0].timestamp) / 86400);
    const result = runSimulation(base, { scenarioId: 'historical-replay', runId: runId('historical'), historicalRows: rows });
    const dir = writeRunArtifacts(result);
    writeJson(path.join(dir, 'evidence', 'historical-data-quality.json'), { ...quality, worst24h: worstRelativeMovement(rows, 86400), worst7d: worstRelativeMovement(rows, 7 * 86400), worst30d: worstRelativeMovement(rows, 30 * 86400), warning: 'Historical XMR/SOL prices do not establish that historical wsXMR liquidity would have existed.' });
    printJson({ status: result.summary.scenarioStatus, dir, quality });
    return;
  }
  if (command === 'replay') {
    const run = String(flags['run-id'] ?? '');
    const pathNo = Number(flags.path ?? flags.seed ?? NaN);
    if (!run || !Number.isFinite(pathNo)) throw new Error('--run-id and --path are required');
    const worstFile = path.resolve('results', run, 'worst-paths.json');
    if (!fs.existsSync(worstFile)) throw new Error(`no stored worst paths at ${worstFile}`);
    const worst = readJson<any[]>(worstFile);
    const row = worst.find(x => Number(x.seed) === pathNo) ?? worst[0];
    if (!row) throw new Error(`path ${pathNo} not found in ${worstFile}`);
    const cfg = validateConfig(row.config);
    const result = runSimulation(cfg, { scenarioId: `replay-${pathNo}`, runId: runId(`replay-${pathNo}`) });
    const dir = writeRunArtifacts(result);
    printJson({ status: result.summary.scenarioStatus, dir, replayedSeed: cfg.seed, deterministicMatchNote: 'compare summary.json against the stored worst-path entry' });
    return;
  }
  if (command === 'localnet') {
    const result = runLocalnetDifferential(repoRoot(), flags['execute-localnet'] === true || flags.execute === true);
    writeJson(path.resolve('results', runId('localnet-differential'), 'model-validation.json'), result);
    printJson(result);
    if (result.status === 'FAIL') process.exitCode = 1;
    return;
  }
  if (command === 'devnet-snapshot') {
    const rpcUrl = String(flags.rpc ?? process.env.DEVNET_URL ?? '');
    const programId = String(flags['program-id'] ?? process.env.WRAPSYNTH_PROGRAM_ID ?? '');
    if (!rpcUrl) throw new Error('--rpc or DEVNET_URL is required; no silent default RPC is used');
    if (!programId) throw new Error('--program-id or WRAPSYNTH_PROGRAM_ID is required; no silent default program is used');
    const outFile = path.resolve('results', runId('devnet-snapshot'), 'snapshot.json');
    const snap = await devnetSnapshot({ rpcUrl, programId, outFile });
    printJson({ status: snap.completeness, outFile, snapshot: snap });
    return;
  }
  if (command === 'devnet-preflight') {
    const rpcUrl = String(flags.rpc ?? process.env.DEVNET_URL ?? '');
    const programId = String(flags['program-id'] ?? process.env.WRAPSYNTH_PROGRAM_ID ?? '');
    if (!rpcUrl || !programId) throw new Error('--rpc and --program-id are required; no silent defaults are used');
    const result = await devnetPreflight({ rpcUrl, programId, manifestFile: flags.manifest == null ? undefined : String(flags.manifest), execute: flags.execute === true || flags.execute === 'true', spendingBudgetSol: flags['spending-budget-sol'] == null ? undefined : Number(flags['spending-budget-sol']) });
    const outFile = path.resolve('results', runId('devnet-preflight'), 'preflight.json');
    writeJson(outFile, result);
    printJson({ status: result.pass ? 'PASS' : 'NOT RUN', outFile, checks: result.checks, statefulExecution: result.statefulExecution });
    return;
  }
  if (command === 'devnet-observe') {
    const rpcUrl = String(flags.rpc ?? process.env.DEVNET_URL ?? '');
    const programId = String(flags['program-id'] ?? process.env.WRAPSYNTH_PROGRAM_ID ?? '');
    if (!rpcUrl || !programId) throw new Error('--rpc and --program-id are required; no silent defaults are used');
    const dtext = String(flags.duration ?? '1h');
    const m = dtext.match(/^(\d+(?:\.\d+)?)([smhd])$/);
    if (!m) throw new Error('--duration must use a simple duration such as 30m, 12h or 1d');
    const mult = { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's'|'m'|'h'|'d'];
    const durationSeconds = Number(m[1]) * mult;
    if (durationSeconds <= 0 || durationSeconds > 48 * 3600) throw new Error('--duration must be positive and at most 48h for this bounded observer');
    const intervalSeconds = Math.max(30, Number(flags['interval-seconds'] ?? 300));
    const id = runId('devnet-observe');
    const dir = path.resolve('results', id, 'evidence');
    fs.mkdirSync(dir, { recursive: true });
    const end = Date.now() + durationSeconds * 1000;
    let count = 0;
    const rows: unknown[] = [];
    while (Date.now() <= end) {
      const file = path.join(dir, `snapshot-${String(count).padStart(4, '0')}.json`);
      try {
        const snap = await devnetSnapshot({ rpcUrl, programId, outFile: file });
        rows.push({ file, slot: snap.slot, completeness: snap.completeness, collateralReserveRaw: (snap as any).marketPool?.collateralReserveRaw, wsxmrReserveRaw: (snap as any).marketPool?.wsxmrReserveRaw, debtRaw: (snap as any).globalState?.globalTotalDebtRaw });
      } catch (e) {
        rows.push({ error: (e as Error).message, at: new Date().toISOString() });
      }
      count++;
      if (Date.now() + intervalSeconds * 1000 > end) break;
      await new Promise(r => setTimeout(r, intervalSeconds * 1000));
    }
    writeJson(path.resolve('results', id, 'observation-summary.json'), { type: 'devnet-readonly-observation', durationSeconds, intervalSeconds, count, rows });
    printJson({ status: 'COMPLETED', dir: path.resolve('results', id), snapshots: count });
    return;
  }
  if (command === 'report') {
    const root = path.resolve('results');
    const dirs = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(root, d.name)) : [];
    const summaries: any[] = [];
    for (const d of dirs) {
      const f = path.join(d, 'summary.json');
      if (fs.existsSync(f)) summaries.push({ run: path.basename(d), ...(readJson<any>(f) as any) });
    }
    const out = path.resolve('results', 'latest-report.md');
    writeText(out, `# WrapSynth economic stress aggregate report\n\nRuns discovered: ${summaries.length}\n\n\`\`\`json\n${JSON.stringify(summaries, null, 2)}\n\`\`\`\n`);
    printJson({ status: 'COMPLETED', out, runs: summaries.length });
    return;
  }
  throw new Error(`unknown command ${command}`);
}

main().catch(e => { console.error(`error: ${e.message}`); process.exit(1); });
