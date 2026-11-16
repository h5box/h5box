// The box's DNS server (src/kernel/net/dns.ts): the wire format, and the
// stand-in addresses it answers with.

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
} from '../../src/kernel/net/dns.ts';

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
  assert.ok(r);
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
