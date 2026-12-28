import { createServer } from 'node:http';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, relative, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAgentServer } from './index.mjs';

export const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; media-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin',
});
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg' };
const inside = (root, target) => { const path = relative(root, target); return path !== '..' && !path.startsWith('../') && !path.startsWith('..\\') && !/^[A-Za-z]:/.test(path); };

export function createProductionServer({ apiServer = createAgentServer(), distPath = 'dist' } = {}) {
  const root = resolve(distPath);
  const server = createServer((req, res) => {
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);
    if (req.url?.startsWith('/api/')) { apiServer.emit('request', req, res); return; }
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405); res.end(); return; }
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (pathname.includes('\0') || pathname.includes('\\')) throw new Error('Invalid path.');
      const target = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (!inside(root, target) || !inside(realpathSync(root), realpathSync(target))) throw new Error('Invalid path.');
      const type = contentTypes[extname(target)];
      if (!type || !statSync(target).isFile()) throw new Error('Not found.');
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : readFileSync(target));
    } catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found.'); }
  });
  server.on('close', () => {
    if (apiServer.listening) apiServer.close();
    else apiServer.emit('close');
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createProductionServer();
  server.requestTimeout = 25_000;
  const port = Number(process.env.PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer from 1 to 65535.');
  }
  const host = process.env.HOST?.trim() || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  server.listen(port, host, () => console.log(JSON.stringify({
    event: 'server_started',
    host,
    port,
    aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT must be an integer from 1 to 65535.');
  server.listen(port, '0.0.0.0', () => console.log(JSON.stringify({
    event: 'server_started', host: '0.0.0.0', port, aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
  })));
  const shutdown = signal => {
    console.info(JSON.stringify({ event: 'server_shutdown_requested', signal }));
    server.close(error => {
      if (error) {
        console.error(JSON.stringify({ event: 'server_shutdown_failed', code: error.code ?? 'UNKNOWN' }));
        process.exitCode = 1;
        return;
      }
      console.info(JSON.stringify({ event: 'server_stopped', signal }));
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}
