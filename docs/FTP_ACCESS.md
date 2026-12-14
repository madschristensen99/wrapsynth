# wrapsynth.com SFTP access

> M7 (Dec 2026 audit): plain FTP is refused by `frontend/deploy.sh` — it sent
> credentials and the deposit-address code over the wire in cleartext. Deploys
> use SFTP (port 22) only. Hosting-provider, account, IP, and exact path details
> are intentionally omitted from the public repository; use the private ops
> note. Historical values remain in git history and must be treated as exposed.

This project deploys the public frontend with `frontend/deploy.sh`.

## Configure local credentials

Copy the current non-password SFTP values from the private ops note, then run
this command locally. It prompts for the password without echoing it and writes
the gitignored credentials file:

```bash
cd frontend
read -s -p "SFTP password: " FTP_PASS; echo
umask 077
{
  printf '%s\n' 'HOST=<private-ops-sftp-host>'
  printf '%s\n' 'USER=<private-ops-sftp-user>'
  printf 'PASS=%s\n' "$FTP_PASS"
  printf '%s\n' 'PORT=22'
  printf '%s\n' 'REMOTE_DIR=<private-ops-remote-dir>'
  printf '%s\n' 'PROTO=sftp'
} > .ftp-creds
chmod 600 .ftp-creds
unset FTP_PASS
echo 'wrote frontend/.ftp-creds'
```

`frontend/.ftp-creds` must never be committed.

## Deploy

From the repository root:

```bash
./frontend/deploy.sh
```

The deploy uses `mirror --reverse --delete` through SFTP and removes remote
stale files. Before upload it regenerates and publishes `SHA256SUMS`, covering
the deployable static frontend files.

## Verify deployment integrity

Compare the live manifest and the deployed bundle hashes with the local tree:

```bash
sha256sum frontend/deployment.base.json frontend/js/solana/sdk.js
curl -fsSL https://wrapsynth.com/deployment.base.json | sha256sum
curl -fsSL https://wrapsynth.com/SHA256SUMS -o /tmp/wsxmr-SHA256SUMS
grep -E '(^| )(js/solana/sdk\.js|deployment\.base\.json)$' /tmp/wsxmr-SHA256SUMS
```

The manifest hash must match exactly. Each `SHA256SUMS` entry must match the
same file in the deployed local `frontend/` tree. To verify the full static
site, download the published tree into an empty directory and run
`sha256sum -c SHA256SUMS` there.

## Troubleshooting

- `530 Login incorrect`: password is wrong or belongs to a different hosting
  account. Reset it in the provider panel and recreate `.ftp-creds`.
- Hostname problems: use the fallback host/IP from the private ops note, but
  keep the same SFTP username.
- Missing remote directory: use the remote directory exactly as recorded in
  the private ops note; SFTP accounts are commonly rooted inside the account
  filesystem already.
