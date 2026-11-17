#!/usr/bin/env node
// Measures node:http2 against HTTP/1.1 in the box: a server and a client in
// one node process, over a UNIX socket, plaintext and TLS. For each: the
// time per request of 200 small GETs one after the other (HTTP/1.1 on one
// kept-alive connection, HTTP/2 on one session) and the throughput of one
// 32 MiB response. In a browser (BROWSER=chromium|firefox|webkit, the demo
// page with ?node=1) or under Node.js (--host).
//
// Usage: node tools/nodejs/build.mjs && npm run build && [BROWSER=firefox] node tests/e2e/node-http2-bench.mjs [--host]

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOX_CERT, BOX_KEY } from '../integration/tls-fixture.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
if (!fs.existsSync(path.join(root, 'demo/apps/node.jsexe'))) {
  console.error('needs demo/apps/node.jsexe: node tools/nodejs/build.mjs, then npm run build');
  process.exit(2);
}

const SCRIPT = `
const http = require('http'); const https = require('https'); const http2 = require('http2');
const net = require('net'); const tls = require('tls'); const fs = require('fs');
const opts = { key: fs.readFileSync('/tmp/bench/key.pem'), cert: fs.readFileSync('/tmp/bench/cert.pem') };
const BIG = Buffer.alloc(32 << 20, 'x');
const reply = (path) => (path === '/big' ? BIG : 'ok');
const listen = (server, sock) => new Promise((resolve) => { try { fs.unlinkSync(sock); } catch {} server.listen(sock, resolve); });
async function measure(get, small = 200) {
  await get('/warm');
  let t = performance.now();
  for (let i = 0; i < small; i++) await get('/s' + i);
  const perRequest = (performance.now() - t) / small;
  t = performance.now();
  const n = await get('/big');
  return { perRequestMs: +perRequest.toFixed(2), mbPerS: +((n / 2 ** 20) / ((performance.now() - t) / 1000)).toFixed(1) };
}
async function h1(secure) {
  const sock = '/tmp/bench/h1' + (secure ? 's' : '') + '.sock';
  const handler = (req, res) => res.end(reply(req.url));
  const server = secure ? https.createServer(opts, handler) : http.createServer(handler);
  await listen(server, sock);
  const agent = new (secure ? https : http).Agent({ keepAlive: true, maxSockets: 1 });
  const get = (p) => new Promise((resolve, reject) => {
    (secure ? https : http).get({ socketPath: sock, path: p, agent, servername: 'box.test', ca: opts.cert }, (res) => {
      let n = 0; res.on('data', (d) => (n += d.length)); res.on('end', () => resolve(n));
    }).on('error', reject);
  });
  const r = await measure(get);
  agent.destroy(); server.close();
  return r;
}
async function h2(secure) {
  const sock = '/tmp/bench/h2' + (secure ? 's' : '') + '.sock';
  const handler = (stream, headers) => { stream.respond({ ':status': 200 }); stream.end(reply(headers[':path'])); };
  const server = secure ? http2.createSecureServer(opts) : http2.createServer();
  server.on('stream', handler);
  await listen(server, sock);
  const client = http2.connect('http://box.test', { createConnection: () => secure
    ? tls.connect({ path: sock, servername: 'box.test', ca: opts.cert, ALPNProtocols: ['h2'] }) : net.connect(sock) });
  const get = (p) => new Promise((resolve, reject) => {
    const req = client.request({ ':path': p }); let n = 0;
    req.on('data', (d) => (n += d.length)); req.on('end', () => resolve(n)); req.on('error', reject);
  });
  const r = await measure(get);
  client.close(); server.close();
  return r;
}
(async () => {
  const out = { 'HTTP/1.1': await h1(false), 'HTTP/2 (h2c)': await h2(false), 'HTTPS/1.1': await h1(true), 'HTTP/2 over TLS': await h2(true) };
  console.log(JSON.stringify(out));
})();
`;

function report(where, out) {
  console.log(`node:http2 against HTTP/1.1 in the box (${where}; 200 small GETs one after the other, then one 32 MiB response):`);
  for (const [name, r] of Object.entries(out)) console.log(`  ${name.padEnd(16)} ${String(r.perRequestMs).padStart(6)} ms a request, ${String(r.mbPerS).padStart(6)} MB/s`);
}

if (process.argv.includes('--host')) {
  const { boot } = await import('../integration/helpers.ts');
  const t = boot({ kernel: { jsExecutables: true } });
  t.kernel.writeFile('/tmp/bench/key.pem', BOX_KEY, 0o644);
  t.kernel.writeFile('/tmp/bench/cert.pem', BOX_CERT, 0o644);
  t.kernel.writeFile('/tmp/bench/bench.js', SCRIPT, 0o644);
  const r = await t.exec(['/usr/bin/node', '/tmp/bench/bench.js'], { cwd: '/tmp' });
  t.stop();
  if (r.code !== 0) throw new Error(r.stderr);
  report('Node.js host', JSON.parse(r.stdout));
} else {
  const { createServer } = await import('../../scripts/serve.mjs');
  const name = process.env.BROWSER || 'chromium';
  const browserType = createRequire(import.meta.url)('playwright')[name];
  const server = createServer(path.join(root, 'demo'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/?node=1`);
    await page.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
    const out = await page.evaluate(
      async ([script, key, cert]) => {
        const box = window.h5box;
        await box.writeFile('/tmp/bench/key.pem', key);
        await box.writeFile('/tmp/bench/cert.pem', cert);
        await box.writeFile('/tmp/bench/bench.js', script);
        let out = '';
        const r = await box.run('/usr/bin/node', ['/tmp/bench/bench.js'], { onStdout: (d) => (out += new TextDecoder().decode(d)), onStderr: (d) => (out += new TextDecoder().decode(d)) }).exited;
        if (r.code !== 0) throw new Error(out);
        return JSON.parse(out);
      },
      [SCRIPT, BOX_KEY, BOX_CERT],
    );
    report(name, out);
  } finally {
    await browser.close();
    server.close();
  }
}
