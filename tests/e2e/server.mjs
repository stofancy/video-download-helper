import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SITE_DIR = path.resolve(HERE, '../fixtures/site');
export const MEDIA_DIR = path.resolve(HERE, '../fixtures/media');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.mp4': 'video/mp4', '.m4v': 'video/mp4',
  '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment',
  '.aac': 'audio/aac', '.mp3': 'audio/mpeg', '.png': 'image/png',
};

export function createFixtureServer() {
  const requests = [];
  const delayRules = new Map();
  const failRules = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let relativePath = decodeURIComponent(url.pathname);
    let baseDir = SITE_DIR;
    if (relativePath.startsWith('/media/')) { baseDir = MEDIA_DIR; relativePath = relativePath.slice('/media/'.length); }
    else { relativePath = relativePath === '/' ? 'index.html' : relativePath.replace(/^\/+/, ''); }
    if (relativePath.includes('..')) { res.writeHead(403); res.end('forbidden'); return; }
    const filePath = path.join(baseDir, relativePath);
    requests.push({ method: req.method, path: url.pathname, range: req.headers.range || null, at: Date.now() });
    for (const [prefix, status] of failRules) {
      if (url.pathname.startsWith(prefix)) {
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('injected failure'); return;
      }
    }
    if (!filePath.startsWith(baseDir) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('not found'); return;
    }
    const stats = fs.statSync(filePath);
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const rangeHeader = req.headers.range;
    let start = 0; let end = stats.size - 1; let status = 200;
    if (rangeHeader) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      if (match) { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), stats.size - 1) : end; status = 206; }
    }
    if (start > end || start >= stats.size) { res.writeHead(416, { 'content-range': `bytes */${stats.size}` }); res.end(); return; }
    const headers = {
      'content-type': type, 'accept-ranges': 'bytes', 'content-length': end - start + 1,
      'cache-control': 'no-store', 'access-control-allow-origin': '*', 'access-control-expose-headers': 'Content-Length, Content-Range, Content-Type',
    };
    if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${stats.size}`;
    const sendFile = () => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, headers);
      if (req.method === 'HEAD') { res.end(); return; }
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => { try { res.destroy(); } catch { /* noop */ } });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    };
    let delayMs = 0;
    for (const [prefix, ms] of delayRules) if (url.pathname.startsWith(prefix)) delayMs = Math.max(delayMs, ms);
    if (delayMs > 0) setTimeout(sendFile, delayMs); else sendFile();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port, origin: `http://127.0.0.1:${port}`, requests,
        setDelay(prefix, ms) { if (ms > 0) delayRules.set(prefix, ms); else delayRules.delete(prefix); },
        setFailure(prefix, status = 503, enabled = true) { if (enabled) failRules.set(prefix, status); else failRules.delete(prefix); },
        clearFailures() { failRules.clear(); },
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await createFixtureServer(); console.log(`Fixture site: ${s.origin}/direct.html`); process.on('SIGINT', async () => { await s.close(); process.exit(0); });
}
