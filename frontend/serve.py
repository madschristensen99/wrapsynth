#!/usr/bin/env python3
"""Local dev server for the WrapSynth frontend.

Serves the frontend directory like `python3 -m http.server`, plus maps
extensionless clean URLs to their .html files (mirrors the .htaccess
rewrites on production):
  /account   -> account.html
  /app       -> app.html
  /lp-vault  -> lp-vault.html
"""
import http.server
import os
from urllib.parse import unquote, urlsplit

PORT = int(os.environ.get('PORT', '8000'))
HOST = os.environ.get('HOST', '127.0.0.1')
DIRECTORY = os.path.dirname(os.path.abspath(__file__))

CLEAN_URLS = {
    '/account': '/account.html',
    '/app': '/app.html',
    '/lp-vault': '/lp-vault.html',
}


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIRECTORY, **kwargs)

    def _blocked_path(self):
        path = unquote(urlsplit(self.path).path)
        parts = [part for part in path.replace('\\', '/').split('/') if part]
        return '..' in parts or any(part.startswith('.') for part in parts)

    def do_GET(self):
        if self._blocked_path():
            self.send_error(403)
            return
        super().do_GET()

    def do_HEAD(self):
        if self._blocked_path():
            self.send_error(403)
            return
        super().do_HEAD()

    def translate_path(self, path):
        # Map clean URLs -> .html files (Apache MultiViews/rewrite equivalent)
        path = CLEAN_URLS.get(path, path)
        return super().translate_path(path)

    def end_headers(self):
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' https: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'")
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
        self.send_header('Permissions-Policy', 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()')
        # Match the deployed host: revalidate so edits show up immediately
        if self.path.endswith(('.js', '.mjs', '.json', '.css', '.html')):
            self.send_header('Cache-Control', 'no-cache, must-revalidate')
        super().end_headers()


if __name__ == '__main__':
    http.server.ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
