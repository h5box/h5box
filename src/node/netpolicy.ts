// Which destinations a box may reach through the Node host's network (the
// direct backend, and the gateway built on it). By default only public
// unicast addresses: never this machine, its private networks, link-local
// addresses (cloud metadata services) or multicast. The check applies to
// the address actually connected to, after name resolution, so a public
// name that points at a private address is refused as well. IPv4-mapped
// IPv6 addresses (::ffff:a.b.c.d) are checked as the IPv4 address they
// carry (BlockList does that).

import { BlockList, isIP } from 'node:net';

function blockList(ranges: [string, number, 'ipv4' | 'ipv6'][]): BlockList {
  const list = new BlockList();
  for (const [net, prefix, type] of ranges) list.addSubnet(net, prefix, type);
  return list;
}

/**
 * Never reachable: "this network", multicast, reserved and broadcast addresses, IPv4-compatible
 * IPv6, the IPv6 tunnels to IPv4 addresses (6to4, Teredo), as the gateway's library refuses them, and
 * ranges that are deprecated or never routed (site-local, the 6to4 relay anycast, ORCHID).
 */
const NEVER = blockList([
  ['0.0.0.0', 8, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['192.88.99.0', 24, 'ipv4'], // 6to4 relay anycast, deprecated (RFC 7526)
  ['::', 96, 'ipv6'],
  ['2001::', 32, 'ipv6'],
  ['2001:10::', 28, 'ipv6'], // ORCHID (RFC 4843), ORCHIDv2 (RFC 7343): not routed
  ['2001:20::', 28, 'ipv6'],
  ['fec0::', 10, 'ipv6'], // site-local, deprecated (RFC 3879)
  ['2002::', 16, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
]);

/** Reachable only when private destinations are allowed: loopback, private, link-local and other non-public ranges. */
const PRIVATE = blockList([
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'], // carrier-grade NAT
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.0.2.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['198.51.100.0', 24, 'ipv4'],
  ['203.0.113.0', 24, 'ipv4'],
  ['::1', 128, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'], // NAT64: the IPv4 address inside may be private
  ['::ffff:0:0:0', 96, 'ipv6'], // IPv4-translated (SIIT, RFC 7915): as NAT64
  ['64:ff9b:1::', 48, 'ipv6'],
  ['100::', 64, 'ipv6'],
  ['2001:db8::', 32, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
]);

export type AddressClass = 'public' | 'private' | 'forbidden' | 'invalid';

/** Classifies an IP address literal. */
export function classifyAddress(addr: string): AddressClass {
  const family = isIP(addr);
  if (family === 0) return 'invalid';
  const type = family === 4 ? 'ipv4' : 'ipv6';
  // Private first: ::1 lies inside the forbidden ::/96.
  if (PRIVATE.check(addr, type)) return 'private';
  if (NEVER.check(addr, type)) return 'forbidden';
  return 'public';
}

export interface DestinationPolicy {
  /** Also reach loopback, private and link-local addresses (tests, a gateway inside a private network). */
  allowPrivate?: boolean;
  /**
   * Networks of the private class that may be reached although allowPrivate is off. For a host
   * whose resolver answers with stand-in addresses of a local proxy ("fake-IP" proxies use
   * 198.18.0.0/15): without them only directly resolved names are reachable there.
   */
  allowNets?: NetSet | null;
  /** Only these ports (default: any). */
  ports?: PortSet | null;
}

/** True if the policy lets a box reach `addr`. */
export function addressAllowed(addr: string, policy: DestinationPolicy): boolean {
  const c = classifyAddress(addr);
  return c === 'public' || (c === 'private' && (!!policy.allowPrivate || !!policy.allowNets?.has(addr)));
}

/** A set of networks, parsed from "198.18.0.0/15, fd12:3456::/32". */
export class NetSet {
  /** The networks as they were given. */
  readonly nets: string[];
  private readonly list = new BlockList();

  constructor(spec: string) {
    this.nets = spec
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (this.nets.length === 0) throw new Error('empty network list');
    for (const net of this.nets) {
      const [addr, bits, ...rest] = net.split('/');
      const family = isIP(addr);
      const prefix = /^\d+$/.test(bits ?? '') ? Number(bits) : NaN;
      if (family === 0 || rest.length > 0 || !(prefix <= (family === 4 ? 32 : 128))) throw new Error(`bad network "${net}"`);
      this.list.addSubnet(addr, prefix, family === 4 ? 'ipv4' : 'ipv6');
    }
  }

  has(addr: string): boolean {
    const family = isIP(addr);
    return family !== 0 && this.list.check(addr, family === 4 ? 'ipv4' : 'ipv6');
  }
}

/** A set of ports, parsed from "80,443,8000-8999". */
export class PortSet {
  readonly ranges: [number, number][];

  constructor(spec: string) {
    this.ranges = spec
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const m = /^(\d+)(?:-(\d+))?$/.exec(part);
        const lo = m ? Number(m[1]) : NaN;
        const hi = m?.[2] ? Number(m[2]) : lo;
        if (!(lo >= 1 && hi <= 65535 && lo <= hi)) throw new Error(`bad port range "${part}"`);
        return [lo, hi] as [number, number];
      });
    if (this.ranges.length === 0) throw new Error('empty port list');
  }

  has(port: number): boolean {
    return this.ranges.some(([lo, hi]) => port >= lo && port <= hi);
  }
}
