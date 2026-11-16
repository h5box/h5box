// The cares_wrap binding: dns.lookup() as getaddrinfo() does it, from
// literal addresses, /etc/hosts, then an A query to the nameserver in
// /etc/resolv.conf (the box's DNS server, kernel/net/dns.ts) over UDP.
// dns.resolve*() (c-ares channels) is not implemented.

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { UV_EAI_AGAIN, UV_EAI_NONAME, errname } from '../uv.ts';
import { utf8Decode, utf8Encode } from './buffer.ts';

const QUERY_TIMEOUT_MS = 5000;
const AF_UNSPEC = 0;

function readText(rt: Runtime, path: string): string | null {
  const fd = rt.sys.n(K.openat, A.AT_FDCWD, path, A.O_RDONLY | A.O_CLOEXEC, 0);
  if (fd < 0) return null;
  const data = rt.sys.call(K.pread, fd, 1 << 20, 0);
  rt.sys.call(K.close, fd);
  return data instanceof Uint8Array ? utf8Decode(data) : null;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function isIPv6(s: string): boolean {
  return s.includes(':') && /^[0-9a-fA-F:.]+$/.test(s);
}

/** inet_pton(AF_INET6): the 16 bytes of an IPv6 address (with "::" and a dotted IPv4 tail), or null. */
export function ipv6Bytes(ip: string): Uint8Array | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string, last: boolean): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    const items = part.split(':');
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (last && i === items.length - 1 && IPV4.test(item)) {
        const [a, b, c, d] = item.split('.').map(Number);
        out.push((a << 8) | b, (c << 8) | d);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(item)) out.push(parseInt(item, 16));
      else return null;
    }
    return out;
  };
  const head = groups(halves[0], halves.length === 1);
  const tail = halves.length === 2 ? groups(halves[1], true) : [];
  if (!head || !tail) return null;
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const all = [...head, ...new Array<number>(fill).fill(0), ...tail];
  const bytes = new Uint8Array(16);
  all.forEach((g, i) => {
    bytes[i * 2] = g >> 8;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

/** An A query for `name` (RFC 1035). */
function query(name: string, id: number): Uint8Array {
  const labels = name.replace(/\.$/, '').split('.');
  const out = [id >> 8, id & 0xff, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
  for (const label of labels) {
    const bytes = utf8Encode(label);
    out.push(bytes.length, ...bytes);
  }
  out.push(0, 0, 1, 0, 1);
  return new Uint8Array(out);
}

/** The A records of a response to query `id`, or an rcode error. */
function answers(msg: Uint8Array, id: number): string[] | number {
  if (msg.length < 12 || ((msg[0] << 8) | msg[1]) !== id) return -1;
  const rcode = msg[3] & 0x0f;
  if (rcode !== 0) return rcode;
  const qd = (msg[4] << 8) | msg[5];
  const an = (msg[6] << 8) | msg[7];
  let at = 12;
  const skipName = (): void => {
    while (at < msg.length) {
      const len = msg[at];
      if (len === 0) {
        at++;
        return;
      }
      if ((len & 0xc0) === 0xc0) {
        at += 2;
        return;
      }
      at += len + 1;
    }
  };
  for (let i = 0; i < qd; i++) {
    skipName();
    at += 4;
  }
  const out: string[] = [];
  for (let i = 0; i < an && at + 10 <= msg.length; i++) {
    skipName();
    const type = (msg[at] << 8) | msg[at + 1];
    const len = (msg[at + 8] << 8) | msg[at + 9];
    at += 10;
    if (type === 1 && len === 4) out.push(`${msg[at]}.${msg[at + 1]}.${msg[at + 2]}.${msg[at + 3]}`);
    at += len;
  }
  return out;
}

/** Resolves `name` to IPv4 addresses, or a UV_EAI_* code. */
function lookup(rt: Runtime, name: string): string[] | number {
  const lower = name.toLowerCase();
  if (IPV4.test(name)) return [name];
  if (lower === 'localhost' || lower.endsWith('.localhost')) return ['127.0.0.1'];
  const hosts = readText(rt, '/etc/hosts') ?? '';
  const found: string[] = [];
  for (const line of hosts.split('\n')) {
    const f = line.replace(/#.*/, '').trim().split(/\s+/);
    if (f.length >= 2 && IPV4.test(f[0]) && f.slice(1).some((h) => h.toLowerCase() === lower)) found.push(f[0]);
  }
  if (found.length) return found;
  const resolv = readText(rt, '/etc/resolv.conf') ?? '';
  const server = /^\s*nameserver\s+(\S+)/m.exec(resolv)?.[1];
  if (!server || !IPV4.test(server)) return UV_EAI_AGAIN;
  const { sys } = rt;
  const fd = sys.n(K.socket, A.AF_INET, A.SOCK_DGRAM | A.SOCK_CLOEXEC, 0);
  if (fd < 0) return UV_EAI_AGAIN;
  try {
    const id = (rt.host.getRandomValues(new Uint16Array(1))[0] ?? 1) | 1;
    if (sys.n(K.sendto, fd, query(name, id), 0, { family: A.AF_INET, addr: server, port: 53 }) < 0) return UV_EAI_AGAIN;
    const deadline = rt.host.now() + QUERY_TIMEOUT_MS;
    for (;;) {
      const left = Math.ceil(deadline - rt.host.now());
      if (left <= 0) return UV_EAI_AGAIN;
      const ready = sys.call(K.poll, [fd], [A.POLLIN], left, null) as number[];
      if (!Array.isArray(ready) || !ready[0]) continue;
      const r = sys.call(K.recvfrom, fd, 65536, 0) as { data: Uint8Array } | number;
      if (typeof r === 'number') return UV_EAI_AGAIN;
      const a = answers(r.data, id);
      if (a === -1) continue;
      if (typeof a === 'number') return a === 3 ? UV_EAI_NONAME : UV_EAI_AGAIN;
      return a.length ? a : UV_EAI_NONAME;
    }
  } finally {
    sys.call(K.close, fd);
  }
}

export function createCaresBinding(rt: Runtime): Binding {
  class ReqWrap {
    [key: string | symbol]: any;
  }
  return {
    GetAddrInfoReqWrap: class GetAddrInfoReqWrap extends ReqWrap {},
    GetNameInfoReqWrap: class GetNameInfoReqWrap extends ReqWrap {},
    QueryReqWrap: class QueryReqWrap extends ReqWrap {},
    ChannelWrap: class ChannelWrap {
      getServers(): string[][] {
        const resolv = readText(rt, '/etc/resolv.conf') ?? '';
        return [...resolv.matchAll(/^\s*nameserver\s+(\S+)/gm)].map((m) => [m[1], 53]) as unknown as string[][];
      }
      setServers(): number {
        return 0;
      }
      setLocalAddress(): void {}
      cancel(): void {}
    },
    AI_ADDRCONFIG: 1024,
    AI_ALL: 256,
    AI_V4MAPPED: 2048,
    DNS_ORDER_VERBATIM: 0,
    DNS_ORDER_IPV4_FIRST: 1,
    DNS_ORDER_IPV6_FIRST: 2,
    getaddrinfo(req: AnyObject, hostname: string, family: number): number {
      const r = family === 6 ? UV_EAI_NONAME : family === 4 || family === AF_UNSPEC ? lookup(rt, hostname) : UV_EAI_NONAME;
      rt.loop.defer(() => (typeof r === 'number' ? req.oncomplete(r) : req.oncomplete(0, r)));
      return 0;
    },
    getnameinfo(req: AnyObject, address: string, port: number): number {
      rt.loop.defer(() => req.oncomplete(0, address, String(port)));
      return 0;
    },
    canonicalizeIP(ip: string): string | undefined {
      if (IPV4.test(ip)) return ip;
      return isIPv6(ip) ? ip.toLowerCase() : undefined;
    },
    convertIpv6StringToBuffer(ip: string): Uint8Array {
      const bytes = ipv6Bytes(String(ip));
      if (!bytes) throw new Error('Invalid IPv6 address');
      return rt.require('buffer').Buffer.from(bytes);
    },
    strerror: (code: number) => errname(code),
  };
}
