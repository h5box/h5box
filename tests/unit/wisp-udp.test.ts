// UDP in the kernel's Wisp client (src/kernel/net/wisp.ts) against hand-made
// packets on a stand-in WebSocket: a UDP stream per destination, DATA as
// datagrams both ways, close reasons, the limit on streams and the recycling
// of the least recently used and of idle ones, what waits while the
// WebSocket opens, the backlog, and the CLOSE that waits for the last datagram.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DatagramEndpoint, DatagramSink } from '../../src/kernel/net/backend.ts';
import { LINGER_MS, MAX_UDP_STREAMS, UDP_BACKLOG, UDP_WAITING, WispBackend, udpCloseError } from '../../src/kernel/net/wisp.ts';
import {
  WISP_CLOSE,
  WISP_CONNECT,
  WISP_DATA,
  WISP_UDP,
  decodeConnect,
  decodePacket,
  encodeClose,
  encodeContinue,
  encodePacket,
  type WispPacket,
} from '../../src/shared/wisp.ts';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const str = (b: Uint8Array): string => new TextDecoder().decode(b);
const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const deadline = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error('timed out');
    await tick(5);
  }
};

/** A WebSocket the test drives: what the client sends is recorded, the server's packets are handed in. */
class FakeWebSocket {
  static last: FakeWebSocket | null = null;
  /** Whether the next one opens: the server's first CONTINUE (else it fails). */
  static answer = true;
  readyState = 0;
  binaryType = '';
  bufferedAmount = 0;
  readonly sent: WispPacket[] = [];
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor() {
    FakeWebSocket.last = this;
    const answer = FakeWebSocket.answer;
    setTimeout(() => {
      if (!answer) return this.onclose?.();
      this.readyState = 1;
      this.deliver(encodeContinue(0, 128));
    }, 5);
  }

  send(p: Uint8Array): void {
    this.sent.push(decodePacket(p.slice()) as WispPacket);
  }

  close(): void {
    this.readyState = 3;
  }

  deliver(p: Uint8Array): void {
    this.onmessage?.({ data: p.slice().buffer });
  }

  /** The UDP streams opened, by id: [host, port]. */
  get opened(): Map<number, [string, number]> {
    const m = new Map<number, [string, number]>();
    for (const p of this.sent) {
      if (p.type !== WISP_CONNECT) continue;
      const c = decodeConnect(p.payload)!;
      assert.equal(c.type, WISP_UDP);
      m.set(p.stream, [c.host, c.port]);
    }
    return m;
  }

  /** The latest stream opened to a destination. */
  streamOf(host: string, port: number): number {
    let last = 0;
    for (const [id, [h, p]] of this.opened) if (h === host && p === port) last = id;
    return last;
  }

  of(type: number, stream?: number): WispPacket[] {
    return this.sent.filter((p) => p.type === type && (stream === undefined || p.stream === stream));
  }
}

/** Records what an endpoint hears. */
class Sink implements DatagramSink {
  readonly datagrams: [string, number, string][] = [];
  readonly errors: [string, number, string][] = [];
  onDatagram(host: string, port: number, data: Uint8Array): void {
    this.datagrams.push([host, port, str(data)]);
  }
  onError(host: string, port: number, code: string): void {
    this.errors.push([host, port, code]);
  }
}

function backend(udpIdleMs?: number): WispBackend {
  return new WispBackend({ url: 'ws://gateway.test/t/', WebSocket: FakeWebSocket as unknown as typeof WebSocket, WebSocketStream: null, udpIdleMs });
}

async function opened(b: WispBackend): Promise<{ ws: FakeWebSocket; sink: Sink; ep: DatagramEndpoint }> {
  FakeWebSocket.answer = true;
  const sink = new Sink();
  const ep = b.datagram(sink);
  ep.send('first.test', 9, text('hello'));
  await until(() => FakeWebSocket.last!.opened.size === 1);
  return { ws: FakeWebSocket.last!, sink, ep };
}

describe('Wisp client: UDP', () => {
  it('maps close reasons to what the sink hears', () => {
    const cases: [number, string | null][] = [
      [0x02, null],
      [0x41, 'EPERM'],
      [0x48, 'EPERM'],
      [0x42, 'EHOSTUNREACH'],
      [0x03, 'EHOSTUNREACH'],
      [0x01, 'EHOSTUNREACH'],
      [0x44, 'ECONNREFUSED'],
      [0x49, 'ENOBUFS'],
    ];
    for (const [reason, want] of cases) assert.equal(udpCloseError(reason), want, `0x${reason.toString(16)}`);
  });

  it('opens a stream per destination; each DATA is one datagram, both ways', async () => {
    const { ws, sink, ep } = await opened(backend());
    const first = ws.streamOf('first.test', 9);
    // Sent while the WebSocket opened: it went out once the stream did, after the CONNECT.
    assert.deepEqual(ws.of(WISP_DATA, first).map((p) => str(p.payload)), ['hello']);
    assert.ok(ws.sent.indexOf(ws.of(WISP_CONNECT, first)[0]) < ws.sent.indexOf(ws.of(WISP_DATA, first)[0]));
    ep.send('first.test', 9, text('again'));
    ep.send('first.test', 9, new Uint8Array(0));
    ep.send('203.0.113.7', 9, text('other'));
    const other = ws.streamOf('203.0.113.7', 9);
    assert.ok(other > 0 && other !== first);
    assert.equal(ws.opened.size, 2);
    assert.deepEqual(ws.of(WISP_DATA, first).map((p) => str(p.payload)), ['hello', 'again', '']);
    // What comes on a stream is from its destination; empty datagrams count.
    ws.deliver(encodePacket(WISP_DATA, other, text('from other')));
    ws.deliver(encodePacket(WISP_DATA, first, text('one')));
    ws.deliver(encodePacket(WISP_DATA, first, new Uint8Array(0)));
    // Credit does not matter to UDP; packets for streams that do not exist are ignored.
    ws.deliver(encodeContinue(first, 0));
    ws.deliver(encodePacket(WISP_DATA, 999, text('nobody')));
    assert.deepEqual(sink.datagrams, [
      ['203.0.113.7', 9, 'from other'],
      ['first.test', 9, 'one'],
      ['first.test', 9, ''],
    ]);
    assert.deepEqual(sink.errors, []);
    ep.close();
  });

  it('reports how the server closed a stream, and opens a new one for the next datagram', async () => {
    const { ws, sink, ep } = await opened(backend());
    const first = ws.streamOf('first.test', 9);
    ws.deliver(encodeClose(first, 0x48));
    assert.deepEqual(sink.errors, [['first.test', 9, 'EPERM']]);
    ep.send('first.test', 9, text('retry'));
    const second = ws.streamOf('first.test', 9);
    assert.ok(second !== first);
    // An idle stream the server closed: nothing to report.
    ws.deliver(encodeClose(second, 0x02));
    ws.deliver(encodePacket(WISP_DATA, second, text('late')));
    assert.equal(sink.errors.length, 1);
    assert.deepEqual(sink.datagrams, []);
    ep.send('first.test', 9, text('third'));
    ws.deliver(encodeClose(ws.streamOf('first.test', 9), 0x49));
    assert.deepEqual(sink.errors.at(-1), ['first.test', 9, 'ENOBUFS']);
    ep.close();
  });

  it(`keeps at most ${MAX_UDP_STREAMS} streams, closing the least recently used`, async () => {
    const b = backend();
    const { ws, sink, ep } = await opened(b);
    const first = ws.streamOf('first.test', 9);
    // Another socket of the box, on the same WebSocket.
    const other = b.datagram(new Sink());
    for (let i = 1; i < MAX_UDP_STREAMS; i++) (i % 2 ? ep : other).send(`d${i}.test`, 53, text('q'));
    assert.equal(ws.opened.size, MAX_UDP_STREAMS);
    assert.equal(ws.of(WISP_CLOSE).length, 0);
    // Hearing from the first makes d1 the least recently used.
    ws.deliver(encodePacket(WISP_DATA, first, text('pong')));
    ep.send('new.test', 53, text('q'));
    const d1 = ws.streamOf('d1.test', 53);
    await until(() => ws.of(WISP_CLOSE, d1).length === 1, LINGER_MS + 1000);
    assert.deepEqual([...ws.of(WISP_CLOSE).map((p) => p.stream)], [d1]);
    assert.equal(ws.of(WISP_CLOSE, d1)[0].payload[0], 0x02);
    // The first stays; d1 gets a new stream when it is used again (and d2 goes).
    ep.send('first.test', 9, text('still'));
    assert.equal(ws.of(WISP_DATA, first).length, 2);
    ep.send('d1.test', 53, text('back'));
    assert.ok(ws.streamOf('d1.test', 53) !== d1);
    assert.deepEqual(sink.errors, []);
    ep.close();
    other.close();
  });

  it('closes streams idle for udpIdleMs', async () => {
    const { ws, ep } = await opened(backend(200));
    const first = ws.streamOf('first.test', 9);
    await until(() => ws.of(WISP_CLOSE, first).length === 1, LINGER_MS + 2000);
    ep.send('first.test', 9, text('later'));
    assert.ok(ws.streamOf('first.test', 9) !== first);
    ep.close();
  });

  it('does not take a stream for idle when the wall clock jumps an hour ahead', async () => {
    const { ws, ep } = await opened(backend(2000));
    const first = ws.streamOf('first.test', 9);
    const realNow = Date.now; // wall clock: the test moves it
    Date.now = () => realNow() + 3_600_000;
    try {
      // Two sweeps (every udpIdleMs / 4) at least.
      await new Promise((r) => setTimeout(r, 1200));
      assert.equal(ws.of(WISP_CLOSE, first).length, 0);
    } finally {
      Date.now = realNow;
    }
    ep.close();
  });

  it('closes a stream a moment after its last datagram', async () => {
    const { ws, ep } = await opened(backend());
    const first = ws.streamOf('first.test', 9);
    const t0 = performance.now();
    ep.close();
    assert.equal(ws.of(WISP_CLOSE, first).length, 0);
    // Closed: nothing more is sent or heard.
    assert.equal(ep.send('first.test', 9, text('x')), false);
    await until(() => ws.of(WISP_CLOSE, first).length === 1, LINGER_MS + 1000);
    assert.ok(performance.now() - t0 >= LINGER_MS - 50);
  });

  it('holds a few datagrams while the WebSocket opens, and reports a gateway that cannot be reached', async () => {
    FakeWebSocket.answer = false;
    const sink = new Sink();
    const ep = backend().datagram(sink);
    let taken = 0;
    for (let i = 0; i < UDP_WAITING + 5; i++) if (ep.send('far.test', 7, text(`${i}`))) taken++;
    assert.equal(taken, UDP_WAITING);
    await until(() => sink.errors.length > 0);
    assert.deepEqual(sink.errors, [['far.test', 7, 'ENETUNREACH']]);
    ep.close();
    FakeWebSocket.answer = true;
  });

  it('drops datagrams while the WebSocket has too much to send', async () => {
    const { ws, ep } = await opened(backend());
    ws.bufferedAmount = UDP_BACKLOG + 1;
    assert.equal(ep.send('first.test', 9, text('dropped')), false);
    ws.bufferedAmount = 0;
    assert.equal(ep.send('first.test', 9, text('sent')), true);
    assert.deepEqual(ws.of(WISP_DATA).map((p) => str(p.payload)), ['hello', 'sent']);
    ep.close();
  });

  it('loses what is in flight when the WebSocket breaks, and starts over', async () => {
    const b = backend();
    const { ws, sink, ep } = await opened(b);
    ws.onclose?.();
    assert.deepEqual(sink.errors, []);
    ep.send('first.test', 9, text('again'));
    await until(() => FakeWebSocket.last !== ws && FakeWebSocket.last!.opened.size === 1);
    assert.deepEqual(FakeWebSocket.last!.of(WISP_DATA).map((p) => str(p.payload)), ['again']);
    ep.close();
  });
});
