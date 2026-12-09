#!/usr/bin/env bash
# Deploy the frontend to wrapsynth.com (Hostinger) over FTP/SFTP.
#
# Credentials live in frontend/.ftp-creds (gitignored), one per line:
#   HOST=ftp.wrapsynth.com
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

# SFTP: lftp speaks it natively; sftp:// URLs keep the password auth path.
LFTP_URL="sftp://${USER}:${PASS}@${HOST}:${PORT}"

# Exclude: secrets, local deploy config, dev artifacts, legacy manifests.
EXCLUDES=(--exclude='.ftp-creds' --exclude='deploy.sh' --exclude='node_modules'
          --exclude='.git' --exclude='*.log' --exclude='deployment.json'
          --exclude='deployment.gnosis.json' --exclude='deployment.hyperevm-legacy.json')

lftp -e "set net:timeout 15; set ftp:ssl-force false; mirror --reverse --delete --verbose ${EXCLUDES[*]} $LOCAL_DIR $REMOTE_DIR; bye" "$LFTP_URL"

echo "Deploy complete."