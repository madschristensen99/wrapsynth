import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validationMatrix } from '../validation/differential.js';

export interface LocalnetRunResult {
  status: 'PASS' | 'FAIL' | 'NOT RUN';
  reason?: string;
  matrix: unknown;
  evidence: Array<Record<string, unknown>>;
}

/**
 * Localnet differential-validation harness entrypoint. It deliberately uses the
 * repository's test-lifecycle build instructions instead of weakening production
 * timing constants. The first implementation verifies the required environment
 * and records NOT RUN when unavailable rather than fabricating program evidence.
 */
export function runLocalnetDifferential(repoRoot: string, execute = false): LocalnetRunResult {
  const anchorDir = path.join(repoRoot, 'solana', 'anchor-program');
  const testSuite = path.join(anchorDir, 'tests', 'vault_manager.ts');
  const deployBinary = path.join(anchorDir, 'target', 'deploy', 'wrapsynth_vault_manager.so');
  const matrix = validationMatrix();
  const evidence: Array<Record<string, unknown>> = [];
  if (!fs.existsSync(testSuite) || !fs.existsSync(anchorDir)) {
    return { status: 'NOT RUN', reason: 'repository lifecycle test suite or anchor program directory unavailable', matrix, evidence };
  }
  if (!execute) {
    return { status: 'NOT RUN', reason: 'localnet execution requires --execute-localnet; no validator was started and no production wallet was loaded', matrix, evidence };
  }
  if (!fs.existsSync(deployBinary)) {
    return { status: 'NOT RUN', reason: 'target/deploy/wrapsynth_vault_manager.so missing; build test-lifecycle binary first using AGENTS.md commands', matrix, evidence };
  }

  // Environment validation is implemented now. Full instruction-level differential
  // execution is intentionally gated: it requires a test-lifecycle binary, generated
  // keys and a persistent validator process. The command fails closed rather than
  // claiming parity from the pre-existing lifecycle suite, which is lifecycle evidence
  // but not yet a model-vs-program differential matrix.
  const check = spawnSync('bash', ['-lc', 'command -v cargo-build-sbf || true; command -v solana-test-validator || true; command -v npx || true'], { encoding: 'utf8' });
  evidence.push({ stage: 'environment', stdout: check.stdout.trim(), stderr: check.stderr.trim(), code: check.status });

  // Optional lifecycle-suite execution is orchestrated only when explicitly
  // requested. It is evidence about the real program, but remains distinct from
  // instruction-level model-vs-program parity. The production binary is copied
  // aside and restored byte-for-byte even if the suite fails.
  if (process.env.WRAPSYNTH_STRESS_RUN_LIFECYCLE === '1') {
    const script = [
      'set -u',
      'cd "$ANCHOR_DIR"',
      'backup=$(mktemp /tmp/wsxmr-production-so.XXXXXX)',
      'cp target/deploy/wrapsynth_vault_manager.so "$backup"',
      'restore(){ cp "$backup" target/deploy/wrapsynth_vault_manager.so 2>/dev/null || true; rm -f "$backup"; }',
      'trap restore EXIT',
      'export PATH="$HOME/agave-4.4.2/solana-release/bin:$PATH"',
      'touch programs/wrapsynth-vault-manager/src/lib.rs',
      'cargo-build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml --features test-lifecycle --arch v3 || exit 20',
      'bash scripts/start-validator.sh > /tmp/wsxmr-stress-validator-start.log 2>&1 || exit 21',
      'npx tsc -p tsconfig.test.json || exit 22',
      'ANCHOR_PROVIDER_URL=http://localhost:8899 ANCHOR_WALLET="$HOME/.config/solana/id.json" npx mocha -t 1000000 dist-test/tests/vault_manager.js > /tmp/wsxmr-stress-mocha.log 2>&1; code=$?',
      'pkill -x solana-test-val 2>/dev/null || true',
      'cat /tmp/wsxmr-stress-validator-start.log',
      'cat /tmp/wsxmr-stress-mocha.log',
      'exit $code',
    ].join('\n');
    const run = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, ANCHOR_DIR: anchorDir }, timeout: 20 * 60 * 1000, maxBuffer: 32 * 1024 * 1024 });
    evidence.push({ stage: 'lifecycle-suite-execution', code: run.status, signal: run.signal, stdoutTail: run.stdout.slice(-12000), stderrTail: run.stderr.slice(-4000), interpretation: 'real-program lifecycle evidence only; not instruction-level simulator differential parity' });
    return {
      status: run.status === 0 ? 'PASS' : 'FAIL',
      reason: 'lifecycle suite executed; differential matrix remains partial because simulator-predicted exact operation outputs are not yet wired into the harness',
      matrix,
      evidence,
    };
  }

  return {
    status: 'NOT RUN',
    reason: 'instruction-level differential execution is implemented as a gated harness surface but not yet wired to generated test identities; lifecycle execution additionally requires WRAPSYNTH_STRESS_RUN_LIFECYCLE=1',
    matrix,
    evidence,
  };
}
