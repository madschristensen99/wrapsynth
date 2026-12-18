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
  // Fourfold M5: deposit verification cryptographically checks output
  // ownership/amount but not canonical chain inclusion — a malicious or
  // compromised remote daemon can forge mint deposit evidence. Mainnet must
  // scan through a local validating monerod unless the operator explicitly
  // accepts the remote-endpoint trust assumption. Loopback/loopback-hostname
  // endpoints pass; anything else requires MONERO_ACCEPT_REMOTE_DAEMON=1.
  const daemonEndpoints = [
    env.MONERO_DAEMON_ADDRESS,
    ...(env.MONERO_DAEMON_URLS || '').split(/[\s,]+/),
    env.MONERO_DAEMON_URL,
  ].filter(Boolean);
  const isLoopback = (v) => /^(127\.|localhost|\[?::1\]?)(:|\/|$)/.test(String(v).replace(/^https?:\/\//, ''));
  const remote = daemonEndpoints.filter((v) => !isLoopback(v));
  if (remote.length && env.MONERO_ACCEPT_REMOTE_DAEMON !== '1') {
    fatal.push(
      `remote Monero daemon endpoint(s) configured (${remote[0]}) — mint deposit evidence is only as honest as the daemon; ` +
      `run a local validating monerod or set MONERO_ACCEPT_REMOTE_DAEMON=1 to explicitly accept the trust assumption`
    );
  }
  // Mint-serving policy must be an explicit operator decision on mainnet.
  // The whitelist-only default fails safe (serves nobody) but a silent
  // no-service launch is an operational incident; conversely public serving
  // must never happen by accident. Require one of the two to be explicit:
  //   LP_KEY_UNWHITELISTED_MINTS=1  — public minting (the launch model), or
  //   LP_MINTER_ALLOWLIST / vault whitelist — curated serving.
  // LP_KEY_UNWHITELISTED_MINTS=0 is accepted as an explicit curated decision.
  if (env.LP_KEY_UNWHITELISTED_MINTS == null) {
    fatal.push('LP_KEY_UNWHITELISTED_MINTS unset — explicitly choose public minting (1) or curated serving (0) on mainnet');
  }
  return fatal;
}
