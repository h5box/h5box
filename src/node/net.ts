// Network backends for the Node host: the direct backend, which opens TCP
// connections and sends UDP datagrams with this machine's own network
// (node:net and node:dgram, names resolved with node:dns), and the choice of
// backend from the options of createKernel().

import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { lookup as dnsLookup } from 'node:dns/promises';
import { connect as tcpConnect, isIP, type Socket as TcpSocket } from 'node:net';
import {
  NET_WINDOW,
  NetError,
  netErrorCode,
  type DatagramEndpoint,
  type DatagramSink,
  type NetBackend,
  type NetConnection,
  type NetSink,
} from '../kernel/net/backend.ts';
import { WispBackend } from '../kernel/net/wisp.ts';
import { withHandlers, withInjection, type FetchHandlers, type InjectRules } from '../kernel/net/fetch-rules.ts';
import type { NetRecord } from '../kernel/net/backend.ts';
import { outboundBackend, type FetchConfig } from '../kernel/net/route.ts';
import { addressAllowed, type DestinationPolicy } from './netpolicy.ts';

export { NetSet, PortSet } from './netpolicy.ts';

/** Looks up a name: every address, in the order to try them. */
export type LookupFn = (name: string) => Promise<{ address: string; family: number }[]>;

export interface DirectOptions extends DestinationPolicy {
  /** Gives up on a connection attempt after this long (ETIMEDOUT). Default 30 s. */
  connectTimeoutMs?: number;
  /** How names are looked up (default: the system resolver, as other programs on this machine see it). */
  lookup?: LookupFn;
}

const systemLookup: LookupFn = (name) => dnsLookup(name, { all: true, order: 'ipv4first' });

/** How long a closed connection may take to send what it still holds. */
const LINGER_MS = 60000;

/** Connections through this machine's network, limited by a destination policy (netpolicy.ts). */
export class DirectBackend implements NetBackend {
  private readonly policy: DestinationPolicy;
  private readonly connectTimeoutMs: number;
  private readonly lookupFn: LookupFn;
  private nextAddress = 0;

  constructor(opts: DirectOptions = {}) {
    this.policy = { allowPrivate: !!opts.allowPrivate, allowNets: opts.allowNets ?? null, ports: opts.ports ?? null };
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 30000;
    this.lookupFn = opts.lookup ?? systemLookup;
  }

  /** The addresses of a name (or the address itself), those the policy refuses left out. */
  private async addresses(host: string): Promise<{ allowed: string[]; refused: number }> {
    let all: string[];
    if (isIP(host)) {
      all = [host];
    } else {
      // A name that cannot be resolved is a host that cannot be reached.
      if (host.length > 253 || !/^[a-z0-9_.-]+$/i.test(host)) throw new NetError('EHOSTUNREACH', 'not a host name');
      try {
        all = (await this.lookupFn(host)).map((a) => a.address);
      } catch (err) {
        throw new NetError('EHOSTUNREACH', (err as Error).message);
      }
    }
    const allowed = all.filter((a) => addressAllowed(a, this.policy));
    return { allowed, refused: all.length - allowed.length };
  }

  /** The address to reach `host` at on `port`: rotating across allowed addresses of the preferred family. Rejects with a NetError. */
  async destination(host: string, port: number): Promise<string> {
    if (!(port >= 1 && port <= 65535) || (this.policy.ports && !this.policy.ports.has(port))) {
      throw new NetError('EPERM', `port ${port} is not allowed`);
    }
    const { allowed, refused } = await this.addresses(host);
    if (!allowed[0]) throw refused ? new NetError('EPERM', `${host} is not an allowed destination`) : new NetError('EHOSTUNREACH', host);
    // Spread bursts across a multi-homed host's same-family records (e.g. CDN edges) without mixing IPv6 into IPv4-first.
    const family = isIP(allowed[0]);
    const sameFamily = allowed.filter((a) => isIP(a) === family);
    return sameFamily[this.nextAddress++ % sameFamily.length];
  }

  async connect(host: string, port: number, sink: NetSink, window: number): Promise<NetConnection> {
    // Connect to the address that was checked, so that a second lookup cannot change it.
    const address = await this.destination(host, port);
    return new Promise<NetConnection>((resolve, reject) => {
      const s = tcpConnect({ host: address, port, allowHalfOpen: true, noDelay: true });
      const timer = setTimeout(() => {
        s.destroy();
        reject(new NetError('ETIMEDOUT', `${address} port ${port}`));
      }, this.connectTimeoutMs);
      s.once('connect', () => {
        clearTimeout(timer);
        s.removeAllListeners('error');
        resolve(new TcpConnection(s, sink, window, address, port));
      });
      s.once('error', (err) => {
        clearTimeout(timer);
        reject(new NetError(netErrorCode(err, 'ECONNREFUSED'), err.message));
      });
    });
  }

  datagram(sink: DatagramSink): DatagramEndpoint {
    return new DirectDatagrams(this, sink);
  }
}

/** Datagrams a destination holds while its name is looked up. */
const UDP_WAITING = 32;
/** Bytes a host socket may hold unsent before datagrams are dropped. */
const UDP_BACKLOG = 256 * 1024;
/** Destinations one endpoint remembers (it hears from these only). */
const UDP_DESTINATIONS = 4096;
/** How long a closed endpoint waits for lookups still running before its datagrams are given up. */
const UDP_CLOSE_WAIT_MS = 5000;

interface Destination {
  host: string;
  port: number;
  /** The address checked against the policy; null while it is looked up. */
  address: string | null;
  waiting: Uint8Array[];
}

/**
 * The direct backend's side of one box UDP socket: one unconnected host
 * socket (per address family) sends to every destination, so they all see
 * the same source port, and only datagrams from addresses and ports it sent
 * to are heard (a NAT's address- and port-dependent filtering; where two
 * names lead to one address and port, the name sent to last). Names are
 * looked up once per destination; the policy is that of TCP. The host
 * socket is not connected, so ICMP errors (a closed port) are not reported:
 * Linux tells only connected sockets.
 */
class DirectDatagrams implements DatagramEndpoint {
  private readonly backend: DirectBackend;
  private readonly sink: DatagramSink;
  private readonly sockets = new Map<number, UdpSocket>();
  /** By `port host`, least recently used first. */
  private readonly destinations = new Map<string, Destination>();
  /** By `address port`: the destinations heard from. */
  private readonly sources = new Map<string, Destination>();
  private lookups = 0;
  private closed = false;

  constructor(backend: DirectBackend, sink: DatagramSink) {
    this.backend = backend;
    this.sink = sink;
  }

  send(host: string, port: number, data: Uint8Array): boolean {
    if (this.closed) return false;
    const key = `${port} ${host}`;
    let d = this.destinations.get(key);
    if (d) {
      this.destinations.delete(key);
    } else {
      d = { host, port, address: null, waiting: [] };
      this.lookup(d);
    }
    this.destinations.set(key, d);
    if (this.destinations.size > UDP_DESTINATIONS) this.forget(this.destinations.values().next().value as Destination);
    if (d.address === null) {
      if (d.waiting.length >= UDP_WAITING) return false;
      d.waiting.push(data.slice());
      return true;
    }
    return this.transmit(d, data);
  }

  private lookup(d: Destination): void {
    this.lookups++;
    this.backend
      .destination(d.host, d.port)
      .then(
        (address) => {
          if (this.destinations.get(`${d.port} ${d.host}`) !== d) return; // forgotten meanwhile
          d.address = address;
          for (const data of d.waiting.splice(0)) this.transmit(d, data);
        },
        (err) => {
          // Refused or unreachable: forgotten, so that a later datagram asks again.
          this.forget(d);
          if (!this.closed) this.sink.onError(d.host, d.port, netErrorCode(err, 'EHOSTUNREACH'));
        },
      )
      .finally(() => {
        this.lookups--;
        if (this.closed && this.lookups === 0) this.closeSockets();
      });
  }

  private forget(d: Destination): void {
    const key = `${d.port} ${d.host}`;
    if (this.destinations.get(key) === d) this.destinations.delete(key);
    d.waiting = [];
    if (d.address !== null && this.sources.get(`${d.address} ${d.port}`) === d) this.sources.delete(`${d.address} ${d.port}`);
  }

  private socket(family: number): UdpSocket {
    let s = this.sockets.get(family);
    if (!s) {
      s = createSocket(family === 6 ? 'udp6' : 'udp4');
      s.on('message', (msg, rinfo) => {
        const d = this.sources.get(`${rinfo.address} ${rinfo.port}`);
        // A copy: the kernel keeps it.
        if (d && !this.closed) this.sink.onDatagram(d.host, d.port, new Uint8Array(msg));
      });
      // Errors of single datagrams also reach the send callbacks.
      s.on('error', () => {});
      this.sockets.set(family, s);
    }
    return s;
  }

  private transmit(d: Destination, data: Uint8Array): boolean {
    const s = this.socket(isIP(d.address!));
    if (s.getSendQueueSize() > UDP_BACKLOG) return false;
    // Two names of one address and port: what comes from there is from the one sent to last.
    this.sources.set(`${d.address} ${d.port}`, d);
    // Buffer.from copies: the caller's bytes may be reused once this returns.
    s.send(Buffer.from(data), d.port, d.address!, (err) => {
      if (err && !this.closed) this.sink.onError(d.host, d.port, netErrorCode(err, 'EHOSTUNREACH'));
    });
    return true;
  }

  close(): void {
    this.closed = true;
    // Datagrams waiting for a lookup still go out (bounded by a timer); what was sent is sent.
    if (this.lookups === 0) return this.closeSockets();
    setTimeout(() => this.closeSockets(), UDP_CLOSE_WAIT_MS).unref();
  }

  private closeSockets(): void {
    for (const s of this.sockets.values()) s.close();
    this.sockets.clear();
    this.destinations.clear();
    this.sources.clear();
  }
}

/** A TCP connection with the flow control of backend.ts on top of a node:net socket. */
class TcpConnection implements NetConnection {
  readonly remoteAddress: string;
  readonly remotePort: number;
  private readonly socket: TcpSocket;
  private sink: NetSink | null;
  private readonly window: number;
  /** Bytes delivered and not yet consumed. */
  private inFlight = 0;
  /** Bytes received beyond the window, delivered as it opens. */
  private held: Uint8Array[] = [];
  private paused = false;
  private wantWritable = false;
  private eof = false;
  private eofDelivered = false;
  private closed = false;
  private error: string | null = null;

  constructor(socket: TcpSocket, sink: NetSink, window: number, address: string, port: number) {
    this.socket = socket;
    this.sink = sink;
    this.window = window;
    this.remoteAddress = address;
    this.remotePort = port;
    socket.on('data', (chunk: Buffer) => {
      if (!this.sink) return;
      this.held.push(chunk);
      this.pump();
    });
    socket.on('end', () => {
      this.eof = true;
      this.pump();
    });
    socket.on('drain', () => {
      if (!this.wantWritable) return;
      this.wantWritable = false;
      this.sink?.onWritable();
    });
    socket.on('error', (err) => {
      this.error = netErrorCode(err, 'ECONNRESET');
    });
    socket.on('close', () => {
      this.closed = true;
      // An error ends the stream: what is still held is dropped, as a reset does.
      if (this.error) this.held = [];
      this.pump();
    });
  }

  /** Delivers held bytes as the window allows, then the end and the close, in order. */
  private pump(): void {
    const sink = this.sink;
    if (!sink) return;
    while (this.held.length > 0 && this.inFlight < this.window) {
      let chunk = this.held[0];
      const room = this.window - this.inFlight;
      if (chunk.byteLength > room) {
        this.held[0] = chunk.subarray(room);
        chunk = chunk.subarray(0, room);
      } else {
        this.held.shift();
      }
      this.inFlight += chunk.byteLength;
      sink.onData(chunk);
      if (this.sink !== sink) return;
    }
    if (this.held.length > 0) {
      if (!this.paused && !this.closed) {
        this.paused = true;
        this.socket.pause();
      }
      return;
    }
    if (this.paused && this.inFlight < this.window) {
      this.paused = false;
      this.socket.resume();
    }
    if (this.eof && !this.eofDelivered) {
      this.eofDelivered = true;
      sink.onEnd();
    }
    if (this.closed && this.sink === sink) {
      this.sink = null;
      sink.onClose(this.error);
    }
  }

  get writeRoom(): number {
    if (!this.socket.writable) return 0;
    return Math.max(0, NET_WINDOW - this.socket.writableLength);
  }

  write(data: Uint8Array): number {
    const n = Math.min(data.byteLength, this.writeRoom);
    // Buffer.from copies: the caller's bytes may be reused once this returns.
    if (n > 0 && !this.socket.write(Buffer.from(data.subarray(0, n)))) this.wantWritable = true;
    if (n < data.byteLength) this.wantWritable = true;
    return n;
  }

  consumed(n: number): void {
    this.inFlight = Math.max(0, this.inFlight - n);
    this.pump();
  }

  end(): void {
    if (this.socket.writable) this.socket.end();
  }

  close(): void {
    this.sink = null;
    this.held = [];
    const s = this.socket;
    if (s.destroyed) return;
    // Send what is queued and a FIN, drop what arrives, and close for good once done.
    s.resume();
    const timer = setTimeout(() => s.destroy(), LINGER_MS);
    timer.unref();
    s.once('close', () => clearTimeout(timer));
    if (s.writable) s.end();
    if (s.writableFinished) s.destroy();
    else s.once('finish', () => s.destroy());
  }

  reset(): void {
    this.sink = null;
    this.held = [];
    if (!this.socket.destroyed) this.socket.resetAndDestroy();
  }
}

/**
 * The network option of the Node API: a Wisp server, "direct", or any
 * backend. `dns` names an upstream resolver for the box's DNS server
 * (KernelOptions.dns).
 */
/** The fetch network under Node (kernel/net/fetch.ts): `fetch` defaults to Node's own, which knows no CORS. */
export interface NodeFetchOptions extends Omit<FetchConfig, 'injected' | 'handled' | 'page'> {
  /** Request headers added outside the box, by host (FetchOptions.inject in the browser). */
  inject?: InjectRules;
  /** Makes requests instead of `fetch`: for every host, or by host (FetchOptions.handler in the browser). */
  handler?: FetchHandlers;
}

export type NetworkOption =
  | NetBackend
  | 'direct'
  | ({ direct: true; dns?: string } & DirectOptions)
  | ({ wisp: string | URL; fetch?: true | NodeFetchOptions } & NetworkScope)
  | ({ fetch: true | NodeFetchOptions; wisp?: undefined } & NetworkScope);

/** What holds for a gateway and the fetch network alike (BootOptions.network in the browser). */
export interface NetworkScope {
  dns?: string;
  /** The only hosts programs may reach, either way. */
  allow?: string[];
  /** Hears what became of each request and connection (NetRecord). */
  onRequest?: (record: NetRecord) => void;
}

/** The listener of NetRecords a network option names, if any (NetStack.onRecord). */
export function networkListener(opt: NetworkOption | undefined): ((record: NetRecord) => void) | undefined {
  return opt && typeof opt === 'object' && 'onRequest' in opt ? opt.onRequest : undefined;
}

/** The upstream resolver a network option names, if any. */
export function networkDns(opt: NetworkOption | undefined): string | undefined {
  return opt && typeof opt === 'object' && 'dns' in opt && typeof opt.dns === 'string' ? opt.dns : undefined;
}

/** The backend a network option names. */
export function networkBackend(opt: NetworkOption | undefined): NetBackend | undefined {
  if (!opt) return undefined;
  if (opt === 'direct') return new DirectBackend();
  if ('direct' in opt) return new DirectBackend(opt);
  if ('wisp' in opt || 'fetch' in opt) {
    const gateway = opt.wisp ? new WispBackend({ url: opt.wisp }) : null;
    const scope = { allow: opt.allow, dns: opt.dns };
    if (!opt.fetch) return outboundBackend(gateway, null, scope);
    const { inject, handler, ...f } = opt.fetch === true ? ({} as NodeFetchOptions) : opt.fetch;
    const base = withHandlers(f.fetch ?? ((url: string, init: RequestInit) => fetch(url, init)), handler);
    return outboundBackend(
      gateway,
      {
        ...f,
        fetch: inject ? withInjection(base, inject) : base,
        injected: inject && Object.keys(inject),
        handled: handler && typeof handler === 'object' ? Object.keys(handler) : undefined,
        page: typeof handler === 'function',
      },
      scope,
    );
  }
  return opt;
}
