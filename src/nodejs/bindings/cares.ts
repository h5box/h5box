// The cares_wrap binding (cares_wrap.cc over c-ares): a DNS client of its
// own, on the box's sockets and the event loop.
//
// dns.lookup() (getaddrinfo) answers from literal addresses and /etc/hosts,
// then asks the nameservers of /etc/resolv.conf for A records. A
// ChannelWrap (dns.resolve*, dns.Resolver, dns.promises) asks its servers
// (/etc/resolv.conf, or setServers()) as c-ares does: UDP to one server
// after the other, the timeout doubling each round (up to maxTimeout), the
// same query over TCP when the answer comes back truncated; the answer
// becomes what cares_wrap.cc makes of c-ares's parsers (records of the
// type asked, A and AAAA following CNAMEs, TTLs, ANY's typed records), and
// errors are c-ares's codes (ENOTFOUND, ENODATA, ETIMEOUT, ECONNREFUSED,
// ESERVFAIL, ...). The box's DNS server (kernel/net/dns.ts) answers A and
// PTR itself and forwards other types to an upstream resolver when one is
// configured.

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { UV_EAI_AGAIN, UV_EAI_NONAME, errname } from '../uv.ts';
import { utf8Decode, utf8Encode } from './buffer.ts';
import { formatIPv6, parseIPv4, parseIPv6 } from './udp.ts';

const EAGAIN = -11;
const EINPROGRESS = -115;
const T = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, NAPTR: 35, TLSA: 52, ANY: 255, CAA: 257 };
/** c-ares's defaults: 2 s, 3 tries per server; getaddrinfo's (resolv.conf's timeout and attempts): 5 s, 2. */
const DEFAULT_TIMEOUT = 2000;
const DEFAULT_TRIES = 3;
const RCODES: Record<number, string> = { 1: 'EFORMERR', 2: 'ESERVFAIL', 3: 'ENOTFOUND', 4: 'ENOTIMP', 5: 'EREFUSED' };
/** cares_wrap.cc's own error for setServers() while queries are in flight. */
const DNS_ESETSRVPENDING = -1000;

function readText(rt: Runtime, path: string): string | null {
  const fd = rt.sys.n(K.openat, A.AT_FDCWD, path, A.O_RDONLY | A.O_CLOEXEC, 0);
  if (fd < 0) return null;
  const data = rt.sys.call(K.pread, fd, 1 << 20, 0);
  rt.sys.call(K.close, fd);
  return data instanceof Uint8Array ? utf8Decode(data) : null;
}

type Server = [family: number, address: string, port: number];

/** The nameservers of /etc/resolv.conf; c-ares falls back to 127.0.0.1 without any. */
function resolvConf(rt: Runtime): Server[] {
  const text = readText(rt, '/etc/resolv.conf') ?? '';
  const out: Server[] = [];
  for (const m of text.matchAll(/^\s*nameserver\s+(\S+)/gm)) {
    if (parseIPv4(m[1])) out.push([4, m[1], 53]);
    else if (parseIPv6(m[1])) out.push([6, m[1], 53]);
  }
  return out.length ? out : [[4, '127.0.0.1', 53]];
}

/** inet_pton(AF_INET6): the 16 bytes of an IPv6 address (with "::" and a dotted IPv4 tail), or null. */
export function ipv6Bytes(ip: string): Uint8Array | null {
  const six = parseIPv6(ip);
  if (!six) return null;
  const bytes = new Uint8Array(16);
  six.split(':').forEach((group, i) => {
    const v = parseInt(group, 16);
    bytes[i * 2] = v >> 8;
    bytes[i * 2 + 1] = v & 0xff;
  });
  return bytes;
}

// --- the wire format (RFC 1035) -------------------------------------------------------------

/** A query for `name` (null: not a name DNS can carry, c-ares's EBADNAME). */
function encodeQuery(id: number, name: string, type: number): Uint8Array | null {
  const out = [id >> 8, id & 0xff, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
  const trimmed = name.endsWith('.') && name !== '.' ? name.slice(0, -1) : name;
  if (trimmed !== '' && trimmed !== '.') {
    for (const label of trimmed.split('.')) {
      const bytes = utf8Encode(label);
      if (bytes.length === 0 || bytes.length > 63) return null;
      out.push(bytes.length, ...bytes);
    }
  }
  out.push(0, type >> 8, type & 0xff, 0, 1);
  return out.length - 16 > 255 ? null : new Uint8Array(out);
}

/** A resource record: its data is msg[at, at + len). */
interface RR {
  name: string;
  type: number;
  ttl: number;
  at: number;
  len: number;
}

interface Message {
  id: number;
  rcode: number;
  tc: boolean;
  question: string;
  answers: RR[];
  msg: Uint8Array;
}

/** A name at `at` (with compression); null if it runs off the message or loops. */
function readName(msg: Uint8Array, at: number): [string, number] | null {
  const labels: string[] = [];
  let end = -1;
  for (let jumps = 0; jumps < 128; ) {
    if (at >= msg.length) return null;
    const len = msg[at];
    if (len === 0) {
      if (end < 0) end = at + 1;
      return [labels.join('.'), end];
    }
    if ((len & 0xc0) === 0xc0) {
      if (at + 1 >= msg.length) return null;
      if (end < 0) end = at + 2;
      at = ((len & 0x3f) << 8) | msg[at + 1];
      jumps++;
      continue;
    }
    if (len & 0xc0 || at + 1 + len > msg.length) return null;
    // As c-ares writes names: dots and backslashes in a label escaped, other unprintables as \DDD.
    let label = '';
    for (const c of msg.subarray(at + 1, at + 1 + len)) {
      if (c === 0x2e || c === 0x5c) label += `\\${String.fromCharCode(c)}`;
      else if (c < 0x21 || c > 0x7e) label += `\\${String(c).padStart(3, '0')}`;
      else label += String.fromCharCode(c);
    }
    labels.push(label);
    at += 1 + len;
  }
  return null;
}

/** The parts of a response this client uses; null for one that is not a well-formed response. */
function parseMessage(msg: Uint8Array): Message | null {
  if (msg.length < 12) return null;
  const u16 = (o: number): number => (msg[o] << 8) | msg[o + 1];
  const flags = u16(2);
  if (!(flags & 0x8000)) return null;
  const qd = u16(4);
  const an = u16(6);
  let at = 12;
  let question = '';
  for (let i = 0; i < qd; i++) {
    const n = readName(msg, at);
    if (!n || n[1] + 4 > msg.length) return null;
    if (i === 0) question = n[0];
    at = n[1] + 4;
  }
  const answers: RR[] = [];
  for (let i = 0; i < an; i++) {
    const n = readName(msg, at);
    if (!n || n[1] + 10 > msg.length) return null;
    at = n[1];
    const len = u16(at + 8);
    if (at + 10 + len > msg.length) return null;
    answers.push({ name: n[0], type: u16(at), ttl: ((msg[at + 4] << 24) | (msg[at + 5] << 16) | (msg[at + 6] << 8) | msg[at + 7]) >>> 0, at: at + 10, len });
    at += 10 + len;
  }
  return { id: u16(0), rcode: flags & 0xf, tc: (flags & 0x0200) !== 0, question, answers, msg };
}

// --- what cares_wrap.cc makes of a response -------------------------------------------------

/** An error code from c-ares (ENODATA, EBADRESP, ...): what the result is when it is a string. */
type Code = string;

const latin1 = (b: Uint8Array): string => {
  let s = '';
  for (const c of b) s += String.fromCharCode(c);
  return s;
};

class Reader {
  readonly m: Message;
  constructor(m: Message) {
    this.m = m;
  }
  of(type: number): RR[] {
    return this.m.answers.filter((r) => r.type === type);
  }
  u8(r: RR, o: number): number {
    return this.m.msg[r.at + o];
  }
  u16(r: RR, o: number): number {
    return (this.m.msg[r.at + o] << 8) | this.m.msg[r.at + o + 1];
  }
  u32(r: RR, o: number): number {
    const b = this.m.msg;
    return ((b[r.at + o] << 24) | (b[r.at + o + 1] << 16) | (b[r.at + o + 2] << 8) | b[r.at + o + 3]) >>> 0;
  }
  /** A name inside record data at offset `o`; throws EBADRESP when it is not one. */
  name(r: RR, o: number): [string, number] {
    const n = readName(this.m.msg, r.at + o);
    if (!n) throw 'EBADRESP';
    return [n[0], n[1] - r.at];
  }
  /** <character-string>s from offset `o` to the end of the data. */
  strings(r: RR, o = 0): string[] {
    const out: string[] = [];
    while (o < r.len) {
      const len = this.u8(r, o);
      if (o + 1 + len > r.len) throw 'EBADRESP';
      out.push(latin1(this.m.msg.subarray(r.at + o + 1, r.at + o + 1 + len)));
      o += 1 + len;
    }
    return out;
  }

  /**
   * Addresses for the question's name (ares_parse_a_reply / aaaa_reply): its
   * records of `type`, following the CNAMEs from it; each TTL no longer than
   * those of the CNAMEs on the way. Also the end of the CNAME chain.
   */
  addresses(type: number): { addrs: string[]; ttls: number[]; canonical: string | null } {
    const eq = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
    let name = this.m.question;
    let cap = Infinity;
    let canonical: string | null = null;
    for (let hops = 0; hops < 16; hops++) {
      const cname = this.m.answers.find((r) => r.type === T.CNAME && eq(r.name, name));
      if (!cname) break;
      name = this.name(cname, 0)[0];
      canonical = name;
      cap = Math.min(cap, cname.ttl);
    }
    const addrs: string[] = [];
    const ttls: number[] = [];
    for (const r of this.m.answers) {
      if (r.type !== type || !(eq(r.name, name) || eq(r.name, this.m.question))) continue;
      if (type === T.A && r.len === 4) addrs.push(Array.from(this.m.msg.subarray(r.at, r.at + 4)).join('.'));
      else if (type === T.AAAA && r.len === 16) {
        const g: string[] = [];
        for (let i = 0; i < 16; i += 2) g.push(this.u16(r, i).toString(16));
        addrs.push(formatIPv6(g.join(':')));
      } else continue;
      ttls.push(Math.min(r.ttl, cap));
    }
    return { addrs, ttls, canonical };
  }

  mx(): AnyObject[] {
    return this.of(T.MX).map((r) => ({ exchange: this.name(r, 2)[0], priority: this.u16(r, 0), type: 'MX' }));
  }
  names(type: number): string[] {
    return this.of(type).map((r) => this.name(r, 0)[0]);
  }
  /** TXT records: each its strings (chunks). */
  txt(): string[][] {
    return this.of(T.TXT).map((r) => this.strings(r));
  }
  srv(): AnyObject[] {
    return this.of(T.SRV).map((r) => ({ name: this.name(r, 6)[0], port: this.u16(r, 4), priority: this.u16(r, 0), weight: this.u16(r, 2), type: 'SRV' }));
  }
  naptr(withType: boolean): AnyObject[] {
    return this.of(T.NAPTR).map((r) => {
      let o = 4;
      const str = (): string => {
        const len = this.u8(r, o);
        const s = latin1(this.m.msg.subarray(r.at + o + 1, r.at + o + 1 + len));
        o += 1 + len;
        return s;
      };
      const flags = str();
      const service = str();
      const regexp = str();
      const replacement = this.name(r, o)[0];
      // cares_wrap.cc leaves the type unset (undefined) outside ANY.
      return { flags, service, regexp, replacement, order: this.u16(r, 0), preference: this.u16(r, 2), type: withType ? 'NAPTR' : undefined };
    });
  }
  soa(): AnyObject | null {
    const r = this.of(T.SOA)[0];
    if (!r) return null;
    const [nsname, o1] = this.name(r, 0);
    const [hostmaster, o2] = this.name(r, o1);
    if (o2 + 20 > r.len) throw 'EBADRESP';
    return { nsname, hostmaster, serial: this.u32(r, o2), refresh: this.u32(r, o2 + 4) | 0, retry: this.u32(r, o2 + 8) | 0, expire: this.u32(r, o2 + 12) | 0, minttl: this.u32(r, o2 + 16), type: 'SOA' };
  }
  caa(): AnyObject[] {
    return this.of(T.CAA).map((r) => {
      const tagLen = this.u8(r, 1);
      const tag = latin1(this.m.msg.subarray(r.at + 2, r.at + 2 + tagLen));
      const value = latin1(this.m.msg.subarray(r.at + 2 + tagLen, r.at + r.len));
      return { critical: this.u8(r, 0), type: 'CAA', [tag]: value };
    });
  }
  tlsa(): AnyObject[] {
    return this.of(T.TLSA).filter((r) => r.len > 3).map((r) => ({
      certUsage: this.u8(r, 0),
      selector: this.u8(r, 1),
      match: this.u8(r, 2),
      data: this.m.msg.slice(r.at + 3, r.at + r.len).buffer,
    }));
  }
}

/** What a query of `binding` gives for a response: [result, ttls] or an error code. */
function interpret(binding: string, m: Message): [unknown, number[]?] | Code {
  const r = new Reader(m);
  const some = <X>(list: X[]): [X[]] | Code => (list.length ? [list] : 'ENODATA');
  try {
    switch (binding) {
      case 'queryA':
      case 'queryAaaa': {
        const { addrs, ttls } = r.addresses(binding === 'queryA' ? T.A : T.AAAA);
        return addrs.length ? [addrs, ttls] : 'ENODATA';
      }
      case 'queryCname': {
        const { canonical } = r.addresses(T.A);
        return canonical ? [[canonical]] : 'ENODATA';
      }
      case 'queryMx':
        return some(r.mx());
      case 'queryNs':
        return some(r.names(T.NS));
      case 'queryPtr':
      case 'getHostByAddr':
        return some(r.names(T.PTR));
      case 'queryTxt':
        return some(r.txt());
      case 'querySrv':
        return some(r.srv());
      case 'queryNaptr':
        return some(r.naptr(false));
      case 'querySoa': {
        const soa = r.soa();
        return soa ? [soa] : 'ENODATA';
      }
      case 'queryCaa':
        return some(r.caa());
      case 'queryTlsa':
        return some(r.tlsa());
      case 'queryAny': {
        const out: AnyObject[] = [];
        const a = r.addresses(T.A);
        if (a.canonical) out.push({ value: a.canonical, type: 'CNAME' });
        else a.addrs.forEach((address, i) => out.push({ address, ttl: a.ttls[i], type: 'A' }));
        const six = r.addresses(T.AAAA);
        six.addrs.forEach((address, i) => out.push({ address, ttl: six.ttls[i], type: 'AAAA' }));
        out.push(...r.mx());
        for (const value of r.names(T.NS)) out.push({ value, type: 'NS' });
        for (const entries of r.txt()) out.push({ entries, type: 'TXT' });
        out.push(...r.srv());
        for (const value of r.names(T.PTR)) out.push({ value, type: 'PTR' });
        out.push(...r.naptr(true));
        const soa = r.soa();
        if (soa) out.push(soa);
        out.push(...r.tlsa(), ...r.caa());
        return [out];
      }
      default:
        return 'ENOTIMP';
    }
  } catch (e) {
    if (typeof e === 'string') return e;
    throw e;
  }
}

// --- asking servers ---------------------------------------------------------------------------

interface Timing {
  timeout: number;
  tries: number;
  maxTimeout: number;
}

/**
 * One question to a list of servers, as c-ares asks it: each server in turn
 * over UDP (a connected socket, so that a refused port is noticed), `tries`
 * rounds, the timeout doubling each round up to `maxTimeout`; a truncated
 * answer is asked again over TCP. `done` gets the response or an error code.
 */
class Query {
  private readonly rt: Runtime;
  private readonly servers: Server[];
  private readonly packet: Uint8Array;
  private readonly id: number;
  private readonly timing: Timing;
  private readonly done: (r: Message | Code) => void;
  private attempt = -1;
  private fd = -1;
  private timer = -1;
  private tcp: { want: number; got: Uint8Array[]; size: number; connecting: boolean } | null = null;
  private refused = 0;
  private finished = false;

  constructor(rt: Runtime, servers: Server[], packet: Uint8Array, timing: Timing, done: (r: Message | Code) => void) {
    this.rt = rt;
    this.servers = servers;
    this.packet = packet;
    this.id = (packet[0] << 8) | packet[1];
    this.timing = timing;
    this.done = done;
    rt.loop.ref();
    this.timer = rt.sys.n(K.timerfd_create, A.CLOCK_MONOTONIC, A.TFD_NONBLOCK | A.TFD_CLOEXEC);
    if (this.timer >= 0) rt.loop.watch(this.timer, A.EPOLLIN, () => this.next());
    // From the loop: `done` never runs before the caller has the query (a server may fail at once).
    rt.loop.defer(() => this.next());
  }

  private server(): Server {
    return this.servers[this.attempt % this.servers.length];
  }

  private closeSocket(): void {
    if (this.fd < 0) return;
    this.rt.loop.watch(this.fd, 0, () => {});
    this.rt.sys.call(K.close, this.fd);
    this.fd = -1;
    this.tcp = null;
  }

  /** The next attempt: the next server, or the next round; ETIMEOUT (or ECONNREFUSED) after the last. */
  private next(): void {
    if (this.finished) return;
    this.closeSocket();
    const total = this.servers.length * this.timing.tries;
    if (++this.attempt >= total || this.timer < 0) {
      this.finish(this.refused === total ? 'ECONNREFUSED' : 'ETIMEOUT');
      return;
    }
    const round = Math.floor(this.attempt / this.servers.length);
    let ms = this.timing.timeout * 2 ** round;
    if (this.timing.maxTimeout > 0) ms = Math.min(ms, this.timing.maxTimeout);
    this.rt.sys.call(K.read, this.timer, 8);
    this.rt.sys.n(K.timerfd_settime, this.timer, 0, Math.max(1, ms), 0);
    const [family, addr, port] = this.server();
    const fam = family === 6 ? A.AF_INET6 : A.AF_INET;
    const to = { family: fam, addr: family === 6 ? parseIPv6(addr)! : addr, port };
    const fd = this.rt.sys.n(K.socket, fam, A.SOCK_DGRAM | A.SOCK_NONBLOCK | A.SOCK_CLOEXEC, 0);
    if (fd < 0) return this.failed();
    this.fd = fd;
    if (this.rt.sys.n(K.connect, fd, to) < 0 || this.rt.sys.n(K.sendto, fd, this.packet, 0, null) < 0) return this.failed();
    this.rt.loop.watch(fd, A.EPOLLIN, () => this.receive());
  }

  /** This server cannot be asked (refused, unreachable): on to the next one now. */
  private failed(): void {
    this.refused++;
    this.next();
  }

  private receive(): void {
    for (;;) {
      const r = this.rt.sys.call(K.recvfrom, this.fd, 65536, 0) as { data: Uint8Array } | number;
      if (r === EAGAIN) return;
      if (typeof r === 'number') return this.failed();
      const m = parseMessage(r.data);
      if (!m || m.id !== this.id) continue;
      if (m.tc) return this.overTcp();
      return this.finish(m);
    }
  }

  /** The answer did not fit in a datagram: the same query over TCP to the same server. */
  private overTcp(): void {
    this.closeSocket();
    const [family, addr, port] = this.server();
    const fam = family === 6 ? A.AF_INET6 : A.AF_INET;
    const fd = this.rt.sys.n(K.socket, fam, A.SOCK_STREAM | A.SOCK_NONBLOCK | A.SOCK_CLOEXEC, 0);
    if (fd < 0) return this.failed();
    this.fd = fd;
    const r = this.rt.sys.n(K.connect, fd, { family: fam, addr: family === 6 ? parseIPv6(addr)! : addr, port });
    if (r < 0 && r !== EINPROGRESS) return this.failed();
    this.tcp = { want: -1, got: [], size: 0, connecting: true };
    this.rt.loop.watch(fd, A.EPOLLOUT, () => this.tcpReady());
  }

  private tcpReady(): void {
    const tcp = this.tcp!;
    if (tcp.connecting) {
      const err = this.rt.sys.n(K.getsockopt, this.fd, A.SOL_SOCKET, A.SO_ERROR);
      if (err) return this.failed();
      tcp.connecting = false;
      const framed = new Uint8Array(2 + this.packet.length);
      framed[0] = this.packet.length >> 8;
      framed[1] = this.packet.length & 0xff;
      framed.set(this.packet, 2);
      if (this.rt.sys.n(K.write, this.fd, framed) !== framed.length) return this.failed();
      this.rt.loop.watch(this.fd, A.EPOLLIN, () => this.tcpReady());
      return;
    }
    for (;;) {
      const r = this.rt.sys.call(K.read, this.fd, 65536);
      if (r === EAGAIN) return;
      if (!(r instanceof Uint8Array) || r.length === 0) return this.failed();
      tcp.got.push(r);
      tcp.size += r.length;
      const all = new Uint8Array(tcp.size);
      let at = 0;
      for (const part of tcp.got) {
        all.set(part, at);
        at += part.length;
      }
      if (all.length < 2) continue;
      const want = (all[0] << 8) | all[1];
      if (all.length < 2 + want) continue;
      const m = parseMessage(all.subarray(2, 2 + want));
      return m && m.id === this.id ? this.finish(m) : this.finish('EBADRESP');
    }
  }

  cancel(): void {
    this.finish('ECANCELLED');
  }

  private finish(r: Message | Code): void {
    if (this.finished) return;
    this.finished = true;
    this.closeSocket();
    if (this.timer >= 0) {
      this.rt.loop.watch(this.timer, 0, () => {});
      this.rt.sys.call(K.close, this.timer);
      this.timer = -1;
    }
    this.rt.loop.unref();
    this.done(r);
  }
}

/** The error a response carries (c-ares turns an empty NOERROR answer into ENODATA), or null. */
function responseError(m: Message): Code | null {
  if (m.rcode !== 0) return RCODES[m.rcode] ?? 'EBADRESP';
  return m.answers.length ? null : 'ENODATA';
}

const randomId = (rt: Runtime): number => rt.host.getRandomValues(new Uint16Array(1))[0];

// --- getaddrinfo --------------------------------------------------------------------------------

/** The IPv4 addresses for `name` from literals and /etc/hosts; null: ask DNS. */
function localAnswer(rt: Runtime, name: string): string[] | null {
  const lower = name.toLowerCase();
  if (parseIPv4(name)) return [name];
  if (lower === 'localhost' || lower.endsWith('.localhost')) return ['127.0.0.1'];
  const found: string[] = [];
  for (const line of (readText(rt, '/etc/hosts') ?? '').split('\n')) {
    const f = line.replace(/#.*/, '').trim().split(/\s+/);
    if (f.length >= 2 && parseIPv4(f[0]) && f.slice(1).some((h) => h.toLowerCase() === lower)) found.push(f[0]);
  }
  return found.length ? found : null;
}

/** The names /etc/hosts has for an address (reverse lookups look there first, as c-ares does). */
function hostsNames(rt: Runtime, ip: string): string[] {
  for (const line of (readText(rt, '/etc/hosts') ?? '').split('\n')) {
    const f = line.replace(/#.*/, '').trim().split(/\s+/);
    if (f.length >= 2 && f[0] === ip) return f.slice(1);
  }
  return [];
}

/** The service /etc/services names for a TCP port, if any. */
function servicesName(rt: Runtime, port: number): string | undefined {
  for (const line of (readText(rt, '/etc/services') ?? '').split('\n')) {
    const f = line.replace(/#.*/, '').trim().split(/\s+/);
    if (f.length >= 2 && f[1] === `${port}/tcp`) return f[0];
  }
  return undefined;
}

/** The name a PTR query asks for an address (in-addr.arpa, or nibbles under ip6.arpa). */
function reverseName(ip: string): string | null {
  if (parseIPv4(ip)) return `${ip.split('.').reverse().join('.')}.in-addr.arpa`;
  const six = parseIPv6(ip);
  if (!six) return null;
  const hex = six.split(':').map((g) => g.padStart(4, '0')).join('');
  return `${hex.split('').reverse().join('.')}.ip6.arpa`;
}

export function createCaresBinding(rt: Runtime): Binding {
  class ReqWrap {
    [key: string | symbol]: any;
  }

  /** dns.lookup(): IPv4 addresses, or a UV_EAI_* code, through `cb`. */
  const getaddrinfo = (name: string, cb: (r: string[] | number) => void): void => {
    // Answered without asking a server: in the poll phase, where libuv's thread pool would answer.
    const local = localAnswer(rt, name);
    if (local) return rt.loop.afterPool(() => cb(local));
    const packet = encodeQuery(randomId(rt), name, T.A);
    if (!packet) return rt.loop.afterPool(() => cb(UV_EAI_NONAME));
    new Query(rt, resolvConf(rt), packet, { timeout: 5000, tries: 2, maxTimeout: 0 }, (r) => {
      if (typeof r === 'string') return cb(UV_EAI_AGAIN);
      const err = responseError(r);
      if (err) return cb(err === 'ENOTFOUND' || err === 'ENODATA' ? UV_EAI_NONAME : UV_EAI_AGAIN);
      const { addrs } = new Reader(r).addresses(T.A);
      cb(addrs.length ? addrs : UV_EAI_NONAME);
    });
  };

  class ChannelWrap {
    private servers: Server[] | null = null;
    private readonly timing: Timing;
    private readonly pending = new Set<Query>();

    constructor(timeout: number, tries: number, maxTimeout: number) {
      this.timing = { timeout: timeout > 0 ? timeout : DEFAULT_TIMEOUT, tries: tries > 0 ? tries : DEFAULT_TRIES, maxTimeout: maxTimeout > 0 ? maxTimeout : 0 };
    }

    private list(): Server[] {
      return this.servers ?? resolvConf(rt);
    }

    getServers(): [string, number][] {
      return this.list().map(([, addr, port]) => [addr, port]);
    }

    setServers(servers: Server[]): number {
      if (this.pending.size) return DNS_ESETSRVPENDING;
      this.servers = servers.map(([family, addr, port]) => [family, addr, port]);
      return 0;
    }

    /** The box has one host, so the addresses only have to be well formed, one of each family. */
    setLocalAddress(a: string, b?: string): void {
      const family = (ip: string): number => (parseIPv4(ip) ? 4 : parseIPv6(ip) ? 6 : 0);
      const invalid = (message: string): Error => Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' });
      const first = family(String(a));
      if (!first) throw invalid('Invalid IP address.');
      if (b === undefined) return;
      const second = family(String(b));
      if (!second) throw invalid('Invalid IP address.');
      if (second === first) throw invalid('Cannot specify two IPv4 or IPv6 addresses.');
    }

    cancel(): void {
      for (const q of [...this.pending]) q.cancel();
    }

    /** Asks `name` for `type`; the outcome goes to req.oncomplete in the loop's pending phase. */
    private ask(req: AnyObject, binding: string, name: string, type: number): number {
      const packet = encodeQuery(randomId(rt), name, type);
      // c-ares never asks for .onion names (RFC 7686).
      const refused = !packet ? 'EBADNAME' : /(^|\.)onion\.?$/i.test(name) ? 'ENOTFOUND' : null;
      if (refused || !packet) {
        rt.loop.defer(() => req.oncomplete(refused));
        return 0;
      }
      const q: Query = new Query(rt, this.list(), packet, this.timing, (r) => {
        this.pending.delete(q);
        const res = typeof r === 'string' ? r : (responseError(r) ?? interpret(binding, r));
        if (typeof res === 'string') req.oncomplete(res);
        else req.oncomplete(0, ...res);
      });
      this.pending.add(q);
      return 0;
    }

    getHostByAddr(req: AnyObject, ip: string): number {
      const name = reverseName(String(ip));
      if (!name) return -22; /* EINVAL */
      const local = hostsNames(rt, String(ip));
      if (local.length) {
        rt.loop.defer(() => req.oncomplete(0, local));
        return 0;
      }
      return this.ask(req, 'getHostByAddr', name, T.PTR);
    }
  }
  const queries: [string, number][] = [
    ['queryAny', T.ANY], ['queryA', T.A], ['queryAaaa', T.AAAA], ['queryCaa', T.CAA], ['queryCname', T.CNAME],
    ['queryMx', T.MX], ['queryNs', T.NS], ['queryTlsa', T.TLSA], ['queryTxt', T.TXT], ['querySrv', T.SRV],
    ['queryPtr', T.PTR], ['queryNaptr', T.NAPTR], ['querySoa', T.SOA],
  ];
  for (const [binding, type] of queries) {
    Object.defineProperty(ChannelWrap.prototype, binding, {
      value(this: ChannelWrap, req: AnyObject, name: string): number {
        return (this as unknown as { ask: (...a: unknown[]) => number }).ask(req, binding, String(name), type);
      },
      writable: true,
      configurable: true,
    });
  }

  return {
    GetAddrInfoReqWrap: class GetAddrInfoReqWrap extends ReqWrap {},
    GetNameInfoReqWrap: class GetNameInfoReqWrap extends ReqWrap {},
    QueryReqWrap: class QueryReqWrap extends ReqWrap {},
    ChannelWrap,
    AI_ADDRCONFIG: 1024,
    AI_ALL: 256,
    AI_V4MAPPED: 2048,
    DNS_ORDER_VERBATIM: 0,
    DNS_ORDER_IPV4_FIRST: 1,
    DNS_ORDER_IPV6_FIRST: 2,
    getaddrinfo(req: AnyObject, hostname: string, family: number): number {
      if (family === 6) {
        rt.loop.afterPool(() => req.oncomplete(UV_EAI_NONAME));
        return 0;
      }
      getaddrinfo(String(hostname), (r) => (typeof r === 'number' ? req.oncomplete(r) : req.oncomplete(0, r)));
      return 0;
    },
    /** lookupService(): the name /etc/hosts or a PTR query gives the address (EAI_NONAME without one), and the port's service. */
    getnameinfo(req: AnyObject, address: string, port: number): number {
      const ip = String(address);
      const service = servicesName(rt, port) ?? String(port);
      const local = hostsNames(rt, ip)[0] ?? (ip.startsWith('127.') || ip === '::1' ? 'localhost' : undefined);
      const name = reverseName(ip);
      if (local || !name) {
        rt.loop.afterPool(() => (local ? req.oncomplete(0, local, service) : req.oncomplete(UV_EAI_NONAME)));
        return 0;
      }
      const packet = encodeQuery(randomId(rt), name, T.PTR)!;
      new Query(rt, resolvConf(rt), packet, { timeout: 5000, tries: 2, maxTimeout: 0 }, (r) => {
        if (typeof r === 'string') return req.oncomplete(UV_EAI_AGAIN);
        const err = responseError(r);
        const names = err ? [] : new Reader(r).names(T.PTR);
        if (names.length) req.oncomplete(0, names[0], service);
        else req.oncomplete(err && err !== 'ENOTFOUND' && err !== 'ENODATA' ? UV_EAI_AGAIN : UV_EAI_NONAME);
      });
      return 0;
    },
    canonicalizeIP(ip: string): string | undefined {
      if (parseIPv4(ip)) return ip;
      const six = parseIPv6(ip);
      return six ? formatIPv6(six) : undefined;
    },
    // node's cares_wrap.cc throws when uv_inet_pton() refuses the address.
    convertIpv6StringToBuffer(ip: string): Uint8Array {
      const bytes = ipv6Bytes(String(ip));
      if (!bytes) throw new Error('Invalid IPv6 address');
      return rt.require('buffer').Buffer.from(bytes);
    },
    strerror: (code: number | string) => (code === DNS_ESETSRVPENDING ? 'There are pending queries.' : typeof code === 'string' ? code : errname(code)),
  };
}
