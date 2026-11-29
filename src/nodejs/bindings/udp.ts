// The udp_wrap binding (udp_wrap.cc over libuv's uv_udp_*): dgram's UDP
// handle and SendWrap, on the kernel's datagram sockets.
//
// As libuv does it: the socket is made when first needed and bound to any
// address and port before a send, connect, receive or membership change that
// needs it; send() tries to send right away (the box's UDP never blocks), so
// it reports a synchronous send (the length plus one) or an error; received
// datagrams go to onmessage as they come, up to 64 KiB each. Options carry
// libuv's checks (TTL ranges, address syntax) and the kernel's answer: what
// the box cannot do fails with Linux's error (kernel/net/udp.ts), and
// multicast and broadcast reach the box's own sockets only. Datagrams to
// other hosts leave through the kernel's network backend; its errors come
// later, as onmessage with an error (dgram's 'error' event), as ICMP errors
// do on a connected socket.

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import type { AnyObject, Binding } from '../runtime.ts';
import { errmessage, errname } from '../uv.ts';
import { concat, PROVIDER } from './core.ts';
import { HandleWrap, type StreamContext } from './stream.ts';

const EBADF = -9;
const EAGAIN = -11;
const EINVAL = -22;
const ENOTCONN = -107;
const RECV_SIZE = 64 * 1024;
/** Datagrams taken per readiness, as libuv's uv__udp_recvmsg takes at most 32. */
const RECV_BATCH = 32;
const UV_UDP_IPV6ONLY = 1;
const UV_UDP_REUSEADDR = 4;
const UV_UDP_REUSEPORT = 8;

/** inet_pton(AF_INET): four decimal numbers up to 255, without leading zeros. */
export function parseIPv4(s: string): string | null {
  return /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(s) ? s : null;
}

/** inet_pton(AF_INET6), with a zone after % ignored: the eight groups as the kernel writes them, or null. */
export function parseIPv6(s: string): string | null {
  let text = s.replace(/%.*$/, '');
  // An IPv4 address at the end (::ffff:1.2.3.4) is the last two groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    if (!parseIPv4(v4[1]) || !/(^|:)$/.test(text.slice(0, v4.index))) return null;
    const [a, b, c, d] = v4[1].split('.').map(Number);
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string): number[] | null => {
    if (h === '') return [];
    const out: number[] = [];
    for (const g of h.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !rest) return null;
  const given = head.length + rest.length;
  if (halves.length === 1 ? given !== 8 : given > 7) return null;
  const groups = [...head, ...Array(8 - given).fill(0), ...rest];
  return groups.map((g) => g.toString(16)).join(':');
}

/** The kernel's eight groups as Node writes an IPv6 address (RFC 5952: the longest run of zeros as ::). */
export function formatIPv6(addr: string): string {
  const g = addr.split(':').map((x) => parseInt(x, 16) || 0);
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return `::ffff:${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
  }
  let best = -1;
  let len = 0;
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > len && j - i > 1) [best, len] = [i, j - i];
    i = j;
  }
  const hex = g.map((x) => x.toString(16));
  if (best < 0) return hex.join(':');
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + len).join(':')}`;
}

type Addr = { family: number; addr?: string; port?: number };

export function createUdpBinding(ctx: StreamContext): Binding {
  const { rt } = ctx;
  const { sys } = rt;
  const toBuffer = (u: Uint8Array): Uint8Array => rt.require('buffer').Buffer.from(u.buffer, u.byteOffset, u.byteLength);

  class UDP extends HandleWrap {
    fd = -1;
    onmessage: ((nread: number, handle: UDP, buf?: Uint8Array, rinfo?: AnyObject) => void) | null = null;
    onerror: ((...args: unknown[]) => void) | null = null;
    private family = A.AF_INET;
    private bound = false;
    private connected = false;
    private receiving = false;
    private watching = 0;
    private sendQueue: { req: AnyObject; data: Uint8Array; to: Addr | null; hasCallback: boolean }[] = [];
    private sendQueueBytes = 0;

    constructor() {
      super(rt, PROVIDER.UDPWRAP);
    }

    private updateWatch(): void {
      if (this.closed || this.fd < 0) return;
      const events = (this.receiving ? A.EPOLLIN : 0) | (this.sendQueue.length > 0 ? A.EPOLLOUT : 0);
      if (events === this.watching) return;
      this.watching = events;
      rt.loop.watch(this.fd, events, (revents) => this.onReady(revents));
      this.setActive(events !== 0);
    }

    private onReady(revents: number): void {
      if (revents & (A.EPOLLOUT | A.EPOLLERR | A.EPOLLHUP) && this.sendQueue.length > 0) this.flushSend();
      if (revents & (A.EPOLLIN | A.EPOLLHUP | A.EPOLLERR) && this.receiving) this.receive();
    }

    private flushSend(): void {
      while (this.sendQueue.length > 0 && !this.closed) {
        const item = this.sendQueue[0];
        const r = sys.n(K.sendto, this.fd, item.data, A.MSG_DONTWAIT, item.to);
        if (r === EAGAIN) break;
        this.sendQueue.shift();
        this.sendQueueBytes -= item.data.length;
        if (item.hasCallback) {
          const status = r < 0 ? r : 0;
          const sent = r < 0 ? 0 : item.data.length;
          rt.loop.defer(() => item.req.oncomplete?.(status, sent));
        }
      }
      this.updateWatch();
    }

    /** The socket, made for `family` when first needed (uv__udp_maybe_deferred_bind's first half). */
    private socket(family: number): number {
      if (this.closed) return EBADF;
      if (this.fd >= 0) return 0;
      const fd = sys.n(K.socket, family, A.SOCK_DGRAM | A.SOCK_NONBLOCK | A.SOCK_CLOEXEC, 0);
      if (fd < 0) return fd;
      this.fd = fd;
      this.family = family;
      return 0;
    }

    /** Binds to any address and a free port unless bound already (uv__udp_maybe_deferred_bind). */
    private ensureBound(family: number, flags = 0): number {
      if (this.bound) return 0;
      return this.doBind(family, family === A.AF_INET6 ? '::' : '0.0.0.0', 0, flags);
    }

    private address(family: number, ip: string, port: number): Addr | null {
      const addr = family === A.AF_INET6 ? parseIPv6(ip) : parseIPv4(ip);
      return addr === null ? null : { family, addr, port };
    }

    private doBind(family: number, ip: string, port: number, flags: number): number {
      const addr = this.address(family, String(ip), port >>> 0);
      if (!addr) return EINVAL;
      const err = this.socket(family);
      if (err) return err;
      if (flags & UV_UDP_REUSEADDR) sys.n(K.setsockopt, this.fd, A.SOL_SOCKET, A.SO_REUSEADDR, 1);
      if (flags & UV_UDP_REUSEPORT) sys.n(K.setsockopt, this.fd, A.SOL_SOCKET, A.SO_REUSEPORT, 1);
      if (flags & UV_UDP_IPV6ONLY && family !== A.AF_INET6) return EINVAL;
      const r = sys.n(K.bind, this.fd, addr);
      if (r < 0) return r;
      this.bound = true;
      return 0;
    }

    open(fd: number): number {
      if (this.fd >= 0 || rt.loop.hasWatch(fd)) return -17; /* EEXIST */
      const name = sys.call(K.getsockname, fd) as Addr | number;
      if (typeof name === 'number') return name;
      this.fd = fd;
      this.family = name.family;
      this.bound = (name.port ?? 0) !== 0;
      return 0;
    }

    bind(ip: string, port: number, flags: number): number {
      return this.doBind(A.AF_INET, ip, port, flags);
    }

    bind6(ip: string, port: number, flags: number): number {
      return this.doBind(A.AF_INET6, ip, port, flags);
    }

    private doConnect(family: number, ip: string, port: number): number {
      const addr = this.address(family, String(ip), port >>> 0);
      if (!addr) return EINVAL;
      const err = this.ensureBound(family);
      if (err) return err;
      const r = sys.n(K.connect, this.fd, addr);
      if (r < 0) return r;
      this.connected = true;
      return 0;
    }

    connect(ip: string, port: number): number {
      return this.doConnect(A.AF_INET, ip, port);
    }

    connect6(ip: string, port: number): number {
      return this.doConnect(A.AF_INET6, ip, port);
    }

    disconnect(): number {
      if (!this.connected) return ENOTCONN;
      const r = sys.n(K.connect, this.fd, { family: A.AF_UNSPEC });
      if (r < 0) return r;
      this.connected = false;
      return 0;
    }

    /** send(req, list, count[, port, address], hasCallback): the length plus one when it went right away, 0 when queued, or an error. */
    private doSend(family: number, args: unknown[]): number {
      const [req, list, count] = args as [AnyObject, Uint8Array[], number];
      const sendto = args.length === 6;
      const hasCallback = Boolean(args[sendto ? 5 : 3]);
      let to: Addr | null = null;
      if (sendto) {
        to = this.address(family, String(args[4]), (args[3] as number) >>> 0);
        if (!to) return EINVAL;
      }
      const err = this.ensureBound(family);
      if (err) return err;
      const data = concat(list.slice(0, count).map((b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength)));
      if (!rt.options['--test-udp-no-try-send'] && this.sendQueue.length === 0) {
        const r = sys.n(K.sendto, this.fd, data, A.MSG_DONTWAIT, to);
        if (r !== EAGAIN) return r < 0 ? r : data.length + 1;
      }
      this.sendQueue.push({ req, data, to, hasCallback });
      this.sendQueueBytes += data.length;
      this.updateWatch();
      return 0;
    }

    send(...args: unknown[]): number {
      return this.doSend(A.AF_INET, args);
    }

    send6(...args: unknown[]): number {
      return this.doSend(A.AF_INET6, args);
    }

    recvStart(): number {
      const err = this.ensureBound(this.family);
      if (err) return err;
      if (this.receiving) return 0;
      this.receiving = true;
      this.updateWatch();
      return 0;
    }

    recvStop(): number {
      if (!this.receiving) return 0;
      this.receiving = false;
      this.updateWatch();
      return 0;
    }

    private receive(): void {
      for (let i = 0; i < RECV_BATCH && this.receiving && !this.closed; i++) {
        const r = sys.call(K.recvfrom, this.fd, RECV_SIZE, 0) as { data: Uint8Array; addr: Addr | null } | number;
        if (r === EAGAIN) return;
        if (typeof r === 'number') {
          this.onmessage?.(r, this);
          return;
        }
        const from = r.addr ?? { family: this.family };
        const six = from.family === A.AF_INET6;
        const rinfo = { address: six ? formatIPv6(from.addr ?? '0:0:0:0:0:0:0:0') : (from.addr ?? '0.0.0.0'), family: six ? 'IPv6' : 'IPv4', port: from.port ?? 0 };
        this.onmessage?.(r.data.length, this, toBuffer(r.data.slice()), rinfo);
      }
    }

    private name(nr: number, out: AnyObject): number {
      if (this.fd < 0) return EBADF;
      const r = sys.call(nr, this.fd) as Addr | number;
      if (typeof r === 'number') return r;
      const six = r.family === A.AF_INET6;
      out.address = six ? formatIPv6(r.addr ?? '0:0:0:0:0:0:0:0') : (r.addr ?? '0.0.0.0');
      out.family = six ? 'IPv6' : 'IPv4';
      out.port = r.port ?? 0;
      return 0;
    }

    getsockname(out: AnyObject): number {
      return this.name(K.getsockname, out);
    }

    getpeername(out: AnyObject): number {
      return this.name(K.getpeername, out);
    }

    /** A socket option; libuv's options need the socket (EBADF before it is made). */
    private option(level: number, name: number, value: unknown): number {
      if (this.fd < 0) return EBADF;
      return Math.min(0, sys.n(K.setsockopt, this.fd, level, name, value as number));
    }

    private get v6(): boolean {
      return this.family === A.AF_INET6;
    }

    setBroadcast(on: number): number {
      return this.option(A.SOL_SOCKET, A.SO_BROADCAST, on ? 1 : 0);
    }

    setTTL(ttl: number): number {
      if (!(ttl >= 1 && ttl <= 255)) return EINVAL;
      return this.v6 ? this.option(A.IPPROTO_IPV6, A.IPV6_UNICAST_HOPS, ttl) : this.option(A.IPPROTO_IP, A.IP_TTL, ttl);
    }

    setMulticastTTL(ttl: number): number {
      if (!(ttl >= 0 && ttl <= 255)) return EINVAL;
      return this.v6 ? this.option(A.IPPROTO_IPV6, A.IPV6_MULTICAST_HOPS, ttl) : this.option(A.IPPROTO_IP, A.IP_MULTICAST_TTL, ttl);
    }

    setMulticastLoopback(on: number): number {
      return this.v6 ? this.option(A.IPPROTO_IPV6, A.IPV6_MULTICAST_LOOP, on ? 1 : 0) : this.option(A.IPPROTO_IP, A.IP_MULTICAST_LOOP, on ? 1 : 0);
    }

    /** uv_udp_set_multicast_interface: an IPv4 address, or an IPv6 one whose zone names the interface. */
    setMulticastInterface(iface: string): number {
      const v4 = parseIPv4(iface);
      if (v4) return this.option(A.IPPROTO_IP, A.IP_MULTICAST_IF, v4);
      if (!parseIPv6(iface)) return EINVAL;
      // The zone is an interface name (lo, eth0) or index; one the box does not have is 0, as if_nametoindex says.
      const zone = /%(.*)$/.exec(iface)?.[1] ?? '';
      const index = /^\d+$/.test(zone) ? Number(zone) : ({ lo: 1, eth0: 2 } as Record<string, number>)[zone] ?? 0;
      return this.option(A.IPPROTO_IPV6, A.IPV6_MULTICAST_IF, index);
    }

    private membership(group: string, iface: unknown, join: boolean): number {
      const v4 = parseIPv4(String(group));
      if (v4) {
        const err = this.ensureBound(A.AF_INET, UV_UDP_REUSEADDR);
        if (err) return err;
        const on = iface === undefined || iface === null ? '0.0.0.0' : parseIPv4(String(iface));
        if (on === null) return EINVAL;
        return this.option(A.IPPROTO_IP, join ? A.IP_ADD_MEMBERSHIP : A.IP_DROP_MEMBERSHIP, { group: v4, iface: on });
      }
      const v6 = parseIPv6(String(group));
      if (!v6) return EINVAL;
      const err = this.ensureBound(A.AF_INET6, UV_UDP_REUSEADDR);
      if (err) return err;
      return this.option(A.IPPROTO_IPV6, join ? A.IPV6_ADD_MEMBERSHIP : A.IPV6_DROP_MEMBERSHIP, { group: v6, ifindex: 0 });
    }

    addMembership(group: string, iface: unknown): number {
      return this.membership(group, iface, true);
    }

    dropMembership(group: string, iface: unknown): number {
      return this.membership(group, iface, false);
    }

    private sourceMembership(source: string, group: string, iface: unknown, join: boolean): number {
      const g = parseIPv4(String(group));
      // IPv6 source-specific groups (MCAST_JOIN_SOURCE_GROUP) are not in the box's kernel.
      if (!g) return parseIPv6(String(group)) ? -92 /* ENOPROTOOPT */ : EINVAL;
      const err = this.ensureBound(A.AF_INET, UV_UDP_REUSEADDR);
      if (err) return err;
      const src = parseIPv4(String(source));
      const on = iface === undefined || iface === null ? '0.0.0.0' : parseIPv4(String(iface));
      if (!src || on === null) return EINVAL;
      return this.option(A.IPPROTO_IP, join ? A.IP_ADD_SOURCE_MEMBERSHIP : A.IP_DROP_SOURCE_MEMBERSHIP, { group: g, iface: on, source: src });
    }

    addSourceSpecificMembership(source: string, group: string, iface: unknown): number {
      return this.sourceMembership(source, group, iface, true);
    }

    dropSourceSpecificMembership(source: string, group: string, iface: unknown): number {
      return this.sourceMembership(source, group, iface, false);
    }

    /** uv_recv_buffer_size / uv_send_buffer_size: 0 asks, anything else sets; errors go into `ctx`. */
    bufferSize(size: number, recv: boolean, ctx: AnyObject): number | undefined {
      const syscall = recv ? 'uv_recv_buffer_size' : 'uv_send_buffer_size';
      const fail = (err: number): undefined => {
        Object.assign(ctx, { errno: err, code: errname(err), message: errmessage(err), syscall });
        return undefined;
      };
      if (size > 0x7fffffff) return fail(EINVAL);
      if (this.fd < 0) return fail(EBADF);
      const name = recv ? A.SO_RCVBUF : A.SO_SNDBUF;
      if (size !== 0) {
        const r = sys.n(K.setsockopt, this.fd, A.SOL_SOCKET, name, size);
        return r < 0 ? fail(r) : size;
      }
      const r = sys.call(K.getsockopt, this.fd, A.SOL_SOCKET, name) as number;
      return r < 0 ? fail(r) : r;
    }

    getSendQueueSize(): number {
      return this.sendQueueBytes;
    }

    getSendQueueCount(): number {
      return this.sendQueue.length;
    }

    protected release(): void {
      this.receiving = false;
      for (const item of this.sendQueue.splice(0)) {
        if (item.hasCallback) rt.loop.defer(() => item.req.oncomplete?.(-125 /* ECANCELED */, 0));
      }
      this.sendQueueBytes = 0;
      if (this.fd >= 0) {
        if (this.watching) rt.loop.watch(this.fd, 0, () => {});
        this.watching = 0;
        sys.call(K.close, this.fd);
        this.fd = -1;
      }
    }
  }
  class SendWrap {
    [key: string | symbol]: any;
  }

  return {
    UDP,
    SendWrap,
    constants: { UV_UDP_IPV6ONLY, UV_UDP_REUSEADDR, UV_UDP_REUSEPORT },
  };
}
