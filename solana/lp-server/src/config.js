// config.js — LP server runtime configuration (env-driven).
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LP_DIR = path.join(__dirname, '..');

export const cfg = {
  // REQUIRED: path to the LP's Solana keypair JSON. The LP's vault PDA is
  // derived from this pubkey: [b"vault", lp_pubkey].
  lpKeypairPath: process.env.LP_KEYPAIR || null,


  // devnet-config.json — defaults to the anchor-program deployment config
  devnetConfigPath: process.env.DEVNET_CONFIG || undefined,
  rpcUrl: process.env.DEVNET_URL || undefined,

  // How often to scan request accounts for our vault
  pollMs: Number(process.env.POLL_MS || 15000),

  // Deadline alerting. ALERT_WEBHOOK_URL is optional; critical alerts are always
  // written to the service log. Defaults match the audit-required T-10 minutes.
  deadlineAlertSeconds: Number(process.env.DEADLINE_ALERT_SECONDS || 600),
  alertRepeatMs: Number(process.env.ALERT_REPEAT_MS || 5 * 60 * 1000),
  alertWebhookUrl: process.env.ALERT_WEBHOOK_URL || null,
  // A Ready mint means the user may still be in the reveal signing flow.
  // Cancelling exactly at timeout can make a late reveal fail in public
  // calldata and expose the user half of the XMR spend key. Keep the LP-side
  // cancel behind an additional grace period; pending/keyProvided retain the
  // immediate timeout behavior.
  readyCancelGraceSeconds: Number(process.env.READY_CANCEL_GRACE_SECONDS || 900),

  // Mint pipeline tuning. By default the LP only engages requests from its
  // on-chain curated minter whitelist (or LP_MINTER_ALLOWLIST when provided);
  // LP_KEY_UNWHITELISTED_MINTS=1 restores the old permissive devnet behavior.
  keyUnwhitelistedMints: process.env.LP_KEY_UNWHITELISTED_MINTS === '1',
  minterAllowlist: (process.env.LP_MINTER_ALLOWLIST || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  depositPollIntervalMs: Number(process.env.DEPOSIT_POLL_INTERVAL_MS || 30000),
  depositMaxWaitMs: Number(process.env.DEPOSIT_MAX_WAIT_MS || 2 * 60 * 60 * 1000),
  // Deposits are accepted only at full payment or overpayment; this legacy
  // tolerance is retained only as a logging proximity threshold, never acceptance.
  depositToleranceBps: Number(process.env.DEPOSIT_TOLERANCE_BPS || 0),
  depositMinConfirmations: Number(process.env.DEPOSIT_MIN_CONFIRMATIONS || 20),
  depositRestoreBlocks: Number(process.env.DEPOSIT_RESTORE_BLOCKS || 16),
  daemonScanIntervalMs: Number(process.env.DAEMON_SCAN_INTERVAL_MS || 60000),

  // LP-side mint engagement coverage guard. Even when the program would accept
  // the key bond, the LP refuses business that would leave its vault too close
  // to liquidation after the mint succeeds. The co-LP leg is stressed by an
  // additional XMR/collateral price fall before measuring coverage.
  lpMinCoverageBps: Number(process.env.LP_MIN_COVERAGE_BPS || 11500),
  lpCoLpStressBps: Number(process.env.LP_COLP_STRESS_BPS || 3000),

  // Burn payout budgeting. Every burn the vault has locked must be proposed;
  // per-user throttling is intentionally absent because expired requests settle
  // at par. The operational XMR float should cover MAX_BURN_REQUESTS_PER_VAULT
  // times the vault minimum burn plus this conservative per-payout fee buffer.
  burnPayoutFeeBufferAtomic: BigInt(process.env.LP_BURN_PAYOUT_FEE_BUFFER_ATOMIC || 100_000_000),
  burnRequestIgnore: new Set((process.env.LP_BURN_REQUEST_IGNORE || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)),

  // Terminal sweep recovery retries. Sweep attempts are expensive because they
  // create/refresh a temporary Monero wallet, so failures back off instead of
  // running on every scan tick.
  sweepRetryBaseMs: Number(process.env.SWEEP_RETRY_BASE_MS || 30000),
  sweepRetryMaxMs: Number(process.env.SWEEP_RETRY_MAX_MS || 10 * 60 * 1000),

  // LP's main Monero wallet address — destination for swept mint deposits.
  lpMoneroAddress: process.env.LP_MONERO_ADDRESS || null,

  // Secret persistence (survives restarts — REQUIRED for sweep safety)
  secretsFile:
    process.env.LP_SECRETS_FILE || path.join(LP_DIR, 'lp-secrets.json'),
  burnSecretsFile:
    process.env.LP_BURN_SECRETS_FILE || path.join(LP_DIR, 'lp-burn-secrets.json'),

  // in-memory state file for processed requests (optional, restart hints)
  stateFile:
    process.env.LP_STATE_FILE || path.join(LP_DIR, 'lp-state.json'),
};

if (!cfg.lpKeypairPath) {
  console.error('Error: LP_KEYPAIR env var is required (path to keypair JSON)');
  process.exit(1);
}
