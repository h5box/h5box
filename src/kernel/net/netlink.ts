// Minimal AF_NETLINK (NETLINK_ROUTE) responder for interface and address
// queries (if_nameindex, getifaddrs, ip link/addr). Interface definitions live
// in shared/netif.ts.

import { utf8Decode, utf8Encode } from '../../shared/codec.ts';
import { E } from '../../shared/errno.ts';
import { NET_INTERFACES, interfaceByIndex, interfaceByName, type NetInterface } from '../../shared/netif.ts';

// Netlink message types and flags (linux/netlink.h, linux/rtnetlink.h).
const NLMSG_ERROR = 2;
const NLMSG_DONE = 3;
const RTM_NEWLINK = 16;
const RTM_GETLINK = 18;
const RTM_NEWADDR = 20;
const RTM_GETADDR = 22;
const NLM_F_MULTI = 0x0002;
const NLM_F_DUMP = 0x0300;
const IFLA_ADDRESS = 1;
const IFLA_IFNAME = 3;
const IFLA_MTU = 4;
const IFLA_TXQLEN = 13;
const IFA_ADDRESS = 1;
const IFA_LOCAL = 2;
const IFA_F_PERMANENT = 0x80;

const align4 = (n: number): number => (n + 3) & ~3;

/** Encodes a single netlink message: 16-byte nlmsghdr followed by payload, padded to 4 bytes. */
function nlmsg(type: number, flags: number, seq: number, pid: number, payload: Uint8Array): Uint8Array {
  const len = 16 + payload.byteLength;
  const out = new Uint8Array(align4(len));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, len, true);
  dv.setUint16(4, type, true);
  dv.setUint16(6, flags, true);
  dv.setUint32(8, seq >>> 0, true);
  dv.setUint32(12, pid >>> 0, true);
  out.set(payload, 16);
  return out;
}

/** Encodes a single rtattr (4-byte header + value, padded to 4 bytes). */
function rtattr(type: number, value: Uint8Array): Uint8Array {
  const len = 4 + value.byteLength;
  const out = new Uint8Array(align4(len));
  const dv = new DataView(out.buffer);
  dv.setUint16(0, len, true);
  dv.setUint16(2, type, true);
  out.set(value, 4);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** Extracts an IFLA_IFNAME string from rtattr entries starting at `start`, if present. */
function readIfnameAttr(msg: Uint8Array, start: number): string | undefined {
  const dv = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  let off = start;
  while (off + 4 <= msg.byteLength) {
    const rtaLen = dv.getUint16(off, true);
    const rtaType = dv.getUint16(off + 2, true);
    if (rtaLen < 4 || rtaLen > msg.byteLength - off) break;
    if (rtaType === IFLA_IFNAME) {
      const val = msg.subarray(off + 4, off + rtaLen);
      const nul = val.indexOf(0);
      return utf8Decode(nul >= 0 ? val.subarray(0, nul) : val);
    }
    const step = align4(rtaLen);
    if (step > msg.byteLength - off) break;
    off += step;
  }
  return undefined;
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
}

function newlinkMsg(iface: NetInterface, seq: number, pid: number, flags: number): Uint8Array {
  const nameBytes = utf8Encode(iface.name);
  const nameCstr = new Uint8Array(nameBytes.byteLength + 1);
  nameCstr.set(nameBytes, 0);
  const attrs = concat([
    rtattr(IFLA_IFNAME, nameCstr),
    rtattr(IFLA_ADDRESS, new Uint8Array(iface.mac)),
    rtattr(IFLA_MTU, u32(iface.mtu)),
    rtattr(IFLA_TXQLEN, u32(iface.txqlen)),
  ]);
  // struct ifinfomsg: family(u8), pad(u8), type(u16), index(i32), flags(u32), change(u32).
  const body = new Uint8Array(16 + attrs.byteLength);
  const dv = new DataView(body.buffer);
  dv.setUint16(2, iface.type, true);
  dv.setInt32(4, iface.index, true);
  dv.setUint32(8, iface.flags, true);
  body.set(attrs, 16);
  return nlmsg(RTM_NEWLINK, flags, seq, pid, body);
}

function newaddrMsg(
  family: number,
  prefixlen: number,
  scope: number,
  index: number,
  addr: Uint8Array,
  seq: number,
  pid: number,
): Uint8Array {
  const a1 = rtattr(IFA_ADDRESS, addr);
  const a2 = rtattr(IFA_LOCAL, addr);
  // struct ifaddrmsg: family(u8), prefixlen(u8), flags(u8), scope(u8), index(u32).
  const body = new Uint8Array(8 + a1.byteLength + a2.byteLength);
  const dv = new DataView(body.buffer);
  body[0] = family;
  body[1] = prefixlen;
  body[2] = IFA_F_PERMANENT;
  body[3] = scope;
  dv.setUint32(4, index, true);
  body.set(a1, 8);
  body.set(a2, 8 + a1.byteLength);
  return nlmsg(RTM_NEWADDR, NLM_F_MULTI, seq, pid, body);
}

function doneMsg(seq: number, pid: number): Uint8Array {
  return nlmsg(NLMSG_DONE, NLM_F_MULTI, seq, pid, new Uint8Array(4));
}

function errorMsg(seq: number, pid: number, err: number, origHdr: Uint8Array): Uint8Array {
  const payload = new Uint8Array(20);
  const dv = new DataView(payload.buffer);
  dv.setInt32(0, -err, true);
  payload.set(origHdr.subarray(0, 16), 4);
  return nlmsg(NLMSG_ERROR, 0, seq, pid, payload);
}

/**
 * Handles a NETLINK_ROUTE request buffer (which may contain multiple 4-byte-aligned
 * netlink messages, as in Linux netlink_rcv_skb), emitting reply datagrams until
 * `emit` returns false (e.g. receive queue full).
 */
export function netlinkReply(req: Uint8Array, pid: number, emit: (pkt: Uint8Array) => boolean): void {
  const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
  let off = 0;
  while (off + 16 <= req.byteLength) {
    const nlmsgLen = dv.getUint32(off, true);
    if (nlmsgLen < 16 || nlmsgLen > req.byteLength - off) break;
    const msg = req.subarray(off, off + nlmsgLen);
    const type = dv.getUint16(off + 4, true);
    const flags = dv.getUint16(off + 6, true);
    const seq = dv.getUint32(off + 8, true);
    if (type === RTM_GETLINK) {
      if ((flags & NLM_F_DUMP) !== 0) {
        if (!emit(concat(NET_INTERFACES.map((i) => newlinkMsg(i, seq, pid, NLM_F_MULTI))))) return;
        if (!emit(doneMsg(seq, pid))) return;
      } else {
        const ifiIndex = nlmsgLen >= 32 ? dv.getInt32(off + 20, true) : 0;
        let iface = ifiIndex > 0 ? interfaceByIndex(ifiIndex) : undefined;
        if (!iface && ifiIndex === 0 && nlmsgLen > 32) {
          const name = readIfnameAttr(msg, 32);
          if (name) iface = interfaceByName(name);
        }
        if (!emit(iface ? newlinkMsg(iface, seq, pid, 0) : errorMsg(seq, pid, E.NODEV, msg))) return;
      }
    } else if (type === RTM_GETADDR) {
      if ((flags & NLM_F_DUMP) !== 0) {
        const reqFamily = nlmsgLen >= 17 ? msg[16] : 0;
        const msgs: Uint8Array[] = [];
        for (const iface of NET_INTERFACES) {
          for (const a of iface.addrs) {
            if (reqFamily === 0 || reqFamily === a.family) {
              msgs.push(newaddrMsg(a.family, a.prefixlen, a.scope, iface.index, new Uint8Array(a.bytes), seq, pid));
            }
          }
        }
        if (msgs.length > 0 && !emit(concat(msgs))) return;
        if (!emit(doneMsg(seq, pid))) return;
      } else {
        if (!emit(errorMsg(seq, pid, E.OPNOTSUPP, msg))) return;
      }
    } else {
      if (!emit(errorMsg(seq, pid, E.OPNOTSUPP, msg))) return;
    }
    const step = align4(nlmsgLen);
    if (step > req.byteLength - off) break;
    off += step;
  }
}
