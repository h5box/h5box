// dns.resolve*() in the experimental Node.js runtime (src/nodejs/bindings/
// cares.ts) and the box's DNS server with an upstream resolver
// (src/kernel/net/dns.ts). The upstream is a hand-written one in this test
// (UDP and TCP on one port); native Node (c-ares) asks it too, and both must
// read the answers the same: MX, TXT, SRV, NS, CNAME, SOA, CAA, NAPTR, PTR,
// ANY, an answer too long for UDP (TC, then TCP), NXDOMAIN; then timeouts
// and refused servers, and the box without an upstream (stand-in addresses,
// NOTIMP for the rest). Skips itself without demo/apps/node.jsexe.

import assert from 'node:assert/strict';
import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { DirectBackend } from '../../src/node/index.ts';
import { boot, hasNode, type TestKernel } from './helpers.ts';

const skip = !hasNode() && 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

// --- a hand-written upstream resolver ---------------------------------------------------------

const name = (n: string): number[] => [...n.split('.').filter(Boolean).flatMap((l) => [l.length, ...[...l].map((c) => c.charCodeAt(0))]), 0];
const u16 = (v: number): number[] => [v >> 8, v & 0xff];
const u32 = (v: number): number[] => [v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const str = (s: string): number[] => [s.length, ...ascii(s)];

/** Records by name and type: [type, ttl, data]. */
function records(q: string, type: number): [number, number, number[]][] | 'nxdomain' {
  const MX = 15, TXT = 16, SRV = 33, NS = 2, CNAME = 5, SOA = 6, CAA = 257, NAPTR = 35, PTR = 12, A = 1, ANY = 255;
  if (q === 'nowhere.test') return 'nxdomain';
  const all: [number, number, number[]][] = [];
  if (q === 'mail.test') {
    all.push([MX, 300, [...u16(10), ...name('mx1.mail.test')]], [MX, 300, [...u16(20), ...name('mx2.mail.test')]]);
    all.push([TXT, 60, [...str('v=spf1 -all'), ...str('second chunk')]], [TXT, 60, str('another record')]);
    all.push([NS, 3600, name('ns1.mail.test')], [NS, 3600, name('ns2.mail.test')]);
    all.push([SOA, 3600, [...name('ns1.mail.test'), ...name('hostmaster.mail.test'), ...u32(2026111601), ...u32(7200), ...u32(3600), ...u32(1209600), ...u32(300)]]);
    all.push([CAA, 3600, [0, ...str('issue'), ...ascii('letsencrypt.org')]]);
    all.push([CAA, 3600, [128, ...str('iodef'), ...ascii('mailto:pki@mail.test')]]);
    all.push([NAPTR, 3600, [...u16(100), ...u16(10), ...str('S'), ...str('SIP+D2U'), ...str(''), ...name('_sip._udp.mail.test')]]);
  }
  if (q === '_sip._udp.mail.test') all.push([SRV, 300, [...u16(10), ...u16(60), ...u16(5060), ...name('sip.mail.test')]]);
  if (q === 'www.mail.test') all.push([CNAME, 600, name('web.mail.test')], [A, 120, [192, 0, 2, 7]]);
  if (q === '7.2.0.192.in-addr.arpa') all.push([PTR, 300, name('web.mail.test')]);
  if (q === 'big.test') for (let i = 0; i < 40; i++) all.push([TXT, 60, str(`record ${i} ${'x'.repeat(40)}`)]);
  return type === ANY ? all : all.filter(([t]) => t === type || (t === CNAME && type === A));
}

/** The upstream's answer to a query. */
function respond(msg: Buffer): Buffer {
  let at = 12;
  const labels: string[] = [];
  while (msg[at]) {
    labels.push(msg.subarray(at + 1, at + 1 + msg[at]).toString('latin1'));
    at += 1 + msg[at];
  }
  const qend = at + 5;
  const type = msg.readUInt16BE(at + 1);
  const found = records(labels.join('.').toLowerCase(), type);
  const answers = found === 'nxdomain' ? [] : found;
  const out = [...msg.subarray(0, 2), 0x81, found === 'nxdomain' ? 0x83 : 0x80, 0, 1, ...u16(answers.length), 0, 0, 0, 0, ...msg.subarray(12, qend)];
  for (const [t, ttl, data] of answers) out.push(0xc0, 12, ...u16(t), 0, 1, ...u32(ttl), ...u16(data.length), ...data);
  return Buffer.from(out);
}

/** The upstream on one port: UDP (truncating as servers do past 512 bytes) and TCP. */
async function upstream(): Promise<{ port: number; queries: string[]; close: () => Promise<void> }> {
  const queries: string[] = [];
  const tcp: Server = createServer((s) => {
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d as Buffer]);
      while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const q = buf.subarray(2, 2 + buf.readUInt16BE(0));
        buf = buf.subarray(2 + q.length);
        queries.push('tcp');
        const r = respond(q);
        s.write(Buffer.concat([Buffer.from(u16(r.length)), r]));
      }
    });
    s.on('error', () => {});
  });
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  const port = (tcp.address() as AddressInfo).port;
  const udp: UdpSocket = createSocket('udp4');
  udp.on('message', (msg, rinfo) => {
    queries.push('udp');
    let r = respond(msg);
    if (r.length > 512) r = Buffer.concat([r.subarray(0, 2), Buffer.from([r[2] | 0x02, r[3], 0, 1, 0, 0, 0, 0, 0, 0]), msg.subarray(12)]);
    udp.send(r, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => udp.bind(port, '127.0.0.1', resolve));
  return { port, queries, close: async () => void (await Promise.all([new Promise((r) => tcp.close(r)), new Promise((r) => udp.close(() => r(null)))])) };
}

// --- the cases ---------------------------------------------------------------------------------

/** Asks for each case; prints [case, result or error code] as JSON. The same text runs in native Node and in the box. */
const CASES = `
const dns = require('dns');
const r = new dns.promises.Resolver();
if (process.env.DNS_SERVER) r.setServers([process.env.DNS_SERVER]);
const cases = [
  ['mx', () => r.resolveMx('mail.test')],
  ['txt', () => r.resolveTxt('mail.test')],
  ['srv', () => r.resolveSrv('_sip._udp.mail.test')],
  ['ns', () => r.resolveNs('mail.test')],
  ['cname', () => r.resolveCname('www.mail.test')],
  ['soa', () => r.resolveSoa('mail.test')],
  ['caa', () => r.resolveCaa('mail.test')],
  ['naptr', () => r.resolveNaptr('mail.test')],
  ['ptr', () => r.resolvePtr('7.2.0.192.in-addr.arpa')],
  ['reverse', () => r.reverse('192.0.2.7')],
  ['any', () => r.resolveAny('mail.test')],
  ['big', () => r.resolveTxt('big.test')],
  ['resolve MX', () => r.resolve('mail.test', 'MX')],
  ['nxdomain', () => r.resolveMx('nowhere.test')],
  ['nodata', () => r.resolveSrv('mail.test')],
  ['badname', () => r.resolveTxt('x'.repeat(64) + '.test')],
];
(async () => {
  for (const [name, f] of cases) {
    try { console.log(JSON.stringify([name, await f()])); } catch (e) { console.log(JSON.stringify([name, e.code, e.syscall, e.hostname])); }
  }
})();`;

/**
 * A case's output without the type field Node 26's cares_wrap.cc adds to
 * records (Node 22's leaves it out) outside resolveAny, and with keys in one
 * order (the two put CAA's tag and type in different orders).
 */
const untyped = (line: string): string => {
  const [n, v] = JSON.parse(line);
  const norm = (x: unknown, strip: boolean): unknown => {
    if (Array.isArray(x)) return x.map((y) => norm(y, strip));
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).filter(([k]) => !(strip && k === 'type')).sort(([a], [b]) => (a < b ? -1 : 1)));
    return x;
  };
  return JSON.stringify([n, norm(v, n !== 'any')]);
};

describe('Node.js runtime: dns.resolve*() through the box\'s DNS server and an upstream resolver', { skip }, () => {
  let up: Awaited<ReturnType<typeof upstream>>;
  let t: TestKernel;
  let web: HttpServer;
  before(async () => {
    up = await upstream();
    web = createHttpServer((_req, res) => res.end('reached\n'));
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    // Every name the box connects to is this machine's loopback.
    const network = new DirectBackend({ allowPrivate: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
    t = boot({ kernel: { network, dns: `127.0.0.1:${up.port}`, jsExecutables: true } });
  });
  after(async () => {
    t?.stop();
    await up?.close();
    await new Promise((resolve) => web?.close(resolve));
  });

  const boxNode = async (script: string, ...args: string[]): Promise<string> => {
    t.kernel.writeFile('/tmp/dns.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/dns.js', ...args], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
    return r.stdout;
  };

  it('reads every record type as native Node (c-ares) reads the same upstream; long answers come over TCP', async () => {
    // Asynchronously: the upstream answers from this process.
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', CASES], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, DNS_SERVER: `127.0.0.1:${up.port}` } });
    const native = stdout.trim().split('\n');
    up.queries.length = 0;
    const box = (await boxNode(CASES)).trim().split('\n');
    assert.deepEqual(box.map(untyped), native.map(untyped));
    // The box asks its own DNS server (10.0.2.3), which asks the upstream over TCP only.
    assert.ok(up.queries.length > 0 && up.queries.every((q) => q === 'tcp'), up.queries.join());
    // Node 26 gives MX, SRV, SOA and CAA records a type.
    const typed = Object.fromEntries(box.map((l) => JSON.parse(l)));
    assert.deepEqual(typed.mx[0], { exchange: 'mx1.mail.test', priority: 10, type: 'MX' });
    assert.equal(typed.soa.type, 'SOA');
    assert.equal(typed.big.length, 40);
  });

  it('A queries get stand-in addresses that connect; timeouts and refused servers fail as c-ares does', async () => {
    const out = await boxNode(`
      const dns = require('dns'); const dgram = require('dgram'); const http = require('http');
      (async () => {
        const out = {};
        out.servers = dns.getServers();
        const [address] = await dns.promises.resolve4('web.example');
        const withTtl = await dns.promises.resolve4('web.example', { ttl: true });
        out.a = [/^198\\.1[89]\\./.test(address), withTtl[0].address === address, withTtl[0].ttl];
        out.reverse = await dns.promises.reverse(address);
        out.connect = await new Promise((resolve, reject) => http.get({ host: address, port: process.argv[2], path: '/' }, (res) => {
          let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve(body.trim()));
        }).on('error', reject));
        out.six = await dns.promises.resolve6('web.example').catch((e) => e.code);
        // A server that never answers, and a port nobody listens on.
        const silent = dgram.createSocket('udp4');
        await new Promise((resolve) => silent.bind(0, '127.0.0.1', resolve));
        const timing = new dns.promises.Resolver({ timeout: 100, tries: 2 });
        timing.setServers(['127.0.0.1:' + silent.address().port]);
        const t0 = performance.now();
        out.timeout = await timing.resolveTxt('mail.test').catch((e) => e.code);
        out.waited = Math.round(performance.now() - t0);
        const gone = silent.address().port;
        silent.close();
        const refused = new dns.promises.Resolver({ timeout: 100, tries: 1 });
        refused.setServers(['127.0.0.1:' + gone]);
        out.refused = await refused.resolveTxt('mail.test').catch((e) => e.code);
        const cancelled = new dns.Resolver({ timeout: 5000 });
        cancelled.setServers(['10.0.2.2:9']);
        out.cancelled = await new Promise((resolve) => { cancelled.resolveTxt('mail.test', (e) => resolve(e && e.code)); cancelled.cancel(); });
        console.log(JSON.stringify(out));
      })();`, String((web.address() as AddressInfo).port));
    const res = JSON.parse(out);
    assert.deepEqual(res.servers, ['10.0.2.3']);
    assert.deepEqual(res.a, [true, true, 300]);
    assert.deepEqual(res.reverse, ['web.example']);
    assert.equal(res.connect, 'reached');
    assert.equal(res.six, 'ENODATA');
    // Two rounds: 100 ms, then 200 ms.
    assert.equal(res.timeout, 'ETIMEOUT');
    assert.ok(res.waited >= 280 && res.waited < 2000, `${res.waited} ms`);
    assert.equal(res.refused, 'ECONNREFUSED');
    assert.equal(res.cancelled, 'ECANCELLED');
  });
});

describe('Node.js runtime: the box\'s DNS server without an upstream resolver', { skip }, () => {
  it('answers A with stand-ins and PTR for them; other types are refused as not implemented', async () => {
    const network = new DirectBackend({ allowPrivate: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
    const t = boot({ kernel: { network, jsExecutables: true } });
    try {
      t.kernel.writeFile('/tmp/dns.js', `
        const dns = require('dns').promises;
        (async () => {
          const [a] = await dns.resolve4('example.com');
          const looked = await dns.lookup('example.com');
          console.log(JSON.stringify([a === looked.address, await dns.reverse(a), await dns.resolveMx('example.com').catch((e) => e.code), await dns.reverse('192.0.2.1').catch((e) => e.code)]));
        })();`, 0o644);
      const r = await t.exec(['/usr/bin/node', '/tmp/dns.js'], { cwd: '/tmp' });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), [true, ['example.com'], 'ENOTIMP', 'ENOTFOUND']);
    } finally {
      t.stop();
    }
  });
});
