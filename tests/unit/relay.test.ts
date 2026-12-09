// The relay (relay/server.ts) between test pages (WebSocket clients with the
// tunnel of src/portal/tunnel.ts) and visitors (plain TCP): routing by Host,
// the control endpoint's checks, limits, malformed requests, reclaiming an
// id, slow readers on either side, connections that break mid-stream, TLS.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect as tcpConnect, type Socket } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { connect as tlsConnect } from 'node:tls';
import { WebSocket, type ClientOptions } from 'ws';
import { MAX_BACKLOG, startRelay, type Relay, type RelayOptions } from '../../relay/server.ts';
import { TUNNEL_CREDIT, TUNNEL_DATA, Tunnel, type ControlMessage, type Endpoint } from '../../src/portal/tunnel.ts';
import { WISP_DATA, WISP_INFO, decodePacket, encodeContinue, encodePacket } from '../../src/shared/wisp.ts';

const TOKEN = 'relay-token';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}
/**
 * Waits until `value()` stays the same for `turns` turns of the event loop and at least `ms`
 * milliseconds, and returns it. Each turn runs every pending I/O event, so a busy machine, which
 * gives fewer turns per second, cannot pass for one where nothing moves any more.
 */
async function steady(what: string, value: () => number, turns = 50, ms = 500, limit = 10000): Promise<number> {
  const deadline = performance.now() + limit;
  let last = value();
  let same = 0;
  let since = performance.now();
  for (;;) {
    await sleep(1);
    const now = value();
    if (now !== last) [last, same, since] = [now, 0, performance.now()];
    else if (++same >= turns && performance.now() - since >= ms) return now;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
  }
}
const secret = (n: number): string => `test-secret-${String(n).padStart(12, '0')}`;
const hostOf = (url: string): string => new URL(url).host;

/** The box's end of a stream: sends what the test gives it, records what it gets. */
class BoxEnd implements Endpoint {
  got = '';
  ended = false;
  /** How the tunnel closed it: null while open, undefined after a normal end, else the reason. */
  closed: number | undefined | null = null;
  /** Bytes produced while `endless`. */
  produced = 0;
  endless = false;
  /** Writes wait for this (a box that does not read). */
  gate: Promise<void> | null = null;
  private out: Uint8Array[] = [];
  private finished = false;
  private wake: (() => void) | null = null;

  send(text: string, finish = false): void {
    this.out.push(new TextEncoder().encode(text));
    this.finished ||= finish;
    this.poke();
  }
  finish(): void {
    this.endless = false;
    this.finished = true;
    this.poke();
  }
  private poke(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }
  async read(max: number): Promise<Uint8Array> {
    if (this.endless) {
      this.produced += max;
      return new Uint8Array(max).fill(0x61);
    }
    while (this.out.length === 0 && !this.finished && this.closed === null) await new Promise<void>((r) => (this.wake = r));
    const chunk = this.out.shift() ?? new Uint8Array(0);
    if (chunk.byteLength > max) this.out.unshift(chunk.subarray(max));
    return chunk.subarray(0, max);
  }
  async write(data: Uint8Array): Promise<void> {
    this.got += new TextDecoder().decode(data);
    if (this.gate) await this.gate;
  }
  /** Its input ended: like most servers, it ends its output too. */
  end(): void {
    this.ended = true;
    this.finish();
  }
  close(reason?: number): void {
    this.closed = reason;
    this.poke();
  }
}

/** A page: a WebSocket to the relay, with a tunnel whose streams end in BoxEnds. */
class Page {
  readonly ws: WebSocket;
  readonly tunnel: Tunnel;
  readonly messages: ControlMessage[] = [];
  readonly streams: { host: string; port: number; end: BoxEnd }[] = [];
  /** DATA packets that came from the relay. */
  dataIn = 0;
  closeCode = -1;
  /** Prepares the end of each new stream; a number refuses the stream with that reason. */
  onStream: (end: BoxEnd) => void | number = () => {};

  constructor(url: string, opts: { origin?: string; autoPong?: boolean; localAddress?: string } = {}) {
    this.ws = new WebSocket(url, { origin: opts.origin, localAddress: opts.localAddress, ...(opts.autoPong === false && { autoPong: false }) });
    this.tunnel = new Tunnel({
      send: (p) => this.ws.send(p),
      accept: async (host, port) => {
        const end = new BoxEnd();
        const refusal = this.onStream(end);
        if (typeof refusal === 'number') return refusal;
        this.streams.push({ host, port, end });
        return end;
      },
    });
    this.ws.on('open', () => this.tunnel.start());
    this.ws.on('message', (data: Buffer, binary: boolean) => {
      if (!binary) return void this.messages.push(JSON.parse(String(data)) as ControlMessage);
      if (decodePacket(data)?.type === WISP_DATA) this.dataIn++;
      this.tunnel.receive(new Uint8Array(data));
    });
    this.ws.on('close', (code: number) => {
      this.closeCode = code;
      this.tunnel.close();
    });
    this.ws.on('error', () => {});
  }

  async opened(): Promise<this> {
    if (this.ws.readyState !== WebSocket.OPEN) await once(this.ws, 'open');
    return this;
  }

  /** Registers a share and returns the relay's answer. */
  async share(secretValue: string, port: number): Promise<ControlMessage> {
    await this.opened();
    const n = this.messages.length;
    this.ws.send(JSON.stringify({ type: 'share', secret: secretValue, port }));
    await until('an answer', () => this.messages.length > n);
    return this.messages[n];
  }

  /** Registers a share that must be accepted; returns its URL's host. */
  async shared(secretValue: string, port: number): Promise<{ id: string; url: string; host: string }> {
    const m = await this.share(secretValue, port);
    if (m.type !== 'shared') throw new Error(`refused: ${JSON.stringify(m)}`);
    return { id: m.id, url: m.url, host: hostOf(m.url) };
  }

  /** The upgrade was refused: the HTTP status. */
  static async refusal(url: string, origin?: string): Promise<number> {
    const ws = new WebSocket(url, { origin });
    ws.on('error', () => {});
    const [, res] = (await once(ws, 'unexpected-response')) as [unknown, { statusCode: number }];
    ws.terminate();
    return res.statusCode;
  }
}

/** A visitor: a plain TCP connection to the relay. */
class Visitor {
  readonly socket: Socket;
  text = '';
  bytes = 0;
  closed = false;

  constructor(port: number, request?: string, from?: string) {
    this.socket = tcpConnect({ port, host: '127.0.0.1', localAddress: from });
    this.socket.on('data', (d: Buffer) => {
      this.bytes += d.length;
      if (this.text.length < 100000) this.text += d.toString('latin1');
    });
    this.socket.on('close', () => (this.closed = true));
    this.socket.on('error', () => {});
    if (request) this.socket.write(request);
  }

  static get(port: number, host: string, path = '/'): Visitor {
    return new Visitor(port, `GET ${path} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  }

  async response(): Promise<string> {
    await until('the response', () => this.closed);
    return this.text;
  }
}

async function relayWith(opts: Partial<RelayOptions> = {}): Promise<{ relay: Relay; url: string; log: string[] }> {
  const log: string[] = [];
  const relay = await startRelay({ port: 0, token: TOKEN, origins: ['https://app.example'], log: (l) => log.push(l), ...opts });
  return { relay, url: `ws://127.0.0.1:${relay.port}/${TOKEN}/`, log };
}

const OK = (body: string): string => `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`;

describe('relay: routing', () => {
  let relay: Relay;
  let url: string;
  let log: string[];
  const pages: Page[] = [];
  const page = (origin?: string): Page => {
    const p = new Page(url, { origin });
    pages.push(p);
    return p;
  };
  before(async () => ({ relay, url, log } = await relayWith({ maxShares: 2, maxPerShare: 2 })));
  after(async () => {
    for (const p of pages) p.ws.terminate();
    await relay.close();
  });

  it('gives each share a URL of its own and routes connections by Host, bytes unchanged', async () => {
    assert.match(relay.url, /^ws:\/\/localhost:\d+\/relay-token\/$/);
    const a = page('https://app.example');
    const b = page();
    const sa = await a.shared(secret(1), 8080);
    const sb = await b.shared(secret(2), 9090);
    assert.equal(sa.url, `http://${sa.id}.localhost:${relay.port}/`);
    assert.match(sa.id, /^[a-z2-7]{32}$/);
    assert.notEqual(sa.id, sb.id);
    for (const p of [a, b]) p.onStream = (end) => end.send(OK('ok'), true);
    // Host is case-insensitive; the request goes on as it came, and so does a half-close.
    const request = `GET /x?y HTTP/1.1\r\nHost: ${sa.host.toUpperCase()}\r\nX-Odd:  spaces \r\n\r\nafter`;
    const v = new Visitor(relay.port, request);
    v.socket.end();
    assert.equal(await v.response(), OK('ok'));
    assert.deepEqual(a.streams.map((s) => [s.host, s.port, s.end.got, s.end.ended]), [[sa.id, 8080, request, true]]);
    assert.equal(await Visitor.get(relay.port, sb.host, '/b').response(), OK('ok'));
    assert.deepEqual(b.streams.map((s) => [s.host, s.port]), [[sb.id, 9090]]);
    // Done both ways: forgotten on both sides, ended normally.
    await until('streams to end', () => a.tunnel.size === 0 && b.tunnel.size === 0);
    assert.equal(a.streams[0].end.closed, undefined);
    // Ids are not logged in full.
    assert.ok(log.some((l) => l.includes(sa.id.slice(0, 6))));
    assert.ok(!log.some((l) => l.includes(sa.id) || l.includes(sb.id)), log.join('\n'));
  });

  it('answers 404 for unknown shares and for anything but the control WebSocket', async () => {
    const unknown = Visitor.get(relay.port, `${'a'.repeat(32)}.localhost:${relay.port}`);
    assert.match(await unknown.response(), /^HTTP\/1\.1 404 Not Found\r\n[\s\S]*\r\n\r\nno such share\n$/);
    assert.match(await Visitor.get(relay.port, `localhost:${relay.port}`, `/${TOKEN}/`).response(), /^HTTP\/1\.1 404 /);
    assert.match(await new Visitor(relay.port, 'GET / HTTP/1.0\r\n\r\n').response(), /^HTTP\/1\.1 404 /);
  });

  it('limits shares per page and connections per share', async () => {
    const p = page();
    await p.shared(secret(3), 1);
    const s = await p.shared(secret(4), 2);
    const refused = await p.share(secret(5), 3);
    assert.equal(refused.type, 'refused');
    assert.equal((refused as { reason: string }).reason, 'at most 2 shares per connection');
    // Registering one again is not another share.
    assert.equal((await p.share(secret(4), 2)).type, 'shared');
    const held = [Visitor.get(relay.port, s.host), Visitor.get(relay.port, s.host)];
    await until('two streams', () => p.streams.length === 2);
    assert.match(await Visitor.get(relay.port, s.host).response(), /^HTTP\/1\.1 503 [\s\S]*too many connections to this share\n$/);
    for (const v of held) v.socket.destroy();
    await until('the streams to go', () => p.tunnel.size === 0);
    p.onStream = (end) => end.send('HTTP/1.1 204 No Content\r\n\r\n', true);
    assert.match(await Visitor.get(relay.port, s.host).response(), /^HTTP\/1\.1 204 /);
  });

  it('lets only the holder of the secret claim an id again, and keeps its URL after a reconnection', async () => {
    const first = page();
    const s = await first.shared(secret(6), 7000);
    const shares = relay.shares;
    // Another connection with the same secret takes over (a reload, or a
    // reconnection before the relay noticed the old connection was gone).
    const second = page();
    second.onStream = (end) => end.send(OK('second'), true);
    assert.deepEqual(await second.shared(secret(6), 7000), s);
    await until('the first page to be told', () => first.messages.some((m) => m.type === 'unshared'));
    assert.deepEqual(first.messages.at(-1), { type: 'unshared', id: s.id, reason: 'claimed by another connection' });
    assert.match(await Visitor.get(relay.port, s.host).response(), /second$/);
    // The holder goes away, and the share with it; the secret brings the same URL back.
    second.ws.close();
    await until('the share to go', () => relay.shares === shares - 1);
    assert.match(await Visitor.get(relay.port, s.host).response(), /^HTTP\/1\.1 404 /);
    const again = page();
    again.onStream = (end) => end.send(OK('again'), true);
    assert.deepEqual(await again.shared(secret(6), 7000), s);
    assert.match(await Visitor.get(relay.port, s.host).response(), /again$/);
    assert.equal(first.streams.length, 0);
  });

  it("ends a share's connections itself when the page unshares it or another claims it", async () => {
    const first = page();
    const s = await first.shared(secret(8), 80);
    const v = Visitor.get(relay.port, s.host);
    await until('the stream', () => first.tunnel.size === 1);
    // The test's page does not end its streams itself on unshare (share.ts does): the relay does.
    first.ws.send(JSON.stringify({ type: 'unshare', id: s.id }));
    await until('the visitor to be cut', () => v.closed);
    await first.shared(secret(8), 80);
    const w = Visitor.get(relay.port, s.host);
    await until('another stream', () => first.tunnel.size === 1);
    const second = page();
    await second.shared(secret(8), 80);
    await until('the visitor of the first page to be cut', () => w.closed);
  });

  it('drops a page that breaks the protocol', async () => {
    const bad = [page(), page(), page(), page()];
    await Promise.all(bad.map((p) => p.opened()));
    bad[0].ws.send('{not json');
    bad[1].ws.send(JSON.stringify({ type: 'share', secret: 'short', port: 80 }));
    bad[2].ws.send(encodePacket(WISP_INFO, 0));
    // A share registered, then more DATA than the credit allows: what was allowed went through.
    const s = await bad[3].shared(secret(7), 80);
    const v = Visitor.get(relay.port, s.host);
    await until('the stream', () => bad[3].tunnel.size === 1);
    for (let i = 0; i <= TUNNEL_CREDIT; i++) bad[3].ws.send(encodePacket(WISP_DATA, 1, new Uint8Array(10)));
    await until('all four to be closed', () => bad.every((p) => p.closeCode === 1002));
    assert.equal(await v.response(), '\0'.repeat(10 * TUNNEL_CREDIT));
  });
});

describe('relay: the control endpoint', () => {
  let relay: Relay;
  let url: string;
  before(async () => ({ relay, url } = await relayWith({ maxPerClient: 3 })));
  after(() => relay.close());

  it('checks the token, browser origins and connections per client before the WebSocket opens', async () => {
    assert.equal(await Page.refusal(url.replace(TOKEN, 'wrong')), 404);
    assert.equal(await Page.refusal(url.replace(`${TOKEN}/`, '')), 404);
    assert.equal(await Page.refusal(`${url}more`), 404);
    assert.equal(await Page.refusal(url, 'https://evil.example'), 403);
    const pages = await Promise.all([new Page(url, { origin: 'https://app.example' }), new Page(url), new Page(url)].map((p) => p.opened()));
    assert.equal(relay.clients, 3);
    assert.equal(await Page.refusal(url), 503);
    for (const p of pages) p.ws.close();
    await until('the pages to go', () => relay.clients === 0);
  });

  it('drops a page that does not answer pings', async () => {
    const { relay: quick, url: quickUrl } = await relayWith({ heartbeatMs: 100 });
    const silent = new Page(quickUrl, { autoPong: false });
    const alive = new Page(quickUrl);
    await silent.shared(secret(8), 80);
    await alive.shared(secret(9), 80);
    await until('the silent page to be dropped', () => silent.closeCode >= 0, 2000);
    assert.equal(quick.shares, 1);
    assert.equal(alive.closeCode, -1);
    alive.ws.terminate();
    await quick.close();
  });
});

describe('relay: malformed requests and limits on public connections', () => {
  let relay: Relay;
  before(async () => ({ relay } = await relayWith({ maxHeaderBytes: 1024, headTimeoutMs: 300, maxConnections: 4 })));
  after(() => relay.close());

  it('refuses malformed, oversized and slow requests', async () => {
    for (const r of [
      'GARBAGE\r\n\r\n',
      'GET / HTTP/2.0\r\nHost: x\r\n\r\n',
      'GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n',
      'GET / HTTP/1.1\r\nHost : a\r\n\r\n',
      'GET / HTTP/1.1\r\nHost: a\r\n folded\r\n\r\n',
    ]) {
      assert.match(await new Visitor(relay.port, r).response(), /^HTTP\/1\.1 400 Bad Request\r\n/, r);
    }
    const big = `GET / HTTP/1.1\r\nHost: a\r\nX: ${'y'.repeat(1100)}`;
    assert.match(await new Visitor(relay.port, `${big}\r\n\r\n`).response(), /^HTTP\/1\.1 431 /);
    assert.match(await new Visitor(relay.port, big).response(), /^HTTP\/1\.1 431 /);
    const t0 = performance.now();
    assert.match(await new Visitor(relay.port, 'GET / HTTP/1.1\r\nHost: a\r\n').response(), /^HTTP\/1\.1 408 /);
    assert.ok(performance.now() - t0 >= 250);
  });

  it('limits connections still sending their first request, per client and in all, apart from those to shares and from pages', async () => {
    const { relay: own, url } = await relayWith({ maxConnections: 2, maxPending: 8, maxPendingPerClient: 4 });
    try {
      // One address holds 4 half heads; its fifth is closed at once, without an answer.
      const held = Array.from({ length: 6 }, () => new Visitor(own.port, 'GET / HTTP/1.1\r\n'));
      await until('four held', () => own.pending === 4 && held.filter((v) => v.closed).length === 2);
      assert.equal(held.filter((v) => v.closed && v.text === '').length, 2);
      // Another address still gets in, a page too; in all 8, then nobody until one goes.
      const other = Array.from({ length: 4 }, () => new Visitor(own.port, 'GET / HTTP/1.1\r\n', '127.0.0.2'));
      await until('eight held', () => own.pending === 8);
      const third = new Visitor(own.port, 'GET / HTTP/1.1\r\n', '127.0.0.3');
      await until('the third to be closed', () => third.closed);
      for (const v of other) v.socket.destroy();
      await until('those to go', () => own.pending === 4);
      const page = await new Page(url, { localAddress: '127.0.0.3' }).opened();
      // Connections to shares count apart: 2 at most.
      const s = await page.shared(secret(20), 80);
      const visits = [0, 1].map(() => new Visitor(own.port, `GET / HTTP/1.1\r\nHost: ${s.host}\r\n\r\n`, '127.0.0.4'));
      await until('two at the share', () => own.connections === 2);
      assert.match(await new Visitor(own.port, `GET / HTTP/1.1\r\nHost: ${s.host}\r\n\r\n`, '127.0.0.5').response(), /^HTTP\/1\.1 503 /);
      for (const v of [...held, ...visits]) v.socket.destroy();
      page.ws.terminate();
    } finally {
      await own.close();
    }
  });

  it('keeps pages able to connect while one address holds many connections that never finish a request', async () => {
    const { relay: own, url } = await relayWith({});
    try {
      const held = Array.from({ length: 800 }, () => new Visitor(own.port, 'GET / HTTP/1.1\r\nHost: x'));
      await until('the rest to be closed', () => held.filter((v) => v.closed).length === 800 - 32, 10000);
      const page = await new Page(url, { localAddress: '127.0.0.2' }).opened();
      assert.equal(page.ws.readyState, WebSocket.OPEN);
      page.ws.terminate();
      for (const v of held) v.socket.destroy();
    } finally {
      await own.close();
    }
  });
});

describe('relay: slow readers and broken connections', () => {
  let relay: Relay;
  let url: string;
  let page: Page;
  let host = '';
  before(async () => {
    ({ relay, url } = await relayWith({ idleTimeoutMs: 2000 }));
    page = new Page(url);
    host = (await page.shared(secret(10), 80)).host;
  });
  after(async () => {
    page.ws.terminate();
    await relay.close();
  });

  it('stops reading the box while a visitor does not read, and delivers everything once it does', async () => {
    page.onStream = (end) => void (end.endless = true);
    const v = Visitor.get(relay.port, host);
    v.socket.pause();
    await until('the stream', () => page.streams.length === 1);
    const end = page.streams[0].end;
    // Once the socket buffers on the way are full, nothing more is read from the box.
    const produced = await steady('the box to stop being read', () => end.produced);
    v.socket.resume();
    await until('the visitor to catch up', () => v.bytes >= produced);
    end.finish();
    await until('the visitor to see the end', () => v.closed);
    await until('the stream to end', () => end.closed === undefined);
  });

  it('stops reading from a visitor while the box does not read', async () => {
    let release!: () => void;
    page.onStream = (end) => void (end.gate = new Promise<void>((r) => (release = r)));
    const before = page.dataIn;
    const v = new Visitor(relay.port, `POST / HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
    const chunk = Buffer.alloc(64 * 1024, 0x62);
    let written = 0;
    const pump = (): void => {
      while (v.socket.write(chunk)) written += chunk.length;
    };
    v.socket.on('drain', pump);
    pump();
    // One credit's worth reaches the page; the rest waits in socket buffers, and the visitor can write no more.
    await until('data at the page', () => page.dataIn > before, 10000);
    await steady('the visitor to stop writing', () => written + page.dataIn);
    const sent = page.dataIn - before;
    assert.ok(sent > 0 && sent <= TUNNEL_CREDIT, `${sent} packets`);
    // The visitor's connection breaks. The relay, which stopped reading it, notices
    // once its idle timeout destroys it (or when it reads again): the box's end is aborted.
    const end = page.streams.at(-1)?.end;
    v.socket.resetAndDestroy();
    await until('the stream to go', () => page.tunnel.size === 0, 3000);
    assert.equal(end?.closed, 0x03);
    release();
  });

  it('drops a page that gives more credit than a stream may have', async () => {
    const bad = new Page(url);
    const s = await bad.shared(secret(11), 80);
    // The relay's first stream on this connection is 1; a huge credit, then the page would read no more.
    bad.onStream = () => void bad.ws.send(encodeContinue(1, 0xffffffff));
    const v = new Visitor(relay.port, `POST / HTTP/1.1\r\nHost: ${s.host}\r\n\r\n`);
    v.socket.write(Buffer.alloc(1024 * 1024));
    await until('the page to be dropped', () => bad.closeCode === 1002);
    await until('the visitor to be cut', () => v.closed);
  });

  it('holds what a page that does not read is sent to a bound, however many visitors upload', async () => {
    const slow = new Page(url);
    const s = await slow.shared(secret(12), 80);
    // The box takes nothing (so the page never gives credit again), and the page reads nothing from its WebSocket.
    slow.onStream = (end) => void (end.gate = new Promise<void>(() => {}));
    slow.ws.pause();
    let most = 0;
    const watch = setInterval(() => (most = Math.max(most, relay.backlog)), 1);
    const chunk = Buffer.alloc(64 * 1024, 0x63);
    let written = 0;
    const streams = 64;
    // From 8 addresses: more at once from one than RelayOptions.maxPendingPerClient would be closed before routing.
    const visitors = Array.from({ length: streams }, (_, i) => {
      const v = new Visitor(relay.port, `POST / HTTP/1.1\r\nHost: ${s.host}\r\n\r\n`, `127.0.0.${10 + (i % 8)}`);
      let mine = 0;
      const pump = (): void => {
        while (mine < 1024 * 1024 && v.socket.write(chunk)) (mine += chunk.length), (written += chunk.length);
      };
      v.socket.on('drain', pump);
      pump();
      return v;
    });
    await until('the streams', () => slow.tunnel.size === streams || relay.connections === streams);
    await steady('the visitors to stop writing', () => written, 50, 1000, 30000);
    clearInterval(watch);
    // One credit's worth, and a DATA (with its headers) per stream that had read before the backlog was full. The
    // socket buffers of the page's connection take more; how much is the system's, not the relay's.
    assert.ok(most <= MAX_BACKLOG + streams * (TUNNEL_DATA + 64), `${most} bytes waited`);
    for (const v of visitors) v.socket.destroy();
    slow.ws.terminate();
  });

  it('carries large bodies both ways at full speed for a page keeping to the protocol', async () => {
    const size = 32 * 1024 * 1024;
    let got = 0;
    page.onStream = (end) => {
      end.write = async (data) => {
        got += data.byteLength;
        if (got === size) end.send(OK('done'), true);
      };
    };
    const up = new Visitor(relay.port, `POST / HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
    up.socket.end(Buffer.alloc(size - (`POST / HTTP/1.1\r\nHost: ${host}\r\n\r\n`).length, 0x64));
    assert.match(await up.response(), /done$/);
    page.onStream = (end) => {
      end.send(`HTTP/1.1 200 OK\r\nContent-Length: ${size}\r\n\r\n`);
      end.send('e'.repeat(size), true);
    };
    const down = Visitor.get(relay.port, host);
    await until('the download', () => down.bytes >= size, 30000);
  });

  it('answers 502 when the box refuses, or the page goes away before answering; cuts a response under way', async () => {
    page.onStream = () => 0x44;
    assert.match(
      await Visitor.get(relay.port, host).response(),
      /^HTTP\/1\.1 502 Bad Gateway\r\n[\s\S]*nothing is listening on the shared port in the box\n$/,
    );
    page.onStream = () => {};
    const streams = page.streams.length;
    const waiting = Visitor.get(relay.port, host);
    await until('the stream', () => page.streams.length > streams);
    page.ws.terminate();
    assert.match(await waiting.response(), /^HTTP\/1\.1 502 [\s\S]*the box closed the connection\n$/);
    page = new Page(url);
    await page.shared(secret(10), 80);
    page.onStream = (end) => end.send('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial');
    const cut = Visitor.get(relay.port, host);
    await until('part of the response', () => cut.text.endsWith('partial'));
    page.ws.terminate();
    assert.match(await cut.response(), /\r\n\r\npartial$/);
  });
});

/**
 * A wildcard certificate for relay.test and *.relay.test, as an operator would get one, and its key: for
 * this test only, self-signed, valid until 2126. Made with OpenSSL 3.0 by
 *   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 36500 -subj /CN=relay.test \
 *     -addext subjectAltName=DNS:relay.test,DNS:*.relay.test -keyout key.pem -out cert.pem
 * (the fetch network's CertAuthority issues a certificate for one name only).
 */
const CERT = `-----BEGIN CERTIFICATE-----
MIIBpjCCAUygAwIBAgIUFX5ZGOvLv8ZE82QFqFqXvZfEiNkwCgYIKoZIzj0EAwIw
FTETMBEGA1UEAwwKcmVsYXkudGVzdDAgFw0yNjExMTkxMjE5MDRaGA8yMTI2MTAy
NjEyMTkwNFowFTETMBEGA1UEAwwKcmVsYXkudGVzdDBZMBMGByqGSM49AgEGCCqG
SM49AwEHA0IABKKP5bT2xnQ52MG56iUsJcv+bqa29kLcr8QlgMkr0fTVqKSkCd+v
KecVL0ZXmF7DBjYYgxdEyJK6LhIdsARCo5+jeDB2MB0GA1UdDgQWBBSI9NpMma5A
qmyHn/JB5zUEB2OstTAfBgNVHSMEGDAWgBSI9NpMma5AqmyHn/JB5zUEB2OstTAP
BgNVHRMBAf8EBTADAQH/MCMGA1UdEQQcMBqCCnJlbGF5LnRlc3SCDCoucmVsYXku
dGVzdDAKBggqhkjOPQQDAgNIADBFAiANoV3bHnmVZX7il1dBsixRbcWs7How5D0q
quOHs1ye7gIhAMy6ijEGFwc+rfRhiW51kks+SFrns6LNSRVLYsaftybE
-----END CERTIFICATE-----
`;
// 测试用的自签证书，不保护任何东西
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgqV7eGlbNomEaMTL7
EQqg9cvyZdabboKFVxTkRnwIv5WhRANCAASij+W09sZ0OdjBueolLCXL/m6mtvZC
3K/EJYDJK9H01aikpAnfrynnFS9GV5hewwY2GIMXRMiSui4SHbAEQqOf
-----END PRIVATE KEY-----
`;

describe('relay over TLS', () => {
  let relay: Relay;
  const ca = CERT;
  before(async () => {
    relay = await startRelay({ port: 0, token: TOKEN, publicUrl: 'https://relay.test', tls: { cert: CERT, key: KEY } });
  });
  after(async () => {
    await relay.close();
  });

  it('serves pages and shares on one port, with HTTP/1.1 only', async () => {
    assert.equal(relay.url, `wss://relay.test/${TOKEN}/`);
    const ws = new WebSocket(`wss://127.0.0.1:${relay.port}/${TOKEN}/`, { ca, servername: 'relay.test' } as ClientOptions);
    ws.on('error', () => {});
    await once(ws, 'open');
    const end = new BoxEnd();
    end.send(OK('tls'), true);
    const tunnel = new Tunnel({ send: (p) => ws.send(p), accept: async () => end });
    const messages: ControlMessage[] = [];
    ws.on('message', (d: Buffer, binary: boolean) => {
      if (binary) tunnel.receive(new Uint8Array(d));
      else messages.push(JSON.parse(String(d)) as ControlMessage);
    });
    tunnel.start();
    ws.send(JSON.stringify({ type: 'share', secret: secret(20), port: 443 }));
    await until('the share', () => messages.length > 0);
    const shared = messages[0];
    if (shared.type !== 'shared') throw new Error(JSON.stringify(shared));
    assert.match(shared.url, /^https:\/\/[a-z2-7]{32}\.relay\.test\/$/);
    const host = new URL(shared.url).hostname;
    // A browser would offer h2 and reuse the connection for other shares under the certificate.
    const socket = tlsConnect({ port: relay.port, host: '127.0.0.1', servername: host, ca, ALPNProtocols: ['h2', 'http/1.1'] });
    await once(socket, 'secureConnect');
    assert.equal(socket.alpnProtocol, 'http/1.1');
    let text = '';
    socket.on('data', (d: Buffer) => (text += d));
    socket.end(`GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
    await once(socket, 'close');
    assert.equal(text, OK('tls'));
    ws.terminate();
  });
});
