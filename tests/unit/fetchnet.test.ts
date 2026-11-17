// The fetch network (src/kernel/net/fetch*.ts): HTTP/1.1 parsing and
// framing, the header rules, certificates, WebSocket frames, and the bridge
// itself driven through a fake socket with a fake fetch() and WebSocket.

import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { describe, it } from 'node:test';
import type { NetConnection, NetSink } from '../../src/kernel/net/backend.ts';
import { CertAuthority } from '../../src/kernel/net/certs.ts';
import { FetchBackend, type FetchFunction, type FetchNetOptions, type WebSocketLike } from '../../src/kernel/net/fetch.ts';
import { RequestParser, chunk, responseHead, textResponse, type Parsed } from '../../src/kernel/net/fetch-http.ts';
import {
  hostMatches,
  injectionFor,
  needsPreflight,
  proxied,
  requestHeaders,
  requestRule,
  responseHeaders,
  withInjection,
} from '../../src/kernel/net/fetch-rules.ts';
import { RouteBackend } from '../../src/kernel/net/route.ts';
import { fetchSources, framePolicy } from '../../src/frame/protocol.ts';
import { OP_BINARY, OP_TEXT, encodeFrame, parseClientFrame } from '../../src/shared/wsframe.ts';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

function parseAll(parser: RequestParser): Parsed[] {
  const out: Parsed[] = [];
  for (let ev = parser.next(); ev; ev = parser.next()) out.push(ev);
  return out;
}

describe('fetch network: HTTP/1.1 requests', () => {
  it('parses heads, bodies by length and by chunks, and pipelined requests', () => {
    const p = new RequestParser();
    p.push(enc('\r\nGET /a?b=1 HTTP/1.1\r\nHost: x\r\nAccept: */*\r\n\r\nPOST /up HTTP/1.1\r\nContent-Length: 5\r\n\r\nhel'));
    const evs = parseAll(p);
    assert.equal(evs.length, 4);
    assert.deepEqual(evs[0].kind === 'head' && [evs[0].head.method, evs[0].head.target, evs[0].head.keepAlive, evs[0].head.body], ['GET', '/a?b=1', true, 0]);
    assert.deepEqual(evs[1], { kind: 'end' });
    assert.equal(evs[2].kind === 'head' && evs[2].head.body, 5);
    assert.equal(evs[3].kind === 'body' && dec(evs[3].data), 'hel');
    p.push(enc('lo'));
    const rest = parseAll(p);
    assert.deepEqual(rest.map((e) => e.kind), ['body', 'end']);

    const c = new RequestParser();
    c.push(enc('PUT /c HTTP/1.1\r\nTransfer-Encoding: gzip, chunked\r\nExpect: 100-continue\r\n\r\n4;ext=1\r\nWiki\r\n'));
    const first = parseAll(c);
    assert.equal(first[0].kind === 'head' && first[0].head.expectContinue, true);
    assert.equal(first[0].kind === 'head' && first[0].head.body, 'chunked');
    c.push(enc('5\r\npedia\r\n0\r\nX-Trailer: 1\r\n\r\nGET / HTTP/1.0\r\n\r\n'));
    const more = parseAll(c);
    const text = [...first, ...more].filter((e) => e.kind === 'body').map((e) => (e.kind === 'body' ? dec(e.data) : '')).join('');
    assert.equal(text, 'Wikipedia');
    const http10 = more.find((e) => e.kind === 'head');
    assert.equal(http10?.kind === 'head' && http10.head.keepAlive, false);
  });

  it('knows keep-alive, upgrades, and refuses what is not well-formed', () => {
    const head = (text: string): Parsed | null => {
      const p = new RequestParser();
      p.push(enc(text));
      return p.next();
    };
    const keep = head('GET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n');
    assert.equal(keep?.kind === 'head' && keep.head.keepAlive, true);
    const close = head('GET / HTTP/1.1\r\nConnection: close\r\n\r\n');
    assert.equal(close?.kind === 'head' && close.head.keepAlive, false);
    const ws = head('GET /ws HTTP/1.1\r\nUpgrade: websocket\r\nConnection: keep-alive, Upgrade\r\n\r\n');
    assert.equal(ws?.kind === 'head' && ws.head.upgrade, true);
    assert.deepEqual(head('SSH-2.0-OpenSSH_9.6\r\n'), { kind: 'error', status: 0, message: 'not HTTP' });
    assert.deepEqual(head('\x16\x03\x01'), { kind: 'error', status: 0, message: 'not HTTP' });
    assert.equal(head('GET / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n')?.kind, 'error');
    assert.equal(head('POST / HTTP/1.1\r\nTransfer-Encoding: gzip\r\n\r\n')?.kind, 'error');
    assert.equal(head('GET / HTTP/1.1\r\nBad Header\r\n\r\n')?.kind, 'error');
    const big = new RequestParser();
    big.push(enc('GET / HTTP/1.1\r\nX: ' + 'a'.repeat(70000)));
    assert.deepEqual(big.next(), { kind: 'error', status: 431, message: 'request head too large' });
  });

  it('writes response heads and chunks', () => {
    assert.equal(
      dec(responseHead(200, '', [['Content-Type', 'text/plain']], 'chunked', true)),
      'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n',
    );
    assert.equal(dec(responseHead(404, 'Gone Fishing', [], 'close', true)), 'HTTP/1.1 404 Gone Fishing\r\nConnection: close\r\n\r\n');
    assert.equal(dec(chunk(enc('x'.repeat(26)))), `1a\r\n${'x'.repeat(26)}\r\n`);
    assert.equal(dec(chunk(new Uint8Array(0))), '0\r\n\r\n');
    assert.match(dec(textResponse(502, 'nope')), /^HTTP\/1\.1 502 Bad Gateway\r\n.*Content-Length: 5\r\nConnection: close\r\n\r\nnope\n$/s);
  });
});

describe('fetch network: header rules', () => {
  it('drops framing, forbidden and noisy headers, keeps the meaningful ones', () => {
    const npm: [string, string][] = [
      ['user-agent', 'npm/11.6.2 node/v26.13.1 linux x64 workspaces/false'],
      ['npm-command', 'install'],
      ['npm-scope', ''],
      ['pacote-version', '21.0.0'],
      ['accept', 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*'],
      ['accept-encoding', 'gzip,deflate'],
      ['connection', 'keep-alive'],
      ['authorization', 'Bearer x'],
      ['if-none-match', '"abc"'],
      ['Host', 'registry.npmjs.org'],
    ];
    assert.deepEqual(requestHeaders(npm), [
      ['accept', 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*'],
      ['authorization', 'Bearer x'],
    ]);
    const git: [string, string][] = [
      ['Git-Protocol', 'version=2'],
      ['Pragma', 'no-cache'],
      ['Content-Type', 'application/x-git-upload-pack-request'],
      ['Accept-Language', 'en-US, *;q=0.9'],
    ];
    assert.deepEqual(requestHeaders(git).map(([n]) => n), ['Git-Protocol', 'Content-Type', 'Accept-Language']);
    for (const [name, rule] of Object.entries({ 'Sec-Fetch-Mode': 'browser', 'Proxy-Authorization': 'browser', Cookie: 'browser', Expect: 'hop', 'Cache-Control': 'noise', Range: 'keep', 'X-Api-Key': 'keep' })) {
      assert.equal(requestRule(name), rule, name);
    }
    assert.deepEqual(
      responseHeaders([
        ['content-type', 'application/json'],
        ['content-encoding', 'gzip'],
        ['content-length', '12'],
        ['set-cookie', 'a=b'],
        ['etag', '"x"'],
        ['alt-svc', 'h3=":443"'],
      ]),
      [
        ['content-type', 'application/json'],
        ['etag', '"x"'],
      ],
    );
  });

  it('knows which requests cost a preflight', () => {
    const npmAccept: [string, string] = ['accept', 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*'];
    assert.equal(needsPreflight('GET', [npmAccept]), false);
    assert.equal(needsPreflight('GET', [['accept-language', 'en-US,en;q=0.9']]), false);
    assert.equal(needsPreflight('POST', [['content-type', 'text/plain;charset=UTF-8']]), false);
    assert.equal(needsPreflight('POST', [['content-type', 'application/json']]), true);
    assert.equal(needsPreflight('GET', [['authorization', 'Bearer x']]), true);
    assert.equal(needsPreflight('GET', [['accept', 'text/html (x)']]), true);
    assert.equal(needsPreflight('PUT', []), true);
    assert.equal(needsPreflight('GET', [['range', 'bytes=0-99']]), false);
  });

  it('matches hosts, builds proxy URLs, and adds headers outside the box', async () => {
    assert.ok(hostMatches('registry.npmjs.org', 'Registry.NPMJS.org'));
    assert.ok(hostMatches('*.example.com', 'a.b.example.com'));
    assert.ok(!hostMatches('*.example.com', 'example.com'));
    assert.ok(!hostMatches('*.example.com', 'badexample.com'));
    assert.ok(hostMatches('*', 'anything'));
    assert.equal(proxied('https://p.example/?url={url}', 'https://a/b?c=d'), 'https://p.example/?url=https%3A%2F%2Fa%2Fb%3Fc%3Dd');
    assert.equal(proxied('https://p.example/', 'https://a/b'), 'https://p.example/https://a/b');

    const rules = { 'api.example.com': { Authorization: 'Bearer secret' } };
    assert.deepEqual(injectionFor(rules, 'https://api.example.com/v1'), { Authorization: 'Bearer secret' });
    assert.equal(injectionFor(rules, 'http://api.example.com/v1'), null, 'never over plain HTTP');
    assert.equal(injectionFor(rules, 'https://other.example.com/'), null);
    const seen: RequestInit[] = [];
    const f = withInjection(async (_url: string, init: RequestInit) => {
      seen.push(init);
      return null;
    }, rules);
    await f('https://api.example.com/v1', { headers: [['Accept', '*/*']], redirect: 'follow' });
    await f('https://other.example.com/', { headers: [['Accept', '*/*']], redirect: 'follow' });
    assert.equal(new Headers(seen[0].headers).get('authorization'), 'Bearer secret');
    assert.equal(seen[0].redirect, 'manual');
    assert.equal(new Headers(seen[1].headers).get('authorization'), null);
    assert.equal(seen[1].redirect, 'follow');
  });
});

describe('fetch network: certificates and frames', () => {
  it('makes an authority and certificates that verify', async () => {
    const ca = await CertAuthority.create();
    const caCert = new X509Certificate(ca.cert);
    assert.equal(caCert.ca, true);
    assert.match(ca.hash, /^[0-9a-f]{8}$/);
    const leaf = new X509Certificate((await ca.issue('registry.npmjs.org')).cert);
    assert.ok(leaf.verify(caCert.publicKey));
    assert.ok(leaf.checkIssued(caCert));
    assert.equal(leaf.checkHost('registry.npmjs.org'), 'registry.npmjs.org');
    assert.equal(leaf.checkHost('example.com'), undefined);
    assert.equal(leaf.ca, false);
    const ip = new X509Certificate((await ca.issue('10.0.2.2')).cert);
    assert.equal(ip.checkIP('10.0.2.2'), '10.0.2.2');
    assert.equal(await ca.issue('registry.npmjs.org'), await ca.issue('registry.npmjs.org'), 'one certificate per name');
    const other = await CertAuthority.create();
    assert.ok(!leaf.verify(new X509Certificate(other.cert).publicKey));
  });

  it('reads masked frames and writes plain ones', () => {
    const masked = encodeFrame(OP_TEXT, enc('hello'), true);
    const got = parseClientFrame(masked, 1024);
    assert.ok(got && got !== 'bad');
    assert.deepEqual([got.frame.fin, got.frame.opcode, dec(got.frame.payload), got.size], [true, OP_TEXT, 'hello', masked.byteLength]);
    assert.equal(parseClientFrame(masked.subarray(0, 4), 1024), null);
    assert.equal(parseClientFrame(encodeFrame(OP_BINARY, enc('x'), false), 1024), 'bad', 'a client must mask');
    const long = encodeFrame(OP_BINARY, new Uint8Array(70000), true);
    assert.equal(parseClientFrame(long, 1024), 'bad');
    const ok = parseClientFrame(long, 100000);
    assert.ok(ok && ok !== 'bad' && ok.frame.payload.byteLength === 70000);
  });
});

// --- the bridge -----------------------------------------------------------------------------------

/** A socket's view of a connection: what it received, and how it ended. */
class FakeSink implements NetSink {
  data: Uint8Array[] = [];
  ended = false;
  closed: string | null | undefined = undefined;
  conn: NetConnection | null = null;
  private waiters: (() => void)[] = [];
  /** Reads what arrives at once (the box consumes it). */
  autoConsume = true;

  onData(data: Uint8Array): void {
    this.data.push(data.slice());
    if (this.autoConsume) queueMicrotask(() => this.conn?.consumed(data.byteLength));
    this.poke();
  }
  onEnd(): void {
    this.ended = true;
    this.poke();
  }
  onWritable(): void {}
  onClose(error: string | null): void {
    this.closed = error;
    this.poke();
  }
  private poke(): void {
    for (const w of this.waiters.splice(0)) w();
  }
  text(): string {
    return dec(Buffer.concat(this.data));
  }
  async until(test: () => boolean, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!test()) {
      if (Date.now() > deadline) throw new Error(`timed out; received:\n${this.text()}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }
}

interface Call {
  url: string;
  init: RequestInit;
}

function respond(body: string, init: ResponseInit & { url?: string; redirected?: boolean; type?: string } = {}) {
  const res = new Response(init.status === 204 ? null : body, init);
  return { status: res.status, statusText: res.statusText, headers: res.headers, body: res.body, url: init.url ?? '', redirected: init.redirected ?? false, type: init.type ?? 'cors' };
}

async function bridge(fetch: FetchFunction, opts: FetchNetOptions = {}, host = 'example.test', port = 80) {
  const net = new FetchBackend({ fetch, ...opts });
  const sink = new FakeSink();
  const conn = await net.connect(host, port, sink, 64 * 1024);
  sink.conn = conn;
  return { net, sink, conn };
}

describe('fetch network: the bridge', () => {
  it('answers requests on one connection, rewritten for fetch() and framed again', async () => {
    const calls: Call[] = [];
    const { sink, conn } = await bridge(async (url, init) => {
      calls.push({ url, init });
      return respond(url.includes('/one') ? 'first body' : '', {
        status: url.includes('/one') ? 200 : 204,
        headers: { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip', 'Content-Length': '3' },
      });
    });
    conn.write(enc('GET /one?x=1 HTTP/1.1\r\nHost: example.test\r\nUser-Agent: curl/8\r\nAccept: */*\r\n\r\n'));
    conn.write(enc('POST /two HTTP/1.1\r\nHost: example.test\r\nContent-Length: 3\r\nContent-Type: text/plain\r\n\r\nabc'));
    await sink.until(() => /HTTP\/1\.1 204/.test(sink.text()));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'http://example.test/one?x=1');
    assert.deepEqual(calls[0].init.headers, [['Accept', '*/*']]);
    assert.equal(calls[0].init.mode, 'cors');
    assert.equal(calls[0].init.credentials, 'omit');
    assert.equal(calls[0].init.body, undefined);
    assert.equal(dec(calls[1].init.body as Uint8Array), 'abc');
    assert.equal(
      sink.text(),
      'HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\na\r\nfirst body\r\n0\r\n\r\n' +
        'HTTP/1.1 204 No Content\r\ncontent-type: text/plain\r\nConnection: keep-alive\r\n\r\n',
    );
    conn.end();
    await sink.until(() => sink.closed !== undefined);
    assert.equal(sink.ended, true);
    assert.equal(sink.closed, null);
  });

  it('says 100 Continue itself, closes after HTTP/1.0, and explains a refused request', async () => {
    const { sink, conn } = await bridge(async (url) => {
      if (url.includes('cors')) throw new TypeError('Failed to fetch');
      return respond('ok');
    });
    conn.write(enc('PUT /up HTTP/1.1\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n'));
    await sink.until(() => sink.text().includes('100 Continue'));
    conn.write(enc('hi'));
    await sink.until(() => sink.text().includes('0\r\n\r\n'));
    conn.write(enc('GET /cors HTTP/1.1\r\n\r\n'));
    await sink.until(() => sink.closed !== undefined);
    assert.match(sink.text(), /HTTP\/1\.1 403 Forbidden\r\n[^]*X-H5box-Fetch-Error: GET http:\/\/example\.test\/cors failed in the browser: Failed to fetch[^]*CORS/);
    assert.equal(sink.closed, null);

    const old = await bridge(async () => respond('legacy'));
    old.conn.write(enc('GET / HTTP/1.0\r\n\r\n'));
    await old.sink.until(() => old.sink.closed !== undefined);
    assert.equal(old.sink.text(), 'HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=UTF-8\r\nConnection: close\r\n\r\nlegacy');
  });

  it('turns redirects the browser followed into one for the box, and keeps to the allowlist', async () => {
    const { sink, conn } = await bridge(async (url) =>
      respond('moved here', { url: url.replace('/old', '/new'), redirected: url.endsWith('/old') }),
    { allow: ['example.test'] });
    conn.write(enc('GET /old HTTP/1.1\r\n\r\nGET /new HTTP/1.1\r\n\r\n'));
    await sink.until(() => sink.text().includes('0\r\n\r\n'));
    assert.match(sink.text(), /^HTTP\/1\.1 302 Found\r\nLocation: http:\/\/example\.test\/new\r\nContent-Length: 0\r\n[^]*HTTP\/1\.1 200 OK/);

    const away = await bridge(async (url) => respond('x', { url: 'https://elsewhere.test/', redirected: true }), { allow: ['example.test'] });
    away.conn.write(enc('GET /go HTTP/1.1\r\n\r\n'));
    await away.sink.until(() => away.sink.closed !== undefined);
    assert.match(away.sink.text(), /^HTTP\/1\.1 403 Forbidden\r\n[^]*elsewhere\.test, which is not in the allowlist/);

    const net = new FetchBackend({ allow: ['example.test'] });
    await assert.rejects(net.connect('other.test', 80, new FakeSink(), 1024), { code: 'EPERM' });

    const opaque = await bridge(async () => respond('', { status: 200, type: 'opaqueredirect' }));
    opaque.conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
    await opaque.sink.until(() => opaque.sink.closed !== undefined);
    assert.match(opaque.sink.text(), /403 Forbidden[^]*redirects are not followed/);
  });

  it('goes through the proxy when the browser refuses, and remembers it', async () => {
    const calls: string[] = [];
    const fetch: FetchFunction = async (url) => {
      calls.push(url);
      if (!url.startsWith('https://proxy.test/')) throw new TypeError('Failed to fetch');
      return respond('via proxy');
    };
    const { sink, conn } = await bridge(fetch, { proxy: 'https://proxy.test/?u={url}' }, 'github.test', 443);
    conn.write(enc('GET /a HTTP/1.1\r\n\r\nGET /b HTTP/1.1\r\n\r\n'));
    await sink.until(() => (sink.text().match(/via proxy/g) ?? []).length === 2);
    assert.deepEqual(calls, ['http://github.test:443/a', 'https://proxy.test/?u=http%3A%2F%2Fgithub.test%3A443%2Fa', 'https://proxy.test/?u=http%3A%2F%2Fgithub.test%3A443%2Fb']);

    // A POST that needed no preflight reached the server: it is not sent again.
    const once: string[] = [];
    const post = await bridge(async (url) => {
      once.push(url);
      throw new TypeError('Failed to fetch');
    }, { proxy: 'https://proxy.test/' });
    post.conn.write(enc('POST /form HTTP/1.1\r\nContent-Type: text/plain\r\nContent-Length: 1\r\n\r\nx'));
    await post.sink.until(() => post.sink.closed !== undefined);
    assert.deepEqual(once, ['http://example.test/form']);

    // Hosts with headers added never go through a proxy.
    const never: string[] = [];
    const inj = await bridge(async (url) => {
      never.push(url);
      throw new TypeError('Failed to fetch');
    }, { proxy: 'https://proxy.test/', injected: ['example.test'] });
    inj.conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
    await inj.sink.until(() => inj.sink.closed !== undefined);
    assert.deepEqual(never, ['http://example.test/']);
  });

  it('delivers no more than the box reads', async () => {
    const big = new Uint8Array(1 << 20).fill(65);
    const { sink, conn } = await bridge(async () => respond(dec(big)));
    sink.autoConsume = false;
    conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
    await sink.until(() => sink.data.reduce((n, d) => n + d.byteLength, 0) === 64 * 1024);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sink.data.reduce((n, d) => n + d.byteLength, 0), 64 * 1024);
    sink.autoConsume = true;
    conn.consumed(64 * 1024);
    await sink.until(() => sink.text().endsWith('0\r\n\r\n'));
    assert.ok(sink.text().length > big.byteLength);
  });

  it('relays a WebSocket', async () => {
    let socket: FakeWebSocket | null = null;
    class FakeWebSocket implements WebSocketLike {
      binaryType = 'blob';
      protocol = 'chat';
      bufferedAmount = 0;
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      sent: (string | Uint8Array)[] = [];
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        socket = this;
        setTimeout(() => this.onopen?.({}), 1);
      }
      send(data: string | Uint8Array): void {
        this.sent.push(data);
        this.onmessage?.({ data: typeof data === 'string' ? `echo ${data}` : (data as Uint8Array).slice().buffer });
      }
      close(code = 1000, reason = ''): void {
        setTimeout(() => this.onclose?.({ code, reason }), 1);
      }
    }
    const { sink, conn } = await bridge(async () => respond(''), { webSocket: (url) => new FakeWebSocket(url) }, 'ws.test', 443);
    conn.write(enc('GET /chat HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: chat, superchat\r\n\r\n'));
    await sink.until(() => sink.text().includes('\r\n\r\n'));
    assert.match(sink.text(), /^HTTP\/1\.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\nSec-WebSocket-Protocol: chat\r\n\r\n$/);
    const ws = socket as unknown as FakeWebSocket;
    assert.equal(ws.url, 'ws://ws.test:443/chat');
    const start = sink.text().length;
    // A fragmented text message, then a ping.
    const part1 = encodeFrame(OP_TEXT, enc('hel'), true);
    part1[0] &= 0x7f;
    conn.write(Buffer.concat([part1, encodeFrame(0, enc('lo'), true), encodeFrame(9, enc('p'), true)]));
    await sink.until(() => sink.text().length >= start + 15);
    assert.deepEqual(ws.sent, ['hello']);
    const frames = Buffer.concat(sink.data).subarray(Buffer.byteLength(sink.text().slice(0, start)));
    assert.deepEqual([...frames.subarray(0, 2)], [0x81, 10]);
    assert.equal(dec(frames.subarray(2, 12)), 'echo hello');
    assert.deepEqual([...frames.subarray(12)], [0x8a, 1, 0x70]);
    conn.write(encodeFrame(8, new Uint8Array([3, 232]), true));
    await sink.until(() => sink.closed !== undefined);
    assert.equal(sink.closed, null);
  });

  it('routes listed hosts to fetch and the rest to the gateway', async () => {
    const used: string[] = [];
    const gateway = { connect: async (host: string) => (used.push(`gateway ${host}`), {} as NetConnection) };
    const net = new FetchBackend({ fetch: async () => respond('') });
    const route = new RouteBackend(net, gateway, ['registry.npmjs.org', '*.pythonhosted.org']);
    assert.ok(route.viaFetch('registry.npmjs.org'));
    assert.ok(route.viaFetch('files.pythonhosted.org'));
    assert.ok(route.viaFetch('10.0.2.4'));
    assert.ok(!route.viaFetch('github.com'));
    await route.connect('github.com', 443, new FakeSink(), 1024);
    assert.deepEqual(used, ['gateway github.com']);
  });
});

describe('fetch network: in a frame', () => {
  it('opens the policy to the hosts the frame itself fetches from, and no further', () => {
    assert.deepEqual(fetchSources(undefined), []);
    assert.deepEqual(fetchSources({ wisp: 'wss://g/' }), []);
    assert.deepEqual(fetchSources({ fetch: {} }), ['http:', 'ws:']);
    assert.deepEqual(fetchSources({ fetch: { page: true } }), [], 'the embedder makes every request');
    assert.deepEqual(fetchSources({ fetch: { allow: ['registry.npmjs.org', '*.pythonhosted.org'], proxy: 'https://proxy.example/?url={url}' } }), [
      'http://registry.npmjs.org:*',
      'ws://registry.npmjs.org:*',
      'http://*.pythonhosted.org:*',
      'ws://*.pythonhosted.org:*',
      'https://proxy.example/',
    ]);
    assert.match(framePolicy('https://f/portal.sw.js', ['wss://g/t/'], ['ws://a.example:*']), /connect-src 'self' wss:\/\/g\/t\/ ws:\/\/a\.example:\*;/);
  });
});
