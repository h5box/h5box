// The prototype's server (README.md): one server, two origins (http://127.0.0.1:<port> is the embedding page's,
// http://localhost:<port> the box's frame's), with the headers h5box's deployment has (scripts/serve.mjs): the embedding
// page cross-origin isolated (COOP, COEP), the frame's document with COEP, CORP and DIP, and the frame's own policy
// (src/frame/protocol.ts framePolicy(), as a <meta>, as frame.js adds it). What the package's documents get is the
// service worker's (www/proto.sw.js) or the host page's (www/host.js): a request for /__app__/… that reaches this
// server went past the worker, and is answered 404 and counted (GET /requests lists them).
//
// Usage: node prototypes/app-packages/server.mjs [--port <n>]   (prints the port; 0 or none: any free one)

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { framePolicy } from '../../src/frame/protocol.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '../..');
const www = path.join(here, 'www');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

/** The frame's policy: as h5box's frame has it, or with what a package's own document would need (`relaxed`). */
export function policy(origin, relaxed) {
  const p = framePolicy(`${origin}/proto.sw.js`, []);
  if (!relaxed) return p;
  return p.replace("script-src 'self' blob:", "script-src 'self' blob: 'unsafe-inline'") + "; frame-src 'self' blob:; style-src 'self' blob: 'unsafe-inline'";
}

export function start(port = 0) {
  /** Requests for package files that reached the server (past the service worker). */
  const passed = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const origin = `http://${req.headers.host}`;
    res.setHeader('Cache-Control', 'no-store');
    if (url.pathname.startsWith('/__app__/')) {
      passed.push({ url: url.href, referer: req.headers.referer ?? null, dest: req.headers['sec-fetch-dest'] ?? null });
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Cross-Origin-Resource-Policy': 'cross-origin' });
      return res.end('not through the service worker\n');
    }
    if (url.pathname === '/requests') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      return res.end(JSON.stringify(passed.splice(0)));
    }
    let file = url.pathname === '/snapdom.js' ? path.join(root, 'node_modules/@zumer/snapdom/dist/snapdom.js') : path.join(www, path.normalize(url.pathname));
    if (!file.startsWith(www) && url.pathname !== '/snapdom.js') file = '';
    if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('no such file\n');
    }
    let body = fs.readFileSync(file);
    const name = path.basename(file);
    res.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
    if (name === 'embed.html') {
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    } else {
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
    if (name === 'screen.html') {
      res.setHeader('Document-Isolation-Policy', 'isolate-and-require-corp');
      const csp = policy(origin, url.searchParams.get('csp') === 'relaxed');
      body = Buffer.from(body.toString('utf8').replace('<!--policy-->', `<meta http-equiv="Content-Security-Policy" content="${csp}">`));
    }
    if (name.endsWith('.sw.js')) res.setHeader('Service-Worker-Allowed', '/');
    res.writeHead(200);
    res.end(body);
  });
  return new Promise((resolve) => server.listen(port, () => resolve({ server, port: server.address().port })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { port: { type: 'string', default: '0' } } });
  const { port } = await start(Number(values.port));
  console.log(`embedding page: http://127.0.0.1:${port}/embed.html?mode=page (or mode=frame: the frame at http://localhost:${port}/screen.html)`);
}
