#!/usr/bin/env bash
# start-validator.sh — start solana-test-validator with the vault-manager
# program pre-deployed. Build first:
#   cargo build-sbf                          # production timing
#   cargo-build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml --features test-lifecycle --arch v3
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$SCRIPT_DIR/.."
PROGRAM_SO="$ROOT/target/deploy/wrapsynth_vault_manager.so"
PROGRAM_KEYPAIR="$ROOT/target/deploy/wrapsynth_vault_manager-keypair.json"

pkill -x solana-test-val || true
sleep 2

VALIDATOR_BIN="${SOLANA_TEST_VALIDATOR_BIN:-}"
if [[ -z "$VALIDATOR_BIN" ]]; then
  if [[ -x "$HOME/agave-4.4.2/solana-release/bin/solana-test-validator" ]]; then
    VALIDATOR_BIN="$HOME/agave-4.4.2/solana-release/bin/solana-test-validator"
  else
    VALIDATOR_BIN="solana-test-validator"
  fi
fi

setsid "$VALIDATOR_BIN" \
  --reset \
  --quiet \
  --gossip-port 18000 \
  --dynamic-port-range 18001-18100 \
  --bpf-program "$(solana-keygen pubkey "$PROGRAM_KEYPAIR")" "$PROGRAM_SO" \
  </dev/null >/tmp/wrapsynth-validator.log 2>&1 &

echo "Waiting for validator..."
for i in $(seq 1 20); do
  if solana cluster-version --url http://localhost:8899 2>/dev/null; then
    echo "Validator ready."
    break
  fi
  sleep 1
done

solana airdrop 100 --url http://localhost:8899 2>/dev/null || true
echo "Done."
