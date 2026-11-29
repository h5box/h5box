// Single definition of the box's virtual network interfaces and addresses,
// shared by netlink (RTM_GETLINK / RTM_GETADDR), SIOCGIFINDEX / SIOCGIFNAME,
// IPv6 multicast interface validation, /proc/net/dev, and Node's os.networkInterfaces().

import { AF_INET, AF_INET6 } from './abi.ts';

export const BOX_ADDRESS = '10.0.2.15';

export interface NetInterfaceAddr {
  readonly family: number;
  readonly address: string;
  readonly netmask: string;
  readonly prefixlen: number;
  /** rtnetlink rt_scope_t: RT_SCOPE_UNIVERSE (0), RT_SCOPE_HOST (254). */
  readonly scope: number;
  readonly bytes: readonly number[];
}

export interface NetInterface {
  readonly index: number;
  readonly name: string;
  /** ARP hardware type (ARPHRD_LOOPBACK = 772, ARPHRD_ETHER = 1). */
  readonly type: number;
  /** Interface flags (IFF_UP, IFF_LOOPBACK, IFF_BROADCAST, IFF_RUNNING, IFF_MULTICAST). */
  readonly flags: number;
  readonly mtu: number;
  readonly txqlen: number;
  readonly mac: readonly [number, number, number, number, number, number];
  readonly internal: boolean;
  readonly addrs: readonly NetInterfaceAddr[];
}

export const NET_INTERFACES: readonly NetInterface[] = [
  {
    index: 1,
    name: 'lo',
    type: 772,
    flags: 0x0049,
    mtu: 65536,
    txqlen: 1000,
    mac: [0, 0, 0, 0, 0, 0],
    internal: true,
    addrs: [
      { family: AF_INET, address: '127.0.0.1', netmask: '255.0.0.0', prefixlen: 8, scope: 254, bytes: [127, 0, 0, 1] },
      {
        family: AF_INET6,
        address: '::1',
        netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
        prefixlen: 128,
        scope: 254,
        bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      },
    ],
  },
  {
    index: 2,
    name: 'eth0',
    type: 1,
    flags: 0x1043,
    mtu: 1500,
    txqlen: 1000,
    mac: [0x52, 0x54, 0x00, 0x12, 0x34, 0x56],
    internal: false,
    addrs: [{ family: AF_INET, address: BOX_ADDRESS, netmask: '255.255.255.0', prefixlen: 24, scope: 0, bytes: [10, 0, 2, 15] }],
  },
];

export function interfaceByIndex(index: number): NetInterface | undefined {
  return NET_INTERFACES.find((i) => i.index === index);
}

export function interfaceByName(name: string): NetInterface | undefined {
  return NET_INTERFACES.find((i) => i.name === name);
}

export function formatMac(mac: readonly number[]): string {
  return mac.map((b) => b.toString(16).padStart(2, '0')).join(':');
}
