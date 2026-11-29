// What the box's IPv4 and IPv6 datagram sockets do besides carrying
// datagrams between ports (socket.ts), as Linux does it on one host:
//
//  - the IP options a UDP socket has (TTL and hop limits, the multicast
//    interface, TTL and loopback), with Linux's ranges and errors;
//  - multicast groups: a socket joins a group (any source, or chosen
//    sources) on the box's own interfaces, and a datagram sent to the group
//    reaches the sockets of the box that joined it on that port (with the
//    sender's IP_MULTICAST_LOOP on, as Linux loops multicast back to the
//    host); nothing else hears it, since there is no network to send it on;
//  - broadcast: to 255.255.255.255 or the box's subnet (10.0.2.255), only
//    with SO_BROADCAST (else EACCES), and heard by the box's sockets on the
//    port;
//  - the largest datagram (EMSGSIZE beyond it);
//  - datagrams to hosts outside the box, through the network backend
//    (UdpOutside, below).

import * as A from '../../shared/abi.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { interfaceByIndex } from '../../shared/netif.ts';
import { BOX_ADDRESS, isLocalAddress } from './addr.ts';
import type { DatagramEndpoint, DatagramSink, NetBackend } from './backend.ts';
import { backendHost, boxAddress, type NameTable } from './dns.ts';
import { errnoOf } from './outbound.ts';

/** The largest UDP payload over IPv4 and IPv6 (a 64 KiB IP packet less the headers). */
export function maxPayload(family: number): number {
  return family === A.AF_INET6 ? 65527 : 65507;
}

/** 224.0.0.0/4 and ff00::/8 (the kernel writes IPv6 addresses as eight hexadecimal groups). */
export function isMulticast(family: number, addr: string | undefined): boolean {
  if (!addr) return false;
  if (family === A.AF_INET) {
    const first = Number(addr.split('.')[0]);
    return first >= 224 && first <= 239;
  }
  return family === A.AF_INET6 && parseInt(addr.split(':')[0], 16) >= 0xff00;
}

/** The limited broadcast address, and the box's subnet's (10.0.2.0/24). */
export function isBroadcast(family: number, addr: string | undefined): boolean {
  return family === A.AF_INET && (addr === '255.255.255.255' || addr === '10.0.2.255');
}

/** An interface address for IPv4 multicast: any, or one of the box's (else ENODEV or EADDRNOTAVAIL). */
function ownAddress(addr: unknown, err: number): string {
  const a = typeof addr === 'string' ? addr : '0.0.0.0';
  if (a !== '0.0.0.0' && !isLocalAddress({ family: A.AF_INET, addr: a })) throw new KError(err);
  return a;
}

/** Interface index: 0 (any) or one of the box's interfaces (shared/netif.ts). */
function ownIndex(index: unknown): number {
  const i = typeof index === 'number' ? index : 0;
  if (i !== 0 && !interfaceByIndex(i)) throw new KError(E.NODEV);
  return i;
}

/** Linux's limit on the groups one socket joins (net.ipv4.igmp_max_memberships). */
const MAX_GROUPS = 20;

/** A UDP socket's IP options and groups. */
export class UdpOptions {
  private readonly family: number;
  private readonly values = new Map<number, KValue>();
  /** Joined groups: the sources heard from (null: any source). */
  private readonly groups = new Map<string, Set<string> | null>();

  constructor(family: number) {
    this.family = family;
  }

  /** Sets an IP or IPv6 option; false for options that are not about IP (the socket keeps those). */
  set(level: number, name: number, value: KValue): boolean {
    if (level === A.IPPROTO_IPV6 && this.family !== A.AF_INET6) throw new KError(E.NOPROTOOPT);
    if (level !== A.IPPROTO_IP && level !== A.IPPROTO_IPV6) return false;
    const v = value as number;
    const key = level * 65536 + name;
    switch (level === A.IPPROTO_IP ? name : -name) {
      case A.IP_TTL:
        if (v !== -1 && (v < 1 || v > 255)) throw new KError(E.INVAL);
        this.values.set(key, v === -1 ? 64 : v);
        return true;
      case A.IP_MULTICAST_TTL:
      case -A.IPV6_UNICAST_HOPS:
      case -A.IPV6_MULTICAST_HOPS:
        if (v < -1 || v > 255) throw new KError(E.INVAL);
        this.values.set(key, v === -1 ? (name === A.IPV6_UNICAST_HOPS ? 64 : 1) : v);
        return true;
      case -A.IPV6_MULTICAST_LOOP:
        if (v !== 0 && v !== 1) throw new KError(E.INVAL);
        this.values.set(key, v);
        return true;
      case -A.IPV6_RECVHOPLIMIT:
      case -A.IPV6_RECVTCLASS:
        this.values.set(key, v ? 1 : 0);
        return true;
      case -A.IPV6_TCLASS:
        if (v < -1 || v > 255) throw new KError(E.INVAL);
        this.values.set(key, v === -1 ? 0 : v);
        return true;
      case A.IP_MULTICAST_LOOP:
        this.values.set(key, v ? 1 : 0);
        return true;
      case A.IP_MULTICAST_IF:
        this.values.set(key, ownAddress(value, E.ADDRNOTAVAIL));
        return true;
      case -A.IPV6_MULTICAST_IF:
        this.values.set(key, ownIndex(value));
        return true;
      case A.IP_ADD_MEMBERSHIP:
      case A.IP_DROP_MEMBERSHIP:
      case A.IP_ADD_SOURCE_MEMBERSHIP:
      case A.IP_DROP_SOURCE_MEMBERSHIP:
      case -A.IPV6_ADD_MEMBERSHIP:
      case -A.IPV6_DROP_MEMBERSHIP:
        this.membership(level, name, (value ?? {}) as { group?: string; iface?: string; ifindex?: number; source?: string });
        return true;
      default:
        return false;
    }
  }

  private membership(level: number, name: number, m: { group?: string; iface?: string; ifindex?: number; source?: string }): void {
    const v6 = level === A.IPPROTO_IPV6;
    if (!isMulticast(v6 ? A.AF_INET6 : A.AF_INET, m.group)) throw new KError(E.INVAL);
    if (v6) ownIndex(m.ifindex);
    else ownAddress(m.iface, E.NODEV);
    const group = m.group!;
    const sources = this.groups.get(group);
    const add = v6 ? name === A.IPV6_ADD_MEMBERSHIP : name === A.IP_ADD_MEMBERSHIP || name === A.IP_ADD_SOURCE_MEMBERSHIP;
    const source = !v6 && (name === A.IP_ADD_SOURCE_MEMBERSHIP || name === A.IP_DROP_SOURCE_MEMBERSHIP) ? (m.source ?? '') : null;
    if (add) {
      if (sources === undefined && this.groups.size >= MAX_GROUPS) throw new KError(E.NOBUFS);
      if (source === null) {
        if (sources !== undefined) throw new KError(E.ADDRINUSE);
        this.groups.set(group, null);
      } else {
        if (sources === null) throw new KError(E.INVAL);
        this.groups.set(group, (sources ?? new Set()).add(source));
      }
      return;
    }
    // Leaving a group not joined: EADDRNOTAVAIL, and EINVAL for a source of one (as Linux's ip_mc_source).
    if (sources === undefined) throw new KError(source === null ? E.ADDRNOTAVAIL : E.INVAL);
    if (source !== null && (sources === null || !sources.has(source))) throw new KError(E.ADDRNOTAVAIL);
    if (source !== null && sources) {
      sources.delete(source);
      if (sources.size > 0) return;
    }
    this.groups.delete(group);
  }

  /** An IP option's value, or undefined for options that are not about IP. */
  get(level: number, name: number): KValue | undefined {
    if (level !== A.IPPROTO_IP && level !== A.IPPROTO_IPV6) return undefined;
    const set = this.values.get(level * 65536 + name);
    if (set !== undefined) return set;
    switch (level === A.IPPROTO_IP ? name : -name) {
      case A.IP_TTL:
      case -A.IPV6_UNICAST_HOPS:
        return 64;
      case A.IP_MULTICAST_TTL:
      case -A.IPV6_MULTICAST_HOPS:
      case A.IP_MULTICAST_LOOP:
      case -A.IPV6_MULTICAST_LOOP:
        return 1;
      case A.IP_MULTICAST_IF:
        return '0.0.0.0';
      case -A.IPV6_MULTICAST_IF:
      case -A.IPV6_RECVHOPLIMIT:
      case -A.IPV6_RECVTCLASS:
      case -A.IPV6_TCLASS:
        return 0;
      default:
        return undefined;
    }
  }

  /** Whether multicast this socket sends comes back to the box's sockets. */
  get loop(): boolean {
    return this.get(this.family === A.AF_INET6 ? A.IPPROTO_IPV6 : A.IPPROTO_IP, this.family === A.AF_INET6 ? A.IPV6_MULTICAST_LOOP : A.IP_MULTICAST_LOOP) !== 0;
  }

  get recvHopLimit(): boolean {
    return this.family === A.AF_INET6 && this.get(A.IPPROTO_IPV6, A.IPV6_RECVHOPLIMIT) !== 0;
  }

  get recvTclass(): boolean {
    return this.family === A.AF_INET6 && this.get(A.IPPROTO_IPV6, A.IPV6_RECVTCLASS) !== 0;
  }

  get unicastHops(): number {
    return this.get(A.IPPROTO_IPV6, A.IPV6_UNICAST_HOPS) as number;
  }

  get multicastHops(): number {
    return this.get(A.IPPROTO_IPV6, A.IPV6_MULTICAST_HOPS) as number;
  }

  get tclass(): number {
    return this.get(A.IPPROTO_IPV6, A.IPV6_TCLASS) as number;
  }

  /** The address multicast this socket sends comes from, when it is bound to any address. */
  get multicastSource(): string {
    const iface = this.values.get(A.IPPROTO_IP * 65536 + A.IP_MULTICAST_IF) as string | undefined;
    return iface && iface !== '0.0.0.0' ? iface : BOX_ADDRESS;
  }

  /** Whether a datagram to `group` from `from` is for this socket. */
  hears(group: string, from: string | undefined): boolean {
    const sources = this.groups.get(group);
    return sources === null || (sources !== undefined && sources.has(from ?? ''));
  }
}

/** Destinations refused by policy that one socket remembers. */
const REFUSED_MAX = 256;

/** The socket a UdpOutside serves (socket.ts). */
export interface UdpOwner {
  /** A datagram from `from`, an address as the box knows it. */
  deliverDatagram(data: Uint8Array, from: { family: number; addr: string; port: number }): void;
  /** Datagrams to `to` failed with `errno`, as an ICMP error would say. */
  datagramError(to: { family: number; addr: string; port: number }, errno: number): void;
}

/**
 * A UDP socket's datagrams to IPv4 hosts outside the box: they go through
 * the backend's endpoint for the socket, made by the first one. Stand-in
 * addresses go out as their names and 10.0.2.2 as the backend host's
 * loopback; what comes back is from the address the box sent to. Sending
 * never waits. Errors come later, as ICMP errors do (UdpOwner); a
 * destination refused by policy (EPERM) also refuses later datagrams at
 * once, as a local firewall would.
 */
export class UdpOutside implements DatagramSink {
  private readonly endpoint: DatagramEndpoint;
  private readonly names: NameTable | undefined;
  private readonly owner: UdpOwner;
  /** `port host` of destinations refused by policy, oldest first. */
  private readonly refused = new Set<string>();

  constructor(backend: Required<Pick<NetBackend, 'datagram'>>, names: NameTable | undefined, owner: UdpOwner) {
    this.names = names;
    this.owner = owner;
    this.endpoint = backend.datagram(this);
  }

  /** Sends a datagram to `addr` and `port` (outside the box); throws what fails at once. */
  send(addr: string, port: number, data: Uint8Array): void {
    // As Linux's udp_sendmsg.
    if (port === 0) throw new KError(E.INVAL);
    const host = backendHost(addr, this.names);
    if (this.refused.has(`${port} ${host}`)) throw new KError(E.PERM);
    // A datagram the backend has no room for is dropped, as Linux drops one that finds the
    // device's queue full (the sender hears of it only with IP_RECVERR).
    this.endpoint.send(host, port, data);
  }

  onDatagram(host: string, port: number, data: Uint8Array): void {
    this.owner.deliverDatagram(data, { family: A.AF_INET, addr: boxAddress(host, this.names), port });
  }

  onError(host: string, port: number, code: string): void {
    const errno = errnoOf(code, E.HOSTUNREACH);
    if (errno === E.PERM) {
      const key = `${port} ${host}`;
      this.refused.delete(key);
      this.refused.add(key);
      if (this.refused.size > REFUSED_MAX) this.refused.delete(this.refused.values().next().value as string);
    }
    this.owner.datagramError({ family: A.AF_INET, addr: boxAddress(host, this.names), port }, errno);
  }

  close(): void {
    this.endpoint.close();
  }
}
