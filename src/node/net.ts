// Network backends for the Node host: the direct backend, which opens TCP
// connections with this machine's own network (node:net, names resolved
// with node:dns), and the choice of backend from the options of createKernel().

import { lookup as dnsLookup } from 'node:dns/promises';
import { connect as tcpConnect, isIP, type Socket as TcpSocket } from 'node:net';
import { NET_WINDOW, NetError, netErrorCode, type NetBackend, type NetConnection, type NetSink } from '../kernel/net/backend.ts';
import { WispBackend } from '../kernel/net/wisp.ts';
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

  async connect(host: string, port: number, sink: NetSink, window: number): Promise<NetConnection> {
    if (!(port >= 1 && port <= 65535) || (this.policy.ports && !this.policy.ports.has(port))) {
      throw new NetError('EPERM', `port ${port} is not allowed`);
    }
    const { allowed, refused } = await this.addresses(host);
    // Connect to the address that was checked, so that a second lookup cannot change it.
    const address = allowed[0];
    if (!address) throw refused ? new NetError('EPERM', `${host} is not an allowed destination`) : new NetError('EHOSTUNREACH', host);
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
export type NetworkOption = NetBackend | 'direct' | ({ direct: true; dns?: string } & DirectOptions) | { wisp: string | URL; dns?: string };

/** The upstream resolver a network option names, if any. */
export function networkDns(opt: NetworkOption | undefined): string | undefined {
  return opt && typeof opt === 'object' && 'dns' in opt && typeof opt.dns === 'string' ? opt.dns : undefined;
}

/** The backend a network option names. */
export function networkBackend(opt: NetworkOption | undefined): NetBackend | undefined {
  if (!opt) return undefined;
  if (opt === 'direct') return new DirectBackend();
  if ('wisp' in opt) return new WispBackend({ url: opt.wisp });
  if ('direct' in opt) return new DirectBackend(opt);
  return opt;
}
