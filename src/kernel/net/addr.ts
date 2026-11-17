// Addresses on the box's virtual network (the layout of QEMU's user-mode
// network): the box is 10.0.2.15, the host running the network backend is
// 10.0.2.2, the box's DNS server is 10.0.2.3, and 10.0.2.4 is the fetch
// network's own (FETCH_ADDRESS). Loopback and the box's own address never
// leave the box.

import { AF_INET, AF_INET6 } from '../../shared/abi.ts';

export const BOX_ADDRESS = '10.0.2.15';
/** The backend's host: connections to it go to that machine's loopback (127.0.0.1). */
export const HOST_ADDRESS = '10.0.2.2';
export const HOST_LOOPBACK = '127.0.0.1';
export const DNS_ADDRESS = '10.0.2.3';
export const DNS_PORT = 53;
/** The fetch network's endpoints for HTTP that TLS was taken off (fetch.ts): never a host outside the box. */
export const FETCH_ADDRESS = '10.0.2.4';

/** True for addresses that name the box itself. */
export function isLocalAddress(a: { family: number; addr?: string }): boolean {
  if (a.family === AF_INET) {
    const addr = a.addr ?? '';
    return addr.startsWith('127.') || addr === '0.0.0.0' || addr === BOX_ADDRESS;
  }
  if (a.family === AF_INET6) {
    const addr = a.addr ?? '';
    return addr === '0:0:0:0:0:0:0:1' || addr === '0:0:0:0:0:0:0:0' || addr === '0:0:0:0:0:ffff:7f00:1';
  }
  return false;
}

/** "Any address" of either family, or none given. */
export function isAnyAddress(addr: string | undefined): boolean {
  return !addr || addr === '0.0.0.0' || addr === '0:0:0:0:0:0:0:0';
}

/** The address of the box that a connection to `dest` (isLocalAddress) arrives at: "any address" is the loopback. */
export function arrivalAddress(dest: { family: number; addr?: string }): string {
  if (!isAnyAddress(dest.addr)) return dest.addr as string;
  return dest.family === AF_INET6 ? '0:0:0:0:0:0:0:1' : '127.0.0.1';
}

/**
 * An address of the box as a socket of `family` names it. IPv4 on an IPv6 socket is IPv4-mapped;
 * IPv6 on an IPv4 socket (listeners are found by port alone) is the address it maps, else the loopback.
 */
export function addressIn(family: number, addr: string): string {
  const v4 = addr.includes('.');
  if (family === AF_INET6) {
    if (!v4) return addr;
    const b = addr.split('.').map(Number);
    return `0:0:0:0:0:ffff:${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  if (v4) return addr;
  const m = /^0:0:0:0:0:ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(addr);
  if (!m) return '127.0.0.1';
  const hi = parseInt(m[1], 16);
  const lo = parseInt(m[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}
