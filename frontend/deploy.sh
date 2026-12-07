#!/usr/bin/env bash
# Deploy the frontend to wrapsynth.com (Hostinger) over FTP/SFTP.
#
# Credentials live in frontend/.ftp-creds (gitignored), one per line:
#   HOST=ftp.wrapsynth.com
#   USER=your-hpanel-username
#   PASS=your-password
#   PORT=21            # 21 for plain FTP, 22 for SFTP
#   REMOTE_DIR=/       # path to the web root on the host
#   PROTO=ftp          # ftp | sftp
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
PROTO="${PROTO:-ftp}"
PORT="${PORT:-21}"
REMOTE_DIR="${REMOTE_DIR:-/}"

if ! command -v lftp >/dev/null 2>&1; then
    if [ "$PROTO" != "ftp" ]; then
        echo "lftp is required for PROTO=$PROTO (sudo apt install lftp / brew install lftp)." >&2
        exit 1
    fi
    echo "lftp not found; using python3 ftplib fallback (non-destructive overlay upload)."
    python3 - <<'PYFTP'
import ftplib
import posixpath
from pathlib import Path

root = Path('.')
creds = {}
for line in Path('.ftp-creds').read_text().splitlines():
    if '=' in line:
        key, value = line.split('=', 1)
        creds[key] = value

host = creds.get('HOST')
user = creds.get('USER')
password = creds.get('PASS')
port = int(creds.get('PORT', '21'))
remote = (creds.get('REMOTE_DIR') or '/').rstrip('/')
if not host or not user or not password:
    raise SystemExit('Incomplete .ftp-creds — need HOST, USER, PASS.')

exclude_names = {
    '.ftp-creds', 'deploy.sh', 'node_modules', '.git', 'deployment.json',
    'deployment.gnosis.json', 'deployment.hyperevm-legacy.json',
}
files = []
for path in root.rglob('*'):
    if not path.is_file():
        continue
    rel = path.as_posix()
    if rel.startswith('./'):
        rel = rel[2:]
    parts = set(rel.split('/'))
    if parts & exclude_names or rel.endswith('.log'):
        continue
    files.append((path, rel))

ftp = ftplib.FTP()
ftp.connect(host, port, timeout=20)
ftp.login(user, password)
ftp.set_pasv(True)

def ensure_dir(path):
    if path in ('', '/', '.'):
        return
    current = ''
    for part in [piece for piece in path.split('/') if piece]:
        current += '/' + part
        try:
            ftp.mkd(current)
        except ftplib.error_perm as exc:
            if not str(exc).startswith(('550', '521')):
                raise

for index, (path, rel) in enumerate(files, 1):
    target = (remote + '/' + rel).replace('//', '/')
    ensure_dir(posixpath.dirname(target))
    with open(path, 'rb') as handle:
        ftp.storbinary('STOR ' + target, handle)
    if index % 20 == 0:
        print(f'uploaded {index}/{len(files)}')

ftp.quit()
print(f'Deploy complete: uploaded {len(files)} files (existing remote-only files were left unchanged).')
PYFTP
    exit 0
fi

echo "Deploying frontend/ → ${PROTO}://${HOST}:${PORT}${REMOTE_DIR}"

if [ "$PROTO" = "sftp" ]; then
    # SFTP: lftp speaks it natively; sftp:// URLs keep the password auth path.
    LFTP_URL="sftp://${USER}:${PASS}@${HOST}:${PORT}"
else
    LFTP_URL="ftp://${USER}:${PASS}@${HOST}:${PORT}"
fi

# Exclude: secrets, local deploy config, dev artifacts, legacy manifests.
EXCLUDES=(--exclude='.ftp-creds' --exclude='deploy.sh' --exclude='node_modules'
          --exclude='.git' --exclude='*.log' --exclude='deployment.json'
          --exclude='deployment.gnosis.json' --exclude='deployment.hyperevm-legacy.json')

lftp -e "set net:timeout 15; set ftp:ssl-force false; mirror --reverse --delete --verbose ${EXCLUDES[*]} $LOCAL_DIR $REMOTE_DIR; bye" "$LFTP_URL"

echo "Deploy complete."