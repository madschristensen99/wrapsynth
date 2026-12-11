#!/usr/bin/env bash
# Rebuild and compare the generated program artifacts that downstream clients
# freeze against. Run from the repository root or solana/anchor-program.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
anchor build >/dev/null
cmp -s target/idl/wrapsynth_vault_manager.json idl/wrapsynth_vault_manager.json || {
  echo "committed IDL is stale — copy target/idl/wrapsynth_vault_manager.json to idl/" >&2
  exit 1
}
cmp -s target/types/wrapsynth_vault_manager.ts types/wrapsynth_vault_manager.ts || {
  echo "committed TypeScript types are stale — copy target/types/wrapsynth_vault_manager.ts to types/" >&2
  exit 1
}
sha256sum target/deploy/wrapsynth_vault_manager.so
