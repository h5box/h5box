// The box's DNS server, at 10.0.2.3 port 53 over UDP and TCP, present when
// the kernel has a network backend.
//
// Names are resolved outside the box, by whatever the backend connects
// through (a Wisp server resolves the host name in each CONNECT). So the
// server does not look names up: it answers an A query with a stand-in
// address from 198.18.0.0/15 (a range reserved for benchmarks, never routed)
// that it remembers for the name, and a connection to that address goes out
// as a connection to the name (socket.ts). That works with every Wisp
// server, including those that forbid UDP or destinations given as
// addresses, and keeps the server's host-name filters effective. PTR
// queries for the range give the name back; AAAA queries get an empty
// answer (the box has no IPv6 route). A name that does not exist only fails
// when connecting.
//
// Other record types (MX, TXT, SRV, NS, CNAME, SOA, CAA, NAPTR, ...) and PTR
// queries for other addresses need a real resolver: with an upstream
// resolver configured (KernelOptions.dns, "host[:port]"), the server sends
// them to it, unchanged, as DNS over TCP through the network backend (an
// ordinary connection: any Wisp server carries it, under its policy), and
// relays the answer; a UDP answer that does not fit is cut to the header
// with TC set, so that the client asks again over TCP. Without one, they
// are refused as not implemented (NOTIMP), as before. A queries keep their
// stand-in answers either way: the addresses programs get stay ones they
// can connect to whatever the backend (dns.resolve4 gives them too). ANY
// goes upstream when there is one, so its A records are real addresses.
//
// The wire format (RFC 1035) is encoded here: a DNS library would pull in
// Node's Buffer, which the kernel cannot use in a browser, and a server that
// answers this little needs very little of the format.

import { MSG_NOSIGNAL } from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import { canonicalHost } from '../../shared/hosts.ts';
import { HOST_ADDRESS, HOST_LOOPBACK } from './addr.ts';
import { NET_WINDOW, type NetBackend, type NetConnection } from './backend.ts';
import type { Socket } from './socket.ts';

export const TYPE_A = 1;
export const TYPE_PTR = 12;
export const TYPE_AAAA = 28;
const TYPE_ANY = 255;
const CLASS_IN = 1;
export const RCODE_NOERROR = 0;
export const RCODE_FORMERR = 1;
export const RCODE_NXDOMAIN = 3;
export const RCODE_NOTIMP = 4;
/** Largest UDP answer without EDNS; longer ones are truncated (TC) and the client retries over TCP. */
export const UDP_LIMIT = 512;
export const TCP_LIMIT = 65535;
/** Seconds clients may keep an answer. */
const TTL = 300;
const RCODE_SERVFAIL = 2;
/** How long the upstream resolver gets to answer. */
const UPSTREAM_TIMEOUT_MS = 5000;
const FLAG_QR = 0x8000;
const FLAG_TC = 0x0200;
const FLAG_RD = 0x0100;
const FLAG_RA = 0x0080;

export interface DnsQuery {
  id: number;
  flags: number;
  /** The question section as received (name, type, class), echoed in the answer. */
  question: Uint8Array | null;
  /** Lower-case name without the trailing dot ("" for the root). */
  name: string;
  type: number;
  /** Non-zero when the query cannot be answered as asked. */
  rcode: number;
}

export interface DnsRecord {
  type: number;
  /** The record data (an address, an encoded name). */
  data: Uint8Array;
}

/** Parses a query. Returns null for messages that get no answer at all (too short, or a response). */
export function parseQuery(msg: Uint8Array): DnsQuery | null {
  if (msg.byteLength < 12) return null;
  const u16 = (o: number): number => (msg[o] << 8) | msg[o + 1];
  const id = u16(0);
  const flags = u16(2);
  if (flags & FLAG_QR) return null;
  const q: DnsQuery = { id, flags, question: null, name: '', type: 0, rcode: RCODE_NOERROR };
  if ((flags >> 11) & 0xf) return { ...q, rcode: RCODE_NOTIMP }; // only standard queries
  if (u16(4) !== 1) return { ...q, rcode: RCODE_FORMERR };
  const labels: string[] = [];
  let pos = 12;
  for (;;) {
    if (pos >= msg.byteLength) return { ...q, rcode: RCODE_FORMERR };
    const len = msg[pos++];
    if (len === 0) break;
    // Compression pointers (0xc0) and the reserved label types are not used in questions.
    if (len > 63 || pos + len > msg.byteLength) return { ...q, rcode: RCODE_FORMERR };
    let label = '';
    for (let i = 0; i < len; i++) {
      const c = msg[pos + i];
      // Printable ASCII other than the dot and space: names arrive in punycode (answer() takes host names only).
      if (c <= 0x20 || c >= 0x7f || c === 0x2e) return { ...q, rcode: RCODE_FORMERR };
      label += String.fromCharCode(c);
    }
    labels.push(label.toLowerCase());
    pos += len;
  }
  if (pos + 4 > msg.byteLength || pos - 12 > 255) return { ...q, rcode: RCODE_FORMERR };
  const type = u16(pos);
  const qclass = u16(pos + 2);
  const question = msg.slice(12, pos + 4);
  const parsed = { ...q, question, name: labels.join('.'), type };
  if (qclass !== CLASS_IN) return { ...parsed, rcode: RCODE_NOTIMP };
  return parsed;
}

/** Builds the answer to `q` with `records` (named like the question), cut to fit `limit` bytes. */
export function buildResponse(q: DnsQuery, rcode: number, records: DnsRecord[], limit: number): Uint8Array {
  const head = 12 + (q.question?.byteLength ?? 0);
  let flags = FLAG_QR | FLAG_RA | (q.flags & (FLAG_RD | 0x7800)) | (rcode & 0xf);
  let count = 0;
  let size = head;
  for (const r of records) {
    if (size + 12 + r.data.byteLength > limit) {
      flags |= FLAG_TC;
      break;
    }
    size += 12 + r.data.byteLength;
    count++;
  }
  const out = new Uint8Array(size);
  const put16 = (o: number, v: number): void => {
    out[o] = v >> 8;
    out[o + 1] = v & 0xff;
  };
  put16(0, q.id);
  put16(2, flags);
  put16(4, q.question ? 1 : 0);
  put16(6, count);
  if (q.question) out.set(q.question, 12);
  let o = head;
  for (const r of records.slice(0, count)) {
    put16(o, 0xc00c); // the name: a pointer to the question's
    put16(o + 2, r.type);
    put16(o + 4, CLASS_IN);
    put16(o + 6, TTL >>> 16);
    put16(o + 8, TTL & 0xffff);
    put16(o + 10, r.data.byteLength);
    out.set(r.data, o + 12);
    o += 12 + r.data.byteLength;
  }
  return out;
}

function encodeName(name: string): Uint8Array {
  const out: number[] = [];
  for (const label of name.split('.')) {
    if (!label) continue;
    out.push(label.length);
    for (let i = 0; i < label.length; i++) out.push(label.charCodeAt(i));
  }
  out.push(0);
  return Uint8Array.from(out);
}

const ipv4Bytes = (addr: string): Uint8Array => Uint8Array.from(addr.split('.').map(Number));
const isIpv4 = (s: string): boolean => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s) && s.split('.').every((p) => Number(p) <= 255);

/** Stand-in addresses: 198.18.0.1 to 198.19.255.254. */
const FIRST = 1;
const LAST = 0x1fffe;

/** Which name each stand-in address stands for. */
export class NameTable {
  private readonly byName = new Map<string, number>();
  /** Least recently used first. */
  private readonly byIndex = new Map<number, string>();
  private next = FIRST;
  private readonly size: number;

  constructor(size = LAST - FIRST + 1) {
    this.size = size;
  }

  static address(index: number): string {
    return `198.${18 + (index >> 16)}.${(index >> 8) & 0xff}.${index & 0xff}`;
  }

  static index(addr: string): number | null {
    const m = /^198\.(18|19)\.(\d+)\.(\d+)$/.exec(addr);
    if (!m) return null;
    const i = ((Number(m[1]) - 18) << 16) | (Number(m[2]) << 8) | Number(m[3]);
    return i >= FIRST && i <= LAST ? i : null;
  }

  /** The stand-in address for `name`, giving it one if it has none. */
  addressOf(name: string): string {
    let i = this.byName.get(name);
    if (i === undefined) {
      if (this.byIndex.size >= this.size) {
        // Full: reuse the least recently used address.
        const [oldest, oldName] = this.byIndex.entries().next().value as [number, string];
        this.byIndex.delete(oldest);
        this.byName.delete(oldName);
        i = oldest;
      } else {
        while (this.byIndex.has(this.next)) this.next = this.next >= FIRST + this.size - 1 ? FIRST : this.next + 1;
        i = this.next;
      }
      this.byName.set(name, i);
    }
    this.touch(i, name);
    return NameTable.address(i);
  }

  /** The name a stand-in address stands for (undefined: none, or not a stand-in address). */
  nameOf(addr: string): string | undefined {
    const i = NameTable.index(addr);
    const name = i === null ? undefined : this.byIndex.get(i);
    if (i !== null && name !== undefined) this.touch(i, name);
    return name;
  }

  private touch(i: number, name: string): void {
    this.byIndex.delete(i);
    this.byIndex.set(i, name);
  }
}

/** True for addresses in the stand-in range, mapped or not. */
export function isStandIn(addr: string): boolean {
  return NameTable.index(addr) !== null;
}

/**
 * What the backend is asked to reach for an IPv4 address outside the box:
 * a stand-in address's name, the backend host's loopback for 10.0.2.2, any
 * other address as it is. EHOSTUNREACH for a stand-in that names nothing.
 */
export function backendHost(addr: string, names: NameTable | undefined): string {
  if (addr === HOST_ADDRESS) return HOST_LOOPBACK;
  if (!isStandIn(addr)) return addr;
  const name = names?.nameOf(addr);
  if (name === undefined) throw new KError(E.HOSTUNREACH);
  return name;
}

/** The reverse of backendHost(): the address a host the backend was asked for has in the box. */
export function boxAddress(host: string, names: NameTable | undefined): string {
  if (host === HOST_LOOPBACK) return HOST_ADDRESS;
  return isIpv4(host) || !names ? host : names.addressOf(host);
}

/** An upstream resolver: "host[:port]", "[IPv6]:port"; null if it is not one. */
export function parseUpstream(spec: string): { host: string; port: number } | null {
  const m = /^\[([0-9a-fA-F:.]+)\](?::(\d+))?$/.exec(spec) ?? /^([^:\s]+)(?::(\d+))?$/.exec(spec);
  const port = m?.[2] ? Number(m[2]) : 53;
  return m && port > 0 && port < 65536 ? { host: m[1], port } : null;
}

/** Asks the upstream resolver over TCP (each message preceded by its 16-bit length); the answer, or null. */
function askUpstream(backend: NetBackend, upstream: { host: string; port: number }, msg: Uint8Array, timeoutMs: number): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    let buf = new Uint8Array(0);
    let conn: NetConnection | null = null;
    let done = false;
    const finish = (answer: Uint8Array | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn?.close();
      resolve(answer);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const framed = new Uint8Array(2 + msg.byteLength);
    framed[0] = msg.byteLength >> 8;
    framed[1] = msg.byteLength & 0xff;
    framed.set(msg, 2);
    let sent = 0;
    const send = (): void => {
      if (conn && sent < framed.byteLength) sent += conn.write(framed.subarray(sent));
    };
    backend
      .connect(upstream.host, upstream.port, {
        onData(data) {
          const next = new Uint8Array(buf.byteLength + data.byteLength);
          next.set(buf);
          next.set(data, buf.byteLength);
          buf = next;
          conn?.consumed(data.byteLength);
          if (buf.byteLength >= 2 && buf.byteLength >= 2 + ((buf[0] << 8) | buf[1])) finish(buf.slice(2, 2 + ((buf[0] << 8) | buf[1])));
        },
        onEnd: () => finish(null),
        onWritable: send,
        onClose: () => finish(null),
      }, NET_WINDOW)
      .then(
        (c) => {
          conn = c;
          if (done) c.close();
          else send();
        },
        () => finish(null),
      );
  });
}

/** An upstream answer as a UDP answer: whole if it fits, else the header and question with TC set. */
function fitDatagram(answer: Uint8Array, q: DnsQuery, limit: number): Uint8Array {
  if (answer.byteLength <= limit) return answer;
  const out = buildResponse(q, answer[3] & 0xf, [], limit);
  out[2] |= FLAG_TC >> 8;
  return out;
}

export class DnsServer {
  readonly names = new NameTable();
  private readonly backend: NetBackend | null;
  private readonly upstream: { host: string; port: number } | null;
  private readonly timeoutMs: number;

  /** `upstream`: the resolver other record types go to ("host[:port]", reached through `backend`). */
  constructor(backend: NetBackend | null = null, upstream: string | null = null, timeoutMs = UPSTREAM_TIMEOUT_MS) {
    this.backend = backend;
    this.timeoutMs = timeoutMs;
    this.upstream = upstream ? parseUpstream(upstream) : null;
    if (upstream && !this.upstream) throw new Error(`not a DNS server: ${upstream}`);
  }

  /** What the upstream resolver says to `msg` (SERVFAIL when it says nothing), or NOTIMP without one. */
  private forward(msg: Uint8Array, q: DnsQuery, limit: number, otherwise: number): Uint8Array | Promise<Uint8Array> {
    if (!this.backend || !this.upstream) return buildResponse(q, otherwise, [], limit);
    return askUpstream(this.backend, this.upstream, msg, this.timeoutMs).then((answer) =>
      answer && answer.byteLength >= 12 && ((answer[0] << 8) | answer[1]) === q.id ? fitDatagram(answer, q, limit) : buildResponse(q, RCODE_SERVFAIL, [], limit),
    );
  }

  /** The answer to a query (later, when the upstream resolver gives it), or null when the message gets none. */
  answer(msg: Uint8Array, limit: number): Uint8Array | Promise<Uint8Array> | null {
    const q = parseQuery(msg);
    if (!q) return null;
    if (q.rcode !== RCODE_NOERROR) return buildResponse(q, q.rcode, [], limit);
    const name = q.name;
    if (q.type === TYPE_PTR) {
      // d.c.b.a.in-addr.arpa
      const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\.in-addr\.arpa$/.exec(name);
      const addr = m ? `${m[4]}.${m[3]}.${m[2]}.${m[1]}` : '';
      const target = this.names.nameOf(addr);
      if (target !== undefined) return buildResponse(q, RCODE_NOERROR, [{ type: TYPE_PTR, data: encodeName(target) }], limit);
      return isStandIn(addr) ? buildResponse(q, RCODE_NXDOMAIN, [], limit) : this.forward(msg, q, limit, RCODE_NXDOMAIN);
    }
    // ANY is the upstream's to answer when there is one (its A records are real addresses).
    if (q.type === TYPE_ANY && this.upstream) return this.forward(msg, q, limit, RCODE_NOTIMP);
    if (q.type !== TYPE_A && q.type !== TYPE_AAAA && q.type !== TYPE_ANY) return this.forward(msg, q, limit, RCODE_NOTIMP);
    // Only a host name gets a stand-in: what else it would stand for ("evil.test/x.example.com") is no host, and
    // would not be the one a URL made of it names (fetch.ts).
    if (name !== '' && (name.includes(':') || canonicalHost(name) !== name)) return buildResponse(q, RCODE_NXDOMAIN, [], limit);
    if (name === '' || q.type === TYPE_AAAA) return buildResponse(q, RCODE_NOERROR, [], limit);
    let addr: string;
    // RFC 6761: localhost names are the box's loopback. An address is itself.
    if (name === 'localhost' || name.endsWith('.localhost')) addr = '127.0.0.1';
    else if (isIpv4(name)) addr = name;
    else addr = this.names.addressOf(name);
    return buildResponse(q, RCODE_NOERROR, [{ type: TYPE_A, data: ipv4Bytes(addr) }], limit);
  }

  /** Answers a UDP query sent by `from`, delivering the reply as a datagram from the server. */
  serveDatagram(from: Socket, msg: Uint8Array, server: { family: number; addr: string; port: number }): void {
    const reply = this.answer(msg, UDP_LIMIT);
    if (reply instanceof Promise) void reply.then((r) => from.deliverDatagram(r, server));
    else if (reply) from.deliverDatagram(reply, server);
  }

  /** Serves DNS over TCP (each message preceded by its 16-bit length) on the kernel's end of a connection. */
  async serveStream(conn: Socket): Promise<void> {
    let buf = new Uint8Array(0);
    try {
      for (;;) {
        const { data } = await conn.recv(null, 65536, 0);
        if (data.byteLength === 0) break;
        const next = new Uint8Array(buf.byteLength + data.byteLength);
        next.set(buf);
        next.set(data, buf.byteLength);
        buf = next;
        while (buf.byteLength >= 2) {
          const len = (buf[0] << 8) | buf[1];
          if (buf.byteLength < 2 + len) break;
          const reply = await this.answer(buf.subarray(2, 2 + len), TCP_LIMIT);
          buf = buf.slice(2 + len);
          if (!reply) continue;
          const framed = new Uint8Array(2 + reply.byteLength);
          framed[0] = reply.byteLength >> 8;
          framed[1] = reply.byteLength & 0xff;
          framed.set(reply, 2);
          await conn.send(null, framed, MSG_NOSIGNAL, null);
        }
      }
    } catch {
      // The client went away.
    } finally {
      conn.closeFromHost();
    }
  }
}
