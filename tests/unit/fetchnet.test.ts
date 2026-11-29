// The fetch network (src/kernel/net/fetch*.ts): HTTP/1.1 parsing and
// framing, the header rules, certificates, WebSocket frames, and the bridge
// itself driven through a fake socket with a fake fetch() and WebSocket.

import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { describe, it } from 'node:test';
import type { BackendKernel, NetConnection, NetRecord, NetSink } from '../../src/kernel/net/backend.ts';
import { CertAuthority } from '../../src/kernel/net/certs.ts';
import { FetchBackend, type FetchFunction, type FetchNetOptions, type WebSocketLike } from '../../src/kernel/net/fetch.ts';
import { RequestParser, chunk, responseHead, textResponse, type Parsed } from '../../src/kernel/net/fetch-http.ts';
import {
  checkEmbedderHosts,
  handlerFor,
  hostMatches,
  injectionFor,
  needsPreflight,
  proxied,
  refusalHint,
  requestHeaders,
  requestRule,
  responseHeaders,
  unproxied,
  withHandlers,
  withInjection,
} from '../../src/kernel/net/fetch-rules.ts';
import { canonicalHost, closestPattern, patternsOverlap } from '../../src/shared/hosts.ts';
import { AllowedBackend, RouteBackend, outboundBackend } from '../../src/kernel/net/route.ts';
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
    for (const template of ['https://p.example/?url={url}', 'https://p.example/', 'https://p.example/x/{url}/y']) {
      assert.equal(unproxied(template, proxied(template, 'https://a/b?c=d&e')), 'https://a/b?c=d&e', template);
    }
    assert.equal(unproxied('https://p.example/?url={url}', 'https://elsewhere/?url=https%3A%2F%2Fa%2F'), 'https://elsewhere/?url=https%3A%2F%2Fa%2F');
    assert.equal(unproxied('https://p.example/?url={url}', 'https://p.example/?url=%E0%A4%A'), 'https://p.example/?url=%E0%A4%A', 'not decodable');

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

  it('picks the handler for a host: its name before a pattern, a longer pattern before a shorter', async () => {
    const patterns = ['*', '*.example.com', '*.corp.example.com', 'api.corp.example.com'];
    assert.equal(closestPattern(patterns, 'API.corp.example.com'), 'api.corp.example.com');
    assert.equal(closestPattern(patterns, 'git.corp.example.com'), '*.corp.example.com');
    assert.equal(closestPattern(patterns, 'www.example.com'), '*.example.com');
    assert.equal(closestPattern(patterns, 'example.com'), '*');
    assert.equal(closestPattern(['*.example.com'], 'example.com'), undefined);
    // The order the table is written in does not matter.
    assert.equal(closestPattern([...patterns].reverse(), 'git.corp.example.com'), '*.corp.example.com');

    const answered: string[] = [];
    const handler = (name: string) => async (req: Request) => (answered.push(`${name} ${req.method} ${req.url} ${req.headers.get('accept')}`), new Response(name));
    const table = { '*.corp.example': handler('corp'), 'api.corp.example': handler('api') };
    assert.equal(handlerFor(table, 'https://x.corp.example/'), table['*.corp.example']);
    assert.equal(handlerFor(table, 'https://elsewhere.test/'), undefined);
    const all = handler('all');
    assert.equal(handlerFor(all, 'https://elsewhere.test/'), all, 'one function takes every request');
    assert.equal(handlerFor(undefined, 'https://elsewhere.test/'), undefined);
    const fetched: string[] = [];
    const f = withHandlers(async (url: string) => (fetched.push(url), null), table);
    const init = { method: 'POST', headers: [['Accept', 'text/plain']] as [string, string][], body: 'x' };
    assert.equal(await (await f('https://api.corp.example/v1', init) as Response).text(), 'api');
    assert.equal(await (await f('https://git.corp.example/r', init) as Response).text(), 'corp');
    assert.equal(await f('https://elsewhere.test/', init), null);
    assert.deepEqual(answered, ['api POST https://api.corp.example/v1 text/plain', 'corp POST https://git.corp.example/r text/plain']);
    assert.deepEqual(fetched, ['https://elsewhere.test/']);

    assert.ok(patternsOverlap('api.example.com', 'API.example.com'));
    assert.ok(patternsOverlap('*.example.com', 'api.example.com'));
    assert.ok(patternsOverlap('api.example.com', '*.example.com'));
    assert.ok(patternsOverlap('*.example.com', '*.corp.example.com'));
    assert.ok(patternsOverlap('*', 'example.com'));
    assert.ok(!patternsOverlap('*.example.com', 'example.com'));
    assert.ok(!patternsOverlap('*.a.test', '*.b.test'));
    assert.ok(!patternsOverlap('a.test', 'b.test'));
  });
});

describe('fetch network: why the browser refused, by the kind of site', () => {
  it('names git endpoints, GitHub downloads and the Anthropic header; anything else gets the general reason', () => {
    const hint = (url: string, headers: [string, string][] = [], injected = false) => refusalHint(url, headers, injected).split(/[:(]/)[0];
    for (const url of [
      'https://github.com/o/r.git/info/refs?service=git-upload-pack',
      'https://gitlab.com/o/r.git/info/refs?service=git-receive-pack',
      'https://gitee.com/o/r.git/git-upload-pack',
      'https://bitbucket.org/o/r/git-receive-pack',
    ]) assert.equal(hint(url), 'Git hosts ', url);
    for (const url of [
      'https://github.com/o/r/releases/download/v1/x.tgz',
      'https://release-assets.githubusercontent.com/x',
      'https://objects.githubusercontent.com/x',
      'https://codeload.github.com/o/r/tar.gz/main',
    ]) assert.equal(hint(url), 'github.com, its release assets and its archives do not allow cross-origin requests', url);
    assert.equal(hint('https://api.anthropic.com/v1/messages'), 'api.anthropic.com answers a browser only with the header anthropic-dangerous-direct-browser-access');
    const general = 'The server may not allow cross-origin requests ';
    assert.equal(hint('https://api.anthropic.com/v1/messages', [['Anthropic-Dangerous-Direct-Browser-Access', 'true']]), general);
    assert.equal(hint('https://api.anthropic.com/v1/messages', [], true), general, 'the page may add the header');
    for (const url of ['https://raw.githubusercontent.com/o/r/main/x', 'https://example.org/info/refs', 'https://api.github.com/x']) assert.equal(hint(url), general, url);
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
    const deadline = performance.now() + ms;
    while (!test()) {
      if (performance.now() > deadline) throw new Error(`timed out; received:\n${this.text()}`);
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

    const opaque = await bridge(async () => respond('', { status: 200, type: 'opaqueredirect' }), { injected: ['example.test'] });
    opaque.conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
    await opaque.sink.until(() => opaque.sink.closed !== undefined);
    assert.match(opaque.sink.text(), /403 Forbidden[^]*redirects are not followed for a host whose requests get headers added/);
    // Other code of the embedder's (a handler, Node's network.fetch.fetch) that asked fetch() not to follow.
    const manual = await bridge(async () => respond('', { status: 200, type: 'opaqueredirect' }));
    manual.conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
    await manual.sink.until(() => manual.sink.closed !== undefined);
    assert.match(manual.sink.text(), /403 Forbidden[^]*answered with fetch\(\)'s opaque redirect \(redirect: 'manual'\), which shows no target/);
  });

  it("follows redirects hop by hop where fetch() shows them (Node's): a host not in the allowlist is never asked (K2)", async () => {
    const asked: { url: string; method: string; headers: [string, string][]; body: unknown }[] = [];
    // A server whose redirects lead on, and a fetch() that follows them itself unless told 'manual' (as fetch() does).
    const hops: Record<string, [number, string]> = {
      'http://example.test/away?secret=1': [302, 'http://outside.test/got'],
      'http://example.test/post': [302, '/landed'],
      'http://example.test/see': [303, 'http://api.example.test/seen'],
      'http://example.test/keep': [307, 'http://api.example.test/kept'],
      'http://example.test/loop': [302, '/loop'],
    };
    const fetch: FetchFunction = async (url, init) => {
      for (let n = 0; ; n++) {
        asked.push({ url, method: init.method ?? 'GET', headers: init.headers as [string, string][], body: init.body });
        const hop = hops[url];
        if (!hop) return respond(`at ${url}`, { url, redirected: n > 0 });
        if (init.redirect === 'manual') return respond('', { status: hop[0], headers: { Location: hop[1] } });
        url = new URL(hop[1], url).href;
      }
    };
    const run = async (request: string) => {
      asked.length = 0;
      const { sink, conn } = await bridge(fetch, { allow: ['example.test', 'api.example.test'], hops: true });
      conn.write(enc(request));
      await sink.until(() => sink.closed !== undefined || sink.text().includes('0\r\n\r\n'));
      return sink.text();
    };
    assert.match(await run('GET /away?secret=1 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403 Forbidden\r\n[^]*outside\.test, which is not in the allowlist/);
    assert.deepEqual(asked.map((a) => a.url), ['http://example.test/away?secret=1']);
    assert.match(await run('POST /post HTTP/1.1\r\nContent-Length: 1\r\nContent-Type: text/plain\r\n\r\nx'), /200 OK[^]*at http:\/\/example\.test\/landed/);
    assert.deepEqual(asked.map((a) => [a.method, a.body === undefined, a.headers.some(([n]) => /content-type/i.test(n))]), [['POST', false, true], ['GET', true, false]]);
    assert.match(await run('PUT /see HTTP/1.1\r\nAuthorization: Bearer t\r\nContent-Length: 1\r\n\r\nx'), /200 OK[^]*at http:\/\/api\.example\.test\/seen/);
    assert.deepEqual(asked.map((a) => [a.method, a.headers.some(([n]) => /authorization/i.test(n))]), [['PUT', true], ['GET', false]]);
    assert.match(await run('PUT /keep HTTP/1.1\r\nContent-Length: 1\r\n\r\nx'), /200 OK[^]*at http:\/\/api\.example\.test\/kept/);
    assert.deepEqual(asked.map((a) => [a.method, dec(a.body as Uint8Array)]), [['PUT', 'x'], ['PUT', 'x']]);
    assert.match(await run('GET /loop HTTP/1.1\r\n\r\n'), /403 Forbidden[^]*more than 20 redirects/);
    assert.equal(asked.length, 21);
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

    // The proxy's redirects lead to its own URLs: the box is told the real one (git learns its repository's URL
    // from where info/refs ended), and asks there through the proxy at once.
    const asked: string[] = [];
    const moved = await bridge(async (url) => {
      asked.push(url);
      if (!url.startsWith('https://proxy.test/')) throw new TypeError('Failed to fetch');
      const to = url.replace('%2Frepo%2F', '%2Frepo.git%2F');
      return respond('refs', { url: to, redirected: to !== url });
    }, { proxy: 'https://proxy.test/?u={url}' }, 'git.test', 443);
    moved.conn.write(enc('GET /repo/info/refs HTTP/1.1\r\n\r\nGET /repo.git/info/refs HTTP/1.1\r\n\r\n'));
    await moved.sink.until(() => moved.sink.text().includes('\r\nrefs\r\n'));
    assert.match(moved.sink.text(), /^HTTP\/1\.1 302 Found\r\nLocation: http:\/\/git\.test:443\/repo\.git\/info\/refs\r\n/);
    assert.deepEqual(asked.slice(1), ['https://proxy.test/?u=http%3A%2F%2Fgit.test%3A443%2Frepo%2Finfo%2Frefs', 'https://proxy.test/?u=http%3A%2F%2Fgit.test%3A443%2Frepo.git%2Finfo%2Frefs']);

    // A POST that needed no preflight reached the server: it is not sent again.
    const once: string[] = [];
    const post = await bridge(async (url) => {
      once.push(url);
      throw new TypeError('Failed to fetch');
    }, { proxy: 'https://proxy.test/' });
    post.conn.write(enc('POST /form HTTP/1.1\r\nContent-Type: text/plain\r\nContent-Length: 1\r\n\r\nx'));
    await post.sink.until(() => post.sink.closed !== undefined);
    assert.deepEqual(once, ['http://example.test/form']);

    // Hosts with headers added never go through a proxy, nor are they remembered as needing one.
    const never: string[] = [];
    const inj = await bridge(async (url) => {
      never.push(url);
      throw new TypeError('Failed to fetch');
    }, { proxy: 'https://proxy.test/', injected: ['example.test'] });
    inj.conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
    await inj.sink.until(() => inj.sink.closed !== undefined);
    const again = await inj.net.connect('example.test', 80, new FakeSink(), 64 * 1024);
    again.write(enc('GET /again HTTP/1.1\r\n\r\n'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(never, ['http://example.test/', 'http://example.test/again']);

    // Nor do hosts the embedder's handler takes; with one handler for every host, the proxy is still there.
    const handled: string[] = [];
    const own = await bridge(async (url) => {
      handled.push(url);
      throw new TypeError('Failed to fetch');
    }, { proxy: 'https://proxy.test/', handled: ['*.test'] });
    own.conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
    await own.sink.until(() => own.sink.closed !== undefined);
    assert.deepEqual(handled, ['http://example.test/']);
    assert.match(own.sink.text(), /\r\n\r\nh5box fetch network: GET http:\/\/example\.test\/ failed in the embedder's handler for example\.test: Failed to fetch\n$/);
    const all: string[] = [];
    const page = await bridge(async (url) => {
      all.push(url);
      if (!url.startsWith('https://proxy.test/')) throw new TypeError('Failed to fetch');
      return respond('via proxy');
    }, { proxy: 'https://proxy.test/', page: true });
    page.conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
    await page.sink.until(() => page.sink.text().includes('via proxy'));
    assert.deepEqual(all, ['http://example.test/', 'https://proxy.test/http://example.test/']);
  });

  it('asks a secure page\'s plain HTTP over HTTPS, and says so when that fails', async () => {
    const g = globalThis as { isSecureContext?: boolean };
    g.isSecureContext = true;
    try {
      const calls: string[] = [];
      const { sink, conn } = await bridge(async (url) => {
        calls.push(url);
        throw new TypeError('Failed to fetch');
      });
      conn.write(enc('GET /x HTTP/1.1\r\n\r\n'));
      await sink.until(() => sink.closed !== undefined);
      assert.deepEqual(calls, ['https://example.test/x']);
      assert.match(sink.text(), /http:\/\/example\.test\/ was asked over HTTPS \(https:\/\/example\.test\/x\): a server without TLS cannot be reached/);
      const other = await bridge(async (url) => {
        calls.push(url);
        throw new TypeError('Failed to fetch');
      }, {}, 'example.test', 8080);
      other.conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
      await other.sink.until(() => other.sink.closed !== undefined);
      assert.equal(calls[1], 'http://example.test:8080/');
      assert.match(other.sink.text(), /may not request plain HTTP \(mixed content\) of other hosts than this machine/);
      const local = await bridge(async (url) => (calls.push(url), respond('ok')), {}, '127.0.0.1', 80);
      local.conn.write(enc('GET / HTTP/1.1\r\n\r\n'));
      await local.sink.until(() => local.sink.text().includes('ok'));
      assert.equal(calls[2], 'http://127.0.0.1/', 'this machine stays plain');
    } finally {
      delete g.isSecureContext;
    }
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
    // A host with headers added: the WebSocket is opened as for any other, without them.
    const { net, sink, conn } = await bridge(async () => respond(''), { webSocket: (url) => new FakeWebSocket(url), injected: ['ws.test'] }, 'ws.test', 443);
    const records: NetRecord[] = [];
    net.attach({ record: (r: NetRecord) => records.push(r), log: () => {} } as unknown as BackendKernel);
    conn.write(enc('GET /chat HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: chat, superchat\r\n\r\n'));
    await sink.until(() => sink.text().includes('\r\n\r\n'));
    assert.match(sink.text(), /^HTTP\/1\.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\nSec-WebSocket-Protocol: chat\r\n\r\n$/);
    const ws = socket as unknown as FakeWebSocket;
    assert.equal(ws.url, 'ws://ws.test:443/chat');
    assert.deepEqual(records.map((r) => [r.kind, r.status, r.route]), [['websocket', 101, 'direct']]);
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
    assert.deepEqual(fetchSources({ fetch: { proxy: 'https://proxy.example/?url={url}' }, allow: ['registry.npmjs.org', '*.pythonhosted.org'] }), [
      'http://registry.npmjs.org:*',
      'ws://registry.npmjs.org:*',
      'http://*.pythonhosted.org:*',
      'ws://*.pythonhosted.org:*',
      'https://proxy.example/',
    ]);
    assert.match(framePolicy('https://f/portal.sw.js', ['wss://g/t/'], ['ws://a.example:*']), /connect-src 'self' wss:\/\/g\/t\/ ws:\/\/a\.example:\*;/);
  });
});

describe('fetch network: what is not a host name reaches no host (K2)', () => {
  const tricks = ['evil.test/x.example.com', 'evil.test?x.example.com', 'evil.test#x.example.com', 'evil.test\\x.example.com', 'evil.test@x.example.com', 'x.example.com:443', 'x.example.com/', 'x.example.com x'];

  it('a pattern matches host names only, by whole labels; case, a dot at the end, punycode and IPv6 literals as a URL names them', () => {
    for (const host of tricks) {
      assert.ok(!hostMatches('*.example.com', host), host);
      assert.ok(!hostMatches('*', host), host);
    }
    assert.ok(hostMatches('*.example.com', 'A.Example.COM.'));
    assert.ok(!hostMatches('*.example.com', 'xexample.com'));
    assert.ok(hostMatches('*.example.com', 'xn--bcher-kva.example.com'));
    assert.ok(!hostMatches('*.example.com', 'b\u00fccher.example.com'), 'non-ASCII: only as punycode');
    assert.ok(hostMatches('::1', '[::1]') && hostMatches('[::1]', '0:0::1') && !hostMatches('::1', '::2'));
    assert.ok(hostMatches('192.0.2.1', '192.0.2.1') && !hostMatches('192.0.2.1', '192.0.2.1:80'));
  });

  it('a pattern, wildcard or not, ignores case and a dot at the end as a host does', () => {
    assert.ok(hostMatches('*.Example.com.', 'a.example.com') && hostMatches('*.example.com.', 'A.EXAMPLE.COM.'));
    assert.ok(hostMatches('Api.Example.com.', 'api.example.com'));
    assert.ok(!hostMatches('*.example.com.', 'example.com') && !hostMatches('*.example.com.', 'xexample.com'));
    assert.equal(closestPattern(['*', '*.example.com.'], 'a.example.com'), '*.example.com.');
    assert.ok(patternsOverlap('*.Example.com.', 'a.example.com') && patternsOverlap('*.example.com.', '*.a.example.com'));
  });

  it('a name that ends in a number is a host only as a dotted IPv4 address', () => {
    // URL parsing takes these for IPv4 addresses (WHATWG "ends in a number"): 127.0.0.1, 1.2.0.3, 1.2.3.4.
    for (const host of ['0x7f.1', '2130706433', '1.2.3', '1.2.3.4.5', '0x7f000001', 'a.0x', 'x.1', '01.2.3.4', '1.2.3.04']) {
      assert.equal(canonicalHost(host), null, host);
      assert.ok(!hostMatches('*', host), host);
    }
    for (const host of ['1.2.3.4', '1.2.3.4.', 'a.b1', 'a.1b', 'a.0xg', '0x7f.a']) assert.notEqual(canonicalHost(host), null, host);
  });

  it('refuses to connect to them, with or without an allowlist, and asks fetch() for the very host it let through', async () => {
    for (const allow of [['*.example.com'], undefined]) {
      const records: string[] = [];
      const net = new FetchBackend({ fetch: async () => respond('x'), allow });
      net.attach({ record: (r: NetRecord) => records.push(`${r.host} ${r.route}`) } as unknown as BackendKernel);
      for (const host of tricks) await assert.rejects(net.connect(host, 80, new FakeSink(), 1024), { code: 'EPERM' }, host);
      assert.deepEqual(records, tricks.map((h) => `${h} refused`));
    }
    const asked: string[] = [];
    for (const [host, port, url] of [
      ['A.Example.COM.', 80, 'http://a.example.com/p?q'],
      ['xn--bcher-kva.example.com', 8080, 'http://xn--bcher-kva.example.com:8080/p?q'],
      ['::1', 80, 'http://[::1]/p?q'],
    ] as const) {
      const { sink, conn } = await bridge(async (u) => (asked.push(u), respond('ok')), { allow: ['*.example.com', '::1'] }, host, port);
      conn.write(enc('GET /p?q HTTP/1.1\r\n\r\n'));
      await sink.until(() => sink.text().includes('ok'));
      assert.equal(asked.pop(), url);
    }
  });
});

describe('fetch network: the allowlist on both ways', () => {
  it('refuses connections and datagrams a gateway would carry to hosts not listed', async () => {
    const used: string[] = [];
    const errors: string[] = [];
    const gateway = {
      connect: async (host: string) => (used.push(host), {} as NetConnection),
      datagram: () => ({ send: (host: string) => (used.push(`udp ${host}`), true), close: () => {} }),
    };
    const allowed = new AllowedBackend(gateway, ['ok.test', '*.cdn.test']);
    const records: string[] = [];
    allowed.attach({ record: (r: NetRecord) => records.push(`${r.kind} ${r.host} ${r.route}`) } as unknown as BackendKernel);
    await allowed.connect('ok.test', 443, new FakeSink(), 1024);
    await allowed.connect('x.cdn.test', 443, new FakeSink(), 1024);
    await assert.rejects(allowed.connect('other.test', 443, new FakeSink(), 1024), { code: 'EPERM' });
    await assert.rejects(allowed.connect('192.0.2.1', 443, new FakeSink(), 1024), { code: 'EPERM' });
    const udp = allowed.datagram!({ onDatagram: () => {}, onError: (host, _port, code) => errors.push(`${host} ${code}`) });
    assert.equal(udp.send('ok.test', 53, new Uint8Array(1)), true);
    assert.equal(udp.send('other.test', 53, new Uint8Array(1)), true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(used, ['ok.test', 'x.cdn.test', 'udp ok.test']);
    assert.deepEqual(errors, ['other.test EPERM']);
    assert.deepEqual(records, ['connect ok.test gateway', 'connect x.cdn.test gateway', 'connect other.test refused', 'connect 192.0.2.1 refused']);
  });

  it('allows the upstream resolver, and refuses headers for a host the list does not have', async () => {
    const used: string[] = [];
    const gateway = { connect: async (host: string) => (used.push(host), {} as NetConnection) };
    const way = outboundBackend(gateway, null, { allow: ['ok.test'], dns: '1.1.1.1:53' })!;
    await way.connect('1.1.1.1', 53, new FakeSink(), 1024);
    await assert.rejects(way.connect('8.8.8.8', 53, new FakeSink(), 1024), { code: 'EPERM' });
    assert.deepEqual(used, ['1.1.1.1']);
    assert.throws(() => outboundBackend(null, { injected: ['api.example.com'] }, { allow: ['ok.test'] }), /headers are added for api\.example\.com, which the allowlist does not have/);
    assert.throws(() => outboundBackend(null, { injected: ['*.example.com'] }, { allow: ['api.example.com'] }), /allowlist does not have/);
    assert.ok(outboundBackend(null, { injected: ['api.example.com'] }, { allow: ['*.example.com'] }));
    assert.ok(outboundBackend(null, { injected: ['*.example.com'] }, { allow: ['*.example.com'] }));
  });

  it('refuses a handler for a host the list does not have, and a host with both a handler and headers added', () => {
    assert.throws(() => outboundBackend(null, { handled: ['api.example.com'] }, { allow: ['ok.test'] }), /a handler is given for api\.example\.com, which the allowlist does not have/);
    assert.throws(() => outboundBackend(null, { handled: ['*.example.com'] }, { allow: ['api.example.com'] }), /a handler is given for \*\.example\.com/);
    assert.ok(outboundBackend(null, { handled: ['api.example.com'], injected: ['other.test'] }, { allow: ['*.example.com', 'other.test'] }));
    const both = /a host has either headers added \(inject\) or a handler, not both; the handler can add the headers itself/;
    assert.throws(() => checkEmbedderHosts({ injected: ['api.example.com'], handled: ['API.example.com'] }), (err: Error) => err instanceof TypeError && both.test(err.message) && err.message.includes('API.example.com:'));
    assert.throws(() => checkEmbedderHosts({ injected: ['*.example.com'], handled: ['api.example.com'] }), /api\.example\.com \(handler\) and \*\.example\.com \(inject\)/);
    assert.throws(() => checkEmbedderHosts({ injected: ['*.corp.example.com'], handled: ['*.example.com'] }), both);
    assert.throws(() => new FetchBackend({ injected: ['api.example.com'], handled: ['*'] }), both);
    checkEmbedderHosts({ injected: ['api.example.com'], handled: ['example.com', '*.other.test'] });
  });
});

describe('fetch network: what became of each request', () => {
  it('tells the embedder the host, method, status, bytes and route of each request, and of refused connections', async () => {
    const records: NetRecord[] = [];
    const fetch: FetchFunction = async (url) => {
      if (url.includes('/cors')) throw new TypeError('Failed to fetch');
      if (url.startsWith('https://proxy.test/')) return respond('via proxy');
      if (url.includes('/old')) return respond('', { url: url.replace('/old', '/new'), redirected: true });
      if (url.includes('api.test')) return respond('secret answer');
      if (url.includes('/manual')) return { status: 0, statusText: '', headers: new Headers(), body: null, url: '', redirected: false, type: 'opaqueredirect' };
      if (url.includes('own.test')) return respond('handled');
      return respond('twelve bytes');
    };
    const net = new FetchBackend({ fetch, proxy: 'https://proxy.test/?u={url}', injected: ['api.test'], handled: ['own.test'], allow: ['example.test', 'api.test', 'gh.test', 'own.test'] });
    // The kernel's side (BackendKernel.record → NetStack.onRecord) is all a backend sees of listeners.
    net.attach({ record: (r: NetRecord) => records.push(r), log: () => {} } as unknown as BackendKernel);
    const go = async (host: string, request: string) => {
      const sink = new FakeSink();
      const conn = await net.connect(host, 80, sink, 64 * 1024);
      sink.conn = conn;
      conn.write(enc(request));
      await sink.until(() => sink.closed !== undefined || /\r\n0\r\n\r\n$|Content-Length: 0\r\n[^]*\r\n\r\n$/.test(sink.text()));
      await new Promise((resolve) => setTimeout(resolve, 5));
      conn.close();
    };
    await go('example.test', 'GET /a HTTP/1.1\r\n\r\n');
    // A POST that needs no preflight reached the server: it is not made again through the proxy.
    await go('example.test', 'POST /cors HTTP/1.1\r\nContent-Type: text/plain\r\nContent-Length: 1\r\n\r\nx');
    await go('gh.test', 'GET /cors-via HTTP/1.1\r\n\r\n');
    await go('api.test', 'POST /v1 HTTP/1.1\r\nContent-Length: 0\r\n\r\n');
    await go('example.test', 'GET /old HTTP/1.1\r\n\r\n');
    await go('own.test', 'GET /h HTTP/1.1\r\n\r\n');
    // A handler that asked fetch() not to follow, and answered with what it got: nothing for the box to follow.
    await go('own.test', 'GET /manual HTTP/1.1\r\n\r\n');
    await assert.rejects(net.connect('other.test', 443, new FakeSink(), 1024), { code: 'EPERM' });
    const brief = records.map((r) => [r.kind, r.host, r.method, r.status, r.bytes, r.route]);
    assert.deepEqual(brief, [
      ['http', 'example.test', 'GET', 200, 12, 'direct'],
      ['http', 'example.test', 'POST', 403, 0, 'failed'],
      ['http', 'gh.test', 'GET', 200, 9, 'proxy'],
      ['http', 'api.test', 'POST', 200, 13, 'injected'],
      ['http', 'example.test', 'GET', 302, 0, 'direct'],
      ['http', 'own.test', 'GET', 200, 7, 'handler'],
      ['http', 'own.test', 'GET', 403, 0, 'failed'],
      ['connect', 'other.test', undefined, undefined, undefined, 'refused'],
    ]);
    assert.equal(records[0].url, 'http://example.test/a');
    assert.ok(records.every((r) => typeof r.time === 'number'));

    // One handler for every host: each request is the handler's.
    const all = new FetchBackend({ fetch, page: true });
    const heard: string[] = [];
    all.attach({ record: (r: NetRecord) => heard.push(`${r.host} ${r.status} ${r.route}`), log: () => {} } as unknown as BackendKernel);
    const sink = new FakeSink();
    const conn = await all.connect('example.test', 80, sink, 64 * 1024);
    sink.conn = conn;
    conn.write(enc('GET /a HTTP/1.1\r\n\r\nGET /manual HTTP/1.1\r\n\r\n'));
    await sink.until(() => sink.closed !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.match(sink.text(), /\/manual redirects, and the embedder's code answered with fetch\(\)'s opaque redirect/);
    assert.deepEqual(heard, ['example.test 200 handler', 'example.test 403 failed']);
  });
});
