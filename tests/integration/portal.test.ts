// Portals from the embedder's side: streamed HTTP responses, raw connections
// and WebSockets to servers in the box (the bundled httpd, and servers the
// test writes on the kernel's sockets to produce unusual responses).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Socket } from '../../src/kernel/net/socket.ts';
import { bootH5Box, installFile, type H5Box, type Kernel } from '../../src/node/index.ts';
import * as A from '../../src/shared/abi.ts';
import { USERLAND_DIR } from './helpers.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const PORT = 8090;

async function until(what: string, test: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await test())) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Reads a stream to its end. */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text;
}

/** A server written on the kernel's sockets: `handle` answers each request head. */
function fakeServer(kernel: Kernel, port: number, handle: (conn: Socket, head: string) => Promise<void>): { requests: string[]; close(): void } {
  const listener = new Socket(kernel.net, A.AF_INET, A.SOCK_STREAM, 0, 0).ref();
  listener.bind(null as never, { family: A.AF_INET, addr: '0.0.0.0', port });
  listener.listen(8);
  const requests: string[] = [];
  void (async () => {
    for (;;) {
      let conn: Socket;
      try {
        conn = (await listener.accept(null)).ref();
      } catch {
        return;
      }
      let head = '';
      while (!head.includes('\r\n\r\n')) {
        const { data } = await conn.recv(null, 65536, 0);
        if (!data.byteLength) break;
        head += decoder.decode(data);
      }
      const length = Number(/\r\ncontent-length: (\d+)/i.exec(head)?.[1] ?? 0);
      while (head.length - head.indexOf('\r\n\r\n') - 4 < length) {
        const { data } = await conn.recv(null, 65536, 0);
        if (!data.byteLength) break;
        head += decoder.decode(data);
      }
      requests.push(head);
      await handle(conn, head);
    }
  })();
  return { requests, close: () => listener.closeFromHost() };
}

function send(conn: Socket, ...parts: string[]): Promise<number[]> {
  return Promise.all(parts.map((p) => conn.send(null, encoder.encode(p), 0, null)));
}

describe('portals: streams and WebSockets', () => {
  let box: H5Box;
  let kernel: Kernel;
  let log = '';
  before(async () => {
    ({ box, kernel } = bootH5Box());
    installFile(kernel, join(USERLAND_DIR, 'bin', 'toolbox.wasm'), '/bin/toolbox');
    for (const name of JSON.parse(readFileSync(join(USERLAND_DIR, 'applets.json'), 'utf8')) as string[]) {
      kernel.symlink('toolbox', `/bin/${name}`);
    }
    await box.writeFile('/srv/index.html', '<p>static</p>');
    box.run('/bin/toolbox', ['httpd', '-p', String(PORT), '/srv'], { onStdout: (d) => (log += decoder.decode(d)) });
    await until('httpd', () => log.includes('serving /srv'));
  });
  after(() => box.shutdown());

  /** httpd processes: the server and the children streaming responses. */
  const servers = async (): Promise<number> =>
    (await box.processes()).filter((p) => p.argv[1] === 'httpd' && p.state !== 'zombie').length;

  it('streams a chunked response as the server writes it', async () => {
    const t0 = performance.now();
    const res = await box.fetch(PORT, { path: '/_stream?n=4&ms=200', stream: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.find(([n]) => /transfer-encoding/i.test(n)), undefined);
    const arrivals: { at: number; text: string }[] = [];
    for await (const chunk of res.body) arrivals.push({ at: Math.round(performance.now() - t0), text: decoder.decode(chunk) });
    assert.equal(arrivals.map((a) => a.text).join(''), 'chunk 0\nchunk 1\nchunk 2\nchunk 3\n');
    assert.ok(arrivals.length >= 4, JSON.stringify(arrivals));
    // The first chunk came long before the last one was written.
    assert.ok(arrivals[arrivals.length - 1].at - arrivals[0].at >= 450, JSON.stringify(arrivals));
    await until('the stream to end', () => log.includes('/_stream: done'));
  });

  it('keeps the buffered fetch, and serves large chunked bodies and server-sent events', async () => {
    const plain = await box.fetch(PORT, { path: '/index.html' });
    assert.equal(plain.status, 200);
    assert.equal(decoder.decode(plain.body), '<p>static</p>');
    assert.ok(plain.headers.some(([n, v]) => n === 'Content-Length' && v === '13'));
    const big = await box.fetch(PORT, { path: '/_stream?n=3&ms=0&size=100000' });
    assert.equal(big.body.byteLength, 300000);
    assert.equal(big.body[0], 'a'.charCodeAt(0));
    assert.equal(big.body[299998], 'c'.charCodeAt(0));
    const events = await box.fetch(PORT, { path: '/_events?n=3&ms=10' });
    assert.match(decoder.decode(events.body), /id: 0\ndata: event 0\n\n.*id: 2\ndata: event 2\n\nevent: done\ndata: bye\n\n$/s);
    const head = await box.fetch(PORT, { path: '/index.html', method: 'HEAD' });
    assert.equal(head.body.byteLength, 0);
    assert.ok(head.headers.some(([n, v]) => n === 'Content-Length' && v === '13'));
  });

  it('applies back-pressure: the server waits for a slow reader', async () => {
    const size = 8 << 20;
    const res = await box.fetch(PORT, { path: `/_bytes?n=${size}`, stream: true });
    const reader = res.body.getReader();
    let received = (await reader.read()).value?.byteLength ?? 0;
    await sleep(300);
    assert.doesNotMatch(log, /\/_bytes: sent/);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
    }
    assert.equal(received, size);
    await until('the server to finish', () => log.includes(`/_bytes: sent ${size} bytes`));
  });

  it('closes the connection in the box when the reader cancels or aborts', async () => {
    // Only the server itself: the children of earlier tests are gone.
    const before = 1;
    await until('earlier children to exit', async () => (await servers()) === before);
    const res = await box.fetch(PORT, { path: '/_stream?n=100&ms=50', stream: true });
    const reader = res.body.getReader();
    assert.equal(decoder.decode((await reader.read()).value), 'chunk 0\n');
    await until('a streaming child', async () => (await servers()) === before + 1);
    await reader.cancel();
    await until('the server to notice', () => /\/_stream: client went away after \d+ chunks/.test(log));
    await until('the child to exit', async () => (await servers()) === before);

    // Aborted while waiting for the head (a long poll).
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    await assert.rejects(box.fetch(PORT, { path: '/_events?delay=400', stream: true, signal: abort.signal }), { name: 'AbortError' });
    await until('the server to notice', () => log.includes('/_events: client went away after 0 events'));
    // And while reading the body.
    const abort2 = new AbortController();
    const res2 = await box.fetch(PORT, { path: '/_stream?n=100&ms=50', stream: true, signal: abort2.signal });
    const reader2 = res2.body.getReader();
    await reader2.read();
    abort2.abort();
    await assert.rejects(reader2.read(), { name: 'AbortError' });
    await until('the children to exit', async () => (await servers()) === before);
  });

  it('opens raw connections', async () => {
    const conn = await box.connect(PORT);
    const writer = conn.writable.getWriter();
    await writer.write(encoder.encode('GET /index.html HTTP/1.0\r\n\r\n'));
    await writer.close();
    const text = await readAll(conn.readable);
    assert.match(text, /^HTTP\/1\.1 200 OK\r\n[^]*\r\n\r\n<p>static<\/p>$/);
    await conn.closed;
    await assert.rejects(box.connect(PORT + 1), { code: 'ECONNREFUSED' });
  });

  it('speaks WebSocket: handshake, subprotocol, text, binary, ping, fragments, close', async () => {
    const ws = box.webSocket(PORT, '/_ws', ['chat', 'superchat']);
    ws.binaryType = 'arraybuffer';
    const messages: (string | ArrayBuffer)[] = [];
    const events: string[] = [];
    ws.onmessage = (e) => messages.push(e.data);
    ws.addEventListener('error', () => events.push('error'));
    assert.equal(ws.readyState, ws.CONNECTING);
    assert.throws(() => ws.send('too early'), { name: 'InvalidStateError' });
    await new Promise((resolve) => (ws.onopen = resolve));
    assert.equal(ws.protocol, 'chat');
    assert.equal(ws.readyState, 1);

    const big = new Uint8Array(100000).map((_, i) => i % 251);
    ws.send('hello');
    ws.send(big);
    ws.send(new Blob(['blob!']));
    ws.send('/ping abc');
    ws.send('/frag');
    assert.ok(ws.bufferedAmount > 100000);
    await until('the echoes', () => messages.length === 6);
    assert.equal(ws.bufferedAmount, 0);
    assert.equal(messages[0], 'hello');
    assert.deepEqual(new Uint8Array(messages[1] as ArrayBuffer), big);
    assert.equal(decoder.decode(messages[2] as ArrayBuffer), 'blob!');
    // The client answered the server's pings by itself, also between fragments.
    assert.deepEqual(messages.slice(3).sort(), ['fragmented', 'pong: abc', 'pong: between']);

    const closed = new Promise<CloseEvent>((resolve) => (ws.onclose = resolve));
    ws.close(4000, 'done here');
    assert.equal(ws.readyState, ws.CLOSING);
    const ev = await closed;
    assert.deepEqual([ev.code, ev.reason, ev.wasClean, ws.readyState], [4000, 'done here', true, 3]);
    assert.deepEqual(events, []);
    await until('the server log', () => log.includes('/_ws: closed (4000)'));
  });

  it('reports how a WebSocket ends: by the server, abruptly, or failing', async () => {
    const outcome = async (ws: EventTarget & { send(d: string): void }, message?: string): Promise<string> => {
      const seen: string[] = [];
      ws.addEventListener('error', () => seen.push('error'));
      if (message) ws.addEventListener('open', () => ws.send(message));
      const ev = await new Promise<CloseEvent>((resolve) => ws.addEventListener('close', (e) => resolve(e as CloseEvent)));
      return [...seen, ev.code, ev.reason, ev.wasClean].join(' ');
    };
    assert.equal(await outcome(box.webSocket(PORT, '/_ws'), '/close 4001 server says bye'), '4001 server says bye true');
    assert.equal(await outcome(box.webSocket(PORT, '/_ws'), '/bye'), '1006  false');
    // Not a WebSocket server, and no server at all.
    assert.equal(await outcome(box.webSocket(PORT, '/index.html')), 'error 1006  false');
    assert.equal(await outcome(box.webSocket(PORT + 1, '/')), 'error 1006  false');
    // Closed while connecting.
    const early = box.webSocket(PORT, '/_ws');
    const result = outcome(early);
    early.close();
    assert.equal(await result, 'error 1006  false');

    assert.throws(() => box.webSocket(PORT, '/_ws', ['a', 'a']), { name: 'SyntaxError' });
    assert.throws(() => box.webSocket(PORT, '/_ws', 'bad token'), { name: 'SyntaxError' });
    const ws = box.webSocket(PORT, '/_ws');
    assert.throws(() => ws.close(1001), { name: 'InvalidAccessError' });
    assert.throws(() => ws.close(1000, 'x'.repeat(124)), { name: 'SyntaxError' });
    ws.close();
  });

  describe('responses that the bundled server does not produce', () => {
    const port = 9100;
    let server: ReturnType<typeof fakeServer>;
    /** What the server sends for each request path; the connection stays open unless `close`. */
    const answers: Record<string, { parts: string[]; close?: boolean }> = {
      '/keepalive': { parts: ['HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello'] },
      '/chunked': {
        parts: ['HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nX-A: 1\r\n\r\n4;ext=1\r\nWi', 'ki\r\n5\r\npedia\r\n', '0\r\nX-Trailer: t\r\n\r\n'],
      },
      '/interim': {
        parts: ['HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n', 'HTTP/1.1 201 Created\r\nContent-Length: 2\r\n\r\nok'],
      },
      '/204': { parts: ['HTTP/1.1 204 No Content\r\n\r\n'] },
      '/304': { parts: ['HTTP/1.1 304 Not Modified\r\nETag: "x"\r\n\r\n'] },
      '/head': { parts: ['HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n'] },
      '/close': { parts: ['HTTP/1.0 200 OK\r\n\r\nuntil ', 'the end'], close: true },
      '/truncated': { parts: ['HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc'], close: true },
      '/switch': { parts: ['HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\n\r\n'] },
    };
    before(() => {
      server = fakeServer(kernel, port, async (conn, head) => {
        const answer = answers[/^\S+ (\S+)/.exec(head)?.[1] ?? ''] ?? { parts: ['HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n'] };
        for (const part of answer.parts) {
          await send(conn, part);
          await sleep(5);
        }
        if (answer.close) conn.closeFromHost();
      });
    });
    after(() => server.close());

    it('ends bodies by their length or chunking, not by the connection closing', async () => {
      const keep = await box.fetch(port, { path: '/keepalive' });
      assert.equal(decoder.decode(keep.body), 'hello');
      const chunked = await box.fetch(port, { path: '/chunked' });
      assert.equal(decoder.decode(chunked.body), 'Wikipedia');
      assert.deepEqual(chunked.headers, [['X-A', '1']]);
      const interim = await box.fetch(port, { path: '/interim' });
      assert.deepEqual([interim.status, interim.statusText, decoder.decode(interim.body)], [201, 'Created', 'ok']);
      const closeDelimited = await box.fetch(port, { path: '/close' });
      assert.equal(decoder.decode(closeDelimited.body), 'until the end');
    });

    it('has no body for 204, 304 and HEAD', async () => {
      for (const path of ['/204', '/304']) {
        const res = await box.fetch(port, { path, stream: true });
        assert.equal(await readAll(res.body), '');
      }
      const head = await box.fetch(port, { path: '/head', method: 'HEAD' });
      assert.deepEqual([head.body.byteLength, head.headers], [0, [['Content-Length', '1000']]]);
    });

    it('reports truncated bodies and unasked protocol switches', async () => {
      await assert.rejects(box.fetch(port, { path: '/truncated' }), { code: 'ECONNRESET' });
      await assert.rejects(box.fetch(port, { path: '/switch' }), /switched protocols/);
    });

    it('forwards the request without hop-by-hop headers, with its body', async () => {
      await box.fetch(port, {
        path: '/post?x=1',
        method: 'POST',
        headers: { 'X-Test': 'yes', Connection: 'keep-alive', Upgrade: 'websocket', Host: 'example.com' },
        body: 'payload',
      });
      const request = server.requests[server.requests.length - 1];
      assert.equal(
        request,
        'POST /post?x=1 HTTP/1.1\r\nHost: localhost:9100\r\nX-Test: yes\r\nAccept-Encoding: identity\r\n' +
          'Connection: close\r\nContent-Length: 7\r\n\r\npayload',
      );
    });
  });
});
