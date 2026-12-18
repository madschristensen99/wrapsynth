// Encrypted browser storage for Solana mint/burn request secrets.
//
// Default mode uses a non-extractable AES-GCM device key held in IndexedDB so
// recovery secrets are not plaintext in localStorage and users are not forced
// through a password flow. Password mode remains available as an explicit
// opt-in for stronger protection against browser-profile disclosure. Password
// entry is inline and lazy: it is requested only when a password-protected
// secret must be decrypted or when the user enables password mode.

const SECRET_STORE_META_KEY = 'solana-secret-store-v1';
const SECRET_STORE_SETTINGS_KEY = 'solana-secret-store-settings-v1';
const SECRET_STORE_VERIFIER = 'wrapsynth-solana-secret-store-v1';
const SECRET_STORE_ITERATIONS = 250000;
const PASSWORD_SCHEME = 'pbkdf2-sha256+aes-256-gcm-v1';
const DEVICE_SCHEME = 'device-aes-256-gcm-v1';
const DEVICE_DB_NAME = 'wrapsynth-solana-secret-store';
const DEVICE_DB_STORE = 'keys';
const DEVICE_KEY_ID = 'device-aes-gcm-v1';

let secretStoreKey = null;
let secretStoreUnlockPromise = null;
let deviceStoreKey = null;
let deviceStoreKeyPromise = null;
let deviceDbPromise = null;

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

function notifySecretStoreChanged() {
    try {
        if (typeof window?.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('wrapsynth:secretStoreChanged'));
        }
    } catch {}
}

function readSecretStoreSettings() {
    try {
        return JSON.parse(localStorage.getItem(SECRET_STORE_SETTINGS_KEY) || 'null') || {};
    } catch {
        return {};
    }
}

function writeSecretStoreSettings(patch) {
    const next = { version: 1, ...readSecretStoreSettings(), ...patch };
    localStorage.setItem(SECRET_STORE_SETTINGS_KEY, JSON.stringify(next));
    notifySecretStoreChanged();
    return next;
}

function preferredSecretStoreMode() {
    return readSecretStoreSettings().mode === 'password' ? 'password' : 'device';
}

export function getSecretStoreSnapshot() {
    return {
        mode: preferredSecretStoreMode(),
        passwordConfigured: !!localStorage.getItem(SECRET_STORE_META_KEY),
        passwordUnlocked: !!secretStoreKey,
        deviceAvailable: !!(crypto?.subtle && globalThis.indexedDB),
    };
}

function secretStoreUiHost() {
    return document.getElementById('sol-recovery-security')
        || document.getElementById('recovery-security-mount')
        || document.querySelector('.account-page')
        || document.querySelector('.stage')
        || document.body;
}

function promptSecretStorePassword(message, { confirmCreate = false, errorText = '' } = {}) {
    return new Promise((resolve) => {
        document.getElementById('secret-store-inline-unlock')?.remove();
        const panel = document.createElement('div');
        panel.id = 'secret-store-inline-unlock';
        panel.className = 'secret-store-inline';
        panel.innerHTML = `
          <form class="secret-store-inline-form">
            <div class="secret-store-title">${confirmCreate ? 'Enable password protection' : 'Recovery password needed'}</div>
            <div class="secret-store-copy"></div>
            <input class="secret-store-password" type="password" autocomplete="${confirmCreate ? 'new-password' : 'current-password'}" placeholder="Recovery-storage password" />
            ${confirmCreate ? '<input class="secret-store-password-confirm" type="password" autocomplete="new-password" placeholder="Repeat password" />' : ''}
            <div class="secret-store-error" style="display:${errorText ? 'block' : 'none'}">${errorText}</div>
            <div class="secret-store-actions">
              <button type="button" class="secret-store-cancel">Cancel</button>
              <button type="submit">${confirmCreate ? 'Enable' : 'Unlock'}</button>
            </div>
          </form>`;
        panel.querySelector('.secret-store-copy').textContent = message;
        const form = panel.querySelector('form');
        const input = panel.querySelector('.secret-store-password');
        const confirmInput = panel.querySelector('.secret-store-password-confirm');
        const error = panel.querySelector('.secret-store-error');
        const finish = (value) => {
            panel.remove();
            resolve(value);
        };
        panel.querySelector('.secret-store-cancel').addEventListener('click', () => finish(null));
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
        secretStoreUiHost()?.prepend(panel);
        panel.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        setTimeout(() => input.focus(), 0);
    });
}

function openDeviceDb() {
    if (!globalThis.indexedDB) throw new Error('IndexedDB unavailable — browser device protection cannot be initialized');
    if (deviceDbPromise) return deviceDbPromise;
    deviceDbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DEVICE_DB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(DEVICE_DB_STORE)) db.createObjectStore(DEVICE_DB_STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('could not open recovery-key database'));
    });
    return deviceDbPromise;
}

function idbGet(db, key) {
    return new Promise((resolve, reject) => {
        const req = db.transaction(DEVICE_DB_STORE, 'readonly').objectStore(DEVICE_DB_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error || new Error('could not read device recovery key'));
    });
}

function idbPut(db, key, value) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DEVICE_DB_STORE, 'readwrite');
        tx.objectStore(DEVICE_DB_STORE).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('could not store device recovery key'));
    });
}

async function getDeviceStoreKey() {
    if (deviceStoreKey) return deviceStoreKey;
    if (deviceStoreKeyPromise) return deviceStoreKeyPromise;
    deviceStoreKeyPromise = (async () => {
        if (!crypto?.subtle) throw new Error('WebCrypto unavailable — use a secure localhost or HTTPS origin');
        const db = await openDeviceDb();
        let key = await idbGet(db, DEVICE_KEY_ID);
        if (!key) {
            key = await crypto.subtle.generateKey(
                { name: 'AES-GCM', length: 256 },
                false,
                ['encrypt', 'decrypt']
            );
            await idbPut(db, DEVICE_KEY_ID, key);
        }
        deviceStoreKey = key;
        return deviceStoreKey;
    })().finally(() => { deviceStoreKeyPromise = null; });
    return deviceStoreKeyPromise;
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
        let errorText = '';
        for (let attempt = 0; attempt < 3; attempt++) {
            const password = await promptSecretStorePassword(exists
                ? 'Enter the password for password-protected mint/burn recovery secrets saved in this browser.'
                : 'Create a password (minimum 8 characters) for mint/burn recovery secrets saved in this browser. This is optional stronger protection; device protection does not require a password.', {
                confirmCreate: !exists,
                errorText,
            });
            if (password === null) throw new Error('recovery password entry was cancelled');
            if (password.length < 8) {
                errorText = 'Use at least 8 characters for the recovery-storage password.';
                continue;
            }
            try {
                secretStoreKey = await unlockSecretStoreWithPassword(password, create);
                notifySecretStoreChanged();
                return secretStoreKey;
            } catch (e) {
                if (attempt === 2) throw e;
                errorText = 'Could not unlock recovery storage — check the password and try again.';
            }
        }
        throw new Error('encrypted recovery storage could not be unlocked');
    })().finally(() => { secretStoreUnlockPromise = null; });
    return secretStoreUnlockPromise;
}

export async function enableSecretStorePassword() {
    await ensureSecretStoreUnlocked({ create: true });
    writeSecretStoreSettings({ mode: 'password' });
}

export function useDeviceSecretStore() {
    writeSecretStoreSettings({ mode: 'device' });
}

function secretStorageScheme(data) {
    return data?.secretEncrypted?.scheme || data?.secretStorage || PASSWORD_SCHEME;
}

export function storedSecretUsesPassword(data) {
    if (!data?.secretEncrypted) return false;
    return secretStorageScheme(data) !== DEVICE_SCHEME;
}

export async function encryptSecretForStorage(secretHex) {
    if (!/^[0-9a-f]{64}$/i.test(secretHex || '')) throw new Error('request secret is malformed');
    const mode = preferredSecretStoreMode();
    if (mode === 'password') {
        const key = await ensureSecretStoreUnlocked({ create: true });
        return { ...(await encryptWithSecretStoreKey(key, secretHex.toLowerCase())), scheme: PASSWORD_SCHEME };
    }
    const key = await getDeviceStoreKey();
    return { ...(await encryptWithSecretStoreKey(key, secretHex.toLowerCase())), scheme: DEVICE_SCHEME };
}

export async function decryptSecretFromStorage(data) {
    if (!data?.secretEncrypted) throw new Error('stored request secret is missing or uses an unsupported legacy format');
    const scheme = secretStorageScheme(data);
    const key = scheme === DEVICE_SCHEME
        ? await getDeviceStoreKey()
        : await ensureSecretStoreUnlocked({ create: false });
    const hex = await decryptWithSecretStoreKey(key, data.secretEncrypted);
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('decrypted request secret is malformed');
    return hex.toLowerCase();
}

export async function normalizeTrackedSecretStorage(kind, idHex, data) {
    if (typeof data?.secret === 'string' && /^[0-9a-f]{64}$/i.test(data.secret)) {
        // One-way migration for pre-hardening rows. Device mode performs this
        // silently; password rows remain decryptable and are never downgraded
        // merely because a newer row uses device protection.
        const legacyHex = data.secret.toLowerCase();
        const encrypted = await encryptSecretForStorage(legacyHex);
        data.secretEncrypted = encrypted;
        delete data.secret;
        data.secretStorage = encrypted.scheme;
        localStorage.setItem(`sol-${kind}-${idHex}`, JSON.stringify(data));
        return legacyHex;
    }
    return decryptSecretFromStorage(data);
}

export function mountSecretStoreControls(container) {
    const el = typeof container === 'string' ? document.getElementById(container) : container;
    if (!el) return;

    const render = () => {
        if (document.getElementById('secret-store-inline-unlock')) return;
        const snapshot = getSecretStoreSnapshot();
        const passwordOn = snapshot.mode === 'password';
        el.innerHTML = `
          <div class="secret-store-controls">
            <div class="secret-store-row">
              <div>
                <div class="secret-store-heading">Browser recovery security</div>
                <div class="secret-store-status">${passwordOn
                    ? `Password protection on${snapshot.passwordUnlocked ? ' · unlocked' : ' · locked'}`
                    : 'Device protection on · no password required'}</div>
              </div>
              <div class="secret-store-buttons">
                ${snapshot.passwordConfigured && !snapshot.passwordUnlocked ? '<button type="button" class="mini secret-store-unlock">Unlock saved secrets</button>' : ''}
                <button type="button" class="mini secret-store-toggle">${passwordOn ? 'Use device protection' : 'Enable password'}</button>
              </div>
            </div>
            <div class="secret-store-explainer">
              Device protection encrypts recovery secrets instead of storing them plaintext, but a copied browser profile may include the device key.
              Password protection is stronger, optional, and only asks for the password when a protected secret is needed. Entries keep the protection scheme they were written with.
              ${snapshot.passwordConfigured && !passwordOn ? 'Older password-protected entries remain encrypted and can be unlocked when needed.' : ''}
            </div>
          </div>`;
        el.querySelector('.secret-store-toggle')?.addEventListener('click', async () => {
            try {
                if (getSecretStoreSnapshot().mode === 'password') {
                    useDeviceSecretStore();
                } else {
                    await enableSecretStorePassword();
                }
            } catch {}
            render();
        });
        el.querySelector('.secret-store-unlock')?.addEventListener('click', async () => {
            try { await ensureSecretStoreUnlocked({ create: false }); } catch {}
            render();
        });
    };

    render();
    if (!el.dataset.secretStoreMounted) {
        el.dataset.secretStoreMounted = '1';
        window.addEventListener('wrapsynth:secretStoreChanged', render);
    }
}
