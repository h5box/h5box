// The gateway (gateway/server.ts: the wisp-js server behind h5box's checks),
// driven by a raw Wisp client: the token and origin checks, the destination
// policy (after name resolution), the limits.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect as tcpConnect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { MAX_MESSAGE, SEND_BUFFER, startGateway, type Gateway } from '../../gateway/server.ts';
import { NetSet, PortSet } from '../../src/node/netpolicy.ts';
import {
  WISP_CLOSE,
  WISP_CONTINUE,
  WISP_DATA,
  decodeContinue,
  decodePacket,
  encodeConnect,
  encodePacket,
  type WispPacket,
} from '../../src/shared/wisp.ts';

/** A raw Wisp client. */
class Client {
  readonly ws: WebSocket;
  readonly packets: WispPacket[] = [];
  closeCode = -1;

  constructor(url: string, origin?: string, localAddress?: string) {
    this.ws = new WebSocket(url, { origin, localAddress });
    this.ws.on('message', (data: Buffer) => this.packets.push(decodePacket(new Uint8Array(data)) as WispPacket));
    this.ws.on('close', (code: number) => (this.closeCode = code));
    this.ws.on('error', () => {});
  }

  async until(cond: () => boolean, ms = 5000): Promise<void> {
    const deadline = performance.now() + ms;
    while (!cond()) {
      if (performance.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(this.packets.map((p) => [p.type, p.stream]))}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /** Opens and waits for the server's first CONTINUE. */
  async ready(): Promise<number> {
    await this.until(() => this.packets.length > 0);
    const [p] = this.packets;
    assert.equal(p.type, WISP_CONTINUE);
    assert.equal(p.stream, 0);
    return new DataView(p.payload.buffer, p.payload.byteOffset).getUint32(0, true);
  }

  connect(stream: number, host: string, port: number, udp = false): void {
    const p = encodeConnect(stream, port, host);
    if (udp) p[5] = 0x02;
    this.ws.send(p);
  }

  /** The close reason the server sent for a stream. */
  async closeReason(stream: number): Promise<number> {
    await this.until(() => this.packets.some((p) => p.type === WISP_CLOSE && p.stream === stream));
    return (this.packets.find((p) => p.type === WISP_CLOSE && p.stream === stream) as WispPacket).payload[0];
  }

  data(stream: number): string {
    return this.packets
      .filter((p) => p.type === WISP_DATA && p.stream === stream)
      .map((p) => new TextDecoder().decode(p.payload))
      .join('');
  }

  /** The upgrade was refused: the HTTP status. */
  static async refusal(url: string, origin?: string): Promise<number> {
    const c = new Client(url, origin);
    const [, res] = (await once(c.ws, 'unexpected-response')) as [unknown, { statusCode: number }];
    c.ws.terminate();
    return res.statusCode;
  }
}

/** An echo server on this machine's loopback. */
async function echoServer(): Promise<{ port: number; close(): Promise<void> }> {
  const server: Server = createServer((s) => {
    s.on('error', () => {});
    s.pipe(s);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const lookup = async (name: string): Promise<string> => {
  if (name === 'rebind.test') return '127.0.0.1';
  throw new Error('not found');
};

describe('gateway with private destinations allowed', () => {
  let gw: Gateway;
  let echo: Awaited<ReturnType<typeof echoServer>>;
  before(async () => {
    echo = await echoServer();
    gw = await startGateway({
      port: 0,
      token: 'tok-en_1',
      origins: ['https://app.example'],
      allowPrivate: true,
      maxPerClient: 3,
      maxStreams: 2,
      idleTimeoutMs: 600,
      lookup,
    });
  });
  after(async () => {
    await gw.close();
    await echo.close();
  });

  it('puts the token in the URL path', () => {
    assert.match(gw.url, /^ws:\/\/127\.0\.0\.1:\d+\/tok-en_1\/$/);
  });

  it('refuses other paths and unknown origins before the WebSocket opens', async () => {
    assert.equal(await Client.refusal(gw.url.replace('tok-en_1', 'wrong')), 404);
    assert.equal(await Client.refusal(gw.url.replace('tok-en_1/', '')), 404);
    assert.equal(await Client.refusal(gw.url + 'host:80'), 404); // no wsproxy endpoints
    assert.equal(await Client.refusal(gw.url, 'https://evil.example'), 403);
    const ok = new Client(gw.url, 'https://app.example');
    assert.equal(await ok.ready(), 128);
    ok.ws.close();
  });

  it('speaks Wisp v1 also to a client that asks for a subprotocol (no v2 handshake)', async () => {
    const ws = new WebSocket(gw.url, ['wisp-v2']);
    const [first] = (await once(ws, 'message')) as [Buffer];
    assert.deepEqual([first[0], first.readUInt32LE(1)], [WISP_CONTINUE, 0]);
    ws.close();
  });

  it('relays a stream, by address and by name', async () => {
    const c = new Client(gw.url);
    await c.ready();
    c.connect(1, '127.0.0.1', echo.port);
    c.connect(2, 'rebind.test', echo.port);
    c.ws.send(encodePacket(WISP_DATA, 1, new TextEncoder().encode('one')));
    c.ws.send(encodePacket(WISP_DATA, 2, new TextEncoder().encode('two')));
    await c.until(() => c.data(1) === 'one' && c.data(2) === 'two');
    c.ws.close();
  });

  it('closes a WebSocket that breaks the protocol (1002) or sends more than one Wisp packet can be (1009), and goes on', async () => {
    const bad = new Client(gw.url);
    await bad.ready();
    // A frame with a reserved opcode (3), masked, empty.
    (bad.ws as unknown as { _socket: Duplex })._socket.write(Buffer.from([0x83, 0x80, 1, 2, 3, 4]));
    await bad.until(() => bad.closeCode !== -1);
    assert.equal(bad.closeCode, 1002);
    const big = new Client(gw.url);
    await big.ready();
    big.connect(1, '127.0.0.1', echo.port);
    big.ws.send(encodePacket(WISP_DATA, 1, new Uint8Array(MAX_MESSAGE - 4)));
    await big.until(() => big.closeCode !== -1);
    assert.equal(big.closeCode, 1009);
    // The gateway is still there, and the largest packet passes.
    const c = new Client(gw.url);
    await c.ready();
    c.connect(1, '127.0.0.1', echo.port);
    c.ws.send(encodePacket(WISP_DATA, 1, new Uint8Array(MAX_MESSAGE - 5).fill(7)));
    const echoed = () => c.packets.filter((p) => p.type === WISP_DATA && p.stream === 1).reduce((n, p) => n + p.payload.byteLength, 0);
    await c.until(() => echoed() === MAX_MESSAGE - 5);
    assert.equal(c.closeCode, -1);
    c.ws.close();
  });

  it('limits streams per WebSocket', async () => {
    const c = new Client(gw.url);
    await c.ready();
    c.connect(1, '127.0.0.1', echo.port);
    c.connect(2, '127.0.0.1', echo.port);
    c.connect(3, '127.0.0.1', echo.port);
    assert.equal(await c.closeReason(3), 0x49);
    // The first two are open.
    c.ws.send(encodePacket(WISP_DATA, 1, new TextEncoder().encode('1')));
    c.ws.send(encodePacket(WISP_DATA, 2, new TextEncoder().encode('2')));
    await c.until(() => c.data(1) === '1' && c.data(2) === '2');
    assert.equal(c.packets.filter((p) => p.type === WISP_CLOSE).length, 1);
    c.ws.close();
  });

  it('gives credit that a client keeping to the protocol cannot overrun, with its DATA still on the way', async () => {
    // What reaches the destination, in order.
    const got: number[] = [];
    const sink = createServer((s) => s.on('data', (d: Buffer) => got.push(...d)).on('error', () => {}));
    await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
    const c = new Client(gw.url);
    try {
      let credit = await c.ready();
      c.connect(1, '127.0.0.1', (sink.address() as AddressInfo).port);
      // The client keeps to the protocol: it sends DATA while it has credit, and a CONTINUE sets its
      // credit to the value given. Between it and the gateway, a slow link: what it sent and the
      // gateway has not received yet. A few times the link lets half the gateway's buffer through
      // (the gateway writes it out, and sends the CONTINUEs it is going to), then all it holds at once.
      const total = 1024;
      const link: Uint8Array[] = [];
      const closed = (): boolean => c.packets.some((p) => p.type === WISP_CLOSE && p.stream === 1);
      let sent = 0;
      let delivered = 0;
      let seen = 0;
      for (let wave = 0; (sent < total || link.length > 0) && !closed(); wave++) {
        for (const p of c.packets.slice(seen)) if (p.type === WISP_CONTINUE && p.stream === 1) credit = decodeContinue(p.payload) as number;
        seen = c.packets.length;
        for (; credit > 0 && sent < total; credit--, sent++) link.push(encodePacket(WISP_DATA, 1, Uint8Array.of(sent & 0xff)));
        for (const p of link.splice(0, wave < 6 ? 64 : link.length)) {
          c.ws.send(p);
          delivered++;
        }
        await c.until(() => got.length === delivered || closed());
        // A CONTINUE the gateway sent for what it wrote is in before the answer to a ping.
        c.ws.ping();
        await once(c.ws, 'pong');
      }
      const close = c.packets.find((p) => p.type === WISP_CLOSE && p.stream === 1);
      assert.equal(close, undefined, `the gateway closed the stream (reason 0x${close?.payload[0].toString(16)}) after ${got.length} of ${delivered} DATA`);
      assert.deepEqual(got, Array.from({ length: total }, (_, i) => i & 0xff));
    } finally {
      c.ws.close();
      await new Promise<void>((resolve) => sink.close(() => resolve()));
    }
  });

  it('refuses UDP; a name that does not resolve is a network error', async () => {
    const c = new Client(gw.url);
    await c.ready();
    c.connect(1, '127.0.0.1', 53, true);
    assert.equal(await c.closeReason(1), 0x48);
    c.connect(2, 'missing.test', echo.port);
    assert.equal(await c.closeReason(2), 0x03);
    c.ws.close();
  });

  it('limits WebSockets per client, and closes idle ones', async () => {
    const clients = [new Client(gw.url), new Client(gw.url), new Client(gw.url)];
    await Promise.all(clients.map((c) => c.ready()));
    assert.equal(await Client.refusal(gw.url), 503);
    // Nothing happens on them: they are closed.
    await Promise.all(clients.map((c) => c.until(() => c.closeCode >= 0, 3000)));
    const again = new Client(gw.url);
    await again.ready();
    again.ws.close();
  });

  it('refuses a second gateway with other settings in this process', async () => {
    await assert.rejects(startGateway({ port: 0, token: 'x' }), /other settings/);
  });
});

describe('gateway with names that take long to resolve', () => {
  let gw: Gateway;
  let inFlight = 0;
  let most = 0;
  before(async () => {
    const lookup = (): Promise<string> => {
      most = Math.max(most, ++inFlight);
      return new Promise(() => {});
    };
    gw = await startGateway({ port: 0, token: 'tok', allowPrivate: true, maxStreams: 2, lookup });
  });
  after(() => gw.close());

  it('counts streams still resolving: no more lookups at once than streams, the rest refused (0x49) before resolving', async () => {
    const c = new Client(gw.url);
    await c.ready();
    for (let i = 1; i <= 200; i++) c.connect(i, `n${i}.slow.test`, 80);
    assert.equal(await c.closeReason(200), 0x49);
    assert.equal(c.packets.filter((p) => p.type === WISP_CLOSE).length, 198);
    assert.equal(most, 2);
    c.ws.close();
  });
});

describe('gateway: connections that have not asked for a WebSocket yet', () => {
  let gw: Gateway;
  before(async () => {
    gw = await startGateway({ port: 0, token: 'tok', allowPrivate: true, maxPending: 8, maxPendingPerClient: 4, headTimeoutMs: 400 });
  });
  after(() => gw.close());

  /** Connections from `from` (an address of the loopback network) that send half a request and wait. */
  const halfHeads = (n: number, from: string): { sockets: Socket[]; open(): number } => {
    const sockets = Array.from({ length: n }, () => {
      const s = tcpConnect({ port: gw.port, host: '127.0.0.1', localAddress: from });
      s.on('error', () => {});
      s.on('connect', () => s.write('GET /tok/ HTTP/1.1\r\n'));
      return s;
    });
    return { sockets, open: () => sockets.filter((s) => !s.destroyed && !s.readableEnded).length };
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('holds so many per client and in all, each for headTimeoutMs at most; other clients still connect', async () => {
    const a = halfHeads(10, '127.0.0.1');
    await sleep(150);
    assert.equal(a.open(), 4);
    const b = halfHeads(10, '127.0.0.2');
    await sleep(150);
    assert.equal(b.open(), 4);
    // In all 8 now: a third client's connection is closed at once, a WebSocket of a fourth once one goes.
    const c = halfHeads(1, '127.0.0.3');
    await sleep(150);
    assert.equal(c.open(), 0);
    await sleep(300);
    assert.equal(a.open() + b.open(), 0);
    const ok = new Client(gw.url, undefined, '127.0.0.4');
    await ok.ready();
    ok.ws.close();
  });
});

describe('gateway: a client that does not read', () => {
  it('holds at most about SEND_BUFFER per WebSocket for it, however fast its streams send', async () => {
    const chunk = Buffer.alloc(1024 * 1024);
    const fast = createServer((s) => {
      s.on('error', () => {});
      const pump = (): void => {
        while (!s.destroyed && s.write(chunk));
      };
      s.on('drain', pump);
      pump();
    });
    await new Promise<void>((r) => fast.listen(0, '127.0.0.1', r));
    const gw = await startGateway({ port: 0, token: 'tok', allowPrivate: true });
    const clients: Client[] = [];
    try {
      const before = process.memoryUsage().arrayBuffers;
      for (let i = 0; i < 4; i++) {
        const c = new Client(gw.url);
        await c.ready();
        c.connect(1, '127.0.0.1', (fast.address() as AddressInfo).port);
        c.ws.pause();
        clients.push(c);
      }
      // Until what the gateway holds stops growing.
      let last = -1;
      for (let held = 0; held !== last; await new Promise((r) => setTimeout(r, 500))) [last, held] = [held, process.memoryUsage().arrayBuffers - before];
      const held = process.memoryUsage().arrayBuffers - before;
      // Without the bound, the library's 32 MiB each (140 MiB measured); with it, SEND_BUFFER and what goes past the
      // check (the destination's reads, garbage not yet collected): 25 MiB measured.
      assert.ok(held < 16 * SEND_BUFFER, `${(held / 2 ** 20).toFixed(1)} MiB held`);
    } finally {
      for (const c of clients) c.ws.terminate();
      await gw.close();
      fast.close();
    }
  });
});

describe('gateway with the default policy', () => {
  let gw: Gateway;
  let echo: Awaited<ReturnType<typeof echoServer>>;
  before(async () => {
    echo = await echoServer();
    gw = await startGateway({ port: 0, token: 't', lookup });
  });
  after(async () => {
    await gw.close();
    await echo.close();
  });

  it('refuses loopback, private and link-local destinations, also behind a name', async () => {
    const c = new Client(gw.url);
    await c.ready();
    const hosts = ['127.0.0.1', 'rebind.test', '::ffff:127.0.0.1', '169.254.169.254', '10.0.2.2', '0.0.0.0'];
    hosts.forEach((h, i) => c.connect(i + 1, h, echo.port));
    for (let i = 0; i < hosts.length; i++) assert.equal(await c.closeReason(i + 1), 0x48, hosts[i]);
    // NAT64 is not on the library's list: the gateway's own check refuses it.
    c.connect(10, '64:ff9b::7f00:1', echo.port);
    assert.equal(await c.closeReason(10), 0x03);
    c.ws.close();
  });

  it('refuses browsers when no origin is configured', async () => {
    assert.equal(await Client.refusal(gw.url, 'https://app.example'), 403);
  });
});

describe('gateway with one private network allowed', () => {
  let gw: Gateway;
  let echo: Awaited<ReturnType<typeof echoServer>>;
  before(async () => {
    echo = await echoServer();
    gw = await startGateway({ port: 0, token: 't', allowNets: new NetSet('127.0.0.0/8'), lookup });
  });
  after(async () => {
    await gw.close();
    await echo.close();
  });

  it('reaches that network, by address and by name, and nothing else that is private', async () => {
    const c = new Client(gw.url);
    await c.ready();
    c.connect(1, '127.0.0.1', echo.port);
    c.connect(2, 'rebind.test', echo.port);
    c.ws.send(encodePacket(WISP_DATA, 1, new TextEncoder().encode('one')));
    c.ws.send(encodePacket(WISP_DATA, 2, new TextEncoder().encode('two')));
    await c.until(() => c.data(1) === 'one' && c.data(2) === 'two');
    // The gateway's own check refuses these (the library's is off): a failed connection, 0x03.
    const hosts = ['169.254.169.254', '10.0.2.2', '192.168.1.1', '::1', '64:ff9b::7f00:1'];
    hosts.forEach((h, i) => c.connect(i + 3, h, echo.port));
    for (let i = 0; i < hosts.length; i++) assert.equal(await c.closeReason(i + 3), 0x03, hosts[i]);
    c.ws.close();
  });
});

describe('gateway with a port allow-list', () => {
  let gw: Gateway;
  let echo: Awaited<ReturnType<typeof echoServer>>;
  before(async () => {
    echo = await echoServer();
    gw = await startGateway({ port: 0, token: 't', allowPrivate: true, ports: new PortSet(`443,${echo.port}`) });
  });
  after(async () => {
    await gw.close();
    await echo.close();
  });

  it('refuses other ports', async () => {
    const c = new Client(gw.url);
    await c.ready();
    c.connect(1, '127.0.0.1', echo.port + 1 === 443 ? 444 : echo.port + 1);
    assert.equal(await c.closeReason(1), 0x48);
    c.connect(2, '127.0.0.1', echo.port);
    c.ws.send(encodePacket(WISP_DATA, 2, new TextEncoder().encode('in')));
    await c.until(() => c.data(2) === 'in');
    c.ws.close();
  });
});

describe('gateway with a host allow-list', () => {
  let gw: Gateway;
  let echo: Awaited<ReturnType<typeof echoServer>>;
  const logged: string[] = [];
  before(async () => {
    echo = await echoServer();
    const lookup = async (name: string): Promise<string> => {
      if (name.endsWith('.test')) return '127.0.0.1';
      throw new Error(`${name}: not found`);
    };
    gw = await startGateway({ port: 0, token: 't', allowPrivate: true, lookup, allowHosts: ['ok.test', '*.cdn.test'], log: (l) => logged.push(l) });
  });
  after(async () => {
    await gw.close();
    await echo.close();
  });

  it('opens streams to the hosts listed, by the name the client gives, and refuses the rest before resolving', async () => {
    const c = new Client(gw.url);
    await c.ready();
    c.connect(1, 'ok.test', echo.port);
    c.ws.send(encodePacket(WISP_DATA, 1, new TextEncoder().encode('ok')));
    await c.until(() => c.data(1) === 'ok');
    c.connect(2, 'a.cdn.test', echo.port);
    c.ws.send(encodePacket(WISP_DATA, 2, new TextEncoder().encode('cdn')));
    await c.until(() => c.data(2) === 'cdn');
    // The same machine by another name, or by its address: not listed.
    c.connect(3, 'other.test', echo.port);
    assert.equal(await c.closeReason(3), 0x48);
    c.connect(4, '127.0.0.1', echo.port);
    assert.equal(await c.closeReason(4), 0x48);
    c.connect(5, 'other.test', 53, true);
    assert.equal(await c.closeReason(5), 0x48);
    // The event and the client, not where it wanted to go (GatewayOptions.verbose).
    assert.ok(logged.includes('refused 127.0.0.1: not an allowed host'), logged.join('\n'));
    assert.ok(!logged.some((l) => l.includes('other.test') || l.includes(String(echo.port))), logged.join('\n'));
    c.ws.close();
  });
});

describe('gateway log on the command line', () => {
  let echo: Awaited<ReturnType<typeof echoServer>>;
  before(async () => (echo = await echoServer()));
  after(async () => await echo.close());

  /** Runs gateway/main.ts with `flags`, a stream allowed (echoed) and one refused by the port list: all it printed. */
  async function run(flags: string[]): Promise<{ log: string; refusedPort: number }> {
    const refusedPort = echo.port === 65535 ? echo.port - 1 : echo.port + 1;
    const args = ['--listen', '127.0.0.1:0', '--token', 't', '--allow-private', '--ports', String(echo.port), ...flags];
    const child = spawn(process.execPath, [new URL('../../gateway/main.ts', import.meta.url).pathname, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d));
    child.stderr.on('data', (d: Buffer) => (out += d));
    const exited = once(child, 'exit');
    try {
      const deadline = performance.now() + 10000;
      let url: string | undefined;
      while (!(url = /ws:\/\/\S+\/t\//.exec(out)?.[0])) {
        if (performance.now() > deadline || child.exitCode !== null) throw new Error(`gateway did not start: ${out}`);
        await new Promise((r) => setTimeout(r, 20));
      }
      // From another loopback address than the destination's, so that the client's address is not the destination's.
      const c = new Client(url, undefined, '127.0.0.2');
      await c.ready();
      c.connect(1, '127.0.0.1', echo.port);
      c.ws.send(encodePacket(WISP_DATA, 1, new TextEncoder().encode('hi')));
      await c.until(() => c.data(1) === 'hi');
      c.connect(2, '127.0.0.1', refusedPort);
      assert.equal(await c.closeReason(2), 0x48);
      c.ws.close();
      await once(c.ws, 'close');
    } finally {
      child.kill('SIGTERM');
      await exited;
    }
    // The URL holds the gateway's own port.
    return { log: out.replace(/ws:\/\/\S+/g, '<url>'), refusedPort };
  }

  it('by default names no destination of a stream, allowed or refused, and still logs the refusal', async () => {
    const { log, refusedPort } = await run([]);
    assert.ok(!log.includes('127.0.0.1'), log);
    assert.ok(!log.includes(String(echo.port)) && !log.includes(String(refusedPort)), log);
    assert.match(log, /refused 127\.0\.0\.2: not an allowed destination/);
  });

  it('with --verbose names the destinations', async () => {
    const { log, refusedPort } = await run(['--verbose']);
    assert.ok(log.includes(`127.0.0.1:${echo.port}`), log);
    assert.ok(log.includes(`refused 127.0.0.2 to 127.0.0.1:${refusedPort}: not an allowed destination`), log);
  });
});
