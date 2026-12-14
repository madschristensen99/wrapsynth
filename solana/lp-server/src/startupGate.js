// startupGate.js — pure mainnet LP startup policy checks (unit-testable).

export function mainnetStartupProblems({ cluster, env, cfg }) {
  if (cluster !== 'mainnet-beta' && cluster !== 'mainnet') return [];
  const fatal = [];
  if (env.SKIP_DEPOSIT_VERIFICATION) {
    fatal.push('SKIP_DEPOSIT_VERIFICATION is set — XMR deposits would go unverified');
  }
  if (env.SKIP_BURN_XMR_SEND) {
    fatal.push('SKIP_BURN_XMR_SEND is set — burn secrets could be revealed without a real payout');
  }
  if (env.MONERO_NETWORK && env.MONERO_NETWORK !== 'mainnet') {
    fatal.push(`MONERO_NETWORK=${env.MONERO_NETWORK} — must be mainnet`);
  }
  if (!env.MONERO_WALLET_RPC_URL) {
    fatal.push('MONERO_WALLET_RPC_URL missing — cannot scan mint deposits');
  }
  if (!cfg.lpMoneroAddress) {
    fatal.push('LP_MONERO_ADDRESS missing — swept mint deposits have no destination');
  }
  if (!env.LP_STORE_KEY && !env.LP_STORE_KEY_FILE) {
    fatal.push('LP_STORE_KEY/LP_STORE_KEY_FILE missing — hot mint/burn secret ledgers would be plaintext');
  }
  if (!env.LP_SECRET_SEED && !env.LP_SECRET_SEED_FILE) {
    fatal.push('LP_SECRET_SEED/LP_SECRET_SEED_FILE missing — deterministic mint/burn secret recovery is required');
  }
  if (!Number.isFinite(cfg.depositMinConfirmations) || cfg.depositMinConfirmations < 20) {
    fatal.push(`DEPOSIT_MIN_CONFIRMATIONS=${cfg.depositMinConfirmations} — must be at least 20 on mainnet`);
  }
  return fatal;
}
