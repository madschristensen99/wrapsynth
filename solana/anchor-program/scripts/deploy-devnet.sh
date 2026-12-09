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
# sBPF version notes (verified empirically 2026-12-08):
# - solana-cli 2.2.7 CLIENT-SIDE rejects sBPFv3 ELF deployment instantly
#   ("sbpf_version required by the executable which are not enabled"), even
#   though devnet itself executes v3 programs fine.
# - devnet accepts and executes sBPFv2; build with
#   `cargo build-sbf --arch v2` when using the 2.x CLI.
# - `anchor build` alone produces sBPFv0 — acceptable but oldest encoding.
SOLANA_BIN="${SOLANA_BIN:-solana}"
if ! command -v "$SOLANA_BIN" >/dev/null 2>&1; then
  echo "ERROR: Solana CLI not found: $SOLANA_BIN" >&2
  exit 1
fi
SOLANA_PATH=$(command -v "$SOLANA_BIN")
export PATH="$(dirname "$SOLANA_PATH"):$PATH"
SOLANA_MAJOR=$(solana --version | awk '{print $2}' | cut -d. -f1)
if [ "${SOLANA_MAJOR:-0}" -ge 4 ]; then
  SBPF_ARCH=v3
else
  # 2.x CLI client-side rejects v3 ELFs; v2 is the newest deployable arch.
  SBPF_ARCH=v2
fi
echo "using sBPF arch: $SBPF_ARCH"
ADDR=$(solana address -k "$WALLET")
BAL=$(solana balance -u devnet -k "$WALLET" | awk '{print $1}')
echo "deployer: $ADDR  balance: $BAL SOL"

if (( $(echo "$BAL < 7.5" | bc -l) )); then
  echo "WARN: balance under 7.5 SOL — deploy may fail partway (program rent)."
fi

echo "== cargo build-sbf (--arch $SBPF_ARCH) =="
anchor build
cargo build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml --arch "$SBPF_ARCH"

echo "== deploy wrapsynth_vault_manager =="
anchor deploy --provider.cluster devnet --provider.wallet "$WALLET" \
  --program-name wrapsynth_vault_manager

echo "== devnet setup =="
node scripts/devnet-setup.js

echo ""
echo "Done. Next: share devnet/devnet-config.json with the LP server + frontend."
