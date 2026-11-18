// Public portals under Node: a box shares its servers through an in-process
// relay (relay/server.ts) with box.share(), and HTTP clients on this machine
// reach them at the shares' URLs (the relay's port, the share's Host): the
// toolbox's httpd (pages, chunked responses, server-sent events, a large
// download read slowly, a WebSocket echo), a server on the kernel's sockets
// that takes POST bodies, and BusyBox's httpd when demo/apps has it.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { startRelay, type Relay } from '../../relay/server.ts';
import { Socket } from '../../src/kernel/net/socket.ts';
import { bootH5Box, installFile, type H5Box, type Kernel, type PortalShare } from '../../src/node/index.ts';
import * as A from '../../src/shared/abi.ts';
import { APPS_DIR, USERLAND_DIR, hasApp } from './helpers.ts';

const TOKEN = 'integration';
const decoder = new TextDecoder();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(what: string, test: () => boolean | Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await test())) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A request to a share, through the relay; the response arrives as it is sent. */
function send(relay: Relay, share: PortalShare, path: string, opts: { method?: string; body?: Buffer } = {}): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: relay.port,
      path,
      method: opts.method ?? 'GET',
      headers: { host: new URL(share.url).host, ...(opts.body && { 'content-length': opts.body.length }) },
      agent: false,
    });
    req.on('response', resolve).on('error', reject);
    req.end(opts.body);
  });
}

/** The chunks of a response body with the time each arrived (ms after the first). */
async function arrivals(res: IncomingMessage): Promise<{ at: number; text: string }[]> {
  const out: { at: number; text: string }[] = [];
  const t0 = performance.now();
  for await (const chunk of res) out.push({ at: Math.round(performance.now() - t0), text: decoder.decode(chunk as Buffer) });
  return out;
}

async function text(res: IncomingMessage): Promise<string> {
  return (await arrivals(res)).map((a) => a.text).join('');
}

/** A server on the kernel's sockets: answers a POST with the length and SHA-256 of its body. */
function postServer(kernel: Kernel, port: number): () => void {
  const listener = new Socket(kernel.net, A.AF_INET, A.SOCK_STREAM, 0, 0).ref();
  listener.bind(null as never, { family: A.AF_INET, addr: '0.0.0.0', port });
  listener.listen(8);
  void (async () => {
    for (;;) {
      const conn = await listener.accept(null).then((c) => c.ref(), () => null);
      if (!conn) return;
      let data = Buffer.alloc(0);
      let end = -1;
      while (end < 0 || data.length < end + Number(/\r\ncontent-length: (\d+)/i.exec(data.toString('latin1'))?.[1] ?? 0)) {
        const { data: chunk } = await conn.recv(null, 65536, 0);
        if (!chunk.byteLength) break;
        data = Buffer.concat([data, chunk]);
        end = data.indexOf('\r\n\r\n') < 0 ? -1 : data.indexOf('\r\n\r\n') + 4;
      }
      const body = data.subarray(end);
      const reply = `${data.toString('latin1').split(' ')[0]} ${body.length} ${createHash('sha256').update(body).digest('hex')}`;
      await conn.send(null, new TextEncoder().encode(`HTTP/1.1 200 OK\r\nContent-Length: ${reply.length}\r\nConnection: close\r\n\r\n${reply}`), 0, null);
      conn.closeFromHost();
    }
  })();
  return () => listener.closeFromHost();
}

describe('public portals through a relay', () => {
  let relay: Relay;
  let box: H5Box;
  let kernel: Kernel;
  let log = '';
  let stopPost: () => void;
  let web: PortalShare;
  const busybox = hasApp('busybox');
  before(async () => {
    relay = await startRelay({ port: 0, token: TOKEN });
    ({ box, kernel } = bootH5Box());
    installFile(kernel, join(USERLAND_DIR, 'bin', 'toolbox.wasm'), '/bin/toolbox');
    await box.writeFile('/srv/web/index.html', '<!doctype html><title>shared</title>');
    box.run('/bin/toolbox', ['httpd', '-p', '8080', '/srv/web'], { onStdout: (d) => (log += decoder.decode(d)) });
    stopPost = postServer(kernel, 8081);
    if (busybox) {
      installFile(kernel, join(APPS_DIR, 'busybox.wasm'), '/usr/bin/busybox');
      await box.writeFile('/srv/bb/index.html', 'from busybox httpd\n');
      box.run('/usr/bin/busybox', ['httpd', '-f', '-p', '8082', '-h', '/srv/bb']);
    }
    await until('httpd', () => log.includes('serving /srv/web'));
    web = await box.share(8080, { relay: `ws://127.0.0.1:${relay.port}/${TOKEN}/` });
  });
  after(async () => {
    stopPost();
    box.shutdown();
    await relay.close();
  });

  it('serves a page at the share URL', async () => {
    assert.match(web.url, new RegExp(`^http://[a-z2-7]{32}\\.localhost:${relay.port}/$`));
    const res = await send(relay, web, '/');
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(await text(res), '<!doctype html><title>shared</title>');
  });

  it('streams a chunked response and server-sent events piece by piece', async () => {
    const res = await send(relay, web, '/_stream?n=4&ms=200');
    assert.equal(res.headers['transfer-encoding'], 'chunked');
    const chunks = await arrivals(res);
    assert.equal(chunks.map((c) => c.text).join(''), 'chunk 0\nchunk 1\nchunk 2\nchunk 3\n');
    assert.ok(chunks.at(-1)!.at - chunks[0].at >= 500, JSON.stringify(chunks));
    const events = await send(relay, web, '/_events?n=3&ms=200');
    assert.equal(events.headers['content-type'], 'text/event-stream');
    const got = await arrivals(events);
    assert.match(got.map((c) => c.text).join(''), /id: 0\ndata: event 0\n\n.*id: 2\ndata: event 2\n\nevent: done\ndata: bye\n\n$/s);
    assert.ok(got.length >= 3 && got.at(-1)!.at - got[0].at >= 350, JSON.stringify(got));
  });

  it('holds back a large download while the client does not read, then delivers it whole', async () => {
    const size = 64 << 20;
    log = '';
    const res = await send(relay, web, `/_bytes?n=${size}`);
    let received = 0;
    let wrong = 0;
    res.on('data', (chunk: Buffer) => {
      for (let i = 0; i < chunk.length; i += 4099) if (chunk[i] !== 97 + ((received + i) % 26)) wrong++;
      received += chunk.length;
      if (received >= 1 << 20 && received - chunk.length < 1 << 20) res.pause();
    });
    await until('the first MiB', () => res.isPaused());
    await sleep(1500);
    // Buffers along the way are full: the server waits.
    assert.doesNotMatch(log, /\/_bytes: sent/);
    const t0 = performance.now();
    res.resume();
    await once(res, 'end');
    console.log(`  64 MiB through the relay in ${Math.round(performance.now() - t0)} ms after the pause`);
    assert.equal(received, size);
    assert.equal(wrong, 0);
    await until('the server to finish', () => log.includes(`/_bytes: sent ${size} bytes`));
  });

  it('carries a WebSocket', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/_ws`, { headers: { host: new URL(web.url).host } });
    await once(ws, 'open');
    const got: string[] = [];
    ws.on('message', (data: Buffer, binary: boolean) => got.push(binary ? `${data.length} bytes` : String(data)));
    ws.send('hello');
    ws.send(Buffer.alloc(200000, 1));
    await until('two echoes', () => got.length === 2);
    assert.deepEqual(got, ['hello', '200000 bytes']);
    ws.close(1000);
    assert.equal((await once(ws, 'close'))[0], 1000);
  });

  it('serves two shares at once, and a POST with a body', async () => {
    const post = await box.share(8081, { relay: `ws://127.0.0.1:${relay.port}/${TOKEN}/` });
    const bb = busybox ? await box.share(8082, { relay: `ws://127.0.0.1:${relay.port}/${TOKEN}/` }) : null;
    const payload = Buffer.alloc(3 << 20, 7);
    const [page, posted, fromBusybox] = await Promise.all([
      send(relay, web, '/').then(text),
      send(relay, post, '/upload', { method: 'POST', body: payload }).then(text),
      bb ? send(relay, bb, '/').then(text) : null,
    ]);
    assert.equal(page, '<!doctype html><title>shared</title>');
    assert.equal(posted, `POST ${payload.length} ${createHash('sha256').update(payload).digest('hex')}`);
    if (bb) assert.equal(fromBusybox, 'from busybox httpd\n');
    post.close();
    bb?.close();
  });

  it('answers 404 once a share is closed, and for an unknown id', async () => {
    const unknown = { url: `http://${'a'.repeat(32)}.localhost:${relay.port}/` } as PortalShare;
    const res = await send(relay, unknown, '/');
    assert.equal(res.statusCode, 404);
    assert.equal(await text(res), 'no such share\n');
    web.close();
    assert.equal(web.state, 'closed');
    const gone = await send(relay, web, '/');
    assert.equal(gone.statusCode, 404);
    await text(gone);
    assert.equal(relay.shares, 0);
  });
});
