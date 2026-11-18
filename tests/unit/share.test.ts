// box.share() (src/portal/share.ts), the page's side of public portals,
// against the relay (relay/server.ts) and against a hostile relay, with a
// kernel link that stands in for the box: URLs and ids, reaching only the
// shared port, reconnection with the same URL, refusals, a share claimed by
// another page, closing.

import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { startRelay, type Relay } from '../../relay/server.ts';
import { H5Box, type PortalShare, type ShareState } from '../../src/api/h5box.ts';
import { H5BoxError, type KernelLink } from '../../src/api/link.ts';
import { shareId } from '../../src/portal/tunnel.ts';
import { E } from '../../src/shared/errno.ts';
import { WISP_CLOSE, WISP_INVALID, decodePacket, encodeConnect, encodeContinue, type WispPacket } from '../../src/shared/wisp.ts';

const TOKEN = 'share-token';
const EMPTY = new Uint8Array(0);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** A connection into the fake box: the server answers once with `reply`, or never. */
class Conn {
  private out: Uint8Array[] = [];
  private ended = false;
  private wake: (() => void) | null = null;
  closed = false;
  private readonly reply: string | null;
  constructor(reply: string | null) {
    this.reply = reply;
  }
  write(data: Uint8Array): void {
    if (this.reply === null || data.byteLength === 0 || this.out.length > 0 || this.ended) return;
    this.out.push(new TextEncoder().encode(this.reply));
    this.ended = true;
    this.poke();
  }
  async read(): Promise<Uint8Array> {
    while (this.out.length === 0 && !this.ended && !this.closed) await new Promise<void>((r) => (this.wake = r));
    return this.out.shift() ?? EMPTY;
  }
  close(): void {
    this.closed = true;
    this.poke();
  }
  private poke(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }
}

/** Stands in for the kernel: servers on some ports, each answering one HTTP request. */
class FakeBox implements KernelLink {
  /** Ports the tunnel asked to connect to. */
  readonly connects: number[] = [];
  readonly conns = new Map<number, Conn>();
  private next = 1;
  private readonly servers: Record<number, string | null>;
  constructor(servers: Record<number, string | null>) {
    this.servers = servers;
  }
  async call<T>(method: string, ...args: unknown[]): Promise<T> {
    const id = args[0] as number;
    const conn = this.conns.get(id);
    switch (method) {
      case 'connectPort': {
        this.connects.push(id);
        const body = this.servers[id];
        if (body === undefined) throw new H5BoxError(`nothing is listening on port ${id}`, E.CONNREFUSED);
        const reply = body === null ? null : `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`;
        this.conns.set(this.next, new Conn(reply));
        return this.next++ as T;
      }
      case 'streamRead':
        return (conn ? await conn.read() : EMPTY) as T;
      case 'streamWrite':
        conn?.write(args[1] as Uint8Array);
        return undefined as T;
      case 'streamShutdown':
        return undefined as T;
      case 'streamClose':
        conn?.close();
        this.conns.delete(id);
        return undefined as T;
    }
    throw new Error(`unexpected call ${method}`);
  }
  onEvent(): void {}
  async close(): Promise<void> {}
}

/** GET / at a share's URL, through the relay. */
function get(relay: Relay, url: string): Promise<string> {
  return new Promise((resolve) => {
    const s = tcpConnect(relay.port, '127.0.0.1');
    let text = '';
    s.on('data', (d: Buffer) => (text += d));
    s.on('close', () => resolve(text));
    s.on('error', () => {});
    s.write(`GET / HTTP/1.1\r\nHost: ${new URL(url).host}\r\n\r\n`);
  });
}
const body = (response: string): string => response.slice(response.indexOf('\r\n\r\n') + 4);

function states(share: PortalShare): [ShareState, string][] {
  const seen: [ShareState, string][] = [];
  share.onStatus((state, reason) => seen.push([state, reason]));
  return seen;
}

describe('box.share through the relay', () => {
  let relay: Relay;
  let url: string;
  before(async () => {
    relay = await startRelay({ port: 0, token: TOKEN, maxShares: 2 });
    url = `ws://127.0.0.1:${relay.port}/${TOKEN}/`;
  });
  after(() => relay.close());

  it('shares a port at a URL of its own, under a secret the page can keep', async () => {
    const link = new FakeBox({ 8080: 'eighty-eighty', 8081: 'eighty-eighty-one' });
    const box = new H5Box(link);
    const a = await box.share(8080, { relay: url });
    const b = await box.share(8081, { relay: `http://127.0.0.1:${relay.port}/${TOKEN}` });
    assert.equal(a.state, 'online');
    assert.match(a.url, new RegExp(`^http://[a-z2-7]{32}\\.localhost:${relay.port}/$`));
    assert.notEqual(a.url, b.url);
    assert.match(a.secret, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(body(await get(relay, a.url)), 'eighty-eighty');
    assert.equal(body(await get(relay, b.url)), 'eighty-eighty-one');
    assert.equal(relay.clients, 1, 'one WebSocket for both');
    // The same secret gives the same URL again; at another relay host, another one.
    a.close();
    assert.equal(a.state, 'closed');
    assert.match(await get(relay, a.url), /^HTTP\/1\.1 404 /);
    const again = await box.share(8080, { relay: url, secret: a.secret });
    assert.equal(again.url, a.url);
    const elsewhere = await box.share(8080, { relay: `ws://localhost:${relay.port}/${TOKEN}/`, secret: a.secret });
    assert.notEqual(elsewhere.url, a.url);
    await assert.rejects(box.share(8080, { relay: url, secret: a.secret }), { code: 'EEXIST' });
    await assert.rejects(box.share(8080, { relay: url, secret: 'short' }), { code: 'EINVAL' });
    await assert.rejects(box.share(0, { relay: url }), { code: 'EINVAL' });
    box.shutdown();
    await until('the WebSockets to close', () => relay.clients === 0);
    assert.match(await get(relay, again.url), /^HTTP\/1\.1 404 /);
  });

  it('answers 502 while nothing listens on the shared port, and closes connections when the share closes', async () => {
    const link = new FakeBox({ 9000: null });
    const box = new H5Box(link);
    const s = await box.share(9001, { relay: url });
    assert.match(await get(relay, s.url), /^HTTP\/1\.1 502 [\s\S]*nothing is listening on the shared port in the box\n$/);
    const hanging = await box.share(9000, { relay: url });
    const pending = get(relay, hanging.url);
    await until('the connection', () => link.conns.size === 1);
    hanging.close();
    assert.match(await pending, /^HTTP\/1\.1 502 /);
    await until('the box connection to close', () => link.conns.size === 0);
    s.close();
  });

  it('refuses what the relay refuses, and fails when it cannot be reached', async () => {
    const box = new H5Box(new FakeBox({}));
    await box.share(1, { relay: url });
    await box.share(2, { relay: url });
    await assert.rejects(box.share(3, { relay: url }), (err: H5BoxError) => {
      assert.equal(err.code, 'EACCES');
      assert.match(err.message, /at most 2 shares per connection/);
      return true;
    });
    await assert.rejects(box.share(1, { relay: `ws://127.0.0.1:${relay.port}/wrong/` }), { code: 'ECONNREFUSED' });
    const closed = await startRelay({ port: 0, token: TOKEN });
    await closed.close();
    await assert.rejects(box.share(1, { relay: `ws://127.0.0.1:${closed.port}/${TOKEN}/` }), { code: 'ECONNREFUSED' });
    box.shutdown();
  });

  it('ends a share that another page claims with the same secret', async () => {
    const first = new H5Box(new FakeBox({ 80: 'first' }));
    const second = new H5Box(new FakeBox({ 80: 'second' }));
    const a = await first.share(80, { relay: url });
    const seen = states(a);
    const b = await second.share(80, { relay: url, secret: a.secret });
    assert.equal(b.url, a.url);
    await until('the first to end', () => a.state === 'closed');
    assert.deepEqual(seen, [['closed', 'claimed by another connection']]);
    assert.equal(body(await get(relay, a.url)), 'second');
    first.shutdown();
    second.shutdown();
  });
});

describe('box.share when the relay goes away', () => {
  it('goes offline and comes back with the same URL', async () => {
    let relay = await startRelay({ port: 0, token: TOKEN });
    const port = relay.port;
    const box = new H5Box(new FakeBox({ 80: 'back' }));
    const share = await box.share(80, { relay: `ws://127.0.0.1:${port}/${TOKEN}/` });
    const seen = states(share);
    await relay.close();
    await until('offline', () => share.state === 'offline');
    relay = await startRelay({ port, token: TOKEN });
    await until('online again', () => share.state === 'online', 5000);
    assert.deepEqual(seen.map(([state]) => state), ['offline', 'online']);
    assert.equal(body(await get(relay, share.url)), 'back');
    box.shutdown();
    await relay.close();
  });
});

describe('box.share and a hostile relay', () => {
  let wss: WebSocketServer;
  let peer: WebSocket;
  const packets: WispPacket[] = [];
  /** What the fake relay answers to a share message. */
  let answer: (id: string) => object = () => ({});
  before(async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => wss.once('listening', r));
    wss.on('connection', (ws) => {
      peer = ws;
      ws.send(encodeContinue(0, 16));
      ws.on('message', async (data: Buffer, binary: boolean) => {
        if (binary) return void packets.push(decodePacket(new Uint8Array(data)) as WispPacket);
        const msg = JSON.parse(String(data));
        if (msg.type === 'share') ws.send(JSON.stringify({ id: await shareId(msg.secret), ...answer(await shareId(msg.secret)) }));
      });
    });
  });
  after(() => new Promise<void>((r) => wss.close(() => r())));
  const relayUrl = (): string => `ws://127.0.0.1:${(wss.address() as { port: number }).port}/`;

  it('reaches only the shared port', async () => {
    answer = (id) => ({ type: 'shared', url: `https://${id}.relay.example/` });
    const link = new FakeBox({ 80: 'shared', 22: 'secret' });
    const box = new H5Box(link);
    const share = await box.share(80, { relay: relayUrl() });
    const id = new URL(share.url).hostname.split('.')[0];
    peer.send(encodeConnect(1, 22, id));
    peer.send(encodeConnect(2, 80, 'another-share'));
    await until('two refusals', () => packets.filter((p) => p.type === WISP_CLOSE).length === 2);
    assert.deepEqual(
      packets.filter((p) => p.type === WISP_CLOSE).map((p) => [p.stream, p.payload[0]]),
      [
        [1, WISP_INVALID],
        [2, WISP_INVALID],
      ],
    );
    assert.deepEqual(link.connects, []);
    peer.send(encodeConnect(3, 80, id));
    await until('the connection', () => link.connects.length === 1);
    assert.deepEqual(link.connects, [80]);
    box.shutdown();
  });

  it('does not take a share URL that is not http: or https:', async () => {
    answer = () => ({ type: 'shared', url: 'javascript:alert(1)' });
    const box = new H5Box(new FakeBox({}));
    await assert.rejects(box.share(80, { relay: relayUrl() }), /broke the protocol/);
    box.shutdown();
  });
});
