// The h5box gateway: the Wisp server of @mercuryworkshop/wisp-js (LGPL-3.0,
// a dependency of the gateway only) with the checks that make it safe to
// expose, all on by default:
//
// - a token as the URL path prefix (ws://host:port/<token>/), compared in
//   constant time; any other path is refused before the WebSocket opens;
// - browser origins: a request with an Origin header must name a listed one;
// - limits: WebSockets open at once (in all and per client address),
//   streams per WebSocket, idle WebSockets and idle connections;
// - destinations: the library resolves the host name of each CONNECT, checks
//   the address it got (loopback, private, link-local and other special
//   ranges refused unless allowPrivate) and connects to that very address.
//   The connections it opens are made here (GatewaySocket), which checks the
//   address once more against src/node/netpolicy.ts, a stricter list (it also
//   refuses NAT64 and IPv4-translated addresses), and adds connect and idle
//   timeouts;
// - an optional port allow-list; no UDP.
//
// The library's settings are process-wide: one gateway configuration per process.

import { timingSafeEqual, createHash } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as tcpConnect, type Socket as TcpSocket } from 'node:net';
import type { Duplex } from 'node:stream';
import { logging as wispLogging, server as wisp, type WispSocket, type WispSocketClass } from '@mercuryworkshop/wisp-js/server';
import { addressAllowed, type DestinationPolicy, type PortSet } from '../src/node/netpolicy.ts';

export interface GatewayOptions {
  /** Address to listen on. Default 127.0.0.1 (put a TLS proxy in front, or give `tls`). */
  host?: string;
  /** Port to listen on (0: any free port). Default 8090. */
  port?: number;
  /** Serve wss: with this certificate and key (PEM). */
  tls?: { cert: string | Buffer; key: string | Buffer };
  /** The token, the first path segment clients must use. null: none (only behind something that authenticates). */
  token: string | null;
  /** Browser origins allowed to connect ("*": any). Clients that send no Origin (not browsers) need only the token. Default: none. */
  origins?: string[];
  /** Also reach loopback, private and link-local addresses (tests, a gateway inside a private network). */
  allowPrivate?: boolean;
  /** Only these destination ports. */
  ports?: PortSet | null;
  /** WebSockets open at once, in all and per client address. Default 256 and 16. */
  maxConnections?: number;
  maxPerClient?: number;
  /** Streams open at once on one WebSocket. Default 64. */
  maxStreams?: number;
  /** Closes a WebSocket, or a connection, with no traffic for this long. Default 10 minutes. */
  idleTimeoutMs?: number;
  /** Gives up connecting to a destination after this long. Default 30 s. */
  connectTimeoutMs?: number;
  /** How the library looks up names (default: the system resolver). */
  lookup?: (name: string) => Promise<string>;
  /** Receives a line for each refused WebSocket. */
  log?: (line: string) => void;
  /** How much the library itself logs, to the console. Default "none". */
  wispLogLevel?: 'debug' | 'info' | 'warn' | 'error' | 'none';
}

export interface Gateway {
  /** The URL clients connect to, token included. */
  readonly url: string;
  readonly port: number;
  /** WebSockets open now. */
  readonly connections: number;
  /** Stops listening and drops every connection. */
  close(): Promise<void>;
}

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

/** The settings of the running gateway: the library's options are process-wide. */
let running: string | null = null;

/** The destination sockets of one gateway: a policy check, a connect timeout, an idle timeout. */
function socketClass(policy: DestinationPolicy, connectTimeoutMs: number, idleTimeoutMs: number): WispSocketClass {
  return class GatewaySocket implements WispSocket {
    readonly hostname: string;
    readonly port: number;
    private socket: TcpSocket | null = null;
    private readonly queue: Uint8Array[] = [];
    private ended = false;
    private wake: (() => void) | null = null;

    constructor(hostname: string, port: number) {
      this.hostname = hostname;
      this.port = port;
    }

    async connect(ip: string): Promise<void> {
      if (!addressAllowed(ip, policy)) throw new Error(`${ip} is not an allowed destination`);
      const s = await new Promise<TcpSocket>((resolve, reject) => {
        const s = tcpConnect({ host: ip, port: this.port, noDelay: true });
        const timer = setTimeout(() => {
          s.destroy();
          reject(new Error('connection timed out'));
        }, connectTimeoutMs);
        s.once('connect', () => {
          clearTimeout(timer);
          s.removeListener('error', reject);
          resolve(s);
        });
        s.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      this.socket = s;
      s.setTimeout(idleTimeoutMs, () => s.destroy());
      s.on('data', (chunk: Buffer) => {
        this.queue.push(chunk);
        if (this.queue.length >= 32) s.pause();
        this.poke();
      });
      const done = (): void => {
        this.ended = true;
        this.poke();
      };
      s.on('end', done);
      s.on('close', done);
      s.on('error', () => {});
    }

    private poke(): void {
      const w = this.wake;
      this.wake = null;
      w?.();
    }

    /** What has arrived is handed on before the end (the library's own socket can drop it). */
    async recv(): Promise<Uint8Array | null> {
      while (this.queue.length === 0 && !this.ended) await new Promise<void>((resolve) => (this.wake = resolve));
      const chunk = this.queue.shift();
      if (this.queue.length < 8 && this.socket?.isPaused()) this.socket.resume();
      return chunk ?? null;
    }

    send(data: Uint8Array): Promise<void> {
      const s = this.socket;
      if (!s || s.destroyed) return Promise.resolve();
      return new Promise<void>((resolve) => s.write(data, () => resolve()));
    }

    async close(): Promise<void> {
      const s = this.socket;
      if (!s || s.destroyed) return;
      // Written bytes go out, then a FIN; what still arrives is dropped.
      s.resume();
      this.queue.length = 0;
      s.end(() => s.destroy());
    }

    pause(): void {}
    resume(): void {}
  };
}

/** UDP is refused (the library is told so too). */
class NoUdp implements WispSocket {
  readonly hostname: string;
  readonly port: number;
  constructor(hostname: string, port: number) {
    this.hostname = hostname;
    this.port = port;
  }
  async connect(): Promise<void> {
    throw new Error('UDP is not allowed');
  }
  async recv(): Promise<null> {
    return null;
  }
  async send(): Promise<void> {}
  async close(): Promise<void> {}
  pause(): void {}
  resume(): void {}
}

export async function startGateway(opts: GatewayOptions): Promise<Gateway> {
  if (opts.token === undefined) throw new Error('startGateway: give a token (or null for none)');
  if (opts.token !== null && !/^[A-Za-z0-9._~-]+$/.test(opts.token)) throw new Error('the token must be URL-safe ([A-Za-z0-9._~-])');
  const allowPrivate = !!opts.allowPrivate;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 600000;
  const settings = JSON.stringify([allowPrivate, opts.ports?.ranges ?? null, opts.maxStreams ?? 64, !!opts.lookup]);
  if (running !== null && running !== settings) throw new Error('another gateway with other settings runs in this process');

  // The library's own checks, process-wide.
  const o = wisp.options;
  o.allow_private_ips = allowPrivate;
  o.allow_loopback_ips = allowPrivate;
  o.allow_direct_ip = true;
  o.port_whitelist = opts.ports ? opts.ports.ranges.map(([lo, hi]) => (lo === hi ? lo : [lo, hi])) : null;
  o.port_blacklist = null;
  // The library counts the stream being opened among those already open.
  o.stream_limit_total = (opts.maxStreams ?? 64) + 1;
  o.stream_limit_per_host = -1;
  o.allow_udp_streams = false;
  o.allow_tcp_streams = true;
  o.parse_real_ip = false;
  const lookup = opts.lookup;
  o.dns_method = lookup ? (name) => lookup(name) : 'lookup';
  const level = opts.wispLogLevel ?? 'none';
  wispLogging.set_level(
    { debug: wispLogging.DEBUG, info: wispLogging.INFO, warn: wispLogging.WARN, error: wispLogging.ERROR, none: wispLogging.NONE }[level],
  );
  running = settings;

  const path = opts.token === null ? '/' : `/${opts.token}/`;
  const origins = new Set(opts.origins ?? []);
  const maxConnections = opts.maxConnections ?? 256;
  const maxPerClient = opts.maxPerClient ?? 16;
  const log = opts.log ?? (() => {});
  const policy: DestinationPolicy = { allowPrivate, ports: opts.ports ?? null };
  const connOptions = {
    TCPSocket: socketClass(policy, opts.connectTimeoutMs ?? 30000, idleTimeoutMs),
    UDPSocket: NoUdp,
    // No keep-alive pings: an idle WebSocket is closed (below) rather than kept open.
    ping_interval: 2000000,
  };
  const sockets = new Set<Duplex>();
  const perClient = new Map<string, number>();

  const server: Server = opts.tls ? createHttpsServer({ cert: opts.tls.cert, key: opts.tls.key }) : createHttpServer();
  server.on('request', (_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found\n');
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const client = req.socket.remoteAddress ?? '?';
    const refuse = (status: number, reason: string): void => {
      log(`refused ${client}: ${reason}`);
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (!timingSafeEqual(digest(req.url ?? ''), digest(path))) return refuse(404, 'Not Found');
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.has('*') && !origins.has(origin)) return refuse(403, 'Origin Not Allowed');
    if (sockets.size >= maxConnections) return refuse(503, 'Too Many Connections');
    const mine = perClient.get(client) ?? 0;
    if (mine >= maxPerClient) return refuse(503, 'Too Many Connections From Client');
    perClient.set(client, mine + 1);
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
      const n = (perClient.get(client) ?? 1) - 1;
      if (n > 0) perClient.set(client, n);
      else perClient.delete(client);
    });
    wisp.routeRequest(req, socket, head, connOptions);
    // No traffic either way for this long: the WebSocket goes, and its streams with it.
    // (After the upgrade, which clears any timeout of the socket.)
    (socket as TcpSocket).setTimeout?.(idleTimeoutMs, () => socket.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 8090, opts.host ?? '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  }).catch((err) => {
    running = null;
    throw err;
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const host = opts.host ?? '127.0.0.1';
  const url = `${opts.tls ? 'wss' : 'ws'}://${host.includes(':') ? `[${host}]` : host}:${port}${path}`;
  return {
    url,
    port,
    get connections() {
      return sockets.size;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      running = null;
    },
  };
}
