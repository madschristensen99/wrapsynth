# wrapsynth.com SFTP access

> M7 (Dec 2026 audit): plain FTP is refused by `frontend/deploy.sh` — it sent
> credentials and the deposit-address code over the wire in cleartext. Deploys
> use SFTP (port 22) only. Hostinger enables SSH/SFTP on the same account; if
> SFTP login fails, enable SSH access in hPanel first.

This project deploys the public frontend to Hostinger using `frontend/deploy.sh`.

## Hostinger account details

The account is managed in hPanel under **Files → FTP Accounts** (same credentials work for SFTP once SSH is enabled).

Current values:

```text
Hostname: ftp.wrapsynth.com
IP:       145.223.105.153
Username: u871152344.remsee
Port:     22  (SFTP — port 21/plain FTP is refused)
Web root: /home/u871152344/domains/wrapsynth.com/public_html
```

Use `u871152344.remsee` as the FTP username. Do not use the Hostinger account
login name unless hPanel explicitly says it is the FTP username.

The FTP password is intentionally **not** stored in this repository or in this
document. If it is unknown or login fails with `530 Login incorrect`, reset it
in hPanel using **Change password** for the FTP account.

## Configure local credentials

Run this command locally. It prompts for the password without echoing it and
writes the gitignored credentials file:

```bash
cd /home/remsee/wsFrontendOverhaul/frontend && \
read -s -p "SFTP password: " FTP_PASS; echo; \
umask 077; \
{
  printf '%s\n' 'HOST=ftp.wrapsynth.com'
  printf '%s\n' 'USER=u871152344.remsee'
  printf 'PASS=%s\n' "$FTP_PASS"
  printf '%s\n' 'PORT=22'
  printf '%s\n' 'REMOTE_DIR=public_html'
  printf '%s\n' 'PROTO=sftp'
} > .ftp-creds; \
chmod 600 .ftp-creds; \
unset FTP_PASS; \
echo 'wrote frontend/.ftp-creds'
```

`frontend/.ftp-creds` must never be committed.

## Deploy

From the repository root:

```bash
./frontend/deploy.sh
```

If `lftp` is installed, deployment uses `mirror --reverse --delete` and remote
stale files are removed. If `lftp` is unavailable, the script uses a Python
`ftplib` fallback that uploads/overwrites files but does **not** delete
remote-only files.

## Verify deployment

Compare the live Base manifest with the local manifest:

```bash
sha256sum frontend/deployment.base.json
curl -fsSL https://wrapsynth.com/deployment.base.json | sha256sum
```

The hashes should match after deployment.

## Troubleshooting

- `530 Login incorrect`: password is wrong or belongs to a different Hostinger
  account. Reset the password in hPanel and recreate `.ftp-creds`.
- Hostname problems: try `145.223.105.153` instead of `ftp.wrapsynth.com`, but
  keep the same FTP username.
- Missing remote directory: use `public_html`, not the absolute Linux path, in
  `.ftp-creds`; the FTP session is already rooted in the account filesystem.
