// The ports of the box's TCP or UDP sockets, with Linux's rules for sharing
// one (inet_csk_bind_conflict, udp_lib_lport_inuse): sockets that all set
// SO_REUSEADDR share a port unless one of them listens (TCP; any UDP
// sockets), sockets of one user that all set SO_REUSEPORT share it even
// while listening, and connections or datagrams are spread over such a
// group by the sender's port, as Linux spreads them by a hash of the
// addresses. Ports are not told apart by address: the box has one host.

import { E, KError } from '../../shared/errno.ts';

/** What the table needs to know about a socket. */
export interface PortUser {
  readonly state: string;
  readonly reuseAddr: boolean;
  readonly reusePort: boolean;
  /** The user that created it (a SO_REUSEPORT group belongs to one user). */
  readonly uid: number;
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

  /** listen(): another listener on the port must be in a SO_REUSEPORT group with `s`. */
  checkListen(port: number, s: S): void {
    for (const o of this.ports.get(port) ?? []) {
      if (o !== s && o.state === 'listening' && !this.sameGroup(o, s)) throw new KError(E.ADDRINUSE);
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
   * `fromPort` goes to: one of a SO_REUSEPORT group chosen by that port,
   * else the socket bound last, as Linux finds it first.
   */
  receiver(port: number, fromPort: number): S | undefined {
    let list = this.ports.get(port);
    if (!list) return undefined;
    if (this.stream) list = list.filter((o) => o.state === 'listening');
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
    if (this.sameGroup(o, s)) return true;
    return o.reuseAddr && s.reuseAddr && !(this.stream && o.state === 'listening');
  }
}
