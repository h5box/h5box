// /proc/net: the box's sockets in the formats netstat and friends parse.
// Interfaces come from shared/netif.ts (lo and eth0); no routes or ARP entries are populated.

import { AF_INET, AF_INET6, AF_UNIX, SOCK_DGRAM, SOCK_STREAM } from '../../shared/abi.ts';
import { NET_INTERFACES } from '../../shared/netif.ts';
import type { NetStack, SockAddr, Socket } from './socket.ts';

// TCP states as /proc/net/tcp numbers them.
const TCP_ESTABLISHED = 0x01;
const TCP_CLOSE = 0x07;
const TCP_LISTEN = 0x0a;
// struct socket states for /proc/net/unix.
const SS_UNCONNECTED = 1;
const SS_CONNECTED = 3;
/** __SO_ACCEPTCON: a listening UNIX-domain socket. */
const SO_ACCEPTCON = 1 << 16;

const hex = (v: number, width: number): string => v.toString(16).toUpperCase().padStart(width, '0');

/** An address as the kernel prints it: the bytes of each 32-bit word in host (little-endian) order. */
function addrHex(a: SockAddr | null, family: number): string {
  if (family === AF_INET6) {
    const groups = (a?.addr ?? '0:0:0:0:0:0:0:0').split(':').map((g) => parseInt(g, 16) || 0);
    let out = '';
    for (let w = 0; w < 4; w++) {
      const bytes = [groups[w * 2] >> 8, groups[w * 2] & 0xff, groups[w * 2 + 1] >> 8, groups[w * 2 + 1] & 0xff];
      out += bytes.reverse().map((b) => hex(b, 2)).join('');
    }
    return out;
  }
  const parts = (a?.addr ?? '0.0.0.0').split('.').map((p) => Number(p) & 0xff);
  return parts.reverse().map((b) => hex(b, 2)).join('');
}

function inetLines(net: NetStack, family: number, type: number): string {
  const tcp = type === SOCK_STREAM;
  let out = tcp
    ? '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
    : '   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n';
  if (family === AF_INET6) out = out.replace('local_address rem_address  ', 'local_address                         remote_address                       ');
  let sl = 0;
  for (const s of net.sockets) {
    if (s.domain !== family || s.type !== type || s.state === 'closed') continue;
    const st =
      s.state === 'listening' ? TCP_LISTEN : s.state === 'connected' || (!tcp && s.remote) ? TCP_ESTABLISHED : TCP_CLOSE;
    const local = s.local;
    const remote = s.state === 'connected' || !tcp ? s.remote : null;
    const ino = s.stat().ino;
    const where = `${addrHex(local, family)}:${hex(local?.port ?? 0, 4)} ${addrHex(remote, family)}:${hex(remote?.port ?? 0, 4)}`;
    const queues = `00000000:${hex(s.queuedBytes(), 8)} 00:00000000 00000000`;
    out += tcp
      ? `${String(sl).padStart(4)}: ${where} ${hex(st, 2)} ${queues}     0        0 ${ino} 1 0000000000000000 100 0 0 10 0\n`
      : `${String(sl).padStart(5)}: ${where} ${hex(st, 2)} ${queues}     0        0 ${ino} 2 0000000000000000 0\n`;
    sl++;
  }
  return out;
}

function unixLines(net: NetStack): string {
  let out = 'Num       RefCount Protocol Flags    Type St Inode Path\n';
  for (const s of net.sockets) {
    if (s.domain !== AF_UNIX || s.state === 'closed') continue;
    const flags = s.state === 'listening' ? SO_ACCEPTCON : 0;
    const st = s.state === 'connected' ? SS_CONNECTED : SS_UNCONNECTED;
    const name = s.unixPath ? ' ' + (s.unixPath.startsWith('\0') ? '@' + s.unixPath.slice(1) : s.unixPath) : '';
    out += `0000000000000000: 00000002 00000000 ${hex(flags, 8)} ${hex(s.type, 4)} ${hex(st, 2)} ${String(s.stat().ino).padStart(5)}${name}\n`;
  }
  return out;
}

/** The files of /proc/net, by name. */
export function procNetFiles(net: NetStack): Record<string, () => string> {
  return {
    tcp: () => inetLines(net, AF_INET, SOCK_STREAM),
    tcp6: () => inetLines(net, AF_INET6, SOCK_STREAM),
    udp: () => inetLines(net, AF_INET, SOCK_DGRAM),
    udp6: () => inetLines(net, AF_INET6, SOCK_DGRAM),
    unix: () => unixLines(net),
    dev: () =>
      'Inter-|   Receive                                                |  Transmit\n' +
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n' +
      NET_INTERFACES.map(
        (i) => `${i.name.padStart(6)}:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n`,
      ).join(''),
    route: () => 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n',
    arp: () => 'IP address       HW type     Flags       HW address            Mask     Device\n',
  };
}
