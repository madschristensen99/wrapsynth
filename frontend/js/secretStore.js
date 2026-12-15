// Encrypted browser storage for Solana mint/burn request secrets.
// Monero key halves must never rest in plaintext localStorage. The browser keeps
// only AES-GCM ciphertexts; the PBKDF2 key is cached in memory for the active
// session and never persisted. This cannot protect an already-compromised live
// origin, but it prevents passive localStorage/profile disclosure from exposing
// long-lived key shares.

const SECRET_STORE_META_KEY = 'solana-secret-store-v1';
const SECRET_STORE_VERIFIER = 'wrapsynth-solana-secret-store-v1';
const SECRET_STORE_ITERATIONS = 250000;
let secretStoreKey = null;
let secretStoreUnlockPromise = null;

export function bytesToBase64(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(out);
}

export function base64ToBytes(b64) {
    const bin = atob(b64 || '');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}


function promptSecretStorePassword(message, { confirmCreate = false } = {}) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:10000;display:flex;align-items:center;justify-content:center;padding:20px';
        overlay.innerHTML = `
          <form style="max-width:460px;width:100%;background:var(--bg,#111);border:1px solid var(--line-2,#333);border-radius:12px;padding:18px;box-shadow:0 20px 60px rgba(0,0,0,.5)">
            <div style="color:var(--fg,#eee);font-weight:650;margin-bottom:8px">Encrypted recovery storage</div>
            <div style="color:var(--muted,#aaa);font-size:12.5px;line-height:1.5;margin-bottom:12px"></div>
            <input class="secret-store-password" type="password" autocomplete="current-password" placeholder="Recovery-storage password" style="width:100%;box-sizing:border-box;background:var(--input,#181818);color:var(--fg,#eee);border:1px solid var(--line,#444);border-radius:8px;padding:9px 10px;margin-bottom:10px" />
            ${confirmCreate ? '<input class="secret-store-password-confirm" type="password" autocomplete="new-password" placeholder="Repeat password" style="width:100%;box-sizing:border-box;background:var(--input,#181818);color:var(--fg,#eee);border:1px solid var(--line,#444);border-radius:8px;padding:9px 10px;margin-bottom:10px" />' : ''}
            <div class="secret-store-error" style="display:none;color:var(--error,#ff5f5f);font-size:12px;margin-bottom:8px"></div>
            <div style="display:flex;gap:8px;justify-content:flex-end">
              <button type="button" class="secret-store-cancel" style="padding:8px 12px;border-radius:8px;border:1px solid var(--line,#444);background:transparent;color:var(--muted,#aaa)">Cancel</button>
              <button type="submit" style="padding:8px 12px;border-radius:8px;border:1px solid var(--teal,#2fe6c4);background:transparent;color:var(--teal,#2fe6c4);font-weight:650">Unlock</button>
            </div>
          </form>`;
        overlay.querySelector('div[style*="line-height"]').textContent = message;
        const form = overlay.querySelector('form');
        const input = overlay.querySelector('.secret-store-password');
        const confirmInput = overlay.querySelector('.secret-store-password-confirm');
        const error = overlay.querySelector('.secret-store-error');
        const finish = (value) => {
            overlay.remove();
            resolve(value);
        };
        overlay.querySelector('.secret-store-cancel').addEventListener('click', () => finish(null));
        overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(null); });
        form.addEventListener('submit', (e) => {
            e.preventDefault();
            const password = input.value;
            if (confirmCreate && password !== confirmInput.value) {
                error.textContent = 'Passwords did not match.';
                error.style.display = 'block';
                return;
            }
            finish(password);
        });
        document.body.appendChild(overlay);
        setTimeout(() => input.focus(), 0);
    });
}

async function deriveSecretStoreKey(password, salt, iterations = SECRET_STORE_ITERATIONS) {
    if (!crypto?.subtle) throw new Error('WebCrypto unavailable — use a secure localhost or HTTPS origin');
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
    );
}

async function encryptWithSecretStoreKey(key, plaintext) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext)
    ));
    return { ivBase64: bytesToBase64(iv), ciphertextBase64: bytesToBase64(ciphertext) };
}

async function decryptWithSecretStoreKey(key, encrypted) {
    const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(encrypted.ivBase64) },
        key,
        base64ToBytes(encrypted.ciphertextBase64)
    );
    return new TextDecoder().decode(plaintext);
}

async function unlockSecretStoreWithPassword(password, create = false) {
    const raw = localStorage.getItem(SECRET_STORE_META_KEY);
    if (!raw) {
        if (!create) throw new Error('encrypted recovery storage is locked');
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const key = await deriveSecretStoreKey(password, salt, SECRET_STORE_ITERATIONS);
        const verifier = await encryptWithSecretStoreKey(key, SECRET_STORE_VERIFIER);
        localStorage.setItem(SECRET_STORE_META_KEY, JSON.stringify({
            version: 1,
            kdf: { name: 'PBKDF2-SHA256', iterations: SECRET_STORE_ITERATIONS, saltBase64: bytesToBase64(salt) },
            verifier,
        }));
        return key;
    }
    const meta = JSON.parse(raw);
    const salt = base64ToBytes(meta?.kdf?.saltBase64);
    const iterations = Number(meta?.kdf?.iterations || SECRET_STORE_ITERATIONS);
    const key = await deriveSecretStoreKey(password, salt, iterations);
    const verifier = await decryptWithSecretStoreKey(key, meta.verifier);
    if (verifier !== SECRET_STORE_VERIFIER) throw new Error('incorrect recovery-storage password');
    return key;
}

export async function ensureSecretStoreUnlocked({ create = false } = {}) {
    if (secretStoreKey) return secretStoreKey;
    if (secretStoreUnlockPromise) return secretStoreUnlockPromise;
    secretStoreUnlockPromise = (async () => {
        const exists = !!localStorage.getItem(SECRET_STORE_META_KEY);
        if (!exists && !create) throw new Error('encrypted recovery storage is locked');
        for (let attempt = 0; attempt < 3; attempt++) {
            const password = await promptSecretStorePassword(exists
                ? 'Enter the password for this browser’s encrypted mint/burn recovery storage.'
                : 'Create a password for encrypted mint/burn recovery storage (minimum 8 characters). This protects Monero key halves saved in this browser.', { confirmCreate: !exists });
            if (password === null) throw new Error('encrypted recovery storage password is required');
            if (password.length < 8) {
                window.alert('Use at least 8 characters for the recovery-storage password.');
                continue;
            }
            try {
                secretStoreKey = await unlockSecretStoreWithPassword(password, create);
                return secretStoreKey;
            } catch (e) {
                if (attempt === 2) throw e;
                window.alert('Could not unlock recovery storage — check the password and try again.');
            }
        }
        throw new Error('encrypted recovery storage could not be unlocked');
    })().finally(() => { secretStoreUnlockPromise = null; });
    return secretStoreUnlockPromise;
}

export async function encryptSecretForStorage(secretHex) {
    const key = await ensureSecretStoreUnlocked({ create: true });
    return encryptWithSecretStoreKey(key, secretHex);
}

export async function decryptSecretFromStorage(data) {
    if (!data?.secretEncrypted) throw new Error('stored request secret is missing or uses an unsupported legacy format');
    const key = await ensureSecretStoreUnlocked({ create: false });
    const hex = await decryptWithSecretStoreKey(key, data.secretEncrypted);
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('decrypted request secret is malformed');
    return hex.toLowerCase();
}

export async function normalizeTrackedSecretStorage(kind, idHex, data) {
    if (typeof data?.secret === 'string' && /^[0-9a-f]{64}$/i.test(data.secret)) {
        // One-way migration for pre-hardening rows: decryptability is unchanged,
        // but the plaintext localStorage copy is removed immediately.
        const legacyHex = data.secret.toLowerCase();
        data.secretEncrypted = await encryptSecretForStorage(legacyHex);
        delete data.secret;
        data.secretStorage = 'pbkdf2-sha256+aes-256-gcm-v1';
        localStorage.setItem(`sol-${kind}-${idHex}`, JSON.stringify(data));
        return legacyHex;
    }
    return decryptSecretFromStorage(data);
}
