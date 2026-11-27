// The tunnel between a relay and a sharing page (src/portal/tunnel.ts), two
// ends wired together in memory: streams both ways, half-close, credit in
// both directions, aborting, refusing, protocol errors, share ids.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SHARE_ID_LENGTH, TUNNEL_CREDIT, TUNNEL_DATA, Tunnel, TunnelError, shareId, type Endpoint } from '../../src/portal/tunnel.ts';
import { WISP_CLOSE, WISP_CONTINUE, WISP_DATA, WISP_REFUSED, decodePacket, encodeConnect, encodeContinue, encodePacket } from '../../src/shared/wisp.ts';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean, ms = 3000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

/** An end in memory: `feed` what it reads, it records what it is written. */
class MemEnd implements Endpoint {
  got = '';
  writes = 0;
  reads = 0;
  ended = false;
  closed: number | undefined | null = null;
  /** Writes wait for this. */
  gate: Promise<void> | null = null;
  private input: Uint8Array[] = [];
  private inputEnded = false;
  private wake: (() => void) | null = null;
  /** read() fails once this is set. */
  failure: Error | null = null;

  feed(data: string | Uint8Array, end = false): void {
    if (data.length) this.input.push(typeof data === 'string' ? text(data) : data);
    this.inputEnded ||= end;
    this.poke();
  }
  fail(err: Error): void {
    this.failure = err;
    this.poke();
  }
  private poke(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }
  async read(max: number): Promise<Uint8Array> {
    while (this.input.length === 0 && !this.inputEnded && !this.failure && this.closed === null) {
      await new Promise<void>((r) => (this.wake = r));
    }
    if (this.failure) throw this.failure;
    this.reads++;
    const chunk = this.input.shift() ?? new Uint8Array(0);
    if (chunk.byteLength > max) this.input.unshift(chunk.subarray(max));
    return chunk.subarray(0, max);
  }
  async write(data: Uint8Array): Promise<void> {
    this.writes++;
    this.got += new TextDecoder().decode(data);
    if (this.gate) await this.gate;
  }
  end(): void {
    this.ended = true;
  }
  close(reason?: number): void {
    this.closed = reason;
    this.poke();
  }
}

/** A relay-side tunnel and a page-side one, wired together; every packet is recorded. */
function pair(accept: (host: string, port: number) => Promise<Endpoint | number>) {
  const log: { from: 'relay' | 'page'; type: number; stream: number; size: number }[] = [];
  const errors: Error[] = [];
  const wire = (from: 'relay' | 'page', to: () => Tunnel) => (p: Uint8Array<ArrayBuffer>) => {
    const d = decodePacket(p);
    if (d) log.push({ from, type: d.type, stream: d.stream, size: d.payload.byteLength });
    queueMicrotask(() => {
      try {
        to().receive(p);
      } catch (err) {
        errors.push(err as Error);
      }
    });
  };
  const relay: Tunnel = new Tunnel({ send: wire('relay', () => page) });
  const page: Tunnel = new Tunnel({ send: wire('page', () => relay), accept });
  page.start();
  relay.start();
  return { relay, page, log, errors };
}

describe('tunnel', () => {
  it('carries a stream both ways; each direction ends on its own, then both sides forget it', async () => {
    const box = new MemEnd();
    const accepted: [string, number][] = [];
    const t = pair(async (host, port) => {
      accepted.push([host, port]);
      return box;
    });
    await until('credit', () => t.relay.ready && t.page.ready);
    const visitor = new MemEnd();
    const id = t.relay.open('share-id', 8080, visitor);
    assert.equal(id, 1);
    visitor.feed('GET / HTTP/1.1\r\n\r\n');
    await until('the request', () => box.got === 'GET / HTTP/1.1\r\n\r\n');
    assert.deepEqual(accepted, [['share-id', 8080]]);
    // The visitor half-closes; the box still answers.
    visitor.feed('', true);
    await until('the end', () => box.ended);
    box.feed('HTTP/1.1 200 OK\r\n\r\nbody');
    await until('the response', () => visitor.got === 'HTTP/1.1 200 OK\r\n\r\nbody');
    assert.equal(t.relay.size, 1);
    box.feed('', true);
    await until('both to forget it', () => t.relay.size === 0 && t.page.size === 0);
    assert.equal(visitor.ended, true);
    assert.equal(box.closed, undefined);
    assert.equal(visitor.closed, undefined);
    assert.equal(t.log.filter((p) => p.type === WISP_CLOSE).length, 0);
    assert.deepEqual(t.errors, []);
  });

  it('gives credit in both directions: a writer stops while the reader on the other side does not read', async () => {
    const box = new MemEnd();
    let release!: () => void;
    box.gate = new Promise<void>((r) => (release = r));
    const t = pair(async () => box);
    await until('credit', () => t.relay.ready);
    const visitor = new MemEnd();
    t.relay.open('s', 1, visitor);
    // The visitor sends far more than the credit; the box takes nothing.
    for (let i = 0; i < 4 * TUNNEL_CREDIT; i++) visitor.feed(new Uint8Array(TUNNEL_DATA));
    await sleep(50);
    const sent = (from: 'relay' | 'page'): number => t.log.filter((p) => p.from === from && p.type === WISP_DATA).length;
    assert.equal(sent('relay'), TUNNEL_CREDIT);
    assert.equal(visitor.reads, TUNNEL_CREDIT);
    assert.equal(box.writes, 1);
    release();
    box.gate = null;
    await until('all of it', () => box.got.length === 4 * TUNNEL_CREDIT * TUNNEL_DATA);
    // Credit came back after each full credit's worth had arrived and was written.
    assert.equal(t.log.filter((p) => p.from === 'page' && p.type === WISP_CONTINUE && p.stream === 1).length, 4);
    // The other way round: the visitor does not read.
    let open!: () => void;
    visitor.gate = new Promise<void>((r) => (open = r));
    for (let i = 0; i < 3 * TUNNEL_CREDIT; i++) box.feed(new Uint8Array(TUNNEL_DATA));
    await sleep(50);
    assert.equal(sent('page'), TUNNEL_CREDIT);
    open();
    visitor.gate = null;
    await until('all of it back', () => visitor.got.length === 3 * TUNNEL_CREDIT * TUNNEL_DATA);
    assert.deepEqual(t.errors, []);
  });

  it('aborts a stream at once with CLOSE, in either direction, and when the WebSocket goes', async () => {
    const boxes: MemEnd[] = [];
    const t = pair(async () => {
      const b = new MemEnd();
      boxes.push(b);
      return b;
    });
    await until('credit', () => t.relay.ready);
    const visitors = [new MemEnd(), new MemEnd(), new MemEnd(), new MemEnd()];
    const ids = visitors.map((v, i) => t.relay.open(i < 3 ? 'a' : 'b', 80, v));
    await until('four streams', () => boxes.length === 4 && t.page.size === 4);
    // A visitor's connection breaks: the box end is aborted.
    visitors[0].fail(new Error('reset'));
    await until('the box end to be closed', () => boxes[0].closed !== null);
    assert.equal(boxes[0].closed, 0x03);
    // The box end breaks: the visitor is aborted.
    boxes[1].fail(new Error('reset'));
    await until('the visitor to be closed', () => visitors[1].closed !== null);
    assert.equal(visitors[1].closed, 0x03);
    // The relay resets one stream; the page aborts all of a share's.
    t.relay.reset(ids[2]);
    await until('the reset', () => boxes[2].closed === 0x03);
    t.page.abort('b', 0x02);
    await until('the share to go', () => visitors[3].closed === 0x02);
    assert.equal(t.relay.size + t.page.size, 0);
    // The WebSocket goes: streams end without a word.
    const v = new MemEnd();
    t.relay.open('a', 80, v);
    await until('the stream', () => t.page.size === 1);
    const before = t.log.length;
    t.relay.close();
    t.page.close();
    assert.equal(v.closed, 0x03);
    assert.equal(boxes.at(-1)?.closed, 0x03);
    assert.equal(t.log.length, before);
    assert.throws(() => t.relay.open('a', 80, new MemEnd()), /not ready/);
  });

  it('refuses a stream when the page says so', async () => {
    const t = pair(async (_host, port) => (port === 80 ? new MemEnd() : WISP_REFUSED));
    await until('credit', () => t.relay.ready);
    const v = new MemEnd();
    t.relay.open('s', 81, v);
    await until('the refusal', () => v.closed !== null);
    assert.equal(v.closed, WISP_REFUSED);
    assert.equal(t.relay.size + t.page.size, 0);
  });

  it('treats a broken protocol as an error of the whole tunnel', async () => {
    const page = (): Tunnel => new Tunnel({ send: () => {}, accept: async () => new MemEnd() });
    assert.throws(() => page().receive(new Uint8Array(3)), TunnelError);
    // Nothing before the initial credit, and that only once.
    assert.throws(() => page().receive(encodeConnect(1, 80, 'x')), /no initial CONTINUE/);
    const p = page();
    p.receive(encodeContinue(0, TUNNEL_CREDIT));
    assert.throws(() => p.receive(encodeContinue(0, 1)), TunnelError);
    // A CONNECT to a side that does not accept streams, or for a stream that exists.
    const relay = new Tunnel({ send: () => {} });
    relay.receive(encodeContinue(0, TUNNEL_CREDIT));
    assert.throws(() => relay.receive(encodeConnect(1, 80, 'x')), /unexpected CONNECT/);
    p.receive(encodeConnect(1, 80, 'x'));
    assert.throws(() => p.receive(encodeConnect(1, 80, 'x')), /unexpected CONNECT/);
    // DATA beyond the credit, or too large, or after the end.
    for (let i = 0; i < TUNNEL_CREDIT; i++) p.receive(encodePacket(WISP_DATA, 1, new Uint8Array(1)));
    assert.throws(() => p.receive(encodePacket(WISP_DATA, 1, new Uint8Array(1))), /beyond the credit/);
    p.receive(encodeConnect(2, 80, 'x'));
    assert.throws(() => p.receive(encodePacket(WISP_DATA, 2, new Uint8Array(TUNNEL_DATA + 1))), /beyond the credit/);
    p.receive(encodeConnect(3, 80, 'x'));
    p.receive(encodePacket(WISP_DATA, 3));
    assert.throws(() => p.receive(encodePacket(WISP_DATA, 3, new Uint8Array(1))), /after the end/);
    assert.throws(() => p.receive(encodePacket(0x05, 3)), /unknown packet type/);
    // What comes for a stream that is gone is ignored.
    p.receive(encodePacket(WISP_DATA, 99, new Uint8Array(1)));
  });

  it('refuses credit beyond TUNNEL_CREDIT or given again before it is spent, and reads no endpoint while there is no room', async () => {
    assert.throws(() => new Tunnel({ send: () => {} }).receive(encodeContinue(0, TUNNEL_CREDIT + 1)), /initial credit/);
    let room: Promise<void> | null = new Promise<void>(() => {});
    const sent: number[] = [];
    const relay = new Tunnel({ send: (p) => void sent.push(decodePacket(p)?.type ?? -1), room: () => room });
    relay.receive(encodeContinue(0, TUNNEL_CREDIT));
    const v = new MemEnd();
    v.feed('x'.repeat(10));
    const id = relay.open('s', 80, v);
    await sleep(20);
    assert.equal(v.reads, 0);
    assert.throws(() => relay.receive(encodeContinue(id, TUNNEL_CREDIT)), /unspent/);
    assert.throws(() => relay.receive(encodeContinue(id, 0xffffffff)), /unspent/);
    // With room, one DATA goes; the rest of the credit stays unspent.
    room = null;
    const open = new Tunnel({ send: (p) => void sent.push(decodePacket(p)?.type ?? -1) });
    open.receive(encodeContinue(0, TUNNEL_CREDIT));
    const w = new MemEnd();
    w.feed('y');
    const id2 = open.open('s', 80, w);
    await until('a read', () => w.reads === 1);
    assert.throws(() => open.receive(encodeContinue(id2, 1)), /unspent/);
  });

  it('derives share ids from secrets: 160 bits, lower-case base32', async () => {
    const a = await shareId('a-secret-of-enough-length');
    assert.match(a, new RegExp(`^[a-z2-7]{${SHARE_ID_LENGTH}}$`));
    assert.equal(await shareId('a-secret-of-enough-length'), a);
    assert.notEqual(await shareId('a-secret-of-enough-lengtH'), a);
  });
});
