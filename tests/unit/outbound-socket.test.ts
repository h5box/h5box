// TCP connections out of the box (src/kernel/net/socket.ts, outbound.ts) when the remote host ends them, as Linux has it:
// after an orderly close (CLOSE_WAIT) reads give what came and then EOF, the first write goes through and the next ones
// fail with EPIPE (and SIGPIPE), and poll() reports no hang-up until a write has drawn the reset; a reset or an error
// fails writes at once. The remote host is played by a fake backend, a Wisp server inside a fake WebSocket (the client
// is the kernel's), and the fetch network's bridge answering an HTTP/1.0 request.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NetBackend, NetConnection, NetSink } from '../../src/kernel/net/backend.ts';
import { FetchBackend } from '../../src/kernel/net/fetch.ts';
import { isLocalAddress, mappedIpv4 } from '../../src/kernel/net/addr.ts';
import { NetStack, Socket, type NetHost } from '../../src/kernel/net/socket.ts';
import { WispBackend } from '../../src/kernel/net/wisp.ts';
import type { Task } from '../../src/kernel/task.ts';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { WISP_CONNECT, WISP_DATA, WISP_VOLUNTARY, decodePacket, encodeClose, encodeContinue, encodePacket } from '../../src/shared/wisp.ts';

let pipes = 0;
const host: NetHost = { sigpipe: () => void pipes++, listening: () => {}, bindUnixPath: () => {}, lookupUnixPath: () => null };
/** A thread of the box's, for the SIGPIPE a send may raise (host.sigpipe counts them). */
const thread = { waiter: null, hasInterruptingSignal: () => false } as unknown as Task;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
const errnoName = (n: number): string => `E${Object.entries(E).find(([, v]) => v === n)?.[0] ?? n}`;

/** Resolves once `cond()` holds (looked at on each turn of the event loop). */
const until = async (cond: () => boolean): Promise<void> => {
  const deadline = performance.now() + 5000;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setImmediate(r));
  }
};

/** What a send comes to: the bytes taken, or the errno's name. */
const send = (s: Socket, data: string, flags = 0): Promise<number | string> =>
  s.send(thread, enc(data), flags, null).then(
    (n) => n,
    (err: unknown) => (err instanceof KError ? errnoName(err.errno) : String(err)),
  );

/** What a read comes to: the text read ('' at EOF), or the errno's name. */
const recv = (s: Socket): Promise<string> =>
  s.recv(thread, 1 << 16, A.MSG_DONTWAIT).then(
    (r) => dec(r.data),
    (err: unknown) => (err instanceof KError ? errnoName(err.errno) : String(err)),
  );

/** TCP's CLOSE_WAIT as Linux's tcp_poll() has it: readable, read side hung up, writable; no POLLHUP. */
const CLOSE_WAIT = A.POLLIN | A.POLLRDHUP | A.POLLOUT;

/** One connection of the fake backend: takes what is written; the test is the remote host through `sink`. */
class Remote implements NetConnection {
  readonly sink: NetSink;
  received = '';
  ended = false;
  readonly writeRoom = 1 << 16;
  constructor(sink: NetSink) {
    this.sink = sink;
  }
  write(data: Uint8Array): number {
    this.received += dec(data);
    return data.byteLength;
  }
  consumed(): void {}
  end(): void {
    this.ended = true;
  }
  close(): void {}
}

class FakeBackend implements NetBackend {
  readonly remotes: Remote[] = [];
  async connect(_host: string, _port: number, sink: NetSink): Promise<NetConnection> {
    const r = new Remote(sink);
    this.remotes.push(r);
    return r;
  }
}

/** A TCP socket of the box connected through `backend` to `name` (by the stand-in address the box's DNS server gives it). */
async function connectOut(backend: NetBackend, name = 'example.test', port = 80): Promise<Socket> {
  const net = new NetStack(host, backend);
  const s = new Socket(net, A.AF_INET, A.SOCK_STREAM, 0, 0).ref();
  await s.connect(thread, { family: A.AF_INET, addr: net.dns!.names.addressOf(name), port });
  return s;
}

/** A socket connected through the fake backend, and the remote host's end. */
async function fake(): Promise<{ s: Socket; remote: Remote }> {
  const backend = new FakeBackend();
  const s = await connectOut(backend);
  pipes = 0;
  return { s, remote: backend.remotes[0] };
}

/** The remote host sends `data` and closes in order: a FIN, then the end of the connection (the fetch network's order). */
function closeInOrder(remote: Remote, data = ''): void {
  if (data) remote.sink.onData(enc(data));
  remote.sink.onEnd();
  remote.sink.onClose(null);
}

/** After an orderly close that the box has read to EOF: the first write goes through, the next ones fail. */
async function checkCloseWait(s: Socket): Promise<void> {
  assert.equal(s.poll(), CLOSE_WAIT);
  assert.equal(await send(s, 'close_notify'), 12);
  assert.equal(pipes, 0, 'no SIGPIPE for the write that draws the reset');
  assert.equal(s.poll(), CLOSE_WAIT | A.POLLHUP);
  assert.equal(await send(s, 'more'), 'EPIPE');
  assert.equal(pipes, 1);
  assert.equal(await recv(s), '', 'reads stay at EOF');
}

describe('a TCP connection out of the box that the remote host closes in order (CLOSE_WAIT, as Linux)', () => {
  it('reads what came, then EOF; the first write goes through, the next ones get EPIPE and SIGPIPE (zero-length ones too)', async () => {
    const { s, remote } = await fake();
    assert.equal(await send(s, 'GET'), 3);
    closeInOrder(remote, 'bye');
    assert.equal(s.poll(), CLOSE_WAIT, 'no POLLHUP before a write');
    assert.equal(await recv(s), 'bye');
    assert.equal(await recv(s), '');
    await checkCloseWait(s);
    assert.equal(await send(s, 'more', A.MSG_NOSIGNAL), 'EPIPE');
    assert.equal(await send(s, ''), 'EPIPE');
    assert.equal(pipes, 2, 'MSG_NOSIGNAL: none; zero-length: one');
    assert.equal(s.getOption(A.SOL_SOCKET, A.SO_ERROR), 0);
    assert.equal(remote.received, 'GET', 'nothing reaches a closed connection');
    s.unref();
  });

  it('a zero-length write before that sends nothing and leaves the connection as it was', async () => {
    const { s, remote } = await fake();
    closeInOrder(remote);
    assert.equal(await send(s, ''), 0);
    assert.equal(s.poll(), CLOSE_WAIT);
    await checkCloseWait(s);
    s.unref();
  });

  it('MSG_NOSIGNAL and MSG_DONTWAIT: the first write goes through, the next fails without SIGPIPE', async () => {
    const { s, remote } = await fake();
    closeInOrder(remote);
    assert.equal(await send(s, 'x', A.MSG_NOSIGNAL | A.MSG_DONTWAIT), 1);
    assert.equal(await send(s, 'x', A.MSG_NOSIGNAL | A.MSG_DONTWAIT), 'EPIPE');
    assert.equal(pipes, 0);
    s.unref();
  });

  it('a write before the box read what came goes through as well; the data and EOF stay', async () => {
    const { s, remote } = await fake();
    closeInOrder(remote, 'unread');
    assert.equal(await send(s, 'x'), 1);
    assert.equal(s.poll(), CLOSE_WAIT | A.POLLHUP);
    assert.equal(await send(s, 'x'), 'EPIPE');
    assert.equal(pipes, 1);
    assert.equal(await recv(s), 'unread');
    assert.equal(await recv(s), '');
    s.unref();
  });

  it('after the box shut down its own sending side: EPIPE and SIGPIPE at once, and hung up once the remote host closes', async () => {
    const { s, remote } = await fake();
    s.shutdown(A.SHUT_WR);
    assert.equal(remote.ended, true);
    assert.equal(await send(s, 'x'), 'EPIPE');
    assert.equal(pipes, 1);
    assert.equal(s.poll(), A.POLLOUT);
    closeInOrder(remote);
    assert.equal(s.poll(), CLOSE_WAIT | A.POLLHUP);
    assert.equal(await send(s, 'x'), 'EPIPE');
    assert.equal(pipes, 2);
    assert.equal(await recv(s), '');
    s.unref();
  });
});

describe('a TCP connection out of the box that ends with an error: writes fail at once (as Linux)', () => {
  it('a reset: hung up and in error at once; the first write reports the reset (no SIGPIPE), the next EPIPE and SIGPIPE', async () => {
    const { s, remote } = await fake();
    remote.sink.onData(enc('x'));
    remote.sink.onClose('ECONNRESET');
    assert.equal(s.poll(), CLOSE_WAIT | A.POLLHUP | A.POLLERR);
    assert.equal(await send(s, 'y'), 'ECONNRESET');
    assert.equal(pipes, 0);
    assert.equal(await send(s, 'y'), 'EPIPE');
    assert.equal(pipes, 1);
    assert.equal(s.poll(), CLOSE_WAIT | A.POLLHUP);
    assert.equal(await recv(s), 'x');
    assert.equal(await recv(s), '');
    s.unref();
  });

  it('an error the program read first: EPIPE and SIGPIPE on the first write', async () => {
    const { s, remote } = await fake();
    remote.sink.onClose('ETIMEDOUT');
    assert.equal(await recv(s), 'ETIMEDOUT');
    assert.equal(await recv(s), '');
    assert.equal(await send(s, 'y'), 'EPIPE');
    assert.equal(pipes, 1);
    assert.equal(s.poll(), CLOSE_WAIT | A.POLLHUP);
    s.unref();
  });
});

/** A Wisp server inside a WebSocket: answers each CONNECT with DATA `reply` and a voluntary CLOSE, in one go. */
class WispPeer {
  static reply = '';
  binaryType = '';
  readonly readyState = 1;
  readonly bufferedAmount = 0;
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor() {
    setImmediate(() => this.deliver(encodeContinue(0, 4)));
  }

  send(bytes: Uint8Array): void {
    const p = decodePacket(bytes);
    if (p?.type !== WISP_CONNECT) return;
    setImmediate(() => {
      this.deliver(encodePacket(WISP_DATA, p.stream, enc(WispPeer.reply)));
      this.deliver(encodeClose(p.stream, WISP_VOLUNTARY));
    });
  }

  close(): void {}

  private deliver(packet: Uint8Array): void {
    this.onmessage?.({ data: packet.slice().buffer });
  }
}

describe('the order in which backends report an orderly close', () => {
  it('Wisp: DATA and a voluntary CLOSE before the box reads (the close comes once the bytes are delivered)', async () => {
    WispPeer.reply = 'hello';
    const wisp = new WispBackend({ url: 'ws://wisp.test/', WebSocket: WispPeer as unknown as typeof WebSocket, WebSocketStream: null });
    const s = await connectOut(wisp);
    pipes = 0;
    await until(() => (s.poll() & A.POLLRDHUP) !== 0);
    assert.equal(await recv(s), 'hello');
    assert.equal(await recv(s), '');
    await checkCloseWait(s);
    s.unref();
    wisp.close();
  });

  it('the fetch network: the bridge answers an HTTP/1.0 request and ends the connection', async () => {
    const fetch = async () => {
      const res = new Response('hello');
      return { status: res.status, statusText: res.statusText, headers: res.headers, body: res.body, url: '', redirected: false, type: 'cors' };
    };
    const s = await connectOut(new FetchBackend({ fetch }));
    pipes = 0;
    const request = 'GET / HTTP/1.0\r\nHost: example.test\r\n\r\n';
    assert.equal(await send(s, request), request.length);
    await until(() => (s.poll() & A.POLLRDHUP) !== 0);
    assert.match(await recv(s), /^HTTP\/1\.[01] 200 [^]*\r\n\r\nhello$/);
    assert.equal(await recv(s), '');
    await checkCloseWait(s);
    s.unref();
  });
});

describe('mappedIpv4 and dual-stack IPv6 UDP connect/disconnect', () => {
  it('mappedIpv4 extracts dotted IPv4 from expanded, compressed and dotted IPv4-mapped IPv6 forms', () => {
    assert.equal(mappedIpv4('0:0:0:0:0:ffff:7f00:1'), '127.0.0.1');
    assert.equal(mappedIpv4('0000:0000:0000:0000:0000:FFFF:7F00:0001'), '127.0.0.1');
    assert.equal(mappedIpv4('::ffff:7f00:1'), '127.0.0.1');
    assert.equal(mappedIpv4('::ffff:127.0.0.1'), '127.0.0.1');
    assert.equal(mappedIpv4('0:0:0:0:0:ffff:10.0.2.15'), '10.0.2.15');
    assert.equal(mappedIpv4('127.0.0.1'), null);
    assert.equal(mappedIpv4('0:0:0:0:0:0:0:1'), null);
    assert.equal(mappedIpv4(undefined), null);
    assert.equal(isLocalAddress({ family: A.AF_INET6, addr: '::' }), true);
    assert.equal(isLocalAddress({ family: A.AF_INET6, addr: '::1' }), true);
  });

  it('AF_INET6 UDP socket resets local address on AF_UNSPEC and maps AF_INET targets to ::ffff:a.b.c.d', async () => {
    const net = new NetStack(host);
    const s = new Socket(net, A.AF_INET6, A.SOCK_DGRAM, A.IPPROTO_UDP, 0).ref();
    const s2 = new Socket(net, A.AF_INET6, A.SOCK_DGRAM, A.IPPROTO_UDP, 0).ref();
    const s3 = new Socket(net, A.AF_INET6, A.SOCK_DGRAM, A.IPPROTO_UDP, 0).ref();
    try {
      await s.connect(thread, { family: A.AF_INET6, addr: '0:0:0:0:0:0:0:1', port: 80 });
      assert.equal(s.localName().addr, '0:0:0:0:0:0:0:1');
      assert.ok((s.localName().port ?? 0) > 0);
      await s.connect(thread, { family: A.AF_UNSPEC });
      assert.equal(s.localName().addr, '0:0:0:0:0:0:0:0');
      assert.equal(s.localName().port, 0);
      await s.connect(thread, { family: A.AF_INET, addr: '127.0.0.1', port: 80 });
      assert.deepEqual(
        { family: s.localName().family, addr: s.localName().addr, hasPort: (s.localName().port ?? 0) > 0 },
        { family: A.AF_INET6, addr: '0:0:0:0:0:ffff:7f00:1', hasPort: true },
      );
      assert.deepEqual(s.peerName(), { family: A.AF_INET6, addr: '0:0:0:0:0:ffff:7f00:1', port: 80 });

      // bind(::, 0) + AF_UNSPEC releases ephemeral port (can be rebound) and resets address to ::.
      s2.bind(thread, { family: A.AF_INET6, addr: '0:0:0:0:0:0:0:0', port: 0 });
      const ephemPort = s2.localName().port!;
      assert.ok(ephemPort > 0);
      await s2.connect(thread, { family: A.AF_UNSPEC });
      assert.equal(s2.localName().addr, '0:0:0:0:0:0:0:0');
      assert.equal(s2.localName().port, 0);
      s3.bind(thread, { family: A.AF_INET6, addr: '0:0:0:0:0:0:0:0', port: ephemPort });
      assert.equal(s3.localName().port, ephemPort);

      // bind(::1, 0) + AF_UNSPEC keeps ::1 (addrLocked) and clears ephemeral port.
      s2.bind(thread, { family: A.AF_INET6, addr: '0:0:0:0:0:0:0:1', port: 0 });
      assert.ok((s2.localName().port ?? 0) > 0);
      await s2.connect(thread, { family: A.AF_UNSPEC });
      assert.equal(s2.localName().addr, '0:0:0:0:0:0:0:1');
      assert.equal(s2.localName().port, 0);

      // bind(::ffff:127.0.0.1, 0) then connect(::1) fails with EAFNOSUPPORT.
      const s4 = new Socket(net, A.AF_INET6, A.SOCK_DGRAM, A.IPPROTO_UDP, 0).ref();
      try {
        s4.bind(thread, { family: A.AF_INET6, addr: '0:0:0:0:0:ffff:7f00:1', port: 0 });
        await assert.rejects(
          () => s4.connect(thread, { family: A.AF_INET6, addr: '0:0:0:0:0:0:0:1', port: 80 }),
          (err: unknown) => err instanceof KError && err.errno === E.AFNOSUPPORT,
        );
      } finally {
        s4.unref();
      }
    } finally {
      s.unref();
      s2.unref();
      s3.unref();
    }
  });
});
