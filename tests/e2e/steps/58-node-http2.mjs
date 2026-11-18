// node:http2 of the Node.js runtime in the browser (nghttp2 in its native
// library): a server and a client in the box over UNIX sockets (so that the
// demo's portal previews nothing), plaintext and TLS with ALPN, bodies each
// way, trailers and server push; then http2.connect and fetch to a native
// Node server outside the box (allowHTTP1) through a Wisp gateway, where ALPN
// picks h2 and https.get stays on HTTP/1.1. The page boots a box of its own
// with jsExecutables. Skipped without /usr/bin/node, or when it was built
// without its native library or with one that has no nghttp2.

import { createHash, randomBytes } from 'node:crypto';
import { createSecureServer } from 'node:http2';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BOX_CERT, BOX_KEY } from '../../integration/tls-fixture.ts';

/** A body both sides can make: `n` bytes of a pattern. */
const BODY_JS = 'const body = (n) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + (i >> 12)) & 0xff; return b; };';

export default async function ({ page, step, assert, has, root, url, requested }) {
  if (!(await has('/usr/bin/node'))) return;
  // A native server outside the box: what it saw of each request.
  const outside = createSecureServer({ allowHTTP1: true, key: BOX_KEY, cert: BOX_CERT }, (req, res) => {
    if (req.url === '/big') {
      const b = Buffer.alloc(4 << 20);
      for (let i = 0; i < b.length; i++) b[i] = (i * 31 + (i >> 12)) & 0xff;
      res.setHeader('x-sha', createHash('sha256').update(b).digest('hex'));
      res.end(b);
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: req.httpVersion, alpn: req.socket.alpnProtocol }));
  });
  const conns = new Set();
  outside.on('connection', (s) => conns.add(s.on('close', () => conns.delete(s))));
  await new Promise((resolve) => outside.listen(0, '127.0.0.1', resolve));
  const { startGateway } = await import(pathToFileURL(path.join(root, 'gateway/server.ts')).href);
  const gateway = await startGateway({
    port: 0,
    token: randomBytes(12).toString('hex'),
    origins: [new URL(url).origin],
    allowPrivate: true,
    lookup: async (name) => {
      if (name === 'box.test') return '127.0.0.1';
      throw new Error(`${name}: not found`);
    },
  });
  const seen = requested.length;
  const run = (cmd, args) =>
    page.evaluate(
      async ([cmd, args]) => {
        let out = '';
        const code = await window.h2box.run(cmd, args, {
          cwd: '/root',
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      },
      [cmd, args],
    );
  const write = (file, text) => page.evaluate(([f, t]) => window.h2box.writeFile(f, t), [file, text]);
  const node = async (script, env = '') => {
    await write('/tmp/h2/case.js', `${BODY_JS}\n${script}`);
    const r = await run('/bin/sh', ['-c', `${env} node /tmp/h2/case.js`]);
    assert.equal(r.code, 0, r.out);
    return JSON.parse(r.out);
  };

  try {
    await page.evaluate(async (wisp) => {
      window.h2box = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true, network: { wisp } });
    }, gateway.url);
    // Packing settings needs nghttp2: a runtime without it (or without its native library) fails here.
    const probe = await run('/usr/bin/node', ['-e', "require('http2').getPackedSettings({})"]);
    if (probe.code !== 0) {
      console.log(`  (node has no HTTP/2: skipped; ${probe.out.trim().split('\n').pop()})`);
      return;
    }
    await write('/tmp/h2/key.pem', BOX_KEY);
    await write('/tmp/h2/cert.pem', BOX_CERT);

    await step('Node.js HTTP/2: a server and a client in the box, plaintext and TLS (ALPN), 4 MiB each way, trailers, push', async () => {
      const t0 = performance.now();
      const out = await node(`
        const http2 = require('http2'); const net = require('net'); const tls = require('tls'); const fs = require('fs'); const crypto = require('crypto');
        const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
        const opts = { key: fs.readFileSync('/tmp/h2/key.pem'), cert: fs.readFileSync('/tmp/h2/cert.pem') };
        const handler = (stream, headers) => {
          const p = headers[':path'];
          if (p === '/up') {
            const h = crypto.createHash('sha256'); let n = 0;
            stream.on('data', (d) => { h.update(d); n += d.length; });
            stream.on('end', () => { stream.respond({ ':status': 200 }); stream.end(n + ' ' + h.digest('hex')); });
          } else if (p === '/down') {
            const b = body(4 << 20); stream.respond({ ':status': 200, 'x-sha': sha(b) }); stream.end(b);
          } else if (p === '/push') {
            stream.pushStream({ ':path': '/pushed' }, (err, push) => {
              push.respond({ ':status': 200 }); push.end('pushed');
              stream.respond({ ':status': 200 }, { waitForTrailers: true });
              stream.on('wantTrailers', () => stream.sendTrailers({ 'x-trailer': 'last' }));
              stream.end(stream.session.alpnProtocol);
            });
          }
        };
        const request = (client, headers, data) => new Promise((resolve, reject) => {
          const req = client.request(headers, { endStream: data === undefined });
          const parts = []; let h = {}; let t = {};
          req.on('response', (x) => (h = x)); req.on('trailers', (x) => (t = x));
          req.on('data', (d) => parts.push(d)); req.on('error', reject);
          req.on('end', () => resolve([h, Buffer.concat(parts), t]));
          if (data !== undefined) req.end(data);
        });
        const round = async (server, socketPath, connect) => {
          await new Promise((resolve) => server.listen(socketPath, resolve));
          const client = http2.connect('http://box.test', { createConnection: connect });
          const pushed = new Promise((resolve) => client.on('stream', (s, h) => { let x = ''; s.on('data', (d) => (x += d)); s.on('end', () => resolve(h[':path'] + ' ' + x)); }));
          const up = body(4 << 20);
          const [, upText] = await request(client, { ':method': 'POST', ':path': '/up' }, up);
          const [dh, down] = await request(client, { ':path': '/down' });
          const [, pushText, trailers] = await request(client, { ':path': '/push' });
          const result = [upText.toString() === up.length + ' ' + sha(up), down.length === 4 << 20 && sha(down) === dh['x-sha'], pushText.toString(), trailers['x-trailer'], await pushed];
          await new Promise((resolve) => client.close(resolve));
          await new Promise((resolve) => server.close(resolve));
          return result;
        };
        (async () => {
          const plain = await round(http2.createServer().on('stream', handler), '/tmp/h2/plain.sock', () => net.connect('/tmp/h2/plain.sock'));
          const secure = await round(http2.createSecureServer(opts).on('stream', handler), '/tmp/h2/tls.sock',
            () => tls.connect({ path: '/tmp/h2/tls.sock', servername: 'box.test', ca: opts.cert, ALPNProtocols: ['h2'] }));
          console.log(JSON.stringify({ plain, secure }));
        })();`);
      assert.deepEqual(out, {
        plain: [true, true, 'h2c', 'last', '/pushed pushed'],
        secure: [true, true, 'h2', 'last', '/pushed pushed'],
      });
      console.log(`  4 MiB up and down, push and trailers, plaintext and TLS: ${Math.round(performance.now() - t0)} ms`);
    });

    await step('Node.js HTTP/2: http2.connect and fetch to a server outside the box (Wisp) negotiate h2; https.get stays on HTTP/1.1', async () => {
      const port = outside.address().port;
      const t0 = performance.now();
      const out = await node(
        `
        const http2 = require('http2'); const https = require('https'); const crypto = require('crypto');
        const url = 'https://box.test:${port}';
        (async () => {
          const out = {};
          const client = http2.connect(url);
          const get = (p) => new Promise((resolve, reject) => {
            const req = client.request({ ':path': p }); const parts = []; let h = {};
            req.on('response', (x) => (h = x)); req.on('data', (d) => parts.push(d)); req.on('error', reject);
            req.on('end', () => resolve([h, Buffer.concat(parts)]));
          });
          const [, info] = await get('/');
          out.connect = [JSON.parse(info), client.alpnProtocol];
          const [h, big] = await get('/big');
          out.big = big.length === 4 << 20 && crypto.createHash('sha256').update(big).digest('hex') === h['x-sha'];
          client.close();
          out.fetch = await (await fetch(url + '/f')).json();
          out.https = await new Promise((resolve) => https.get(url + '/h', (res) => { let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => resolve(JSON.parse(s))); }));
          console.log(JSON.stringify(out));
        })();`,
        'NODE_EXTRA_CA_CERTS=/tmp/h2/cert.pem',
      );
      assert.deepEqual(out, {
        connect: [{ version: '2.0', alpn: 'h2' }, 'h2'],
        big: true,
        fetch: { version: '2.0', alpn: 'h2' },
        https: { version: '1.1', alpn: false },
      });
      console.log(`  through Wisp, with 4 MiB over HTTP/2: ${Math.round(performance.now() - t0)} ms`);
    });
  } finally {
    // The box first, then what it was connected to (an interrupted WebSocket is a console error in Firefox).
    await page.evaluate(async () => {
      await window.h2box?.shutdown();
      delete window.h2box;
    });
    await gateway.close();
    for (const s of conns) s.destroy();
    await new Promise((resolve) => outside.close(resolve));
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
