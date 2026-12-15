import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => storage.has(k) ? storage.get(k) : null,
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};
globalThis.window = { alert() {} };

function makeEl() {
  return {
    style: {},
    children: [],
    textContent: '',
    value: '',
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    appendChild(child) { this.children.push(child); },
    remove() {},
    focus() {},
  };
}

const password = 'test-password-123';
let overlayRef;
globalThis.document = {
  body: {
    appendChild(overlay) {
      overlayRef = overlay;
      setTimeout(() => {
        overlayRef.passwordInput.value = password;
        if (overlayRef.confirmInput) overlayRef.confirmInput.value = password;
        overlayRef.form.listeners.submit({ preventDefault() {} });
      }, 0);
    },
  },
  createElement() {
    const overlay = makeEl();
    const message = makeEl();
    const form = makeEl();
    const input = makeEl();
    const confirmInput = makeEl();
    const error = makeEl();
    const cancel = makeEl();
    Object.defineProperty(overlay, 'innerHTML', {
      set() {
        overlay.form = form;
        overlay.passwordInput = input;
        overlay.confirmInput = confirmInput;
      },
    });
    overlay.querySelector = (selector) => {
      if (selector === 'form') return form;
      if (selector === '.secret-store-password') return input;
      if (selector === '.secret-store-password-confirm') return confirmInput;
      if (selector === '.secret-store-error') return error;
      if (selector === '.secret-store-cancel') return cancel;
      if (selector.includes('line-height')) return message;
      return null;
    };
    return overlay;
  },
};

const store = await import(pathToFileURL(new URL('./js/secretStore.js', import.meta.url).pathname).href + '?test');
const secret = '11'.repeat(32);
const encrypted = await store.encryptSecretForStorage(secret);
assert.ok(encrypted.ivBase64);
assert.ok(encrypted.ciphertextBase64);
assert.equal(JSON.stringify(encrypted).includes(secret), false);

const meta = JSON.parse(storage.get('solana-secret-store-v1'));
assert.equal(meta.kdf.name, 'PBKDF2-SHA256');
assert.equal(meta.kdf.iterations, 250000);
assert.equal(JSON.stringify(meta).includes(secret), false);

assert.equal(await store.decryptSecretFromStorage({ secretEncrypted: encrypted }), secret);

const row = { secret, pda: 'test-pda' };
assert.equal(await store.normalizeTrackedSecretStorage('mint', 'ab'.repeat(32), row), secret);
assert.equal(row.secret, undefined);
assert.ok(row.secretEncrypted);
const persisted = JSON.parse(storage.get('sol-mint-' + 'ab'.repeat(32)));
assert.equal(persisted.secret, undefined);
assert.equal(JSON.stringify(persisted).includes(secret), false);
assert.equal(await store.normalizeTrackedSecretStorage('mint', 'ab'.repeat(32), persisted), secret);

console.log('secret-store encryption tests passed');
