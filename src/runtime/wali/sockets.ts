// WALI adapters for socket messages and options: struct msghdr with its
// control messages (SCM_RIGHTS, SCM_CREDENTIALS), struct linger and the
// struct timeval of SO_RCVTIMEO / SO_SNDTIMEO. See src/kernel/sys/net.ts.

import * as A from '../../shared/abi.ts';
import { MAX_IO_BYTES } from '../../shared/channel.ts';
import type { KValue } from '../../shared/codec.ts';
import { E } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Mem } from '../mem.ts';
import * as S from './structs.ts';
import type { WaliImpl } from './syscalls.ts';

/** What these adapters borrow from the main syscall table. */
export interface SocketContext {
  mem: Mem;
  call: (nr: number, ...args: KValue[]) => KValue;
  n: (nr: number, ...args: KValue[]) => number;
  iovecs: (iov: number, cnt: number) => { base: number; len: number }[];
}

// struct msghdr (x86-64 layout with 32-bit pointers, as wali-musl defines it).
const MSG_NAME = 0;
const MSG_NAMELEN = 4;
const MSG_IOV = 8;
const MSG_IOVLEN = 12;
const MSG_CONTROL = 20;
const MSG_CONTROLLEN = 24;
const MSG_FLAGS = 32;
// struct cmsghdr: cmsg_len (8 bytes on x86-64; wali-musl: socklen_t and
// padding), cmsg_level at 8, cmsg_type at 12, data at 16. Headers follow
// each other at multiples of 8 (CMSG_ALIGN, sizeof(long)), as Linux and
// CMSG_NXTHDR step.
const CMSG_HDR = 16;
const cmsgAlign = (n: number): number => (n + 7) & ~7;
const SIZEOF_UCRED = 12;
const SIZEOF_LINGER = 8;

interface Received {
  data: Uint8Array;
  addr: S.SockAddr | null;
  rights?: number[];
  cred?: { pid: number; uid: number; gid: number };
  hoplimit?: number;
  tclass?: number;
  ctrunc?: boolean;
  truncated?: boolean;
}

export function createSocketSyscalls(ctx: SocketContext): Record<string, WaliImpl> {
  const { mem, call, n, iovecs } = ctx;

  /** The control data of sendmsg() for the kernel; null if it has none for it, or a negative errno. */
  const readControl = (ptr: number, len: number): KValue | number => {
    if (ptr === 0 || len < CMSG_HDR) return null;
    const end = ptr + len;
    const rights: number[] = [];
    let cred: KValue = null;
    let hoplimit: number | undefined;
    let tclass: number | undefined;
    let v6Invalid = false;
    for (let p = ptr; p + CMSG_HDR <= end; ) {
      const clen = mem.u32(p);
      if (clen < CMSG_HDR || clen > end - p) return -E.INVAL;
      const level = mem.i32at(p + 8);
      const type = mem.i32at(p + 12);
      if (level === A.SOL_SOCKET) {
        if (type === A.SCM_RIGHTS) {
          for (let q = p + CMSG_HDR; q + 4 <= p + clen; q += 4) rights.push(mem.i32at(q));
        } else if (type === A.SCM_CREDENTIALS && clen === CMSG_HDR + SIZEOF_UCRED) {
          cred = { pid: mem.i32at(p + CMSG_HDR), uid: mem.u32(p + CMSG_HDR + 4), gid: mem.u32(p + CMSG_HDR + 8) };
        } else {
          return -E.INVAL;
        }
      } else if (level === A.IPPROTO_IPV6) {
        if (type === A.IPV6_HOPLIMIT || type === A.IPV6_TCLASS) {
          if (clen !== CMSG_HDR + 4) {
            v6Invalid = true;
          } else {
            const v = mem.i32at(p + CMSG_HDR);
            if (v < -1 || v > 255) v6Invalid = true;
            else if (type === A.IPV6_HOPLIMIT) hoplimit = v;
            else tclass = v;
          }
        }
      }
      // Other levels (IP_PKTINFO and the like) are not supported, and ignored.
      p += cmsgAlign(clen);
    }
    if (rights.length === 0 && !cred && hoplimit === undefined && tclass === undefined && !v6Invalid) return null;
    const out: Record<string, KValue> = {};
    if (rights.length > 0) out.rights = rights;
    if (cred) out.cred = cred;
    if (hoplimit !== undefined) out.hoplimit = hoplimit;
    if (tclass !== undefined) out.tclass = tclass;
    if (v6Invalid) out.v6Invalid = true;
    return out;
  };

  const sendmsg = (fd: number, msg: number, flags: number): number => {
    msg >>>= 0;
    const vecs = iovecs(mem.u32(msg + MSG_IOV), mem.i32at(msg + MSG_IOVLEN));
    let total = 0;
    for (const v of vecs) total += v.len;
    total = Math.min(total, MAX_IO_BYTES);
    const data = new Uint8Array(total);
    let off = 0;
    for (const v of vecs) {
      if (off >= total) break;
      const take = Math.min(v.len, total - off);
      data.set(mem.bytes(v.base, take), off);
      off += take;
    }
    const control = readControl(mem.u32(msg + MSG_CONTROL), mem.u32(msg + MSG_CONTROLLEN));
    if (typeof control === 'number') return control;
    const to = S.readSockaddr(mem, mem.u32(msg + MSG_NAME), mem.u32(msg + MSG_NAMELEN)) as unknown as KValue;
    return n(K.sendto, fd, data, flags, to, control);
  };

  const recvmsg = (fd: number, msg: number, flags: number): number => {
    msg >>>= 0;
    const vecs = iovecs(mem.u32(msg + MSG_IOV), mem.i32at(msg + MSG_IOVLEN));
    let total = 0;
    for (const v of vecs) total += v.len;
    const control = mem.u32(msg + MSG_CONTROL);
    const room = control ? mem.u32(msg + MSG_CONTROLLEN) : 0;
    // Descriptors go first, so as many fit as one SCM_RIGHTS message holds.
    const maxFds = room >= CMSG_HDR ? Math.floor((room - CMSG_HDR) / 4) : 0;
    const r = call(K.recvfrom, fd, Math.min(total, MAX_IO_BYTES), flags, maxFds);
    if (typeof r === 'number') return r;
    const res = r as unknown as Received;
    let off = 0;
    for (const v of vecs) {
      if (off >= res.data.byteLength) break;
      const take = Math.min(v.len, res.data.byteLength - off);
      mem.u8.set(res.data.subarray(off, off + take), v.base);
      off += take;
    }
    if (mem.u32(msg + MSG_NAME) !== 0) S.writeSockaddr(mem, mem.u32(msg + MSG_NAME), msg + MSG_NAMELEN, res.addr);
    let used = 0;
    let mflags = (res.ctrunc ? A.MSG_CTRUNC : 0) | (res.truncated ? A.MSG_TRUNC : 0);
    const put = (level: number, type: number, size: number, write: (p: number) => void): void => {
      const len = CMSG_HDR + size;
      if (used + len > room) {
        mflags |= A.MSG_CTRUNC;
        return;
      }
      const p = control + used;
      mem.setU64(p, len);
      mem.setI32(p + 8, level);
      mem.setI32(p + 12, type);
      write(p + CMSG_HDR);
      used = Math.min(room, used + cmsgAlign(len));
    };
    const rights = res.rights ?? [];
    if (rights.length > 0) put(A.SOL_SOCKET, A.SCM_RIGHTS, rights.length * 4, (p) => rights.forEach((fd, i) => mem.setI32(p + i * 4, fd)));
    const cred = res.cred;
    if (cred) {
      put(A.SOL_SOCKET, A.SCM_CREDENTIALS, SIZEOF_UCRED, (p) => {
        mem.setI32(p, cred.pid);
        mem.setU32(p + 4, cred.uid);
        mem.setU32(p + 8, cred.gid);
      });
    }
    if (res.hoplimit !== undefined) put(A.IPPROTO_IPV6, A.IPV6_HOPLIMIT, 4, (p) => mem.setI32(p, res.hoplimit!));
    if (res.tclass !== undefined) put(A.IPPROTO_IPV6, A.IPV6_TCLASS, 4, (p) => mem.setI32(p, res.tclass!));
    mem.setU32(msg + MSG_CONTROLLEN, used);
    mem.setI32(msg + MSG_FLAGS, mflags);
    return res.data.byteLength;
  };

  const setsockopt = (fd: number, level: number, name: number, val: number, len: number): number => {
    val >>>= 0;
    len >>>= 0;
    if (level === A.SOL_SOCKET && name === A.SO_LINGER) {
      if (len < SIZEOF_LINGER) return -E.INVAL;
      return n(K.setsockopt, fd, level, name, { onoff: mem.i32at(val), linger: mem.i32at(val + 4) });
    }
    if (level === A.SOL_SOCKET && (name === A.SO_RCVTIMEO || name === A.SO_SNDTIMEO)) {
      if (len < S.SIZEOF_TIMEVAL) return -E.INVAL;
      const usec = mem.i64n(val + 8);
      if (usec < 0 || usec >= 1e6) return -E.DOM;
      return n(K.setsockopt, fd, level, name, Math.max(0, S.readTimeval(mem, val)));
    }
    // Multicast options take addresses (struct in_addr, ip_mreq, ip_mreqn, ip_mreq_source, ipv6_mreq).
    const ipv4 = (p: number): string => `${mem.u8[p]}.${mem.u8[p + 1]}.${mem.u8[p + 2]}.${mem.u8[p + 3]}`;
    if (level === A.IPPROTO_IP && (name === A.IP_ADD_MEMBERSHIP || name === A.IP_DROP_MEMBERSHIP)) {
      if (len < 8) return -E.INVAL;
      return n(K.setsockopt, fd, level, name, { group: ipv4(val), iface: ipv4(val + 4) });
    }
    if (level === A.IPPROTO_IP && (name === A.IP_ADD_SOURCE_MEMBERSHIP || name === A.IP_DROP_SOURCE_MEMBERSHIP)) {
      if (len < 12) return -E.INVAL;
      return n(K.setsockopt, fd, level, name, { group: ipv4(val), iface: ipv4(val + 4), source: ipv4(val + 8) });
    }
    if (level === A.IPPROTO_IP && name === A.IP_MULTICAST_IF) {
      if (len < 4) return -E.INVAL;
      return n(K.setsockopt, fd, level, name, ipv4(len >= 12 ? val + 4 : val));
    }
    if (level === A.IPPROTO_IPV6 && (name === A.IPV6_ADD_MEMBERSHIP || name === A.IPV6_DROP_MEMBERSHIP)) {
      if (len < 20) return -E.INVAL;
      const groups: string[] = [];
      for (let i = 0; i < 16; i += 2) groups.push(((mem.u8[val + i] << 8) | mem.u8[val + i + 1]).toString(16));
      return n(K.setsockopt, fd, level, name, { group: groups.join(':'), ifindex: mem.i32at(val + 16) });
    }
    return n(K.setsockopt, fd, level, name, len >= 4 ? mem.i32at(val) : 0);
  };

  const getsockopt = (fd: number, level: number, name: number, val: number, lenPtr: number): number => {
    const r = call(K.getsockopt, fd, level, name);
    if (typeof r === 'number' && r < 0) return r;
    const p = val >>> 0;
    const lp = lenPtr >>> 0;
    if (p === 0 || lp === 0) return 0;
    let out: Uint8Array;
    if (level === A.SOL_SOCKET && name === A.SO_LINGER) {
      const l = r as { onoff: number; linger: number };
      out = new Uint8Array(new Int32Array([l.onoff, l.linger]).buffer);
    } else if (level === A.SOL_SOCKET && (name === A.SO_RCVTIMEO || name === A.SO_SNDTIMEO)) {
      const ms = r as number;
      out = new Uint8Array(new BigInt64Array([BigInt(Math.floor(ms / 1000)), BigInt(Math.round((ms % 1000) * 1000))]).buffer);
    } else if (typeof r === 'string') {
      // An IPv4 address (IP_MULTICAST_IF): a struct in_addr.
      out = new Uint8Array(r.split('.').map(Number));
    } else {
      out = new Uint8Array(new Int32Array([r as number]).buffer);
    }
    // Like Linux: as much as the caller has room for, and how much that was.
    const size = Math.min(out.byteLength, mem.u32(lp));
    mem.u8.set(out.subarray(0, size), p);
    mem.setU32(lp, size);
    return 0;
  };

  return {
    SYS_sendmsg: sendmsg,
    SYS_recvmsg: recvmsg,
    SYS_setsockopt: setsockopt,
    SYS_getsockopt: getsockopt,
  };
}
