#!/usr/bin/env bash
# Deploy the frontend to wrapsynth.com (Hostinger) over FTP/SFTP.
#
# Credentials live in frontend/.ftp-creds (gitignored), one per line:
#   HOST=<sftp-host-from-private-ops-note>
#   USER=your-hpanel-username
#   PASS=your-password
#   PORT=22            # 22 for SFTP (plain FTP is refused — see below)
#   REMOTE_DIR=/       # path to the web root on the host
#   PROTO=sftp         # sftp only; ftp is rejected (M7: credentials and the
#                      # deposit-address code must never cross the wire cleartext)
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

if [ "$PROTO" != "sftp" ]; then
    echo "Refusing PROTO=$PROTO — plain FTP sends credentials and the deposit-address" >&2
    echo "code in cleartext. Use PROTO=sftp (port 22) in .ftp-creds." >&2
    exit 1
fi

if ! command -v lftp >/dev/null 2>&1; then
    echo "lftp is required for SFTP deploys (sudo apt install lftp / brew install lftp)." >&2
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
}
rows = []
for path in sorted(p for p in root.rglob('*') if p.is_file()):
    rel = path.relative_to(root).as_posix()
    if rel in excluded or rel.startswith(('node_modules/', '.git/')) or rel.endswith('.log'):
        continue
    rows.append((hashlib.sha256(path.read_bytes()).hexdigest(), rel))
out.write_text(''.join(f'{digest}  {rel}\n' for digest, rel in rows), encoding='utf8')
print(f'wrote SHA256SUMS ({len(rows)} files)')
PY

# SFTP: lftp speaks it natively; sftp:// URLs keep the password auth path.
LFTP_URL="sftp://${USER}:${PASS}@${HOST}:${PORT}"

# Exclude: secrets, local deploy config, dev artifacts, legacy manifests.
EXCLUDES=(--exclude='.ftp-creds' --exclude='deploy.sh' --exclude='node_modules'
          --exclude='.git' --exclude='*.log' --exclude='deployment.json'
          --exclude='deployment.gnosis.json' --exclude='deployment.hyperevm-legacy.json')

lftp -e "set net:timeout 15; set ftp:ssl-force false; mirror --reverse --delete --verbose ${EXCLUDES[*]} $LOCAL_DIR $REMOTE_DIR; bye" "$LFTP_URL"

echo "Deploy complete."