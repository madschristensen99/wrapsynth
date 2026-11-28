import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8000;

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

const server = http.createServer((req, res) => {
  let urlPath = req.url.split('?')[0];

  // ── Same-origin price proxies ──────────────────────────────────────────
  // CoinGecko/Yahoo don't send CORS headers usable from arbitrary origins,
  // so browser fetches to them fail on localhost (and any static host).
  // These routes forward server-side and return permissive CORS headers.
  // On hosts without this server they 404 and the frontend falls back to
  // the direct (possibly CORS-blocked) endpoints.
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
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

  // Extensionless URL resolution: /app -> /app.html
  if (!path.extname(urlPath) && !urlPath.endsWith('/')) {
    const candidate = path.join(__dirname, urlPath + '.html');
    if (fs.existsSync(candidate)) {
      urlPath = urlPath + '.html';
    }
  }

  let filePath = path.join(__dirname, urlPath);
  if (urlPath === '/' || urlPath === '') {
    filePath = path.join(__dirname, 'index.html');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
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

server.listen(PORT, () => {
  console.log(`Frontend server running at http://localhost:${PORT}`);
  console.log(`  App:  http://localhost:${PORT}/app`);
  console.log(`  Home: http://localhost:${PORT}/`);
});
