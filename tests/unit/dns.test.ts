// The box's DNS server (src/kernel/net/dns.ts): the wire format, the
// stand-in addresses it answers with, and what it sends to an upstream
// resolver (a hand-written one behind a fake backend).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DnsServer,
  NameTable,
  RCODE_FORMERR,
  RCODE_NOTIMP,
  RCODE_NXDOMAIN,
  TYPE_A,
  TYPE_AAAA,
  TYPE_PTR,
  UDP_LIMIT,
  buildResponse,
  isStandIn,
  parseQuery,
  parseUpstream,
} from '../../src/kernel/net/dns.ts';
import type { NetBackend } from '../../src/kernel/net/backend.ts';

function query(name: string, type: number, id = 0x4242): Uint8Array {
  const labels = name ? name.split('.') : [];
  const out = [id >> 8, id & 0xff, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
  for (const l of labels) out.push(l.length, ...Buffer.from(l));
  out.push(0, type >> 8, type & 0xff, 0, 1);
  return Uint8Array.from(out);
}

interface Answer {
  id: number;
  flags: number;
  rcode: number;
  truncated: boolean;
  records: { type: number; ttl: number; data: string }[];
}

/** Reads a name in record data (no compression there). */
function readName(d: Uint8Array): string {
  const labels: string[] = [];
  for (let i = 0; d[i] !== 0; i += d[i] + 1) labels.push(Buffer.from(d.subarray(i + 1, i + 1 + d[i])).toString());
  return labels.join('.');
}

function parseAnswer(r: Uint8Array): Answer {
  const u16 = (o: number) => (r[o] << 8) | r[o + 1];
  let pos = 12;
  for (let q = 0; q < u16(4); q++) {
    while (r[pos] !== 0) pos += r[pos] + 1;
    pos += 5;
  }
  const records: Answer['records'] = [];
  for (let i = 0; i < u16(6); i++) {
    assert.equal(u16(pos), 0xc00c);
    const type = u16(pos + 2);
    const ttl = u16(pos + 6) * 65536 + u16(pos + 8);
    const len = u16(pos + 10);
    const data = r.subarray(pos + 12, pos + 12 + len);
    records.push({ type, ttl, data: type === TYPE_PTR ? readName(data) : [...data].join('.') });
    pos += 12 + len;
  }
  assert.equal(pos, r.byteLength);
  return { id: u16(0), flags: u16(2), rcode: r[3] & 0xf, truncated: (r[2] & 0x02) !== 0, records };
}

const ask = (s: DnsServer, name: string, type = TYPE_A): Answer => {
  const r = s.answer(query(name, type), UDP_LIMIT);
  assert.ok(r && !(r instanceof Promise));
  return parseAnswer(r);
};

describe('DNS wire format', () => {
  it('parses a query', () => {
    const q = parseQuery(query('Example.COM', TYPE_A, 7));
    assert.ok(q);
    assert.equal(q.id, 7);
    assert.equal(q.name, 'example.com');
    assert.equal(q.type, TYPE_A);
    assert.equal(q.rcode, 0);
  });

  it('ignores responses and short messages, refuses malformed queries', () => {
    assert.equal(parseQuery(new Uint8Array(5)), null);
    const response = query('a.b', TYPE_A);
    response[2] |= 0x80;
    assert.equal(parseQuery(response), null);
    const two = query('a.b', TYPE_A);
    two[5] = 2;
    assert.equal(parseQuery(two)?.rcode, RCODE_FORMERR);
    assert.equal(parseQuery(query('a.b', TYPE_A).subarray(0, 16))?.rcode, RCODE_FORMERR);
    const update = query('a.b', TYPE_A);
    update[2] |= 5 << 3; // opcode UPDATE
    assert.equal(parseQuery(update)?.rcode, RCODE_NOTIMP);
    const pointer = Uint8Array.from([0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 12, 0, 1, 0, 1]);
    assert.equal(parseQuery(pointer)?.rcode, RCODE_FORMERR);
    assert.equal(parseQuery(query('a b.test', TYPE_A))?.rcode, RCODE_FORMERR);
  });

  it('truncates long UDP answers', () => {
    const q = parseQuery(query('many.test', TYPE_A));
    assert.ok(q);
    const records = Array.from({ length: 60 }, (_, i) => ({ type: TYPE_A, data: Uint8Array.of(10, 0, 0, i) }));
    const udp = buildResponse(q, 0, records, UDP_LIMIT);
    assert.ok(udp.byteLength <= UDP_LIMIT);
    const a = parseAnswer(udp);
    assert.equal(a.truncated, true);
    assert.ok(a.records.length > 20 && a.records.length < 60);
    const tcp = parseAnswer(buildResponse(q, 0, records, 65535));
    assert.equal(tcp.truncated, false);
    assert.equal(tcp.records.length, 60);
  });
});

describe('DNS server', () => {
  it('answers A queries with a stand-in address per name, the same each time', () => {
    const s = new DnsServer();
    const a = ask(s, 'example.com');
    assert.equal(a.id, 0x4242);
    assert.equal(a.rcode, 0);
    assert.equal(a.flags & 0x8180, 0x8180); // QR, RD, RA
    assert.equal(a.records.length, 1);
    const [{ type, ttl, data: addr }] = a.records;
    assert.equal(type, TYPE_A);
    assert.ok(ttl > 0);
    assert.ok(isStandIn(addr), addr);
    assert.equal(ask(s, 'EXAMPLE.com').records[0].data, addr);
    assert.notEqual(ask(s, 'other.example').records[0].data, addr);
    assert.equal(s.names.nameOf(addr), 'example.com');
  });

  it('gives the name back for a PTR query, NXDOMAIN for addresses it did not hand out', () => {
    const s = new DnsServer();
    const addr = ask(s, 'web.test').records[0].data;
    const reversed = addr.split('.').reverse().join('.') + '.in-addr.arpa';
    assert.deepEqual(ask(s, reversed, TYPE_PTR).records, [{ type: TYPE_PTR, ttl: 300, data: 'web.test' }]);
    assert.equal(ask(s, '9.9.18.198.in-addr.arpa', TYPE_PTR).rcode, RCODE_NXDOMAIN);
    assert.equal(ask(s, '8.8.8.8.in-addr.arpa', TYPE_PTR).rcode, RCODE_NXDOMAIN);
  });

  it('answers AAAA with no address, other types not at all', () => {
    const s = new DnsServer();
    const aaaa = ask(s, 'example.com', TYPE_AAAA);
    assert.equal(aaaa.rcode, 0);
    assert.deepEqual(aaaa.records, []);
    assert.equal(ask(s, 'example.com', 15 /* MX */).rcode, RCODE_NOTIMP);
  });

  it('gives stand-ins to host names only: what a URL made of the name would not name (K2) is NXDOMAIN', () => {
    const s = new DnsServer();
    for (const name of ['evil.test/x.example.com', 'evil.test?x.example.com', 'evil.test#x.example.com', 'evil.test\\x.example.com', 'x@evil.test', 'evil.test:80', '[::1]', '::1', '0x7f.1', '2130706433', '1.2.3']) {
      const a = ask(s, name);
      assert.deepEqual([a.rcode, a.records], [RCODE_NXDOMAIN, []], name);
      assert.equal(ask(s, name, TYPE_AAAA).rcode, RCODE_NXDOMAIN, name);
    }
    for (const name of ['xn--bcher-kva.example', '_srv.example.com', 'a-b.example.com', 'A.Example.COM']) assert.ok(isStandIn(ask(s, name).records[0].data), name);
  });

  it('answers localhost and address literals as themselves', () => {
    const s = new DnsServer();
    assert.deepEqual(ask(s, 'localhost').records.map((r) => r.data), ['127.0.0.1']);
    assert.deepEqual(ask(s, 'db.localhost').records.map((r) => r.data), ['127.0.0.1']);
    assert.deepEqual(ask(s, '93.184.215.14').records.map((r) => r.data), ['93.184.215.14']);
  });

  it('stand-in addresses span 198.18.0.0/15; when they run out the least recently used one is reused', () => {
    assert.equal(NameTable.address(1), '198.18.0.1');
    assert.equal(NameTable.address(0x1fffe), '198.19.255.254');
    assert.equal(NameTable.index('198.19.255.254'), 0x1fffe);
    assert.equal(NameTable.index('198.18.0.0'), null);
    assert.equal(NameTable.index('198.20.0.1'), null);
    const t = new NameTable(3);
    const a = t.addressOf('a');
    const b = t.addressOf('b');
    t.addressOf('c');
    assert.equal(t.nameOf(a), 'a'); // a is now used more recently than b
    const d = t.addressOf('d');
    assert.equal(d, b);
    assert.equal(t.nameOf(b), 'd');
    assert.equal(t.addressOf('a'), a);
  });
});

/**
 * An upstream resolver behind a backend, as the DNS server reaches one (DNS
 * over TCP): `answer` makes the response to each query; it may write the
 * response a byte at a time, or never.
 */
function upstreamBackend(answer: (q: Uint8Array) => Uint8Array | null, opts: { trickle?: boolean } = {}): NetBackend & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async connect(host, port, sink) {
      asked.push(`${host}:${port}`);
      let buf = new Uint8Array(0);
      return {
        writeRoom: 65536,
        write(data) {
          const next = new Uint8Array(buf.byteLength + data.byteLength);
          next.set(buf);
          next.set(data, buf.byteLength);
          buf = next;
          if (buf.byteLength >= 2 && buf.byteLength >= 2 + ((buf[0] << 8) | buf[1])) {
            const reply = answer(buf.slice(2, 2 + ((buf[0] << 8) | buf[1])));
            if (reply) {
              const framed = new Uint8Array([reply.byteLength >> 8, reply.byteLength & 0xff, ...reply]);
              if (opts.trickle) framed.forEach((b) => setTimeout(() => sink.onData(new Uint8Array([b])), 0));
              else queueMicrotask(() => sink.onData(framed));
            }
          }
          return data.byteLength;
        },
        consumed() {},
        end() {},
        close() {},
      };
    },
  };
}

/** An answer to `q` with `n` MX records (each a 20-byte exchange name). */
function mxAnswer(q: Uint8Array, n: number, rcode = 0): Uint8Array {
  const parsed = parseQuery(q)!;
  const exchange = (i: number): number[] => [18, ...[...`mail-${String(i).padStart(4, '0')}.example`].map((c) => c.charCodeAt(0)).slice(0, 18), 0];
  return buildResponse(parsed, rcode, Array.from({ length: n }, (_, i) => ({ type: 15, data: Uint8Array.from([0, 10, ...exchange(i)]) })), 65535);
}

describe('DNS server with an upstream resolver', () => {
  const forward = async (s: DnsServer, name: string, type: number, limit = UDP_LIMIT): Promise<Answer> => {
    const r = await s.answer(query(name, type), limit);
    assert.ok(r);
    return parseAnswer(r);
  };

  it('sends the types it does not answer to the upstream over TCP, and relays the answer; A and stand-in PTR stay its own', async () => {
    const backend = upstreamBackend((q) => mxAnswer(q, 2));
    const s = new DnsServer(backend, '192.0.2.53');
    const mx = await forward(s, 'example.com', 15);
    assert.deepEqual([mx.rcode, mx.records.length, mx.truncated], [0, 2, false]);
    assert.deepEqual(backend.asked, ['192.0.2.53:53']);
    const a = ask(s, 'example.com');
    assert.ok(isStandIn(a.records[0].data));
    assert.equal(ask(s, a.records[0].data.split('.').reverse().join('.') + '.in-addr.arpa', TYPE_PTR).records[0].data, 'example.com');
    // A PTR query for another address is the upstream's.
    assert.equal((await forward(s, '8.8.8.8.in-addr.arpa', TYPE_PTR)).records.length, 2);
    assert.equal(backend.asked.length, 2);
  });

  it('cuts a UDP answer that does not fit to the header with TC set; over TCP it is whole, even when it arrives in pieces', async () => {
    const s = new DnsServer(upstreamBackend((q) => mxAnswer(q, 40), { trickle: true }), '[2001:db8::53]:5353');
    const udp = await forward(s, 'big.example', 15);
    assert.deepEqual([udp.truncated, udp.records.length], [true, 0]);
    const tcp = await forward(s, 'big.example', 15, 65535);
    assert.deepEqual([tcp.truncated, tcp.records.length], [false, 40]);
  });

  it('relays NXDOMAIN; SERVFAIL when the upstream says nothing in time or cannot be reached', async () => {
    const nx = new DnsServer(upstreamBackend((q) => mxAnswer(q, 0, RCODE_NXDOMAIN)), 'dns.example');
    assert.equal((await forward(nx, 'nowhere.example', 16)).rcode, RCODE_NXDOMAIN);
    const silent = new DnsServer(upstreamBackend(() => null), '192.0.2.53', 100);
    assert.equal((await forward(silent, 'example.com', 16)).rcode, 2);
    const refused = new DnsServer({ connect: () => Promise.reject(new Error('ECONNREFUSED')) }, '192.0.2.53');
    assert.equal((await forward(refused, 'example.com', 16)).rcode, 2);
  });

  it('takes host, host:port and [IPv6]:port', () => {
    assert.deepEqual(parseUpstream('1.1.1.1'), { host: '1.1.1.1', port: 53 });
    assert.deepEqual(parseUpstream('dns.example:5353'), { host: 'dns.example', port: 5353 });
    assert.deepEqual(parseUpstream('[2606:4700::1111]:53'), { host: '2606:4700::1111', port: 53 });
    assert.equal(parseUpstream('1.1.1.1:0'), null);
    assert.throws(() => new DnsServer(null, 'a b'));
  });
});
