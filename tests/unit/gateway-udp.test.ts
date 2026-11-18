// UDP through the gateway (gateway/server.ts), driven by a raw Wisp client:
// off by default, the port allow-list, the destination policy after name
// resolution, the streams per WebSocket shared with TCP, the rate limit each
// way, idle streams, and that only the destination is heard.

import assert from 'node:assert/strict';
import { createSocket, type RemoteInfo, type Socket as UdpSocket } from 'node:dgram';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { startGateway, type Gateway } from '../../gateway/server.ts';
import { NetSet, PortSet } from '../../src/node/netpolicy.ts';
import { WISP_CLOSE, WISP_CONTINUE, WISP_DATA, decodePacket, encodeConnect, encodePacket, type WispPacket } from '../../src/shared/wisp.ts';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A raw Wisp client. */
class Client {
  readonly ws: WebSocket;
  readonly packets: WispPacket[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on('message', (data: Buffer) => this.packets.push(decodePacket(new Uint8Array(data)) as WispPacket));
    this.ws.on('error', () => {});
  }

  async until(cond: () => boolean, ms = 5000): Promise<void> {
    const deadline = performance.now() + ms;
    while (!cond()) {
      if (performance.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(this.packets.map((p) => [p.type, p.stream]))}`);
      await tick(10);
    }
  }

  async ready(): Promise<this> {
    await this.until(() => this.packets.some((p) => p.type === WISP_CONTINUE && p.stream === 0));
    return this;
  }

  udp(stream: number, host: string, port: number): void {
    this.ws.send(encodeConnect(stream, port, host, 0x02));
  }

  send(stream: number, data: Uint8Array): void {
    this.ws.send(encodePacket(WISP_DATA, stream, data));
  }

  async closeReason(stream: number, ms?: number): Promise<number> {
    await this.until(() => this.packets.some((p) => p.type === WISP_CLOSE && p.stream === stream), ms);
    return (this.packets.find((p) => p.type === WISP_CLOSE && p.stream === stream) as WispPacket).payload[0];
  }

  datagrams(stream: number): string[] {
    return this.packets.filter((p) => p.type === WISP_DATA && p.stream === stream).map((p) => new TextDecoder().decode(p.payload));
  }

  close(): void {
    this.ws.close();
  }
}

/**
 * A UDP server on this machine's loopback: echoes each datagram, "blast N"
 * answers with N datagrams, "stranger" has another socket answer instead.
 */
class UdpServer {
  readonly socket: UdpSocket = createSocket('udp4');
  readonly stranger: UdpSocket = createSocket('udp4');
  received = 0;
  last: RemoteInfo | null = null;

  async start(): Promise<this> {
    this.socket.on('message', (msg, rinfo) => {
      this.received++;
      this.last = rinfo;
      const s = msg.toString();
      if (s.startsWith('blast ')) {
        for (let i = 0; i < Number(s.slice(6)); i++) this.socket.send(`b${i}`, rinfo.port, rinfo.address);
      } else if (s === 'stranger') {
        this.stranger.send('from a stranger', rinfo.port, rinfo.address);
      } else {
        this.socket.send(msg, rinfo.port, rinfo.address);
      }
    });
    await new Promise<void>((resolve) => this.socket.bind(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => this.stranger.bind(0, '127.0.0.1', resolve));
    return this;
  }

  get port(): number {
    return this.socket.address().port;
  }

  close(): void {
    this.socket.close();
    this.stranger.close();
  }
}

const lookup = async (name: string): Promise<string> => {
  if (name === 'echo.test') return '127.0.0.1';
  throw new Error('not found');
};

describe('gateway UDP: off by default', () => {
  let gw: Gateway;
  let echo: UdpServer;
  before(async () => {
    echo = await new UdpServer().start();
    gw = await startGateway({ port: 0, token: 't', allowPrivate: true, ports: new PortSet(String(echo.port)) });
  });
  after(async () => {
    await gw.close();
    echo.close();
  });

  it('refuses every UDP stream as blocked (0x48), whatever TCP may reach', async () => {
    const c = await new Client(gw.url).ready();
    c.udp(1, '127.0.0.1', echo.port);
    assert.equal(await c.closeReason(1), 0x48);
    c.send(1, text('lost'));
    await tick(100);
    assert.equal(echo.received, 0);
    c.close();
  });
});

describe('gateway UDP: allowed ports', () => {
  let gw: Gateway;
  let echo: UdpServer;
  let tcp: Server;
  const lines: string[] = [];
  before(async () => {
    echo = await new UdpServer().start();
    tcp = createServer((s) => s.pipe(s));
    await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
    gw = await startGateway({
      port: 0,
      token: 't',
      allowPrivate: true,
      udpPorts: new PortSet(`${echo.port},53`),
      udpPacketsPerSec: 20,
      udpBytesPerSec: 20000,
      maxStreams: 3,
      idleTimeoutMs: 1500,
      lookup,
      log: (line) => lines.push(line),
    });
  });
  after(async () => {
    await gw.close();
    echo.close();
    await new Promise<void>((resolve) => tcp.close(() => resolve()));
  });

  it('carries datagrams both ways, one DATA each, by address and by name', async () => {
    const c = await new Client(gw.url).ready();
    c.udp(1, '127.0.0.1', echo.port);
    c.udp(2, 'echo.test', echo.port);
    c.send(1, text('one'));
    c.send(1, text('two'));
    c.send(1, new Uint8Array(0));
    c.send(2, text('by name'));
    await c.until(() => c.datagrams(1).length === 3 && c.datagrams(2).length === 1);
    assert.deepEqual(c.datagrams(1), ['one', 'two', '']);
    assert.deepEqual(c.datagrams(2), ['by name']);
    // A large datagram stays whole.
    const big = 'x'.repeat(60000);
    c.send(1, text(big));
    await c.until(() => c.datagrams(1).length === 4);
    assert.equal(c.datagrams(1)[3], big);
    c.close();
  });

  it('hears only the destination', async () => {
    const c = await new Client(gw.url).ready();
    c.udp(1, '127.0.0.1', echo.port);
    c.send(1, text('stranger'));
    c.send(1, text('then me'));
    await c.until(() => c.datagrams(1).length === 1);
    await tick(200);
    assert.deepEqual(c.datagrams(1), ['then me']);
    c.close();
  });

  it('refuses other ports, bad names and names that do not resolve', async () => {
    const c = await new Client(gw.url).ready();
    c.udp(1, '127.0.0.1', (tcp.address() as AddressInfo).port);
    assert.equal(await c.closeReason(1), 0x48);
    c.udp(2, 'missing.test', echo.port);
    assert.equal(await c.closeReason(2), 0x42);
    c.udp(3, 'bad_name!', echo.port);
    assert.equal(await c.closeReason(3), 0x41);
    assert.ok(lines.some((l) => l.includes('port not allowed')));
    c.close();
  });

  it('closes a stream whose socket cannot be connected (0x03)', async () => {
    // A link-local address without its interface: connect() fails (EINVAL), or there is no IPv6 at all.
    const c = await new Client(gw.url).ready();
    c.udp(1, 'fe80::1', echo.port);
    assert.equal(await c.closeReason(1), 0x03);
    c.close();
  });

  it('counts UDP streams with TCP against the streams of a WebSocket', async () => {
    const c = await new Client(gw.url).ready();
    c.ws.send(encodeConnect(1, (tcp.address() as AddressInfo).port, '127.0.0.1'));
    c.udp(2, '127.0.0.1', echo.port);
    c.udp(3, '127.0.0.1', 53);
    c.udp(4, 'echo.test', echo.port);
    assert.equal(await c.closeReason(4), 0x49);
    c.send(2, text('fits'));
    await c.until(() => c.datagrams(2).length === 1);
    c.close();
  });

  it('drops what goes over the rate, each way', async () => {
    // Out: 60 small datagrams at once; 20 a second pass.
    const c = await new Client(gw.url).ready();
    c.udp(1, '127.0.0.1', echo.port);
    const before = echo.received;
    for (let i = 0; i < 60; i++) c.send(1, text(`${i}`));
    await tick(300);
    const out = echo.received - before;
    assert.ok(out >= 20 && out <= 30, `${out} went out`);
    assert.ok(lines.some((l) => l.includes('goes over its rate')));
    c.close();
    // In: the destination sends 60 at once; the client hears about 20.
    const d = await new Client(gw.url).ready();
    d.udp(1, '127.0.0.1', echo.port);
    d.send(1, text('blast 60'));
    await tick(300);
    const heard = d.datagrams(1).length;
    assert.ok(heard >= 15 && heard <= 30, `${heard} came in`);
    d.close();
    // Bytes: 20000 a second (a datagram passes while some are left).
    const e = await new Client(gw.url).ready();
    e.udp(1, '127.0.0.1', echo.port);
    const start = echo.received;
    for (let i = 0; i < 10; i++) e.send(1, new Uint8Array(4000));
    await tick(300);
    const bulk = echo.received - start;
    assert.ok(bulk >= 5 && bulk <= 7, `${bulk} of 4000 bytes went out`);
    e.close();
  });

  it('closes idle UDP streams', async () => {
    const c = await new Client(gw.url).ready();
    c.udp(1, '127.0.0.1', echo.port);
    c.send(1, text('once'));
    await c.until(() => c.datagrams(1).length === 1);
    // Pings keep the WebSocket itself from being idle.
    const ping = setInterval(() => c.ws.ping(), 300);
    try {
      assert.equal(await c.closeReason(1, 4000), 0x02);
    } finally {
      clearInterval(ping);
    }
    c.close();
  });
});

describe('gateway UDP: the destination policy', () => {
  let gw: Gateway;
  before(async () => {
    gw = await startGateway({
      port: 0,
      token: 't',
      udpPorts: new PortSet('53,123'),
      lookup: async (name) => (name === 'rebind.test' ? '127.0.0.1' : Promise.reject(new Error('not found'))),
    });
  });
  after(() => gw.close());

  it('refuses loopback, private, link-local, multicast, broadcast and tunnelled addresses, also behind a name', async () => {
    const c = await new Client(gw.url).ready();
    const hosts = ['127.0.0.1', 'rebind.test', '10.0.2.2', '192.168.1.1', '169.254.169.254', '224.0.0.251', '255.255.255.255', '0.0.0.0', '::1', '64:ff9b::7f00:1', '2002:7f00:1::1'];
    hosts.forEach((h, i) => c.udp(i + 1, h, 53));
    for (let i = 0; i < hosts.length; i++) assert.equal(await c.closeReason(i + 1), 0x48, hosts[i]);
    c.close();
  });
});

describe('gateway UDP: one private network allowed', () => {
  let gw: Gateway;
  let echo: UdpServer;
  before(async () => {
    echo = await new UdpServer().start();
    gw = await startGateway({ port: 0, token: 't', allowNets: new NetSet('127.0.0.0/8'), udpPorts: new PortSet(String(echo.port)), lookup });
  });
  after(async () => {
    await gw.close();
    echo.close();
  });

  it('reaches that network and nothing else that is private', async () => {
    const c = await new Client(gw.url).ready();
    c.udp(1, 'echo.test', echo.port);
    c.send(1, text('in the net'));
    await c.until(() => c.datagrams(1).length === 1);
    c.udp(2, '10.0.2.2', echo.port);
    assert.equal(await c.closeReason(2), 0x48);
    c.close();
  });
});
