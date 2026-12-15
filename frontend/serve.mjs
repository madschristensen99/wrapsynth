import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(__dirname);
const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' https: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
};

function sendText(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
  res.end(text);
}

function isInsideRoot(candidate) {
  return candidate === ROOT || candidate.startsWith(ROOT + path.sep);
}

function resolveRequestPath(rawTarget) {
  let urlPath = rawTarget.split('?')[0];
  try {
    urlPath = decodeURIComponent(urlPath);
  } catch {
    return { error: 400 };
  }
  if (/[\x00-\x1f\x7f]/.test(urlPath)) return { error: 400 };
  const segments = urlPath.split(/[\\/]/);
  if (segments.includes('..') || segments.some((part) => part.startsWith('.'))) return { error: 403 };

  const relPath = path.normalize(urlPath).replace(/^[/\\]+/, '');
  if (!relPath || relPath === '.') {
    return { filePath: path.join(ROOT, 'index.html') };
  }

  // Extensionless URL resolution: /app -> /app.html
  let filePath = path.resolve(ROOT, relPath);
  if (!path.extname(relPath) && !urlPath.endsWith('/')) {
    const candidate = path.resolve(ROOT, relPath + '.html');
    if (isInsideRoot(candidate) && fs.existsSync(candidate)) {
      filePath = candidate;
    }
  }
  if (!isInsideRoot(filePath)) return { error: 403 };
  return { filePath };
}

function serveFile(res, filePath) {
  fs.realpath(filePath, (realErr, realPath) => {
    if (realErr || !isInsideRoot(realPath)) {
      sendText(res, 404, 'Not found');
      return;
    }
    fs.readFile(realPath, (err, data) => {
      if (err) {
        sendText(res, 404, 'Not found');
        return;
      }
      const ext = path.extname(realPath);
      const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', ...SECURITY_HEADERS };
      // Prevent caching of HTML and JS modules so users always get the latest
      // UI — the ?v= query busters only work if the entry HTML is fresh, and
      // heuristically-cached .js files otherwise serve stale module graphs.
      if (ext === '.html' || ext === '.js' || ext === '.mjs') {
        headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
        headers['Pragma'] = 'no-cache';
      }
      res.writeHead(200, headers);
      res.end(data);
    });
  });
}

const server = http.createServer((req, res) => {
  let urlPath = req.url.split('?')[0];

  // ── Same-origin price proxies ──────────────────────────────────────────
  // CoinGecko/Yahoo don't send CORS headers usable from arbitrary origins,
  // so browser fetches to them fail on localhost (and any static host).
  // These routes forward server-side and return permissive CORS headers.
  // On hosts without this server they 404 and the frontend falls back to
  // the direct (possibly CORS-blocked) endpoints.
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', ...SECURITY_HEADERS });
    res.end(JSON.stringify(body));
  };
  if (urlPath === '/api/price') {
    const u = new URL(req.url, 'http://localhost');
    fetch(`https://api.coingecko.com/api/v3/simple/price?${u.searchParams.toString()}`)
      .then(r => r.json())
      .then(j => json(200, j))
      .catch(() => json(502, { error: 'price proxy failed' }));
    return;
  }
  if (urlPath === '/api/yahoo') {
    const u = new URL(req.url, 'http://localhost');
    const sym = u.searchParams.get('symbol') || '';
    if (!/^[A-Za-z0-9\-=%]+$/.test(sym)) { json(400, { error: 'bad symbol' }); return; }
    fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`)
      .then(r => r.json())
      .then(j => json(200, j))
      .catch(() => json(502, { error: 'yahoo proxy failed' }));
    return;
  }

  const resolved = resolveRequestPath(req.url);
  if (resolved.error) {
    sendText(res, resolved.error, resolved.error === 400 ? 'Bad request' : 'Forbidden');
    return;
  }
  serveFile(res, resolved.filePath);
});

server.listen(PORT, HOST, () => {
  console.log(`Frontend server running at http://${HOST}:${PORT}`);
  console.log(`  App:  http://localhost:${PORT}/app`);
  console.log(`  Home: http://localhost:${PORT}/`);
});
