#!/usr/bin/env bash
# deploy-devnet.sh — full devnet bring-up.
#
#   bash scripts/deploy-devnet.sh
#
# Steps: build -> deploy the program -> devnet-setup (escrow floors, init).
# No oracle programs or price feeds — thresholds are LP-declared on-chain.
set -euo pipefail
cd "$(dirname "$0")/.."

WALLET="${ADMIN_KEY:-$HOME/.config/solana/id.json}"
# Devnet now rejects legacy sBPFv0-v2 deployments. Use Agave/Solana CLI 4.x
# (cargo-build-sbf defaults to sBPFv3) and put that bin directory first on PATH.
# Override SOLANA_BIN when the 4.x install is not the default `solana` binary.
SOLANA_BIN="${SOLANA_BIN:-solana}"
if ! command -v "$SOLANA_BIN" >/dev/null 2>&1; then
  echo "ERROR: Solana CLI not found: $SOLANA_BIN" >&2
  exit 1
fi
SOLANA_PATH=$(command -v "$SOLANA_BIN")
export PATH="$(dirname "$SOLANA_PATH"):$PATH"
SOLANA_MAJOR=$(solana --version | awk '{print $2}' | cut -d. -f1)
BUILD_SBF_MAJOR=$(cargo-build-sbf --version 2>/dev/null | awk '{print $2}' | cut -d. -f1 || echo 0)
if [ "${SOLANA_MAJOR:-0}" -lt 4 ] || [ "${BUILD_SBF_MAJOR:-0}" -lt 4 ]; then
  echo "ERROR: devnet deployment requires Agave/Solana CLI 4.x with sBPFv3 cargo-build-sbf." >&2
  echo "Current: $(solana --version 2>&1 | head -1); $(cargo-build-sbf --version 2>&1 | head -1)" >&2
  echo "Install Agave 4.4.x+ or rerun with SOLANA_BIN=/path/to/agave/bin/solana." >&2
  exit 1
fi
ADDR=$(solana address -k "$WALLET")
BAL=$(solana balance -u devnet -k "$WALLET" | awk '{print $1}')
echo "deployer: $ADDR  balance: $BAL SOL"

if (( $(echo "$BAL < 7.5" | bc -l) )); then
  echo "WARN: balance under 7.5 SOL — deploy may fail partway (program rent)."
fi

echo "== anchor build =="
anchor build

echo "== deploy wrapsynth_vault_manager =="
anchor deploy --provider.cluster devnet --provider.wallet "$WALLET" \
  --program-name wrapsynth_vault_manager

echo "== devnet setup =="
node scripts/devnet-setup.js

echo ""
echo "Done. Next: share devnet/devnet-config.json with the LP server + frontend."
