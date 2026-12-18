import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => storage.has(k) ? storage.get(k) : null,
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};
globalThis.window = { alert() {} };

// Minimal IndexedDB mock sufficient for the non-extractable device-key store.
class FakeDb {
  constructor() {
    this.stores = new Map();
    this.objectStoreNames = { contains: (name) => this.stores.has(name) };
  }
  createObjectStore(name) { this.stores.set(name, new Map()); }
  transaction(name, mode) {
    const store = this.stores.get(name);
    const tx = {
      objectStore: () => ({
        get(key) {
          const req = {};
          queueMicrotask(() => { req.result = store.get(key) || null; req.onsuccess?.(); });
          return req;
        },
        put(value, key) { store.set(key, value); },
      }),
    };
    if (mode === 'readwrite') queueMicrotask(() => tx.oncomplete?.());
    return tx;
  }
}
const fakeDb = new FakeDb();
globalThis.indexedDB = {
  open() {
    const req = {};
    queueMicrotask(() => {
      req.result = fakeDb;
      req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  },
};

// Minimal inline-DOM mock. The password form is inserted with prepend(), then
// submitted as a user would; no modal/window.prompt/window.alert is involved.
const password = 'test-password-123';
let unlockPanel;
function makeEl() {
  return {
    style: {},
    children: [],
    textContent: '',
    value: '',
    disabled: false,
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    appendChild(child) { this.children.push(child); },
    prepend(child) {
      this.children.unshift(child);
      if (child?.id === 'secret-store-inline-unlock') {
        unlockPanel = child;
        setTimeout(() => {
          child.passwordInput.value = password;
          if (child.confirmInput) child.confirmInput.value = password;
          child.form.listeners.submit({ preventDefault() {} });
        }, 0);
      }
    },
    remove() {},
    focus() {},
  };
}
const host = makeEl();
globalThis.document = {
  body: host,
  getElementById(id) { return id === 'secret-store-inline-unlock' ? unlockPanel : null; },
  querySelector(selector) { return selector === '.stage' ? host : null; },
  createElement() {
    const panel = makeEl();
    const copy = makeEl();
    const form = makeEl();
    const input = makeEl();
    const confirmInput = makeEl();
    const error = makeEl();
    const cancel = makeEl();
    Object.defineProperty(panel, 'innerHTML', {
      set() {
        panel.form = form;
        panel.passwordInput = input;
        panel.confirmInput = confirmInput;
      },
    });
    panel.querySelector = (selector) => {
      if (selector === 'form') return form;
      if (selector === '.secret-store-password') return input;
      if (selector === '.secret-store-password-confirm') return confirmInput;
      if (selector === '.secret-store-error') return error;
      if (selector === '.secret-store-cancel') return cancel;
      if (selector === '.secret-store-copy') return copy;
      return null;
    };
    return panel;
  },
};

const storeSource = readFileSync(new URL('./js/secretStore.js', import.meta.url), 'utf8');
assert.equal(storeSource.includes('position:fixed'), false);
assert.equal(storeSource.includes('window.prompt'), false);

const store = await import(pathToFileURL(new URL('./js/secretStore.js', import.meta.url).pathname).href + '?test');
const secret = '11'.repeat(32);

// Fresh browsers use device encryption without any password prompt.
const encrypted = await store.encryptSecretForStorage(secret);
assert.equal(encrypted.scheme, 'device-aes-256-gcm-v1');
assert.ok(encrypted.ivBase64);
assert.ok(encrypted.ciphertextBase64);
assert.equal(JSON.stringify(encrypted).includes(secret), false);
assert.equal(await store.decryptSecretFromStorage({
  secretEncrypted: encrypted,
  secretStorage: encrypted.scheme,
}), secret);
assert.equal(store.storedSecretUsesPassword({ secretEncrypted: encrypted, secretStorage: encrypted.scheme }), false);

// Legacy plaintext rows migrate silently to the active no-password device scheme.
const row = { secret, pda: 'test-pda' };
assert.equal(await store.normalizeTrackedSecretStorage('mint', 'ab'.repeat(32), row), secret);
assert.equal(row.secret, undefined);
assert.equal(row.secretStorage, 'device-aes-256-gcm-v1');
assert.ok(row.secretEncrypted);
const persisted = JSON.parse(storage.get('sol-mint-' + 'ab'.repeat(32)));
assert.equal(persisted.secret, undefined);
assert.equal(JSON.stringify(persisted).includes(secret), false);
assert.equal(await store.normalizeTrackedSecretStorage('mint', 'ab'.repeat(32), persisted), secret);

// Password protection remains available as an explicit opt-in.
await store.enableSecretStorePassword();
assert.equal(store.getSecretStoreSnapshot().mode, 'password');
const passwordEncrypted = await store.encryptSecretForStorage(secret);
assert.equal(passwordEncrypted.scheme, 'pbkdf2-sha256+aes-256-gcm-v1');
assert.equal(JSON.stringify(passwordEncrypted).includes(secret), false);
assert.equal(await store.decryptSecretFromStorage({
  secretEncrypted: passwordEncrypted,
  secretStorage: passwordEncrypted.scheme,
}), secret);
assert.equal(store.storedSecretUsesPassword({ secretEncrypted: passwordEncrypted, secretStorage: passwordEncrypted.scheme }), true);

// Existing device-encrypted rows remain readable while password mode is enabled,
// and switching back only affects newly written rows.
assert.equal(await store.decryptSecretFromStorage({
  secretEncrypted: encrypted,
  secretStorage: encrypted.scheme,
}), secret);
store.useDeviceSecretStore();
const deviceAgain = await store.encryptSecretForStorage(secret);
assert.equal(deviceAgain.scheme, 'device-aes-256-gcm-v1');

console.log('secret-store encryption tests passed');
