#!/usr/bin/env bash
# Deploy the frontend to wrapsynth.com (Hostinger) over FTP/SFTP.
#
# Credentials live in frontend/.ftp-creds (gitignored), one per line:
#   HOST=<sftp-host-from-private-ops-note>
#   USER=your-hpanel-username
#   PASS=your-password
#   PORT=22            # 22 for SFTP, 21 for Hostinger explicit-TLS FTP
#   REMOTE_DIR=/       # path to the web root on the host
#   PROTO=sftp         # sftp, or ftpes for explicit TLS FTP. Plain ftp is
#                      # rejected: credentials/deposit code must not cross cleartext.
#
# Usage:  ./deploy.sh          # sync local frontend/ to the live site
set -euo pipefail

cd "$(dirname "$0")"
CREDS=.ftp-creds
LOCAL_DIR=.

if [ ! -f "$CREDS" ]; then
    echo "Missing $CREDS — create it from the header of deploy.sh (HOST/USER/PASS/...)." >&2
    exit 1
fi
# Parse credentials literally. Sourcing this file would expand `$` characters
# inside generated passwords and could execute shell syntax pasted by mistake.
while IFS='=' read -r key value; do
    case "$key" in
        HOST) HOST="$value" ;;
        USER) USER="$value" ;;
        PASS) PASS="$value" ;;
        PORT) PORT="$value" ;;
        REMOTE_DIR) REMOTE_DIR="$value" ;;
        PROTO) PROTO="$value" ;;
    esac
done < "$CREDS"

if [ -z "${HOST:-}" ] || [ -z "${USER:-}" ] || [ -z "${PASS:-}" ]; then
    echo "Incomplete $CREDS — need HOST, USER, PASS." >&2
    exit 1
fi
PROTO="${PROTO:-sftp}"
PORT="${PORT:-22}"
REMOTE_DIR="${REMOTE_DIR:-/}"

case "$PROTO" in
    sftp|ftpes|ftps) ;;
    *)
        echo "Refusing PROTO=$PROTO — plain FTP sends credentials and the deposit-address" >&2
        echo "code in cleartext. Use PROTO=sftp, or PROTO=ftpes/ftps with TLS enabled." >&2
        exit 1
        ;;
esac

if ! command -v lftp >/dev/null 2>&1; then
    echo "lftp is required for encrypted deploys (sudo apt install lftp / brew install lftp)." >&2
    exit 1
fi

echo "Deploying frontend/ → ${PROTO}://${HOST}:${PORT}${REMOTE_DIR}"

# Publish integrity data with every deploy. The static frontend is not a single
# bundler artifact, so SHA256SUMS covers every deployable file except secrets,
# local deployment tooling, logs, and legacy/dev manifests explicitly excluded
# from the mirror below. Users can compare one file or verify a downloaded tree.
python3 - <<'PY'
import hashlib
from pathlib import Path

root = Path('.')
out = root / 'SHA256SUMS'
excluded = {
    '.ftp-creds', 'deploy.sh', 'SHA256SUMS', 'deployment.json',
    'deployment.gnosis.json', 'deployment.hyperevm-legacy.json',
    'package.json', 'package-lock.json', 'serve.mjs', 'serve.py',
    'test-manifest-lint.mjs', 'test-serve-security.mjs', 'test-secret-store.mjs',
}
rows = []
for path in sorted(p for p in root.rglob('*') if p.is_file()):
    rel = path.relative_to(root).as_posix()
    if rel in excluded or rel.startswith(('node_modules/', '.git/', 'test-results/', 'vendor-src/')) or rel.endswith('.log'):
        continue
    rows.append((hashlib.sha256(path.read_bytes()).hexdigest(), rel))
out.write_text(''.join(f'{digest}  {rel}\n' for digest, rel in rows), encoding='utf8')
print(f'wrote SHA256SUMS ({len(rows)} files)')
PY

# Never put the password in a URL or command-line argument: it would be visible
# in process listings and punctuation such as #/@ also breaks URL parsing.
# lftp reads LFTP_PASSWORD only for `open --env-password`.
export LFTP_PASSWORD="$PASS"

TLS_SETTINGS=""
SCHEME="sftp"
if [ "$PROTO" = "ftpes" ] || [ "$PROTO" = "ftps" ]; then
  # Hostinger uses explicit TLS on the normal FTP port. The certificate is a
  # valid Let's Encrypt certificate for the provider infrastructure wildcard,
  # not this per-site ftp alias, so chain verification stays enabled while the
  # hostname check is disabled. ssl-force makes plaintext auth impossible.
  TLS_SETTINGS="set ftp:ssl-force true; set ftp:ssl-protect-data true; set ssl:verify-certificate yes; set ssl:check-hostname no;"
  SCHEME="ftp"
fi

# Exclude: secrets, local deploy config, dev artifacts, legacy manifests.
EXCLUDES=(--exclude='.ftp-creds' --exclude='deploy.sh' --exclude='node_modules'
          --exclude='.git' --exclude='\.log$' --exclude='deployment.json'
          --exclude='deployment.gnosis.json' --exclude='deployment.hyperevm-legacy.json'
          --exclude='package\.json$' --exclude='package-lock\.json$'
          --exclude='serve\.mjs$' --exclude='serve\.py$'
          --exclude='test-.*\.mjs$' --exclude='test-results/' --exclude='vendor-src/')

lftp -e "set net:timeout 15; $TLS_SETTINGS open --env-password --user $USER -p $PORT $SCHEME://$HOST; mirror --reverse --delete --verbose ${EXCLUDES[*]} $LOCAL_DIR $REMOTE_DIR; bye"

echo "Deploy complete."
