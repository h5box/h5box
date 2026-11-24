// The kernel's Wisp client (src/kernel/net/wisp.ts) against a server built
// from hand-made packets: the handshake, credits, close reasons, streams
// interleaved on one WebSocket, the receive window, and reading that stops
// while the box has too much to read (WebSocketStream).

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import type { NetConnection, NetSink } from '../../src/kernel/net/backend.ts';
import { HOLD_LIMIT, LINGER_MS, MAX_DATA, WispBackend, closeReasonError, type WebSocketStreamLike } from '../../src/kernel/net/wisp.ts';
import {
  WISP_CLOSE,
  WISP_CONNECT,
  WISP_DATA,
  decodePacket,
  encodeClose,
  encodeConnect,
  encodeContinue,
  encodePacket,
  wispUrl,
  type WispPacket,
} from '../../src/shared/wisp.ts';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const deadline = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** Records what a connection delivers. */
class Recorder implements NetSink {
  data = '';
  bytes = 0;
  ended = false;
  writable = 0;
  closed: string | null | undefined = undefined;
  conn: NetConnection | null = null;
  /** Acknowledge everything at once (else the test does). */
  autoConsume = true;
  onData(d: Uint8Array): void {
    this.data += new TextDecoder().decode(d);
    this.bytes += d.byteLength;
    if (this.autoConsume) queueMicrotask(() => this.conn?.consumed(d.byteLength));
  }
  onEnd(): void {
    this.ended = true;
  }
  onWritable(): void {
    this.writable++;
  }
  onClose(error: string | null): void {
    this.closed = error;
  }
}

/** A Wisp server speaking hand-made packets. */
class Server {
  readonly wss: WebSocketServer;
  readonly sockets: WebSocket[] = [];
  readonly packets: WispPacket[] = [];
  /** What each new WebSocket is sent first (default: CONTINUE with 4 packets of credit). */
  greeting: Uint8Array[] | null = [encodeContinue(0, 4)];

  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.wss.on('connection', (ws) => {
      this.sockets.push(ws);
      ws.on('message', (data: Buffer) => this.packets.push(decodePacket(new Uint8Array(data)) as WispPacket));
      for (const p of this.greeting ?? []) ws.send(p);
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}/token/`;
  }

  send(p: Uint8Array): void {
    this.sockets.at(-1)?.send(p);
  }

  of(type: number, stream?: number): WispPacket[] {
    return this.packets.filter((p) => p.type === type && (stream === undefined || p.stream === stream));
  }

  close(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    return new Promise((resolve) => this.wss.close(() => resolve()));
  }
}

describe('Wisp packets', () => {
  it('encodes and decodes', () => {
    assert.deepEqual([...encodeConnect(0x01020304, 443, 'a.b')], [1, 4, 3, 2, 1, 1, 0xbb, 0x01, 97, 46, 98]);
    assert.deepEqual([...encodeContinue(0, 128)], [3, 0, 0, 0, 0, 128, 0, 0, 0]);
    assert.deepEqual([...encodeClose(7, 0x02)], [4, 7, 0, 0, 0, 2]);
    const p = decodePacket(encodePacket(WISP_DATA, 0xffffffff, text('xy')));
    assert.ok(p);
    assert.equal(p.type, WISP_DATA);
    assert.equal(p.stream, 0xffffffff);
    assert.deepEqual([...p.payload], [120, 121]);
    assert.equal(decodePacket(Uint8Array.of(1, 0, 0)), null);
  });

  it('maps close reasons to errno', () => {
    const cases: [number, boolean, string | null][] = [
      [0x02, false, null],
      [0x02, true, null],
      [0x01, false, 'ECONNREFUSED'],
      [0x01, true, 'ECONNRESET'],
      [0x03, false, 'ECONNREFUSED'],
      [0x03, true, 'ECONNRESET'],
      [0x41, false, 'EPERM'],
      [0x48, false, 'EPERM'],
      [0x42, false, 'EHOSTUNREACH'],
      [0x43, false, 'ETIMEDOUT'],
      [0x44, false, 'ECONNREFUSED'],
      [0x47, true, 'ETIMEDOUT'],
      [0x49, false, 'ECONNREFUSED'],
      [0x49, true, 'ECONNRESET'],
      [0xc0, false, 'EACCES'],
    ];
    for (const [reason, confirmed, want] of cases) assert.equal(closeReasonError(reason, confirmed), want, `0x${reason.toString(16)}`);
  });

  it('normalizes URLs', () => {
    assert.equal(wispUrl('https://example.com/t'), 'wss://example.com/t/');
    assert.equal(wispUrl('/wisp/', 'http://example.com/page'), 'ws://example.com/wisp/');
    assert.throws(() => wispUrl('ftp://example.com/'));
  });
});

describe('Wisp client', () => {
  let server: Server;
  before(async () => {
    server = new Server();
    await new Promise((resolve) => server.wss.once('listening', resolve));
  });
  after(() => server.close());

  const open = async (be: WispBackend, port = 80, window = 1 << 20): Promise<Recorder> => {
    const r = new Recorder();
    r.conn = await be.connect('example.com', port, r, window);
    return r;
  };

  it('waits for the first CONTINUE, then opens streams with CONNECT', async () => {
    server.greeting = null;
    const be = new WispBackend({ url: server.url });
    const pending = open(be, 8080);
    await until(() => server.sockets.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(server.packets.length, 0); // nothing before the server's CONTINUE
    server.send(encodeContinue(0, 4));
    await pending;
    await until(() => server.of(WISP_CONNECT).length === 1);
    const [c] = server.of(WISP_CONNECT);
    assert.notEqual(c.stream, 0);
    assert.deepEqual([...c.payload.subarray(0, 3)], [1, 8080 & 0xff, 8080 >> 8]); // TCP, port LE
    assert.equal(new TextDecoder().decode(c.payload.subarray(3)), 'example.com');
    be.close();
    server.greeting = [encodeContinue(0, 4)];
  });

  it('honours credits: one DATA packet each, more after CONTINUE', async () => {
    server.packets.length = 0;
    server.greeting = [encodeContinue(0, 2)];
    const be = new WispBackend({ url: server.url });
    const r = await open(be);
    const conn = r.conn as NetConnection;
    await until(() => server.of(WISP_CONNECT).length === 1);
    const id = server.of(WISP_CONNECT)[0].stream;
    assert.equal(conn.writeRoom, 2 * MAX_DATA);
    assert.equal(conn.write(new Uint8Array(3 * MAX_DATA)), 2 * MAX_DATA);
    assert.equal(conn.writeRoom, 0);
    assert.equal(conn.write(text('x')), 0);
    await until(() => server.of(WISP_DATA, id).length === 2);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(server.of(WISP_DATA, id).length, 2);
    server.send(encodeContinue(id, 5));
    await until(() => r.writable === 1);
    assert.equal(conn.writeRoom, 5 * MAX_DATA);
    assert.equal(conn.write(text('tail')), 4);
    await until(() => server.of(WISP_DATA, id).length === 3);
    be.close();
    server.greeting = [encodeContinue(0, 4)];
  });

  it('keeps streams on one WebSocket apart', async () => {
    server.packets.length = 0;
    const before = server.sockets.length;
    const be = new WispBackend({ url: server.url });
    const a = await open(be);
    const b = await open(be);
    await until(() => server.of(WISP_CONNECT).length === 2);
    assert.equal(server.sockets.length, before + 1);
    const [ia, ib] = server.of(WISP_CONNECT).map((p) => p.stream);
    assert.notEqual(ia, ib);
    server.send(encodePacket(WISP_DATA, ib, text('b1')));
    server.send(encodePacket(WISP_DATA, ia, text('a1')));
    server.send(encodePacket(WISP_DATA, ib, text('b2')));
    server.send(encodeClose(ib, 0x02));
    server.send(encodePacket(WISP_DATA, ia, text('a2')));
    await until(() => a.data === 'a1a2' && b.closed !== undefined);
    assert.equal(b.data, 'b1b2');
    assert.equal(b.ended, true);
    assert.equal(b.closed, null);
    assert.equal(a.closed, undefined);
    // Stream a goes on.
    a.conn?.write(text('more'));
    await until(() => server.of(WISP_DATA, ia).length === 1);
    be.close();
    await until(() => a.closed !== undefined);
    assert.equal(a.closed, 'ECONNRESET');
  });

  it('reports close reasons, depending on whether the stream showed it was connected', async () => {
    const be = new WispBackend({ url: server.url });
    for (const [reason, afterData, want] of [
      [0x44, false, 'ECONNREFUSED'],
      [0x03, false, 'ECONNREFUSED'],
      [0x03, true, 'ECONNRESET'],
      [0x48, false, 'EPERM'],
      [0x42, false, 'EHOSTUNREACH'],
      [0x43, false, 'ETIMEDOUT'],
    ] as const) {
      server.packets.length = 0;
      const r = await open(be);
      await until(() => server.of(WISP_CONNECT).length === 1);
      const id = server.of(WISP_CONNECT)[0].stream;
      if (afterData) server.send(encodePacket(WISP_DATA, id, text('hi')));
      server.send(encodeClose(id, reason));
      await until(() => r.closed !== undefined);
      assert.equal(r.closed, want, `0x${reason.toString(16)}`);
      assert.equal(r.ended, false);
    }
    be.close();
  });

  it('delivers no more than the window until the box reads', async () => {
    server.packets.length = 0;
    const be = new WispBackend({ url: server.url });
    const r = new Recorder();
    r.autoConsume = false;
    r.conn = await be.connect('example.com', 80, r, 1000);
    await until(() => server.of(WISP_CONNECT).length === 1);
    const id = server.of(WISP_CONNECT)[0].stream;
    for (let i = 0; i < 3; i++) server.send(encodePacket(WISP_DATA, id, new Uint8Array(600)));
    server.send(encodeClose(id, 0x02));
    await until(() => r.bytes === 1000);
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(r.bytes, 1000);
    assert.equal(r.closed, undefined); // the close waits behind the data
    r.conn.consumed(1000);
    await until(() => r.closed !== undefined);
    assert.equal(r.bytes, 1800);
    assert.equal(r.ended, true);
    be.close();
  });

  it('sends CLOSE when the box closes, a moment after its last write', async () => {
    server.packets.length = 0;
    const be = new WispBackend({ url: server.url });
    const quiet = await open(be);
    const busy = await open(be);
    await until(() => server.of(WISP_CONNECT).length === 2);
    const [iq, ib] = server.of(WISP_CONNECT).map((p) => p.stream);
    busy.conn?.write(text('request'));
    const t0 = performance.now();
    quiet.conn?.close();
    busy.conn?.close();
    await until(() => server.of(WISP_CLOSE, iq).length === 1);
    assert.ok(performance.now() - t0 < LINGER_MS / 2);
    assert.equal(server.of(WISP_CLOSE, ib).length, 0);
    await until(() => server.of(WISP_CLOSE, ib).length === 1, LINGER_MS + 1000);
    assert.ok(performance.now() - t0 >= LINGER_MS - 100);
    assert.deepEqual([...server.of(WISP_CLOSE, ib)[0].payload], [0x02]);
    be.close();
  });

  it('keeps that moment though the wall clock jumps an hour ahead after the last write', async () => {
    server.packets.length = 0;
    const be = new WispBackend({ url: server.url });
    const busy = await open(be);
    await until(() => server.of(WISP_CONNECT).length === 1);
    const id = server.of(WISP_CONNECT)[0].stream;
    busy.conn?.write(text('request'));
    const realNow = Date.now; // wall clock: the test moves it
    Date.now = () => realNow() + 3_600_000;
    try {
      const t0 = performance.now();
      busy.conn?.close();
      await new Promise((r) => setTimeout(r, LINGER_MS / 2));
      assert.equal(server.of(WISP_CLOSE, id).length, 0, 'CLOSE went at once');
      await until(() => server.of(WISP_CLOSE, id).length === 1, LINGER_MS + 1000);
      assert.ok(performance.now() - t0 >= LINGER_MS - 100);
    } finally {
      Date.now = realNow;
    }
    be.close();
  });

  it('opens a new WebSocket after the server closed the last one', async () => {
    const be = new WispBackend({ url: server.url });
    const a = await open(be);
    const n = server.sockets.length;
    server.sockets.at(-1)?.close();
    await until(() => a.closed !== undefined);
    assert.equal(a.closed, 'ECONNRESET');
    await open(be);
    assert.equal(server.sockets.length, n + 1);
    be.close();
  });

  it('fails connections the server refuses outright', async () => {
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (err) => (err as { code: string }).code);
    server.greeting = [encodeClose(0, 0xc0)];
    assert.equal(await code(open(new WispBackend({ url: server.url }))), 'EACCES');
    server.greeting = [encodePacket(0x05, 0, Uint8Array.of(2, 0))]; // INFO: Wisp v2 only
    assert.equal(await code(open(new WispBackend({ url: server.url }))), 'ECONNRESET');
    server.greeting = null;
    const silent = new WispBackend({ url: server.url, timeoutMs: 200 });
    assert.equal(await code(open(silent)), 'ENETUNREACH');
    silent.close();
    server.greeting = [encodeContinue(0, 4)];
    assert.equal(await code(open(new WispBackend({ url: 'ws://127.0.0.1:1/' }))), 'ENETUNREACH');
  });
});

/** A WebSocketStream whose reads are counted: the server's packets are queued by the test. */
class FakeStream implements WebSocketStreamLike {
  static last: FakeStream;
  readonly opened: WebSocketStreamLike['opened'];
  readonly closed: Promise<unknown>;
  readonly written: WispPacket[] = [];
  private readonly queue: Uint8Array[] = [];
  private waiting: (() => void) | null = null;
  delivered = 0;

  constructor(_url: string) {
    FakeStream.last = this;
    const readable = new ReadableStream<ArrayBuffer>(
      {
        pull: async (controller) => {
          while (this.queue.length === 0) await new Promise<void>((r) => (this.waiting = r));
          const p = this.queue.shift() as Uint8Array;
          this.delivered++;
          controller.enqueue(p.buffer.slice(p.byteOffset, p.byteOffset + p.byteLength) as ArrayBuffer);
        },
      },
      { highWaterMark: 0 },
    );
    const writable = new WritableStream<Uint8Array>({ write: (p) => void this.written.push(decodePacket(p) as WispPacket) });
    this.opened = Promise.resolve({ readable, writable });
    this.closed = new Promise(() => {});
  }

  push(...packets: Uint8Array[]): void {
    this.queue.push(...packets);
    this.waiting?.();
    this.waiting = null;
  }

  close(): void {}
}

describe('Wisp client over a WebSocketStream', () => {
  it('stops reading while the box has more than HOLD_LIMIT bytes to read, and goes on after', async () => {
    const be = new WispBackend({ url: 'ws://example.invalid/', WebSocketStream: FakeStream });
    const r = new Recorder();
    r.autoConsume = false;
    const pending = be.connect('example.com', 80, r, 65536);
    await until(() => FakeStream.last !== undefined);
    const ws = FakeStream.last;
    ws.push(encodeContinue(0, 8));
    r.conn = await pending;
    await until(() => ws.written.length === 1);
    const id = ws.written[0].stream;
    const PACKETS = 200;
    const chunk = new Uint8Array(65536);
    for (let i = 0; i < PACKETS; i++) ws.push(encodePacket(WISP_DATA, id, chunk));
    await until(() => r.bytes === 65536);
    await new Promise((res) => setTimeout(res, 100));
    // About HOLD_LIMIT read ahead, not all of it.
    const limit = HOLD_LIMIT / 65536;
    assert.ok(ws.delivered > limit && ws.delivered < limit + 8, `read ${ws.delivered} packets`);
    // The box reads: everything comes.
    r.autoConsume = true;
    r.conn.consumed(r.bytes);
    await until(() => r.bytes === PACKETS * 65536, 5000);
    assert.equal(ws.delivered, PACKETS + 1);
    be.close();
  });
});
