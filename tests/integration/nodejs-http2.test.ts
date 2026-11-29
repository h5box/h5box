// node:http2 of the experimental Node.js runtime (src/nodejs/bindings/http2.ts
// over nghttp2 in the native library) against this machine's Node (its own
// nghttp2): a client in the box and native servers, plaintext (h2c) and TLS
// with ALPN, then native clients and the box's servers, then fetch and gRPC
// (@grpc/grpc-js, the tests/fixtures/grpc fixture) both ways. The cases cover
// large bodies with backpressure, concurrent streams, trailers, RST_STREAM,
// GOAWAY, settings and ping round trips, server push and the HTTP/1.1
// fallback (allowHTTP1). Skips itself without demo/apps/node.jsexe or without
// the native library in it; the gRPC cases without the fixture.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { get as httpsGet } from 'node:https';
import * as http2 from 'node:http2';
import { createRequire } from 'node:module';
import type { AddressInfo, Server as NetServer, Socket } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DirectBackend, installTree } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { boot, hasNode, nodeHasNative, type TestKernel } from './helpers.ts';
import { publish } from './http-box.ts';
import { BOX_CERT, BOX_KEY } from './tls-fixture.ts';

const skip = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !nodeHasNative()
    ? 'needs the runtime built with demo/apps/node-native.wasmlib (tools/toolchain/build-node-native.sh)'
    : false;
const { NGHTTP2_INTERNAL_ERROR, NGHTTP2_NO_ERROR, NGHTTP2_CANCEL } = http2.constants;

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
/** A body that is the same on both sides: `n` bytes of a pattern. */
const body = (n: number): Buffer => {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + (i >> 12)) & 0xff;
  return b;
};
/** The same, as the box makes it (the scripts below include it). */
const BODY_JS = 'const body = (n) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + (i >> 12)) & 0xff; return b; };';

/** Runs `script` with node in the box, `input` as JSON on stdin; returns what it prints as JSON. */
async function nodeJson(t: TestKernel, script: string, input: unknown = null, env: Record<string, string> = {}): Promise<any> {
  t.kernel.writeFile('/tmp/case.js', `const input = JSON.parse(require('fs').readFileSync(0, 'utf8'));\n${BODY_JS}\n${script}`, 0o644);
  const r = await t.exec(['/usr/bin/node', '/tmp/case.js'], { stdin: JSON.stringify(input), cwd: '/tmp', env });
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** Reads a native client stream to its end: [headers, body, trailers]. */
function collect(req: http2.ClientHttp2Stream): Promise<[http2.IncomingHttpHeaders, Buffer, http2.IncomingHttpHeaders | null]> {
  return new Promise((resolve, reject) => {
    let headers: http2.IncomingHttpHeaders = {};
    let trailers: http2.IncomingHttpHeaders | null = null;
    const chunks: Buffer[] = [];
    req.on('response', (h) => (headers = h));
    req.on('trailers', (h) => (trailers = h));
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('end', () => resolve([headers, Buffer.concat(chunks), trailers]));
    req.on('error', reject);
  });
}

describe('Node.js runtime: http2 against native Node', { skip }, () => {
  let t: TestKernel;
  let h2c: http2.Http2Server;
  let tlsServer: http2.Http2SecureServer;
  let h2cPort = 0;
  let tlsPort = 0;
  /** Bytes of /big responses whose writes have completed, by request id. */
  const written = new Map<string, number>();
  /** What the last client's SETTINGS said, as the native server saw them. */
  let clientSettings: http2.Settings = {};
  const bridges: NetServer[] = [];
  const sockets = new Set<Socket>();

  before(async () => {
    h2c = http2.createServer({ settings: { maxConcurrentStreams: 77 } });
    h2c.on('session', (session) => session.on('remoteSettings', (s) => (clientSettings = s)));
    h2c.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
      const url = new URL(String(headers[':path']), 'http://x');
      const path = url.pathname;
      if (path === '/echo') {
        const chunks: Buffer[] = [];
        stream.on('data', (d: Buffer) => chunks.push(d));
        stream.on('end', () => {
          const all = Buffer.concat(chunks);
          stream.respond({ ':status': 200, 'x-sha': sha(all) });
          stream.end(all);
        });
      } else if (path === '/big') {
        // Written as the stream takes it: what is written while the client does not read shows backpressure.
        const id = String(url.searchParams.get('id'));
        const data = body(Number(url.searchParams.get('n')));
        written.set(id, 0);
        stream.respond({ ':status': 200, 'x-sha': sha(data) });
        let at = 0;
        const more = (): void => {
          while (at < data.length) {
            const chunk = data.subarray(at, at + 65536);
            at += chunk.length;
            const ok = stream.write(chunk, () => written.set(id, (written.get(id) ?? 0) + chunk.length));
            if (!ok) return void stream.once('drain', more);
          }
          stream.end();
        };
        more();
      } else if (path === '/written') {
        stream.respond({ ':status': 200 });
        stream.end(String(written.get(String(url.searchParams.get('id'))) ?? -1));
      } else if (path === '/trailers') {
        stream.respond({ ':status': 200 }, { waitForTrailers: true });
        stream.on('wantTrailers', () => stream.sendTrailers({ 'x-trailer': 'done', 'x-count': '3' }));
        stream.end('with trailers');
      } else if (path === '/rst') {
        // More than the client's window: END_STREAM cannot go out before the reset (it would after a short write).
        stream.on('error', () => {});
        stream.respond({ ':status': 200 });
        stream.write(body(4 << 20));
        setTimeout(() => stream.close(NGHTTP2_INTERNAL_ERROR), 100);
      } else if (path === '/push') {
        stream.pushStream({ ':path': '/pushed' }, (err, push: http2.ServerHttp2Stream) => {
          if (err) throw err;
          push.respond({ ':status': 200, 'x-pushed': 'yes' });
          push.end('pushed body');
          stream.respond({ ':status': 200 });
          stream.end('main body');
        });
      } else if (path === '/goaway') {
        stream.respond({ ':status': 200 });
        stream.end('bye', () => stream.session!.goaway(NGHTTP2_NO_ERROR, stream.id, Buffer.from('opaque')));
      } else if (path === '/client-settings') {
        stream.respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end(JSON.stringify(clientSettings));
      } else {
        stream.respond({ ':status': 200, 'content-type': 'text/plain', 'x-path': path });
        stream.end(`hello ${path}\n`);
      }
    });
    await new Promise<void>((resolve) => h2c.listen(0, '127.0.0.1', resolve));
    h2cPort = (h2c.address() as AddressInfo).port;
    tlsServer = http2.createSecureServer({ allowHTTP1: true, key: BOX_KEY, cert: BOX_CERT }, (req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ version: req.httpVersion, alpn: (req.socket as unknown as { alpnProtocol: string | false }).alpnProtocol }));
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    tlsPort = (tlsServer.address() as AddressInfo).port;
    // Connections the box leaves open (its processes end with the box) must not hold the servers' close.
    for (const server of [h2c, tlsServer]) server.on('connection', (c: Socket) => sockets.add(c.on('close', () => sockets.delete(c))));
    const network = new DirectBackend({ allowPrivate: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
    t = boot({ kernel: { network, jsExecutables: true } });
    t.kernel.writeFile('/tmp/key.pem', BOX_KEY, 0o644);
    t.kernel.writeFile('/tmp/cert.pem', BOX_CERT, 0o644);
  });
  after(async () => {
    for (const s of sockets) s.destroy();
    for (const b of bridges) await new Promise((resolve) => b.close(resolve));
    t?.stop();
    await new Promise((resolve) => h2c.close(resolve));
    await new Promise((resolve) => tlsServer.close(resolve));
  });

  it('a client in the box: requests, a POST echo, 50 concurrent streams on one session', async () => {
    const out = await nodeJson(
      t,
      `
      const http2 = require('http2'); const crypto = require('crypto');
      const client = http2.connect('http://box.test:' + input.port);
      const request = (headers, data) => new Promise((resolve, reject) => {
        const req = client.request(headers, { endStream: data === undefined });
        const chunks = []; let h;
        req.on('response', (x) => (h = x));
        req.on('data', (d) => chunks.push(d));
        req.on('end', () => resolve([h[':status'], h['x-path'] ?? h['x-sha'], Buffer.concat(chunks)]));
        req.on('error', reject);
        if (data !== undefined) req.end(data);
      });
      (async () => {
        const out = {};
        const [status, path, text] = await request({ ':path': '/a' });
        out.get = [status, path, text.toString(), client.alpnProtocol, client.encrypted];
        const upload = body(300000);
        const [, digest, echoed] = await request({ ':method': 'POST', ':path': '/echo' }, upload);
        out.echo = [digest === crypto.createHash('sha256').update(upload).digest('hex'), echoed.equals(upload)];
        const many = await Promise.all(Array.from({ length: 50 }, (_, i) => request({ ':path': '/s' + i })));
        out.many = many.every(([s, p, b], i) => s === 200 && p === '/s' + i && b.toString() === 'hello /s' + i + '\\n');
        out.streams = client.state.nextStreamID;
        client.close();
        console.log(JSON.stringify(out));
      })().catch((e) => { console.log(JSON.stringify({ error: e.code, message: e.message })); client.destroy(); });`,
      { port: h2cPort },
    );
    assert.deepEqual(out, { get: [200, '/a', 'hello /a\n', 'h2c', false], echo: [true, true], many: true, streams: 105 });
  });

  it('a large response with backpressure: while the box does not read, the server can write only the windows\' worth', async () => {
    const n = 16 << 20;
    const out = await nodeJson(
      t,
      `
      const http2 = require('http2'); const crypto = require('crypto');
      const client = http2.connect('http://box.test:' + input.port);
      const text = (path) => new Promise((resolve) => {
        const req = client.request({ ':path': path }); let s = '';
        req.setEncoding('utf8'); req.on('data', (d) => (s += d)); req.on('end', () => resolve(s));
      });
      const req = client.request({ ':path': '/big?id=b1&n=' + input.n });
      const hash = crypto.createHash('sha256'); let size = 0; let expected = ''; let paused = null;
      req.on('response', (h) => (expected = h['x-sha']));
      req.on('data', (d) => {
        hash.update(d); size += d.length;
        if (paused !== null) return;
        // Stop reading for a while, and ask (on the same connection) how far the server got.
        req.pause(); paused = 0;
        setTimeout(async () => {
          paused = Number(await text('/written?id=b1'));
          req.resume();
        }, 1000);
      });
      req.on('end', () => {
        console.log(JSON.stringify({ size, sha: hash.digest('hex') === expected, writtenWhilePaused: paused }));
        client.close();
      });`,
      { port: h2cPort, n },
    );
    assert.equal(out.size, n);
    assert.equal(out.sha, true);
    // The stream's window (64 KiB) and what the sockets hold, not 16 MiB.
    assert.ok(out.writtenWhilePaused > 0 && out.writtenWhilePaused < 4 << 20, `written while paused: ${out.writtenWhilePaused}`);
  });

  it('trailers, RST_STREAM, server push, GOAWAY, settings and ping from a client in the box', async () => {
    const out = await nodeJson(
      t,
      `
      const http2 = require('http2');
      const client = http2.connect('http://box.test:' + input.port, { settings: { initialWindowSize: 1 << 20, enablePush: true } });
      const out = {};
      const done = (path) => new Promise((resolve) => {
        const req = client.request({ ':path': path }); const chunks = []; let headers = {}; let trailers = null;
        req.on('response', (h) => (headers = h));
        req.on('trailers', (h) => (trailers = h));
        req.on('data', (d) => chunks.push(d));
        req.on('error', (e) => resolve({ error: e.code, message: e.message, rstCode: req.rstCode }));
        req.on('end', () => resolve({ status: headers[':status'], body: Buffer.concat(chunks).toString(), trailers: trailers && { t: trailers['x-trailer'], c: trailers['x-count'] } }));
      });
      // Not read: the response fills the stream's window, and the reset comes before its end.
      const reset = () => new Promise((resolve) => {
        const req = client.request({ ':path': '/rst' });
        req.on('error', (e) => resolve({ error: e.code, message: e.message, rstCode: req.rstCode }));
      });
      const pushed = new Promise((resolve) => client.on('stream', (stream, headers) => {
        let s = ''; stream.on('push', (h) => (s += h['x-pushed'] + ':'));
        stream.setEncoding('utf8'); stream.on('data', (d) => (s += d)); stream.on('end', () => resolve([headers[':path'], s]));
      }));
      (async () => {
        await new Promise((resolve) => client.on('remoteSettings', resolve));
        out.serverSettings = client.remoteSettings.maxConcurrentStreams;
        out.settingsAck = await new Promise((resolve) => client.settings({ maxHeaderListSize: 40000 }, (err, s) => resolve(err ? err.code : s.maxHeaderListSize)));
        out.clientSettings = JSON.parse((await done('/client-settings')).body).initialWindowSize;
        out.ping = await new Promise((resolve) => client.ping(Buffer.from('pingpong'), (err, ms, payload) => resolve(err ? err.code : [typeof ms, payload.toString()])));
        out.trailers = await done('/trailers');
        out.rst = await reset();
        out.push = [await done('/push'), await pushed];
        const goaway = new Promise((resolve) => client.once('goaway', (code, last, data) => resolve([code, last, data.toString()])));
        out.bye = await done('/goaway');
        out.goaway = await goaway;
        out.after = await done('/late');
        console.log(JSON.stringify(out));
        // As with Node: the server stops reading once it has said GOAWAY and its streams are done, so
        // the connection would wait for it.
        process.exit(0);
      })();`,
      { port: h2cPort },
    );
    assert.deepEqual(out, {
      serverSettings: 77,
      settingsAck: 40000,
      clientSettings: 1 << 20,
      ping: ['number', 'pingpong'],
      trailers: { status: 200, body: 'with trailers', trailers: { t: 'done', c: '3' } },
      rst: { error: 'ERR_HTTP2_STREAM_ERROR', message: 'Stream closed with error code NGHTTP2_INTERNAL_ERROR', rstCode: NGHTTP2_INTERNAL_ERROR },
      push: [{ status: 200, body: 'main body', trailers: null }, ['/pushed', 'yes:pushed body']],
      bye: { status: 200, body: 'bye', trailers: null },
      goaway: [NGHTTP2_NO_ERROR, 9, 'opaque'],
      // A GOAWAY without error closes the session, which then has no streams left: it is destroyed.
      after: { error: 'ERR_HTTP2_INVALID_SESSION', message: 'The session has been destroyed', rstCode: NGHTTP2_INTERNAL_ERROR },
    });
  });

  it('TLS: ALPN chooses h2 for http2.connect and fetch, HTTP/1.1 for https.get (allowHTTP1)', async () => {
    const out = await nodeJson(
      t,
      `
      const http2 = require('http2'); const https = require('https'); const fs = require('fs');
      const ca = fs.readFileSync('/tmp/cert.pem'); const url = 'https://box.test:' + input.port;
      (async () => {
        const out = {};
        const client = http2.connect(url, { ca });
        out.h2 = await new Promise((resolve, reject) => {
          const req = client.request({ ':path': '/' }); let s = '';
          req.setEncoding('utf8'); req.on('data', (d) => (s += d)); req.on('error', reject);
          req.on('end', () => resolve([JSON.parse(s), client.alpnProtocol, client.encrypted, client.socket.getProtocol()]));
        });
        client.close();
        out.fetch = await (await fetch(url + '/f')).json();
        out.https = await new Promise((resolve) => https.get(url + '/h', { ca }, (res) => {
          let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => resolve(JSON.parse(s)));
        }));
        console.log(JSON.stringify(out));
      })().catch((e) => console.log(JSON.stringify({ error: e.code ?? e.cause?.code, message: e.message })));`,
      { port: tlsPort },
      { NODE_EXTRA_CA_CERTS: '/tmp/cert.pem' },
    );
    assert.deepEqual(out, {
      h2: [{ version: '2.0', alpn: 'h2' }, 'h2', true, 'TLSv1.3'],
      fetch: { version: '2.0', alpn: 'h2' },
      https: { version: '1.1', alpn: false },
    });
  });

  /** Runs `script` in the box as a server on `port`, published on this machine's loopback; returns that port and its output. */
  const boxServer = async (port: number, script: string): Promise<{ port: number; done: Promise<string> }> => {
    const ready = `/tmp/ready-${port}`;
    t.kernel.writeFile(
      `/tmp/server-${port}.js`,
      `const http2 = require('http2'); const fs = require('fs'); const crypto = require('crypto');
      ${BODY_JS}
      const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
      const tls = { key: fs.readFileSync('/tmp/key.pem'), cert: fs.readFileSync('/tmp/cert.pem') };
      const listen = (server) => server.listen(${port}, () => fs.writeFileSync('${ready}', ''));
      ${script}`,
      0o644,
    );
    const done = t.exec(['/usr/bin/node', `/tmp/server-${port}.js`], { cwd: '/tmp' }).then((r) => {
      assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
      return r.stdout;
    });
    for (let i = 0; ; i++) {
      try {
        await t.kernel.readFile(ready);
        break;
      } catch {
        if (i > 400) throw new Error(`the box's server on ${port} did not start`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    const bridge = await publish(t.kernel, port, sockets);
    bridges.push(bridge);
    return { port: (bridge.address() as AddressInfo).port, done };
  };

  it('native clients and the box\'s h2c server: 8 MiB each way, concurrent streams, trailers, push, RST_STREAM, GOAWAY', async () => {
    const box = await boxServer(
      19480,
      `const server = http2.createServer({ settings: { maxConcurrentStreams: 33 } });
      server.on('stream', (stream, headers) => {
        const path = headers[':path'];
        if (path === '/upload') {
          // Reads slowly at first: the client must wait for the window.
          const hash = crypto.createHash('sha256'); let n = 0;
          stream.pause(); setTimeout(() => stream.resume(), 500);
          stream.on('data', (d) => { hash.update(d); n += d.length; });
          stream.on('end', () => { stream.respond({ ':status': 200 }); stream.end(n + ' ' + hash.digest('hex')); });
        } else if (path === '/download') {
          const data = body(8 << 20);
          stream.respond({ ':status': 200, 'x-sha': sha(data) });
          stream.end(data);
        } else if (path === '/trailers') {
          stream.respond({ ':status': 200 }, { waitForTrailers: true });
          stream.on('wantTrailers', () => stream.sendTrailers({ 'x-trailer': 'from the box' }));
          stream.end('body');
        } else if (path === '/push') {
          stream.pushStream({ ':path': '/pushed.css' }, (err, push) => {
            push.respond({ ':status': 200, 'content-type': 'text/css' });
            push.end('pushed');
            stream.respond({ ':status': 200 });
            stream.end('page');
          });
        } else if (path === '/rst') {
          stream.respond({ ':status': 200 });
          stream.write(body(4 << 20));
          setTimeout(() => stream.close(${NGHTTP2_CANCEL}), 100);
        } else if (path === '/quit') {
          stream.respond({ ':status': 200 });
          stream.end('bye', () => { stream.session.goaway(0, stream.id, Buffer.from('quit')); server.close(); });
        } else {
          stream.respond({ ':status': 200, 'x-path': path });
          stream.end('hi ' + path);
        }
      });
      listen(server);`,
    );
    const client = http2.connect(`http://127.0.0.1:${box.port}`);
    const req = (headers: http2.OutgoingHttpHeaders, opts?: http2.ClientSessionRequestOptions): http2.ClientHttp2Stream => client.request(headers, opts);
    await new Promise((resolve) => client.on('remoteSettings', resolve));
    assert.equal(client.remoteSettings.maxConcurrentStreams, 33);

    const upload = body(8 << 20);
    const up = req({ ':method': 'POST', ':path': '/upload' }, { endStream: false });
    up.end(upload);
    const [, upText] = await collect(up);
    assert.equal(upText.toString(), `${upload.length} ${sha(upload)}`);

    const [downHeaders, down] = await collect(req({ ':path': '/download' }));
    assert.equal(down.length, 8 << 20);
    assert.equal(sha(down), downHeaders['x-sha']);

    const many = await Promise.all(Array.from({ length: 30 }, (_, i) => collect(req({ ':path': `/p${i}` }))));
    many.forEach(([h, b], i) => assert.deepEqual([h['x-path'], b.toString()], [`/p${i}`, `hi /p${i}`]));

    const [, tb, trailers] = await collect(req({ ':path': '/trailers' }));
    assert.deepEqual([tb.toString(), trailers?.['x-trailer']], ['body', 'from the box']);

    const pushed = new Promise<[string, string]>((resolve) =>
      client.once('stream', (stream, headers) => {
        let s = '';
        stream.on('data', (d: Buffer) => (s += d));
        stream.on('end', () => resolve([String(headers[':path']), s]));
      }),
    );
    const [, page] = await collect(req({ ':path': '/push' }));
    assert.deepEqual([page.toString(), await pushed], ['page', ['/pushed.css', 'pushed']]);

    // Not read, so that the reset comes before the response's end.
    const rst = req({ ':path': '/rst' });
    await new Promise<void>((resolve) => rst.on('close', resolve));
    assert.equal(rst.rstCode, NGHTTP2_CANCEL);

    const goaway = new Promise((resolve) => client.once('goaway', (code, last, data) => resolve([code, last, data.toString()])));
    const [, bye] = await collect(req({ ':path': '/quit' }));
    assert.equal(bye.toString(), 'bye');
    assert.deepEqual(await goaway, [NGHTTP2_NO_ERROR, 71, 'quit']);
    // The GOAWAY closed the session already (close() then takes no callback); the box's server ends it.
    if (!client.destroyed) await new Promise((resolve) => client.once('close', resolve));
    await box.done;
  });

  it('native clients and the box\'s TLS server: h2 by ALPN, and HTTP/1.1 for clients without it (allowHTTP1)', async () => {
    const box = await boxServer(
      19481,
      `let n = 0;
      const server = http2.createSecureServer({ ...tls, allowHTTP1: true }, (req, res) => {
        res.setHeader('x-version', req.httpVersion);
        res.end(JSON.stringify({ version: req.httpVersion, alpn: req.socket.alpnProtocol, path: req.url }));
        if (++n === 2) server.close();
      });
      listen(server);`,
    );
    const client = http2.connect(`https://127.0.0.1:${box.port}`, { ca: BOX_CERT, servername: 'box.test' });
    const [h, b] = await collect(client.request({ ':path': '/two' }));
    assert.equal(h['x-version'], '2.0');
    assert.deepEqual(JSON.parse(b.toString()), { version: '2.0', alpn: 'h2', path: '/two' });
    assert.equal(client.alpnProtocol, 'h2');
    await new Promise<void>((resolve) => client.close(resolve));
    const one = await new Promise<string>((resolve, reject) =>
      httpsGet(`https://127.0.0.1:${box.port}/one`, { ca: BOX_CERT, servername: 'box.test' }, (res) => {
        let s = '';
        res.on('data', (d) => (s += d));
        res.on('end', () => resolve(s));
      }).on('error', reject),
    );
    assert.deepEqual(JSON.parse(one), { version: '1.1', alpn: false, path: '/one' });
    await box.done;
  });

  it('a client and servers in the same box, plaintext and TLS', async () => {
    const out = await nodeJson(
      t,
      `
      const http2 = require('http2'); const fs = require('fs');
      const tls = { key: fs.readFileSync('/tmp/key.pem'), cert: fs.readFileSync('/tmp/cert.pem') };
      const handler = (stream, headers) => { stream.respond({ ':status': 200 }); stream.end(headers[':scheme'] + ' ' + stream.session.alpnProtocol); };
      const round = (server, url, opts) => new Promise((resolve) => server.on('stream', handler).listen(0, () => {
        const client = http2.connect(url + server.address().port, opts);
        const req = client.request({ ':path': '/' }); let s = '';
        req.setEncoding('utf8'); req.on('data', (d) => (s += d));
        req.on('end', () => { client.close(); server.close(); resolve(s); });
      }));
      (async () => {
        const plain = await round(http2.createServer(), 'http://localhost:');
        const secure = await round(http2.createSecureServer(tls), 'https://localhost:', { ca: tls.cert, servername: 'box.test' });
        console.log(JSON.stringify([plain, secure]));
      })();`,
    );
    assert.deepEqual(out, ['http h2c', 'https h2']);
  });

  it('runs HTTP/2 (with backpressure and aligned padding) and TLS over JS Duplex streams (JSStream)', async () => {
    const out = await nodeJson(
      t,
      `
      const assert = require('assert');
      const fs = require('fs');
      const http2 = require('http2');
      const tls = require('tls');
      const { duplexPair } = require('stream');
      (async () => {
        // 1. HTTP/2 over duplexPair with backpressure and drain.
        await new Promise((resolve, reject) => {
          let req;
          const srv = http2.createServer();
          srv.on('stream', async (stream) => {
            try {
              stream.respond({ ':status': 200 });
              req._readableState.highWaterMark = 20;
              stream._writableState.highWaterMark = 20;
              assert.strictEqual(stream.write('A'.repeat(5)), true);
              assert.strictEqual(stream.write('A'.repeat(40)), false);
              const d1 = await new Promise((r) => req.once('data', r));
              const d2 = await new Promise((r) => req.once('data', r));
              assert.strictEqual(d1.length, 5);
              assert.strictEqual(d2.length, 40);
              await new Promise((r) => stream.once('drain', r));
              stream.end('ok');
              const d3 = await new Promise((r) => req.once('data', r));
              assert.strictEqual(d3, 'ok');
              client.close();
              srv.close();
              resolve();
            } catch (e) { reject(e); }
          });
          const [clientSide, serverSide] = duplexPair();
          srv.emit('connection', serverSide);
          const client = http2.connect('http://localhost:80', { createConnection: () => clientSide });
          req = client.request({ ':path': '/' });
          req.setEncoding('utf8');
          req.end();
        });

        // 2. HTTP/2 over duplexPair with PADDING_STRATEGY_ALIGNED preserves chunk boundaries.
        const firstChunkLen = await new Promise((resolve, reject) => {
          const srv = http2.createServer({ paddingStrategy: http2.constants.PADDING_STRATEGY_ALIGNED });
          srv.on('stream', (stream) => { stream.respond({ ':status': 200 }); stream.end('hello'); });
          const [clientSide, serverSide] = duplexPair();
          let first = 0;
          serverSide.once('data', (chunk) => { first = chunk.length; });
          srv.emit('connection', serverSide);
          const client = http2.connect('http://localhost:80', {
            paddingStrategy: http2.constants.PADDING_STRATEGY_ALIGNED,
            createConnection: () => clientSide,
          });
          const req = client.request({ ':path': '/' });
          req.resume();
          req.on('end', () => { client.close(); srv.close(); resolve(first); });
          req.on('error', reject);
          req.end();
        });

        // 3. TLS over duplexPair (JSStreamSocket).
        const tlsEcho = await new Promise((resolve, reject) => {
          const creds = { key: fs.readFileSync('/tmp/key.pem'), cert: fs.readFileSync('/tmp/cert.pem') };
          const [clientSide, serverSide] = duplexPair();
          const s = new tls.TLSSocket(serverSide, { isServer: true, ...creds });
          const c = tls.connect({ socket: clientSide, ca: creds.cert, servername: 'box.test' });
          s.on('data', (d) => s.end('echo:' + d.toString()));
          let got = '';
          c.setEncoding('utf8');
          c.on('data', (d) => (got += d));
          c.on('end', () => resolve(got));
          c.on('error', reject);
          s.on('error', reject);
          c.write('jsstream');
        });

        console.log(JSON.stringify({ firstChunkLen, tlsEcho }));
      })();`,
    );
    assert.deepEqual(out, { firstChunkLen: 24, tlsEcho: 'echo:jsstream' });
  });

  it('completes graceful close when a frame submitted after GOAWAY is dropped by nghttp2', async () => {
    const out = await nodeJson(
      t,
      `
      const http2 = require('http2');
      const fs = require('fs');
      const creds = { key: fs.readFileSync('/tmp/key.pem'), cert: fs.readFileSync('/tmp/cert.pem') };
      const srv = http2.createSecureServer(creds);
      let client;
      const sessClosed = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('server session hung waiting for graceful close')), 3000);
        srv.on('session', (sess) => {
          sess.once('remoteSettings', () => {
            // sess.close() queues GOAWAY + setGracefulClose() and schedules sendPendingData()
            // on the first immediate; our setImmediate runs right after GOAWAY enters TLSWrap's
            // async write (WRITE_IN_PROGRESS), so ORIGIN stays queued in nghttp2 until the next
            // sendPendingData(), where nghttp2 drops it leaving outgoing.length === 0.
            sess.close();
            setImmediate(() => {
              try { sess.origin('https://late.example.com'); } catch {}
            });
          });
          sess.on('close', () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
      });
      srv.listen(0, '127.0.0.1', async () => {
        client = http2.connect('https://127.0.0.1:' + srv.address().port, { ca: creds.cert, servername: 'box.test' });
        client.on('goaway', () => {});
        try {
          const serverClosed = await sessClosed;
          client.destroy();
          await new Promise((r) => srv.close(r));
          console.log(JSON.stringify({ serverClosed }));
        } catch (err) {
          client.destroy();
          srv.close();
          console.error(err.message);
          process.exit(1);
        }
      });`,
    );
    assert.deepEqual(out, { serverClosed: true });
  });
});

const grpcDir = fixtureDir('grpc');
const PROTO = `syntax = "proto3";
package box;
service Echo {
  rpc Unary (Msg) returns (Msg);
  rpc ServerStream (Msg) returns (stream Msg);
  rpc ClientStream (stream Msg) returns (Msg);
  rpc Bidi (stream Msg) returns (stream Msg);
}
message Msg { string text = 1; int32 n = 2; }
`;

describe('Node.js runtime: @grpc/grpc-js over http2', { skip: skip || (!grpcDir && 'needs the grpc fixture (node tools/nodejs/fetch-fixtures.mjs grpc)') }, () => {
  let t: TestKernel;
  const bridges: NetServer[] = [];
  const sockets = new Set<Socket>();
  // This machine's grpc-js, from the same fixture.
  const load = (): { grpc: any; Echo: any } => {
    const req = createRequire(join(grpcDir!, 'package.json'));
    const grpc = req('@grpc/grpc-js');
    const loader = req('@grpc/proto-loader');
    const file = join(grpcDir!, '.echo.proto');
    writeFileSync(file, PROTO);
    return { grpc, Echo: grpc.loadPackageDefinition(loader.loadSync(file)).box.Echo };
  };
  /** The service, as both sides implement it. */
  const SERVICE_JS = `{
    Unary: (call, cb) => cb(null, { text: 'unary ' + call.request.text, n: call.request.n * 2 }),
    ServerStream: (call) => { for (let i = 0; i < call.request.n; i++) call.write({ text: call.request.text + i, n: i }); call.end(); },
    ClientStream: (call, cb) => { const texts = []; call.on('data', (m) => texts.push(m.text)); call.on('end', () => cb(null, { text: texts.join(','), n: texts.length })); },
    Bidi: (call) => { call.on('data', (m) => call.write({ text: m.text.toUpperCase(), n: m.n })); call.on('end', () => call.end()); },
  }`;

  before(() => {
    const network = new DirectBackend({ allowPrivate: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
    t = boot({ kernel: { network, jsExecutables: true } });
    installTree(t.kernel, join(grpcDir!, 'node_modules'), '/app/node_modules');
    t.kernel.writeFile('/app/echo.proto', PROTO, 0o644);
  });
  after(async () => {
    for (const s of sockets) s.destroy();
    for (const b of bridges) await new Promise((resolve) => b.close(resolve));
    t?.stop();
  });

  const BOX_GRPC = `const grpc = require('/app/node_modules/@grpc/grpc-js'); const loader = require('/app/node_modules/@grpc/proto-loader');
    const Echo = grpc.loadPackageDefinition(loader.loadSync('/app/echo.proto')).box.Echo;`;
  /** Calls all four kinds of method on `client`; what came back. */
  const CALLS_JS = `async (client) => {
    const out = {};
    out.unary = await new Promise((resolve) => client.Unary({ text: 'hi', n: 21 }, (err, m) => resolve(err ? err.code : [m.text, m.n])));
    out.server = await new Promise((resolve) => { const got = []; const call = client.ServerStream({ text: 'm', n: 5 });
      call.on('data', (m) => got.push(m.text)); call.on('end', () => resolve(got)); call.on('error', (e) => resolve(e.code)); });
    out.client = await new Promise((resolve) => { const call = client.ClientStream((err, m) => resolve(err ? err.code : [m.text, m.n]));
      for (const t of ['a', 'b', 'c']) call.write({ text: t }); call.end(); });
    out.bidi = await new Promise((resolve) => { const got = []; const call = client.Bidi();
      call.on('data', (m) => got.push(m.text)); call.on('end', () => resolve(got)); call.on('error', (e) => resolve(e.code));
      for (const t of ['x', 'y']) call.write({ text: t, n: 1 }); call.end(); });
    return out;
  }`;
  const EXPECTED = { unary: ['unary hi', 42], server: ['m0', 'm1', 'm2', 'm3', 'm4'], client: ['a,b,c', 3], bidi: ['X', 'Y'] };

  it('a client in the box calls a native server: unary, server, client and bidirectional streaming', async () => {
    const { grpc, Echo } = load();
    const server = new grpc.Server();
    server.addService(Echo.service, eval(`(${SERVICE_JS})`));
    const port: number = await new Promise((resolve, reject) =>
      server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err: Error | null, p: number) => (err ? reject(err) : resolve(p))),
    );
    try {
      const out = await nodeJson(
        t,
        `${BOX_GRPC}
        const client = new Echo('box.test:' + input.port, grpc.credentials.createInsecure());
        (${CALLS_JS})(client).then((out) => { client.close(); console.log(JSON.stringify(out)); });`,
        { port },
      );
      assert.deepEqual(out, EXPECTED);
    } finally {
      server.forceShutdown();
    }
  });

  it('a native client calls a server in the box: unary, server, client and bidirectional streaming', async () => {
    const ready = '/tmp/grpc-ready';
    t.kernel.writeFile(
      '/tmp/grpc-server.js',
      `${BOX_GRPC}
      const server = new grpc.Server();
      server.addService(Echo.service, ${SERVICE_JS});
      server.bindAsync('0.0.0.0:19490', grpc.ServerCredentials.createInsecure(), (err) => {
        if (err) throw err;
        require('fs').writeFileSync('${ready}', '');
      });`,
      0o644,
    );
    const proc = await t.kernel.spawn({ path: '/usr/bin/node', argv: ['node', '/tmp/grpc-server.js'], cwd: '/tmp' });
    for (let i = 0; ; i++) {
      try {
        await t.kernel.readFile(ready);
        break;
      } catch {
        if (i > 400) throw new Error('the box\'s gRPC server did not start');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    const bridge = await publish(t.kernel, 19490, sockets);
    bridges.push(bridge);
    const { grpc, Echo } = load();
    const client = new Echo(`127.0.0.1:${(bridge.address() as AddressInfo).port}`, grpc.credentials.createInsecure());
    try {
      assert.deepEqual(await eval(`(${CALLS_JS})`)(client), EXPECTED);
    } finally {
      client.close();
      t.kernel.sendSignal(proc, 15);
      await t.kernel.waitExit(proc);
    }
  });
});
