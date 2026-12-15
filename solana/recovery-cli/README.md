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
```

Environment: `DEVNET_CONFIG` overrides the cluster config path, `GPA_URL`
overrides the scan RPC (defaults to public devnet). The tool scans all program
accounts and filters client-side — appropriate while request counts are small;
an indexer-backed mode can be added if the deployment outgrows it.

## What it does not do (yet)

- `redeemPar`, `cancelMint`, `forceSettleBurn`, `claimSlashedCollateral`,
  `unwindCoLp` are not yet executable from this CLI — `inspect` tells you when
  they apply; the instruction construction lives in `frontend/js/solana/solanaApp.js`
  and can be ported here as each path gets a tested fixture. The `withdraw`
  transaction path itself has so far only been exercised up to the no-op
  branches on devnet (no live pending-returns balance to claim).
- Monero-side recovery (swept deposit addresses, LP settlement state) is
  operator-side data; see `solana/lp-server/src/secretRecovery.js`.
