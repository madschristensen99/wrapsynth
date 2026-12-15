import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';

const PORT = 18123;
const child = spawn(process.execPath, ['serve.mjs'], {
  cwd: new URL('.', import.meta.url),
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

function request(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: PORT, path: pathname, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitReady() {
  const deadline = Date.now() + 5000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await request('/');
      if (res.status === 200) return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw lastError || new Error('server did not become ready');
}

try {
  await waitReady();

  const index = await request('/');
  assert.equal(index.status, 200);
  assert.match(index.body, /WrapSynth/);
  assert.equal(index.headers['x-content-type-options'], 'nosniff');
  assert.equal(index.headers['x-frame-options'], 'DENY');
  assert.match(index.headers['content-security-policy'], /object-src 'none'/);
  assert.match(index.headers['content-security-policy'], /frame-ancestors 'none'/);

  const app = await request('/app');
  assert.equal(app.status, 200);
  assert.match(app.body, /connect-wallet/);

  for (const traversal of [
    '/../../../../etc/passwd',
    '/..%2f..%2f..%2f..%2fetc%2fpasswd',
    '/%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/passwd',
  ]) {
    const res = await request(traversal);
    assert.equal(res.status, 403, `${traversal} unexpectedly returned ${res.status}`);
    assert.equal(res.body.includes('root:x:'), false, `${traversal} leaked /etc/passwd`);
  }

  for (const sensitivePath of ['/.ftp-creds', '/.htaccess', '/.%2e%2e/passwd']) {
    const res = await request(sensitivePath);
    assert.equal(res.status, 403, `${sensitivePath} unexpectedly returned ${res.status}`);
  }

  const missing = await request('/does-not-exist');
  assert.equal(missing.status, 404);

  console.log('serve-security-ok');
} finally {
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
}
