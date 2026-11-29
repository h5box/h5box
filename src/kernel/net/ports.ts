// The ports of the box's TCP or UDP sockets, with Linux's rules for sharing
// one (inet_csk_bind_conflict, udp_lib_lport_inuse): non-overlapping addresses
// (such as 127.0.0.1 and ::1, or 0.0.0.0 and :: with IPV6_V6ONLY) never
// conflict; overlapping sockets that all set SO_REUSEADDR share a port unless
// one of them listens (TCP; any UDP sockets); sockets of one user that all set
// SO_REUSEPORT share it even while listening, and connections or datagrams are
// spread over such a group by the sender's port, as Linux spreads them by a
// hash of the addresses.

import { E, KError } from '../../shared/errno.ts';
import { scopeMatchScore, scopesOverlap, type BindScope, type DestKey } from './addr.ts';

/** What the table needs to know about a socket. */
export interface PortUser {
  readonly state: string;
  readonly reuseAddr: boolean;
  readonly reusePort: boolean;
  /** The user that created it (a SO_REUSEPORT group belongs to one user). */
  readonly uid: number;
  /** The IPv4 and/or IPv6 address(es) this socket claims on its port. */
  readonly bindScope: BindScope;
}

export class PortTable<S extends PortUser> {
  private readonly ports = new Map<number, S[]>();
  private readonly stream: boolean;

  constructor(stream: boolean) {
    this.stream = stream;
  }

  has(port: number): boolean {
    return this.ports.has(port);
  }

  holds(port: number, s: S): boolean {
    return this.ports.get(port)?.includes(s) ?? false;
  }

  /** Binds `s` to `port`: EADDRINUSE unless every socket there lets it share the port. */
  add(port: number, s: S): void {
    const list = this.ports.get(port);
    if (!list) {
      this.ports.set(port, [s]);
      return;
    }
    for (const o of list) if (!this.canShare(o, s)) throw new KError(E.ADDRINUSE);
    list.push(s);
  }

  /** Unbinds `s`; false if it did not hold the port. */
  remove(port: number, s: S): boolean {
    const list = this.ports.get(port);
    const i = list ? list.indexOf(s) : -1;
    if (!list || i < 0) return false;
    list.splice(i, 1);
    if (list.length === 0) this.ports.delete(port);
    return true;
  }

  /** listen(): another overlapping listener on the port must be in a SO_REUSEPORT group with `s`. */
  checkListen(port: number, s: S): void {
    for (const o of this.ports.get(port) ?? []) {
      if (o !== s && o.state === 'listening' && scopesOverlap(o.bindScope, s.bindScope) && !this.sameGroup(o, s)) {
        throw new KError(E.ADDRINUSE);
      }
    }
  }

  /** Every socket bound to `port` (multicast and broadcast reach them all). */
  all(port: number): readonly S[] {
    return this.ports.get(port) ?? [];
  }

  hasListener(port: number): boolean {
    return this.ports.get(port)?.some((o) => o.state === 'listening') ?? false;
  }

  /**
   * The socket a connection (TCP: listeners only) or a datagram from
   * `fromPort` goes to: filtered by `dest` when given (exact address beats
   * wildcard), then one of a SO_REUSEPORT group chosen by that port, else the
   * socket bound last, as Linux finds it first.
   */
  receiver(port: number, fromPort: number, dest?: DestKey): S | undefined {
    let list = this.ports.get(port);
    if (!list) return undefined;
    if (this.stream) list = list.filter((o) => o.state === 'listening');
    if (dest) {
      let best = 0;
      const matched: S[] = [];
      for (const o of list) {
        const score = scopeMatchScore(o.bindScope, dest);
        if (score > best) {
          best = score;
          matched.length = 0;
          matched.push(o);
        } else if (score > 0 && score === best) {
          matched.push(o);
        }
      }
      list = matched;
    }
    if (list.length === 0) return undefined;
    if (list.length > 1 && list.every((o) => this.sameGroup(o, list[0]))) return list[fromPort % list.length];
    return list[list.length - 1];
  }

  /** Each port once, with its listener if it has one (the embedder's list of open ports). */
  *[Symbol.iterator](): IterableIterator<[number, S]> {
    for (const [port, list] of this.ports) yield [port, list.find((o) => o.state === 'listening') ?? list[0]];
  }

  private sameGroup(a: S, b: S): boolean {
    return a.reusePort && b.reusePort && a.uid === b.uid;
  }

  private canShare(o: S, s: S): boolean {
    if (!scopesOverlap(o.bindScope, s.bindScope)) return true;
    if (this.sameGroup(o, s)) return true;
    return o.reuseAddr && s.reuseAddr && !(this.stream && o.state === 'listening');
  }
}
