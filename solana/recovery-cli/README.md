# WrapSynth user recovery client

Standalone, backend-independent tool for understanding and exercising your
on-chain recovery rights. Talks directly to Solana JSON-RPC — no wrapsynth.com,
no hosted frontend, no LP server, no telemetry. Private keys never leave the
machine.

## Usage

```bash
cd solana/recovery-cli

# Scan everything the protocol knows about a wallet (read-only, no key needed):
node recover.js inspect <ownerBase58>

# Same, using a keypair file as the owner identity:
node recover.js inspect ~/.config/solana/id.json

# Export self-contained recovery data (request ids, PDAs, deadlines,
# on-chain revealed secrets) — back this up BEFORE closing any terminal
# request account, since closing removes the on-chain recovery evidence:
node recover.js export <ownerBase58> --out my-recovery.json

# Claim pending SOL/collateral returns to your wallet (signs transactions):
node recover.js withdraw <keypair.json>

# Execute every mint/burn exit currently due for your wallet (signs one
# transaction per exit). Burn secrets are read only from files — never
# command-line arguments. The file may be raw 64-char hex or recovery JSON.
node recover.js settle <keypair.json> [--take-collateral] [--burn-secret-file secrets.json]
```

Environment: `DEVNET_CONFIG` overrides the cluster config path, `GPA_URL`
overrides the scan RPC (defaults to public devnet). The tool scans all program
accounts and filters client-side — appropriate while request counts are small;
an indexer-backed mode can be added if the deployment outgrows it.

## Scope and limits

- `settle` executes due `cancelMint`, `finalizeMint`, `reclaimParkedDeposit`,
  `sweepUnclaimedExpiredMint`, `abortBurn`/`forceSettleBurn`,
  `resolveDeclinedProposal`/`settleDeclinedAtMarket`, and
  `claimSlashedCollateral` transitions. Without `--take-collateral` it chooses
  the wsXMR-preserving burn exits; with it, expired unproposed burns settle at
  par and expired unconfirmed proposals settle at the AMM price.
- `settle` prints each planned transition and the transaction result. It does
  not yet execute `redeemPar` or `unwindCoLp`; `inspect` still points users at
  those recovery rights when they apply.
- Encrypted browser exports must be decrypted before use as a burn-secret
  file. The CLI never prompts for or accepts secrets as command-line arguments.
- Monero-side recovery (swept deposit addresses, LP settlement state) is
  operator-side data; see `solana/lp-server/src/secretRecovery.js`.
