// Outbound networking: programs in a box reach TCP servers on this machine
// (10.0.2.2 from inside the box is the backend host's loopback) and names
// through the box's DNS server, once through an in-process gateway (the Wisp
// server of gateway/) and once with the direct backend.
// tests/programs/outnet.c does the socket-level checks; BusyBox wget, nc and
// nslookup run when BusyBox is there.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { startGateway, type Gateway } from '../../gateway/server.ts';
import { DirectBackend, NetError, PortSet, WispBackend, type NetBackend } from '../../src/node/index.ts';
import { boot, hasApp, type TestKernel } from './helpers.ts';

const HOST = '10.0.2.2';
const pattern = (i: number): number => (i * 7 + Math.floor(i / 1024)) & 0xff;
const patternBytes = (from: number, n: number): Buffer => {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = pattern(from + i);
  return b;
};

/** Names resolved here (instead of by the system resolver). */
const NAMES: Record<string, string> = { 'web.test': '127.0.0.1' };
const resolveName = async (name: string): Promise<string> => {
  if (name in NAMES) return NAMES[name];
  throw Object.assign(new Error(`${name}: not found`), { code: 'ENOTFOUND' });
};
const lookup = async (name: string) => [{ address: await resolveName(name), family: 4 }];

/** Failures that cannot be caused on demand: a wrapped backend fails connections to these ports with them. */
const FAILING: Record<number, string> = { 9001: 'ETIMEDOUT', 9002: 'EHOSTUNREACH', 9003: 'ENETUNREACH' };
const failing = (inner: NetBackend): NetBackend => ({
  connect: (host, port, sink, window) =>
    FAILING[port] ? Promise.reject(new NetError(FAILING[port])) : inner.connect(host, port, sink, window),
});

const ERRNO = { EPERM: 1, ECONNRESET: 104, ETIMEDOUT: 110, ECONNREFUSED: 111, EHOSTUNREACH: 113, ENETUNREACH: 101 };
const UPLOAD = 8 * 1024 * 1024;
const DOWNLOAD = 32 * 1024 * 1024;
const DOWNLOAD_DELAY = 1500;

/** TCP servers on this machine's loopback for the box to connect to. */
class Servers {
  private readonly servers: (Server | HttpServer)[] = [];
  private readonly sockets = new Set<Socket>();
  readonly ports: Record<string, number> = {};
  /** Bytes the download server had handed to the network while the reader was still asleep. */
  downloadFlushedEarly = -1;
  closedPort = 0;

  private async listen(name: string, server: Server | HttpServer): Promise<void> {
    server.on('connection', (s: Socket) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
      s.on('error', () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.servers.push(server);
    this.ports[name] = (server.address() as AddressInfo).port;
  }

  async start(): Promise<void> {
    await this.listen('echo', createServer((s) => s.pipe(s)));
    // Counts and sums UPLOAD bytes, reading nothing for the first 300 ms, then answers and closes.
    await this.listen(
      'upload',
      createServer((s) => {
        let count = 0;
        let sum = 0;
        s.pause();
        setTimeout(() => s.resume(), 300);
        s.on('data', (d: Buffer) => {
          count += d.byteLength;
          for (const b of d) sum = (sum + b) >>> 0;
          if (count >= UPLOAD) s.end(`${count} ${sum}\n`);
        });
      }),
    );
    // Sends DOWNLOAD bytes as fast as the connection takes them.
    await this.listen(
      'download',
      createServer((s) => {
        let sent = 0;
        let flushed = 0;
        setTimeout(() => (this.downloadFlushedEarly = flushed), DOWNLOAD_DELAY / 2);
        const pump = (): void => {
          while (sent < DOWNLOAD) {
            const n = Math.min(65536, DOWNLOAD - sent);
            const ok = s.write(patternBytes(sent, n), () => (flushed += n));
            sent += n;
            if (!ok) return void s.once('drain', pump);
          }
          s.end();
        };
        pump();
      }),
    );
    // Never reads.
    await this.listen('stall', createServer((s) => s.pause()));
    // Answers and closes: what comes after is answered with a reset.
    await this.listen('closing', createServer((s) => s.once('data', () => s.end('bye', () => s.destroy()))));
    // (Reset at once, Linux may still report an orderly end.)
    await this.listen(
      'reset',
      createServer((s) => s.once('data', () => s.write('bye', () => setTimeout(() => s.resetAndDestroy(), 20)))),
    );
    await this.listen(
      'http',
      createHttpServer((req, res) => {
        if (req.url === '/hello') res.end('hello from the host\n');
        else if (req.url === '/big') res.end(patternBytes(0, 1 << 20));
        else res.writeHead(404).end('no\n');
      }),
    );
    // A port nothing listens on.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    this.closedPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }

  /** The ports the backends allow: every server's, the failing ones, the closed one. */
  portList(): PortSet {
    return new PortSet([...Object.values(this.ports), ...Object.keys(FAILING), this.closedPort].join(','));
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await Promise.all(this.servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  }
}

interface Network {
  backend: NetBackend;
  /** What a reset connection reads as: wisp-js reports a reset as an orderly close. */
  resetErrno: number;
  /** Whether bytes from the network wait there while the box does not read. */
  pushesBack: boolean;
  close(): Promise<void>;
}

const KINDS: [string, (servers: Servers) => Promise<Network>][] = [
  [
    'through the Wisp gateway',
    async (servers) => {
      const gw = await startGateway({ port: 0, token: 'test-token', allowPrivate: true, ports: servers.portList(), lookup: resolveName });
      // Node has no WebSocketStream: nothing pushes back on what the server sends.
      return { backend: new WispBackend({ url: gw.url }), resetErrno: 0, pushesBack: false, close: () => gw.close() };
    },
  ],
  [
    'with the direct backend',
    async (servers) => ({
      backend: failing(new DirectBackend({ allowPrivate: true, lookup, ports: servers.portList() })),
      resetErrno: ERRNO.ECONNRESET,
      pushesBack: true,
      close: async () => {},
    }),
  ],
];

for (const [kind, makeNetwork] of KINDS) {
  describe(`outbound networking ${kind}`, () => {
    const servers = new Servers();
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
      t = boot({ kernel: { network: net.backend } });
    });
    after(async () => {
      t.stop();
      await net.close();
      await servers.close();
    });

    it('names the DNS server in /etc/resolv.conf', async () => {
      const r = await t.exec(['cat', '/etc/resolv.conf']);
      assert.equal(r.stdout, 'nameserver 10.0.2.3\n');
    });

    it('connects, names both ends, and echoes 2 MiB in both directions at once', async () => {
      assert.equal(await outnet('echo', HOST, servers.ports.echo), 'echo ok\n');
    });

    it('connects without blocking: EINPROGRESS, poll, epoll, SO_ERROR', async () => {
      assert.equal(await outnet('nonblock', HOST, servers.ports.echo), 'nonblock ok\n');
    });

    it('uploads 8 MiB to a server that starts reading late', async () => {
      assert.match(await outnet('upload', HOST, servers.ports.upload, UPLOAD), /upload ok\n$/);
    });

    it('downloads 32 MiB to a reader that starts late', async (ctx) => {
      assert.equal(await outnet('download', HOST, servers.ports.download, DOWNLOAD, DOWNLOAD_DELAY), 'download ok\n');
      ctx.diagnostic(`sent before the box read: ${servers.downloadFlushedEarly} bytes`);
      // While the box was not reading, only the window and the sockets' buffers filled up.
      if (net.pushesBack) assert.ok(servers.downloadFlushedEarly >= 0 && servers.downloadFlushedEarly < 24 << 20);
    });

    it('blocks a writer while the network does not take more', async (ctx) => {
      const out = await outnet('stall', HOST, servers.ports.stall);
      ctx.diagnostic(out.trim());
      const n = Number(/stalled after (\d+) bytes/.exec(out)?.[1]);
      assert.ok(n > 0 && n < 48 << 20, out);
    });

    it('keeps shutdown(SHUT_WR) local', async () => {
      assert.equal(await outnet('halfclose', HOST, servers.ports.echo), 'halfclose ok\n');
    });

    it('lets the first write after the server closed through, as Linux in CLOSE_WAIT', async () => {
      assert.equal(await outnet('closewait', HOST, servers.ports.closing), 'closewait ok\n');
    });

    it('reports a reset connection', async () => {
      assert.equal(await outnet('reset', HOST, servers.ports.reset, net.resetErrno), 'reset ok\n');
    });

    it('maps connection failures to errno', async () => {
      await outnet('expect', HOST, servers.closedPort, ERRNO.ECONNREFUSED);
      // A port outside the allow-list.
      await outnet('expect', HOST, 1, ERRNO.EPERM);
      if (kind.includes('direct')) {
        await outnet('expect', HOST, 9001, ERRNO.ETIMEDOUT);
        await outnet('expect', HOST, 9002, ERRNO.EHOSTUNREACH);
        await outnet('expect', HOST, 9003, ERRNO.ENETUNREACH);
      }
    });

    it('answers DNS queries with stand-in addresses, and connects by name', async () => {
      assert.equal(await outnet('dns', 'web.test', 'standin'), 'dns ok\n');
      assert.equal(await outnet('dns', 'localhost', '127.0.0.1'), 'dns ok\n');
      assert.equal(await outnet('dnsconnect', 'web.test', servers.ports.echo), 'dnsconnect ok\n');
      // A name that does not exist fails when connecting.
      const r = await t.exec(['outnet', 'dnsconnect', 'missing.test', String(servers.ports.echo)]);
      assert.equal(r.code, 99, r.stdout);
    });

    describe('BusyBox', { skip: !hasApp('busybox') && 'demo/apps/busybox.wasm is not there' }, () => {
      const ENV = { PATH: '/bb:/bin:/usr/bin', HOME: '/root' };
      const sh = (script: string, stdin = '') => t.exec(['/usr/bin/busybox', 'sh', '-c', script], { env: ENV, stdin });

      before(async () => {
        t.kernel.mkdirp('/bb');
        const r = await t.exec(['/usr/bin/busybox', '--install', '-s', '/bb']);
        assert.equal(r.code, 0, r.stderr);
      });

      it('wget fetches by address and by name', async () => {
        const http = servers.ports.http;
        const r = await sh(`wget -q -O - http://${HOST}:${http}/hello && wget -q -O - http://web.test:${http}/hello`);
        assert.equal(r.stdout, 'hello from the host\nhello from the host\n', r.stderr);
        const big = await sh(`wget -q -O /tmp/big http://web.test:${http}/big && wc -c < /tmp/big && md5sum < /tmp/big`);
        const md5 = createHash('md5').update(patternBytes(0, 1 << 20)).digest('hex');
        assert.match(big.stdout, new RegExp(`^\\s*1048576\\n${md5}`), big.stderr);
        const missing = await sh(`wget -q -O - http://missing.test:${http}/; echo rc=$?`);
        assert.match(missing.stdout, /rc=1/);
      });

      it('nslookup asks the box DNS server', async () => {
        const r = await sh('nslookup web.test');
        assert.match(r.stdout, /Server:\s+10\.0\.2\.3/, r.stderr);
        assert.match(r.stdout, /Name:\s+web\.test\nAddress:\s+198\.1[89]\.\d+\.\d+/, r.stdout);
      });

      it('nc talks to a server outside the box', async () => {
        const r = await sh(`echo netcat | nc -w 1 ${HOST} ${servers.ports.echo}`);
        assert.equal(r.stdout, 'netcat\n', r.stderr);
      });
    });
  });
}

describe('outbound networking: the default policy', () => {
  const servers = new Servers();
  before(() => servers.start());
  after(() => servers.close());

  it('refuses the host loopback through the gateway', async () => {
    const gw: Gateway = await startGateway({ port: 0, token: 'strict' });
    const t = boot({ kernel: { network: new WispBackend({ url: gw.url }) } });
    try {
      const r = await t.exec(['outnet', 'expect', HOST, String(servers.ports.echo), String(ERRNO.EPERM)]);
      assert.equal(r.code, 0, r.stderr);
    } finally {
      t.stop();
      await gw.close();
    }
  });

  it('refuses the host loopback with the direct backend', async () => {
    const t = boot({ kernel: { network: 'direct' } });
    try {
      const r = await t.exec(['outnet', 'expect', HOST, String(servers.ports.echo), String(ERRNO.EPERM)]);
      assert.equal(r.code, 0, r.stderr);
    } finally {
      t.stop();
    }
  });
});

describe('outbound networking: an unreachable gateway', () => {
  let t: TestKernel;
  before(async () => {
    // A port nothing listens on.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    t = boot({ kernel: { network: { wisp: `ws://127.0.0.1:${port}/` } } });
  });
  after(() => t.stop());

  it('makes connections fail with ENETUNREACH', async () => {
    const r = await t.exec(['outnet', 'expect', '93.184.215.14', '80', String(ERRNO.ENETUNREACH)]);
    assert.equal(r.code, 0, r.stderr);
  });
});
