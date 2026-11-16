// Addresses on the box's virtual network (the layout of QEMU's user-mode
// network): the box is 10.0.2.15, the host running the network backend is
// 10.0.2.2, and the box's DNS server is 10.0.2.3. Loopback and the box's own
// address never leave the box.

import { AF_INET, AF_INET6 } from '../../shared/abi.ts';

export const BOX_ADDRESS = '10.0.2.15';
/** The backend's host: connections to it go to that machine's loopback (127.0.0.1). */
export const HOST_ADDRESS = '10.0.2.2';
export const HOST_LOOPBACK = '127.0.0.1';
export const DNS_ADDRESS = '10.0.2.3';
export const DNS_PORT = 53;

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
