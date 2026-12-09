// Addresses on the box's virtual network (the layout of QEMU's user-mode
// network): the box is 10.0.2.15, the host running the network backend is
// 10.0.2.2, the box's DNS server is 10.0.2.3, and 10.0.2.4 is the fetch
// network's own (FETCH_ADDRESS). Loopback and the box's own address never
// leave the box.

import { AF_INET, AF_INET6 } from '../../shared/abi.ts';
import { BOX_ADDRESS } from '../../shared/netif.ts';

export { BOX_ADDRESS };
/** The backend's host: connections to it go to that machine's loopback (127.0.0.1). */
export const HOST_ADDRESS = '10.0.2.2';
export const HOST_LOOPBACK = '127.0.0.1';
export const DNS_ADDRESS = '10.0.2.3';
export const DNS_PORT = 53;
/** The fetch network's endpoints for HTTP that TLS was taken off (fetch.ts): never a host outside the box. */
export const FETCH_ADDRESS = '10.0.2.4';

/** Extracts the dotted IPv4 string from an IPv4-mapped IPv6 address (::ffff:a.b.c.d), or null. */
export function mappedIpv4(addr: string | undefined): string | null {
  if (!addr) return null;
  const m = /^(?:(?:0+:){5}|::)ffff:(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i.exec(addr);
  if (!m) return null;
  if (m[3]) return m[3];
  const hi = parseInt(m[1], 16);
  const lo = parseInt(m[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** True for addresses that name the box itself. */
export function isLocalAddress(a: { family: number; addr?: string }): boolean {
  if (a.family === AF_INET) {
    const addr = a.addr ?? '';
    return addr.startsWith('127.') || addr === '0.0.0.0' || addr === BOX_ADDRESS;
  }
  if (a.family === AF_INET6) {
    const addr = a.addr ?? '';
    if (addr === '0:0:0:0:0:0:0:1' || addr === '0:0:0:0:0:0:0:0' || addr === '::1' || addr === '::') return true;
    const v4 = mappedIpv4(addr);
    return v4 !== null && isLocalAddress({ family: AF_INET, addr: v4 });
  }
  return false;
}

/** "Any address" of either family, or none given. */
export function isAnyAddress(addr: string | undefined): boolean {
  return !addr || addr === '0.0.0.0' || addr === '0:0:0:0:0:0:0:0' || addr === '::';
}

/** The address of the box that a connection to `dest` (isLocalAddress) arrives at: "any address" is the loopback. */
export function arrivalAddress(dest: { family: number; addr?: string }): string {
  if (!isAnyAddress(dest.addr)) return dest.addr as string;
  return dest.family === AF_INET6 ? '0:0:0:0:0:0:0:1' : '127.0.0.1';
}

/**
 * An address of the box as a socket of `family` names it. IPv4 on an IPv6 socket is IPv4-mapped;
 * IPv6 on an IPv4 socket is the address it maps, else the loopback.
 */
export function addressIn(family: number, addr: string): string {
  const v4 = addr.includes('.');
  if (family === AF_INET6) {
    if (!v4) return addr;
    const b = addr.split('.').map(Number);
    return `0:0:0:0:0:ffff:${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  if (v4) return addr;
  return mappedIpv4(addr) ?? '127.0.0.1';
}

/** The IPv4 and/or IPv6 addresses a bound socket claims ('*' for wildcard, null for none). */
export interface BindScope {
  readonly v4: string | null;
  readonly v6: string | null;
}

/** A concrete arrival address (either IPv4 or IPv6) for matching bound sockets. */
export interface DestKey {
  readonly v4: string | null;
  readonly v6: string | null;
}

/** Computes what address space a socket claims on its port (dual-stack :: claims both unless v6only). */
export function bindScope(family: number, addr: string | undefined, v6only: boolean): BindScope {
  if (family === AF_INET) return { v4: isAnyAddress(addr) ? '*' : (addr as string), v6: null };
  if (isAnyAddress(addr)) return { v4: v6only ? null : '*', v6: '*' };
  const v4 = mappedIpv4(addr);
  if (v4) return { v4: v4 === '0.0.0.0' ? '*' : v4, v6: null };
  return { v4: null, v6: addr as string };
}

/** Canonical arrival address key for looking up a listening TCP or bound UDP socket. */
export function destKey(dest: { family: number; addr?: string }): DestKey {
  const at = arrivalAddress(dest);
  if (dest.family === AF_INET) return { v4: at, v6: null };
  const v4 = mappedIpv4(at);
  return v4 ? { v4, v6: null } : { v4: null, v6: at };
}

/** True if two sockets on the same port overlap in claimed IPv4 or IPv6 addresses. */
export function scopesOverlap(a: BindScope, b: BindScope): boolean {
  const v4 = a.v4 !== null && b.v4 !== null && (a.v4 === '*' || b.v4 === '*' || a.v4 === b.v4);
  const v6 = a.v6 !== null && b.v6 !== null && (a.v6 === '*' || b.v6 === '*' || a.v6 === b.v6);
  return v4 || v6;
}

/** Match specificity of a bound socket for a concrete destination: 2 exact, 1 wildcard, 0 no match. */
export function scopeMatchScore(scope: BindScope, dest: DestKey): number {
  if (dest.v4 !== null) return scope.v4 === dest.v4 ? 2 : scope.v4 === '*' ? 1 : 0;
  if (dest.v6 !== null) return scope.v6 === dest.v6 ? 2 : scope.v6 === '*' ? 1 : 0;
  return 0;
}
