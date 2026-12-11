#!/usr/bin/env bash
# Rebuild and compare the generated program artifacts that downstream clients
# freeze against. Run from the repository root or solana/anchor-program.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [[ -x "$HOME/agave-4.4.2/solana-release/bin/cargo-build-sbf" ]]; then
  export PATH="$HOME/agave-4.4.2/solana-release/bin:$PATH"
fi
anchor build >/dev/null
cmp -s target/idl/wrapsynth_vault_manager.json idl/wrapsynth_vault_manager.json || {
  echo "committed IDL is stale — copy target/idl/wrapsynth_vault_manager.json to idl/" >&2
  exit 1
}
cmp -s target/types/wrapsynth_vault_manager.ts types/wrapsynth_vault_manager.ts || {
  echo "committed TypeScript types are stale — copy target/types/wrapsynth_vault_manager.ts to types/" >&2
  exit 1
}
cmp -s target/idl/wrapsynth_vault_manager.json ../frontend/idl.json || {
  echo "browser IDL copy is stale — copy target/idl/wrapsynth_vault_manager.json to ../frontend/idl.json and rebuild the sdk bundle" >&2
  exit 1
}
sha256sum target/deploy/wrapsynth_vault_manager.so
