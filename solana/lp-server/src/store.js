// store.js — crash-safe JSON persistence.
//
// Secrets are written IMMEDIATELY after generation (before any on-chain call
// that depends on them) — if the process dies between provide_lp_key and the
// deposit sweep, the lpSecret is the only thing that can recover the XMR.
// Writes are atomic (tmp + rename) so a crash mid-write can't corrupt the map.
//
// Encryption at rest: set LP_STORE_KEY (preferred; inject through systemd
// credentials/Environment) or LP_STORE_KEY_FILE (for example a file under
// $CREDENTIALS_DIRECTORY). Legacy plaintext ledgers are migrated transparently
// on the first write. Development environments may run unencrypted, but the LP
// server refuses plaintext hot-secret storage for mainnet clusters.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const FORMAT = 'wrapsynth-lp-store-v1';

function loadKey(file) {
  let raw = process.env.LP_STORE_KEY || null;
  const keyFile = process.env.LP_STORE_KEY_FILE;
  if (!raw && keyFile) {
    try { raw = fs.readFileSync(keyFile, 'utf8').trim(); } catch {}
  }
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  // Treat any other operator-provided value as a passphrase. A random per-store
  // salt is stored in the encrypted header, so passphrase use does not produce
  // repeated keys across burn/mint ledgers.
  return raw;
}

function encryptJson(obj, key) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const rawKey = Buffer.isBuffer(key) ? key : crypto.scryptSync(String(key), salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', rawKey, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    format: FORMAT,
    encrypted: true,
    kdf: Buffer.isBuffer(key) ? 'raw-hex' : 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: ciphertext.toString('base64'),
  };
}

function decryptJson(wrapper, key) {
  if (!key) throw new Error('encrypted LP secret ledger present but LP_STORE_KEY/LP_STORE_KEY_FILE is not configured');
  const salt = Buffer.from(wrapper.salt, 'base64');
  const iv = Buffer.from(wrapper.iv, 'base64');
  const tag = Buffer.from(wrapper.tag, 'base64');
  const data = Buffer.from(wrapper.data, 'base64');
  const rawKey = Buffer.isBuffer(key) ? key : crypto.scryptSync(String(key), salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', rawKey, iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
}

export class JsonStore {
  constructor(file) {
    this.file = file;
    this.key = loadKey(file);
    this.encrypted = !!this.key;
    this.data = {};
    if (!fs.existsSync(file)) return;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      // Never silently replace a secret-bearing ledger with an empty map. Even
      // a plaintext/corrupt existing file is safer as a hard startup failure
      // than as a running LP that has forgotten every reveal secret.
      try { fs.copyFileSync(file, file + '.corrupt-' + Date.now()); } catch {}
      throw new Error(`LP secret ledger ${file} exists but is unreadable/corrupt; refusing to start empty: ${e.message}`);
    }
    if (parsed?.format === FORMAT && parsed.encrypted) {
      try {
        this.data = decryptJson(parsed, this.key);
      } catch (e) {
        try { fs.copyFileSync(file, file + '.undecryptable-' + Date.now()); } catch {}
        if (e?.message?.includes('encrypted LP secret ledger')) throw e;
        throw new Error(`encrypted LP secret ledger ${file} cannot be authenticated/decrypted (wrong key or corrupt ledger); refusing to start empty`);
      }
    } else {
      this.data = parsed;
      if (this.encrypted) {
        // Transparent migration: do not rewrite immediately if the process is
        // only reading, but the first normal set()/flush() encrypts the file.
        console.warn(`[store] migrating plaintext secret ledger ${path.basename(file)} to encrypted-at-rest format`);
      } else {
        console.warn(`[store] WARNING: ${path.basename(file)} is plaintext; configure LP_STORE_KEY or LP_STORE_KEY_FILE for encryption at rest`);
      }
    }
    // Secret-bearing ledgers must not be world-readable. tmp+rename recreates
    // the file on every flush, so enforce this both here and in flush().
    try { fs.chmodSync(file, 0o600); } catch {}
  }

  /** One-time migration: pre-Critical-2-remediation ledgers were keyed by
   * hex(requestId). Request ids are client-chosen and can collide across
   * users, so entries are re-keyed by their stored full request PDA, which is
   * seed-bound to the user and — with permanent request accounts — unique per
   * instantiation. A key collision during migration means two distinct
   * requests already shared an id in this ledger: quarantine the loser rather
   * than overwrite, and surface it for the operator. Returns a list of
   * human-readable migration notes for startup logging/alerting. */
  migrateToPdaKeys() {
    const notes = [];
    const next = {};
    for (const [key, entry] of Object.entries(this.data || {})) {
      const pda = entry?.pda;
      if (!pda || key === pda) {
        next[key] = entry;
        continue;
      }
      if (next[pda] && next[pda] !== entry) {
        const quarantine = `QUARANTINED-${key}`;
        next[quarantine] = { ...entry, quarantined: true, quarantineReason: 'pda-key-migration-collision' };
        notes.push(`CRITICAL: ledger collision migrating ${key.slice(0, 12)}… — two entries claim pda ${pda}; quarantined one as ${quarantine}`);
        continue;
      }
      next[pda] = entry;
      notes.push(`rekeyed ledger entry ${key.slice(0, 12)}… -> pda ${pda.slice(0, 12)}…`);
    }
    if (notes.length) {
      this.data = next;
      this.flush();
    }
    return notes;
  }

  get(id) {
    return this.data[id];
  }

  /** Merge fields into the entry and persist atomically. */
  set(id, fields) {
    this.data[id] = { ...(this.data[id] || {}), ...fields };
    this.flush();
  }

  delete(id) {
    delete this.data[id];
    this.flush();
  }

  flush() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.file + '.tmp';
    const payload = this.encrypted ? encryptJson(this.data, this.key) : this.data;
    const serialized = JSON.stringify(payload, null, 2);
    // Durability is part of the security model: the secret must reach stable
    // storage before the transaction depending on it is broadcast. fsync the
    // replacement file before rename, then fsync the containing directory so
    // the rename itself survives a host crash.
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, serialized);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch {}
    const dirFd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  }
}
