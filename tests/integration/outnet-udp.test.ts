// Outbound UDP: programs in a box exchange datagrams with a UDP server on
// this machine (10.0.2.2 from inside the box is the backend host's loopback),
// once through an in-process gateway (gateway/server.ts with UDP allowed),
// once with the direct backend; then a real gateway process (gateway/main.ts
// --allow-udp), and what the box sees when UDP is refused or has no way out.
// tests/programs/outnet.c (the udp modes) does the socket-level checks; with
// demo/apps, BusyBox nslookup and ntpd, Python and Node's dgram talk to
// servers here too.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createSocket, type RemoteInfo } from 'node:dgram';
import { existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startGateway } from '../../gateway/server.ts';
import { buildResponse, parseQuery, TYPE_A } from '../../src/kernel/net/dns.ts';
import { DirectBackend, PortSet, WispBackend, type NetBackend } from '../../src/node/index.ts';
import { APPS_DIR, boot, bootRootfs, hasApp, hasNode, type TestKernel } from './helpers.ts';

const HOST = '10.0.2.2';
const ERRNO = { EPERM: 1, ENETUNREACH: 101 };
const pattern = (i: number): number => (i * 7 + Math.floor(i / 1024)) & 0xff;
/** Names resolved here: u0.test, u1.test, ... are this machine. */
const resolveName = async (name: string): Promise<string> => {
  if (/^u\d+\.test$/.test(name) || name === 'udp.test') return '127.0.0.1';
  throw Object.assign(new Error(`${name}: not found`), { code: 'ENOTFOUND' });
};
const lookup = async (name: string) => [{ address: await resolveName(name), family: 4 }];
/** What the DNS server here answers for udp.example: a real record, not a stand-in. */
const DNS_ANSWER = '192.0.2.77';
/** The time the NTP server here tells: a day ahead. */
const NTP_AHEAD_S = 86400;

/**
 * UDP servers on this machine's loopback: an echo server (which floods on
 * "flood N SIZE": N datagrams, shuffled, every tenth left out), a DNS server
 * that answers A queries with DNS_ANSWER, an NTP server a day ahead.
 */
class UdpServers {
  private readonly sockets = [createSocket('udp4'), createSocket('udp4'), createSocket('udp4')];
  received = 0;

  async start(): Promise<void> {
    const [echo, dns, ntp] = this.sockets;
    echo.on('message', (msg, r) => {
      this.received++;
      const m = /^flood (\d+) (\d+)$/.exec(msg.toString());
      if (!m) return void echo.send(msg, r.port, r.address);
      this.flood(r, Number(m[1]), Number(m[2]));
    });
    dns.on('message', (msg, r) => {
      const q = parseQuery(msg);
      if (!q) return;
      // udp.example has an A record (and no other); other names do not exist.
      const known = q.name === 'udp.example';
      const records = known && q.type === TYPE_A ? [{ type: TYPE_A, data: Uint8Array.from(DNS_ANSWER.split('.').map(Number)) }] : [];
      dns.send(buildResponse(q, known ? 0 : 3, records, 512), r.port, r.address);
    });
    ntp.on('message', (msg, r) => {
      if (msg.byteLength < 48 || (msg[0] & 7) !== 3) return;
      const out = Buffer.alloc(48);
      out[0] = (msg[0] & 0x38) | 4; // the client's version, server mode
      out[1] = 1; // stratum
      out[2] = msg[2];
      out[3] = 0xec; // precision
      out.write('GPS', 12);
      const now = Date.now() / 1000 + NTP_AHEAD_S + 2208988800; // wall clock: NTP's time
      const stamp = (at: number): void => {
        out.writeUInt32BE(Math.floor(now), at);
        out.writeUInt32BE(Math.floor((now % 1) * 2 ** 32), at + 4);
      };
      stamp(16); // reference
      msg.copy(out, 24, 40, 48); // originate: the client's transmit time
      stamp(32); // receive
      stamp(40); // transmit
      ntp.send(out, r.port, r.address);
    });
    for (const s of this.sockets) await new Promise<void>((resolve) => s.bind(0, '127.0.0.1', resolve));
  }

  /** Sends in small batches, so that the box's queue, not this machine's socket buffers, is what overflows. */
  private flood(to: RemoteInfo, n: number, size: number): void {
    const order = [...Array(n).keys()].filter((i) => i % 10 !== 9).sort(() => Math.random() - 0.5);
    const batch = (): void => {
      for (const idx of order.splice(0, 16)) {
        const d = Buffer.alloc(size);
        d.writeUInt32LE(idx, 0);
        for (let i = 4; i < size; i++) d[i] = pattern(idx + i);
        this.sockets[0].send(d, to.port, to.address);
      }
      if (order.length > 0) setTimeout(batch, 2);
    };
    batch();
  }

  get echo(): number {
    return this.sockets[0].address().port;
  }
  get dns(): number {
    return this.sockets[1].address().port;
  }
  get ntp(): number {
    return this.sockets[2].address().port;
  }
  get ports(): string {
    return `${this.echo},${this.dns},${this.ntp}`;
  }

  close(): void {
    for (const s of this.sockets) s.close();
  }
}

interface Network {
  /** A backend for one kernel. */
  backend(): NetBackend;
  close(): Promise<void>;
}

const KINDS: [string, (servers: UdpServers) => Promise<Network>][] = [
  [
    'through the Wisp gateway',
    async (servers) => {
      const gw = await startGateway({
        port: 0,
        token: 'udp-token',
        allowPrivate: true,
        udpPorts: new PortSet(servers.ports),
        // The flood and the largest datagrams are about the box, not the rate limit.
        udpPacketsPerSec: 100000,
        udpBytesPerSec: 1 << 30,
        lookup: resolveName,
      });
      return { backend: () => new WispBackend({ url: gw.url }), close: () => gw.close() };
    },
  ],
  [
    'with the direct backend',
    async (servers) => ({
      backend: () => new DirectBackend({ allowPrivate: true, lookup, ports: new PortSet(servers.ports) }),
      close: async () => {},
    }),
  ],
];

const apps = hasApp('busybox') && hasApp('python3') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));
const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };

for (const [kind, makeNetwork] of KINDS) {
  describe(`outbound UDP ${kind}`, () => {
    const servers = new UdpServers();
    let net: Network;
    let t: TestKernel;
    const outnet = async (...args: (string | number)[]): Promise<string> => {
      const r = await t.exec(['outnet', ...args.map(String)]);
      assert.equal(r.code, 0, `outnet ${args.join(' ')}: ${r.stderr}${r.stdout}`);
      return r.stdout;
    };

    before(async () => {
      await servers.start();
      net = await makeNetwork(servers);
      t = boot({ kernel: { network: net.backend() } });
    });
    after(async () => {
      t.stop();
      await net.close();
      servers.close();
    });

    it('exchanges datagrams: boundaries, the largest, names of both ends, connected or not', async () => {
      assert.equal(await outnet('udp', HOST, servers.echo), 'udp ok\n');
    });

    it('talks to more destinations than the streams it keeps open, by name', async () => {
      assert.equal(await outnet('udpmany', 40, servers.echo), 'udpmany ok\n');
    });

    it('reports a destination refused by policy: on the next receive, then at once', async () => {
      assert.equal(await outnet('udpexpect', HOST, 1, ERRNO.EPERM), 'udpexpect ok\n');
    });

    it('drops what does not fit for a late reader, shuffled and lossy, and goes on', async (ctx) => {
      const out = await outnet('udpflood', HOST, servers.echo, 400, 1400);
      ctx.diagnostic(out.split('\n')[0]);
      assert.match(out, /udpflood ok\n$/);
      // Linux's rule: the queue takes datagrams while it holds no more than the receive buffer (256 KiB).
      const got = Number(/udpflood (\d+) of/.exec(out)?.[1]);
      assert.ok(got > 0 && got <= Math.floor((256 * 1024) / 1400) + 1, out);
    });

    it('measures a round trip and the datagrams per second', async (ctx) => {
      const out = await outnet('udpbench', HOST, servers.echo, 200);
      ctx.diagnostic(out.trim());
      assert.match(out, /^udpbench: round trip \d+ us, [1-9]\d* datagrams\/s\n$/);
    });

    describe('programs from demo/apps', { skip: !apps && 'BusyBox and Python are not in demo/apps' }, () => {
      let r: TestKernel;
      const sh = async (script: string): Promise<string> => {
        const res = await r.exec(['/bin/sh', '-c', script], { env: ENV });
        assert.equal(res.code, 0, `${script}\n${res.stdout}${res.stderr}`);
        return res.stdout;
      };
      before(async () => {
        r = await bootRootfs({ kernel: { network: net.backend(), jsExecutables: true } });
      });
      after(() => r.stop());

      it('BusyBox nslookup asks a DNS server outside the box', async () => {
        const out = await sh(`nslookup udp.example ${HOST}:${servers.dns}`);
        assert.match(out, new RegExp(`Name:\\s+udp\\.example\\nAddress:\\s+${DNS_ANSWER.replace(/\./g, '\\.')}`), out);
      });

      it('BusyBox ntpd sets the clock from an NTP server outside the box', async () => {
        const before = Date.now() / 1000; // wall clock: NTP's time
        await sh(`ntpd -n -q -p ${HOST}:${servers.ntp}`);
        const now = Number(await sh('date +%s'));
        assert.ok(Math.abs(now - before - NTP_AHEAD_S) < 60, `${now - before} s ahead`);
      });

      it('Python: socket.SOCK_DGRAM', async () => {
        const script = [
          'import socket',
          's = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)',
          's.settimeout(10)',
          `s.sendto(b"from python", ("${HOST}", ${servers.echo}))`,
          'data, addr = s.recvfrom(100)',
          'print(data.decode(), addr)',
        ].join('\n');
        assert.equal(await sh(`python3 -c '${script}'`), `from python ('${HOST}', ${servers.echo})\n`);
      });

      it('Node.js: dgram', { skip: !hasNode() && 'node.jsexe is not in demo/apps' }, async () => {
        const script = `
          const s = require('dgram').createSocket('udp4');
          s.on('message', (m, rinfo) => { console.log(String(m), rinfo.address, rinfo.port === ${servers.echo}); s.close(); });
          s.send('from node', ${servers.echo}, '${HOST}');`;
        assert.equal(await sh(`node -e "${script.replace(/"/g, '\\"')}"`), `from node ${HOST} true\n`);
      });
    });
  });
}

/** Starts gateway/main.ts; resolves with its URL and the process. */
async function gatewayProcess(args: string[]): Promise<{ url: string; proc: ChildProcess }> {
  const proc = spawn(process.execPath, [join(import.meta.dirname, '../../gateway/main.ts'), '--listen', '127.0.0.1:0', '--token', 'proc-token', ...args], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  const url = await new Promise<string>((resolve, reject) => {
    proc.stderr!.on('data', (d: Buffer) => {
      err += d;
      const m = /clients connect to (ws:\S+)/.exec(err);
      if (m) resolve(m[1]);
    });
    proc.once('exit', (code) => reject(new Error(`gateway exited (${code}): ${err}`)));
  });
  return { url, proc };
}

describe('outbound UDP: a gateway process', () => {
  const servers = new UdpServers();
  before(() => servers.start());
  after(() => servers.close());

  it('with --allow-udp carries datagrams', async () => {
    const { url, proc } = await gatewayProcess(['--allow-private', '--allow-udp', String(servers.echo), '--udp-pps', '100000', '--udp-bytes', '1000000000', '--quiet']);
    const t = boot({ kernel: { network: new WispBackend({ url }) } });
    try {
      const r = await t.exec(['outnet', 'udp', HOST, String(servers.echo)]);
      assert.equal(r.stdout, 'udp ok\n', r.stderr);
    } finally {
      t.stop();
      proc.kill();
    }
  });

  it('refuses UDP by default (EPERM)', async () => {
    const { url, proc } = await gatewayProcess(['--allow-private', '--quiet']);
    const t = boot({ kernel: { network: new WispBackend({ url }) } });
    const received = servers.received;
    try {
      const r = await t.exec(['outnet', 'udpexpect', HOST, String(servers.echo), String(ERRNO.EPERM)]);
      assert.equal(r.stdout, 'udpexpect ok\n', r.stderr);
      assert.equal(servers.received, received);
    } finally {
      t.stop();
      proc.kill();
    }
  });
});

describe('outbound UDP: refused or no way out', () => {
  const servers = new UdpServers();
  before(() => servers.start());
  after(() => servers.close());

  const expect = async (network: NetBackend | undefined, ip: string, port: number, errno: number): Promise<void> => {
    const t = boot({ kernel: { network } });
    try {
      const r = await t.exec(['outnet', 'udpexpect', ip, String(port), String(errno)]);
      assert.equal(r.stdout, 'udpexpect ok\n', r.stderr);
    } finally {
      t.stop();
    }
  };

  it('the direct backend refuses the host loopback by default (EPERM)', async () => {
    await expect(new DirectBackend(), HOST, servers.echo, ERRNO.EPERM);
  });

  it('without a backend there is no route (ENETUNREACH at once)', async () => {
    await expect(undefined, HOST, servers.echo, ERRNO.ENETUNREACH);
  });

  it('a gateway that cannot be reached: ENETUNREACH on the next receive', async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await expect(new WispBackend({ url: `ws://127.0.0.1:${port}/` }), '93.184.215.14', 53, ERRNO.ENETUNREACH);
    assert.equal(servers.received, 0);
  });
});
