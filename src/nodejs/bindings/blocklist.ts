// The block_list binding (node_sockaddr.cc): SocketAddress and BlockList
// handles backing net.SocketAddress and net.BlockList (IPv4/IPv6 parsing,
// canonical RFC 5952 formatting, cross-family IPv4-mapped IPv6 matching,
// deduplicated rule storage, and structured-clone handle sharing).

import * as A from '../../shared/abi.ts';
import type { AnyObject, Binding } from '../runtime.ts';
import { NATIVE_CLONE, type NativeTransfer } from './messaging.ts';

const MASK32 = 0xffffffffn;
const MASK128 = (1n << 128n) - 1n;
const V4_MAPPED_PREFIX = 0xffff_0000_0000n;

function invalidAddressError(): Error {
  const err = new Error('Invalid IP address') as Error & { code: string };
  err.code = 'ERR_INVALID_ADDRESS';
  return err;
}

/** Strict dotted-quad IPv4 parser matching inet_pton(AF_INET) / uv_ip4_addr(). */
function parseIPv4(str: string): number | null {
  const parts = str.split('.');
  if (parts.length !== 4) return null;
  let v = 0;
  for (let i = 0; i < 4; i++) {
    const p = parts[i];
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    v = (v << 8) | n;
  }
  return v >>> 0;
}

function formatIPv4(v4: number): string {
  return `${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}`;
}

/** Parses one half of an IPv6 address (before or after '::') into 16-bit groups. */
function parseIPv6Half(half: string, allowIPv4Tail: boolean): number[] | null {
  if (half === '') return [];
  const tokens = half.split(':');
  const groups: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '') return null;
    if (tok.includes('.')) {
      if (!allowIPv4Tail || i !== tokens.length - 1) return null;
      const v4 = parseIPv4(tok);
      if (v4 === null) return null;
      groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
      groups.push(parseInt(tok, 16));
    }
  }
  return groups;
}

/** IPv6 parser matching uv_ip6_addr() (including zone truncation at 39 bytes and mixed IPv4 tail). */
function parseIPv6(str: string): bigint | null {
  const pct = str.indexOf('%');
  if (pct >= 0) {
    // uv_ip6_addr copies the address part before '%' into a 40-byte stack buffer (max 39 chars).
    if (pct > 39) return null;
    str = str.slice(0, pct);
  }
  if (str.length === 0) return null;
  const dbl = str.indexOf('::');
  let groups: number[];
  if (dbl >= 0) {
    if (str.indexOf('::', dbl + 2) >= 0) return null;
    const leftStr = str.slice(0, dbl);
    const rightStr = str.slice(dbl + 2);
    const left = parseIPv6Half(leftStr, false);
    const right = parseIPv6Half(rightStr, true);
    if (!left || !right) return null;
    const zeros = 8 - (left.length + right.length);
    if (zeros < 1) return null;
    groups = [...left, ...new Array<number>(zeros).fill(0), ...right];
  } else {
    const parsed = parseIPv6Half(str, true);
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  }
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 16n) | BigInt(groups[i]);
  return v;
}

/** RFC 5952 canonical IPv6 string (with mixed dotted-quad form for ::ffff:0:0/96, matching inet_ntop). */
function formatIPv6(v6: bigint): string {
  if ((v6 >> 32n) === 0xffffn) {
    return `::ffff:${formatIPv4(Number(v6 & MASK32))}`;
  }
  const g: number[] = new Array(8);
  for (let i = 7; i >= 0; i--) {
    g[i] = Number((v6 >> BigInt((7 - i) * 16)) & 0xffffn);
  }
  let bestStart = -1;
  let bestLen = 1;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (g[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestStart === -1) {
    return g.map((x) => x.toString(16)).join(':');
  }
  const left = g.slice(0, bestStart).map((x) => x.toString(16)).join(':');
  const right = g.slice(bestStart + bestLen).map((x) => x.toString(16)).join(':');
  return `${left}::${right}`;
}

function subnetMask(family: number, prefix: number): bigint {
  if (family === A.AF_INET) {
    return prefix === 0 ? 0n : (((1n << BigInt(prefix)) - 1n) << BigInt(32 - prefix)) & MASK32;
  }
  return prefix === 0 ? 0n : (((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix)) & MASK128;
}

function formatAddr(family: number, val: bigint): string {
  return family === A.AF_INET ? formatIPv4(Number(val)) : formatIPv6(val);
}

interface BlockRule {
  kind: 'address' | 'range' | 'subnet';
  family: number;
  /** Address, range start, or masked subnet network. */
  a: bigint;
  /** Range end or subnet bitmask (0n for single address). */
  b: bigint;
  /** Human-readable rule string returned by BlockList.prototype.rules / toJSON(). */
  str: string;
}

interface BlockListState {
  rules: Map<string, BlockRule>;
}

export function createBlockListBinding(): Binding {
  class SocketAddressHandle {
    readonly family: number;
    readonly port: number;
    readonly _flowlabel: number;
    readonly value: bigint;
    readonly address: string;

    constructor(address: string, port: number, family: number, flowlabel: number) {
      this.family = family;
      this.port = port | 0;
      this._flowlabel = flowlabel >>> 0;
      if (family === A.AF_INET) {
        const v4 = parseIPv4(address);
        if (v4 === null) throw invalidAddressError();
        this.value = BigInt(v4);
        this.address = formatIPv4(v4);
      } else if (family === A.AF_INET6) {
        const v6 = parseIPv6(address);
        if (v6 === null) throw invalidAddressError();
        this.value = v6;
        this.address = formatIPv6(v6);
      } else {
        throw invalidAddressError();
      }
    }

    detail(obj: AnyObject): AnyObject {
      obj.address = this.address;
      obj.port = this.port;
      obj.family = this.family;
      obj.flowlabel = this._flowlabel;
      return obj;
    }

    flowlabel(): number {
      return this._flowlabel;
    }

    [NATIVE_CLONE](): NativeTransfer {
      return { binding: 'block_list', ctor: 'SocketAddress', args: [this.address, this.port, this.family, this._flowlabel] };
    }
  }
  Object.defineProperty(SocketAddressHandle, 'name', { value: 'SocketAddress', configurable: true });

  const familyTag = (family: number): string => (family === A.AF_INET ? 'IPv4' : 'IPv6');

  const addressKey = (family: number, val: bigint): string => `A:${family}:${val}`;
  const rangeKey = (family: number, start: bigint, end: bigint): string => `R:${family}:${start}:${end}`;
  const subnetKey = (family: number, net: bigint, prefix: number): string => `S:${family}:${net}/${prefix}`;

  let nextStateId = 1;
  const sharedStates = new Map<number, WeakRef<BlockListState>>();
  const stateCleanup = new FinalizationRegistry<number>((id) => {
    const ref = sharedStates.get(id);
    if (ref && ref.deref() === undefined) sharedStates.delete(id);
  });

  class BlockListHandle {
    private readonly id: number;
    private readonly state: BlockListState;

    constructor(sharedId?: number, snapshot?: [string, BlockRule][]) {
      const existing = typeof sharedId === 'number' ? sharedStates.get(sharedId)?.deref() : undefined;
      if (existing) {
        this.id = sharedId!;
        this.state = existing;
      } else {
        this.id = nextStateId++;
        this.state = { rules: new Map(snapshot) };
        sharedStates.set(this.id, new WeakRef(this.state));
        stateCleanup.register(this.state, this.id);
      }
    }

    addAddress(addr: SocketAddressHandle): void {
      const key = addressKey(addr.family, addr.value);
      if (this.state.rules.has(key)) return;
      this.state.rules.set(key, {
        kind: 'address',
        family: addr.family,
        a: addr.value,
        b: 0n,
        str: `Address: ${familyTag(addr.family)} ${addr.address}`,
      });
    }

    addAddresses(addrs: SocketAddressHandle[]): void {
      for (let i = 0; i < addrs.length; i++) this.addAddress(addrs[i]);
    }

    addRange(start: SocketAddressHandle, end: SocketAddressHandle): boolean {
      if (start.family !== end.family || start.value > end.value) return false;
      const key = rangeKey(start.family, start.value, end.value);
      if (!this.state.rules.has(key)) {
        this.state.rules.set(key, {
          kind: 'range',
          family: start.family,
          a: start.value,
          b: end.value,
          str: `Range: ${familyTag(start.family)} ${start.address}-${end.address}`,
        });
      }
      return true;
    }

    addSubnet(net: SocketAddressHandle, prefix: number): void {
      const mask = subnetMask(net.family, prefix);
      const masked = net.value & mask;
      const key = subnetKey(net.family, masked, prefix);
      if (this.state.rules.has(key)) return;
      this.state.rules.set(key, {
        kind: 'subnet',
        family: net.family,
        a: masked,
        b: mask,
        str: `Subnet: ${familyTag(net.family)} ${formatAddr(net.family, masked)}/${prefix}`,
      });
    }

    removeAddress(addr: SocketAddressHandle): void {
      this.state.rules.delete(addressKey(addr.family, addr.value));
    }

    removeRange(start: SocketAddressHandle, end: SocketAddressHandle): void {
      if (start.family !== end.family) return;
      this.state.rules.delete(rangeKey(start.family, start.value, end.value));
    }

    removeSubnet(net: SocketAddressHandle, prefix: number): void {
      const mask = subnetMask(net.family, prefix);
      const masked = net.value & mask;
      this.state.rules.delete(subnetKey(net.family, masked, prefix));
    }

    private match(family: number, val: bigint): boolean {
      const v4Val = family === A.AF_INET ? val : (val >> 32n) === 0xffffn ? (val & MASK32) : null;
      const v6Val = family === A.AF_INET6 ? val : (V4_MAPPED_PREFIX | val);
      for (const r of this.state.rules.values()) {
        if (r.family === A.AF_INET) {
          if (v4Val === null) continue;
          if (r.kind === 'address') {
            if (v4Val === r.a) return true;
          } else if (r.kind === 'range') {
            if (v4Val >= r.a && v4Val <= r.b) return true;
          } else if ((v4Val & r.b) === r.a) {
            return true;
          }
        } else {
          if (r.kind === 'address') {
            if (v6Val === r.a) return true;
          } else if (r.kind === 'range') {
            if (v6Val >= r.a && v6Val <= r.b) return true;
          } else if ((v6Val & r.b) === r.a) {
            return true;
          }
        }
      }
      return false;
    }

    check(addr: SocketAddressHandle): boolean {
      return this.match(addr.family, addr.value);
    }

    checkString(address: string, af: number): boolean {
      if (af === A.AF_INET) {
        const v4 = parseIPv4(address);
        if (v4 === null) return false;
        return this.match(A.AF_INET, BigInt(v4));
      }
      if (af === A.AF_INET6) {
        const v6 = parseIPv6(address);
        if (v6 === null) return false;
        return this.match(A.AF_INET6, v6);
      }
      return false;
    }

    clear(): void {
      this.state.rules.clear();
    }

    getRules(): string[] {
      const out: string[] = [];
      for (const r of this.state.rules.values()) out.push(r.str);
      return out;
    }

    getSize(): number {
      return this.state.rules.size;
    }

    [NATIVE_CLONE](): NativeTransfer {
      return { binding: 'block_list', ctor: 'BlockList', args: [this.id, [...this.state.rules.entries()]] };
    }
  }
  Object.defineProperty(BlockListHandle, 'name', { value: 'BlockList', configurable: true });

  return {
    AF_INET: A.AF_INET,
    AF_INET6: A.AF_INET6,
    SocketAddress: SocketAddressHandle,
    BlockList: BlockListHandle,
  };
}
