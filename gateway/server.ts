// The h5box gateway: the Wisp server of @mercuryworkshop/wisp-js (LGPL-3.0,
// a dependency of the gateway only) with the checks that make it safe to
// expose, all on by default:
//
// - a token as the URL path prefix (ws://host:port/<token>/), browser
//   origins and WebSockets open at once (in all and per client address):
//   the checks it shares with the relay (src/node/guard.ts);
// - limits: streams per WebSocket, idle WebSockets and idle connections;
// - destinations: the library resolves the host name of each CONNECT, checks
//   the address it got (loopback, private, link-local and other special
//   ranges refused unless allowPrivate) and connects to that very address.
//   The connections it opens are made here (GatewaySocket), which checks the
//   address once more against src/node/netpolicy.ts, a stricter list (it also
//   refuses NAT64 and IPv4-translated addresses), and adds connect and idle
//   timeouts. With allowNets (single networks of the private class) the
//   library's check is off, because it knows no networks, and that second
//   check decides alone;
// - an optional port allow-list;
// - UDP off unless destination ports are listed (udpPorts). UDP streams are
//   opened here, not by the library (GatewayConnection): the port list, the
//   destination policy after name resolution (multicast and broadcast are
//   never allowed), the streams per WebSocket shared with TCP, and per
//   WebSocket a rate limit on datagrams and bytes each way (UdpBudget). The
//   socket of a stream is connected, so only its destination is heard.
//
// The library's settings are process-wide: one gateway configuration per process.

import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { lookup as dnsLookup } from 'node:dns/promises';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as tcpConnect, isIP, type Socket as TcpSocket } from 'node:net';
import type { Duplex } from 'node:stream';
import { logging as wispLogging, server as wisp, type WispSocket, type WispSocketClass } from '@mercuryworkshop/wisp-js/server';
import { WebSocketServer, type WebSocket } from 'ws';
import { Guard, Pending, checkToken } from '../src/node/guard.ts';
import { addressAllowed, type DestinationPolicy, type NetSet, type PortSet } from '../src/node/netpolicy.ts';
import { anyHostMatches } from '../src/shared/hosts.ts';
import { WISP_BLOCKED, WISP_INVALID, WISP_NETWORK_ERROR, WISP_THROTTLED, WISP_UDP, WISP_UNREACHABLE, encodeContinue } from '../src/shared/wisp.ts';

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
  /** Also reach these networks of the private class (DestinationPolicy.allowNets), and no other. */
  allowNets?: NetSet | null;
  /** Only these destination ports (TCP). */
  ports?: PortSet | null;
  /**
   * Only these destinations, as the client names them (src/shared/hosts.ts:
   * "registry.npmjs.org", "*.example.com", an address, "*"), TCP and UDP,
   * checked before the name is resolved. Default: any (the other checks hold either way).
   */
  allowHosts?: string[] | null;
  /** UDP: the destination ports datagrams may go to. Default: none, UDP is off. */
  udpPorts?: PortSet | null;
  /** UDP datagrams per second one WebSocket may send, and may receive. Default 50. */
  udpPacketsPerSec?: number;
  /** UDP bytes per second one WebSocket may send, and may receive. Default 32768. */
  udpBytesPerSec?: number;
  /** WebSockets open at once, in all and per client address. Default 256 and 16. */
  maxConnections?: number;
  maxPerClient?: number;
  /**
   * Connections that have not yet asked for a WebSocket (before the token is checked: anyone's), at once in all and per
   * client address (an IPv6 /64), and how long one may take to: default 64, 16 and 10 s. A browser opens a page's
   * WebSockets one at a time and sends the request at once, so a client waits here for milliseconds; 16 is as many as
   * it may then have WebSockets. Behind a reverse proxy every client has the proxy's address: give it maxPerClient and
   * maxPendingPerClient as large as maxConnections and maxPending (the proxy then limits each client).
   */
  maxPending?: number;
  maxPendingPerClient?: number;
  headTimeoutMs?: number;
  /** Streams (TCP and UDP) open at once on one WebSocket. Default 64. */
  maxStreams?: number;
  /** Closes a WebSocket, or a connection, with no traffic for this long. Default 10 minutes; a UDP stream at most 2 minutes. */
  idleTimeoutMs?: number;
  /** Gives up connecting to a destination after this long. Default 30 s. */
  connectTimeoutMs?: number;
  /** How names are looked up (default: the system resolver). */
  lookup?: (name: string) => Promise<string>;
  /**
   * Receives a line for each refused WebSocket or stream, and when a WebSocket first goes over its UDP rate: the client's
   * address and why, never the destination (unless verbose).
   */
  log?: (line: string) => void;
  /**
   * Also log destinations: the host, port and address in the lines above, and the library's own lines for each stream
   * (opened, refused, failed, closed), to the console. Default false: the library logs nothing.
   */
  verbose?: boolean;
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

/**
 * The largest WebSocket message a client may send: one Wisp packet (type and stream id, 5 bytes, then the payload).
 * The largest payload is a UDP datagram (DATA on a UDP stream carries one whole): at most 65,535 - 8 bytes (the UDP
 * length field less its header), so 5 + 65,535 holds any; a CONNECT is 3 bytes and a host name, a CONTINUE 4, a CLOSE 1;
 * the kernel's TCP DATA are at most 32 KiB (src/kernel/net/wisp.ts MAX_DATA). A larger message closes its WebSocket
 * with 1009 (ws's maxPayload): the credit counts packets, not bytes, so without this a client could make the gateway
 * hold up to 128 packets of any size per stream.
 */
export const MAX_MESSAGE = 5 + 0xffff;

/**
 * Bytes a WebSocket may have waiting to go out to its client before its streams stop reading their destinations (until
 * half is out): the library's 32 MiB let a client that reads nothing make the gateway hold 32 MiB per WebSocket, 8 GiB
 * with the default limits. 2 MiB keeps a stream at 40 MB/s over a 50 ms round trip (the buffer, not the network, is
 * then the bound), and the gateway at 512 MiB at most with the default limits.
 */
export const SEND_BUFFER = 2 * 1024 * 1024;

/** The settings of the running gateway: the library's options are process-wide. */
let running: string | null = null;

/** A UDP stream with no datagram either way for this long is closed (a NAT's minimum, RFC 4787). */
const UDP_IDLE_MS = 120000;
/** Datagrams from a destination held for the WebSocket. */
const UDP_QUEUE = 64;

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

    /** connect() refused the address (the library then closes the stream as a network error, and says nothing). */
    refused = false;

    async connect(ip: string): Promise<void> {
      if (!addressAllowed(ip, policy)) {
        this.refused = true;
        throw new Error(`${ip} is not an allowed destination`);
      }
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

/** A token bucket that holds a second's worth; a datagram passes while it is not empty (and may overdraw it). */
class Bucket {
  private readonly rate: number;
  private tokens: number;
  private last = performance.now();

  constructor(rate: number) {
    this.rate = rate;
    this.tokens = rate;
  }

  get empty(): boolean {
    const now = performance.now();
    this.tokens = Math.min(this.rate, this.tokens + ((now - this.last) * this.rate) / 1000);
    this.last = now;
    return this.tokens <= 0;
  }

  take(n: number): void {
    this.tokens -= n;
  }
}

/** One WebSocket's UDP rate, each way: datagrams over it are dropped. */
class UdpBudget {
  private readonly buckets: Bucket[];
  private noted = false;
  private readonly note: () => void;

  constructor(packetsPerSec: number, bytesPerSec: number, note: () => void) {
    this.buckets = [new Bucket(packetsPerSec), new Bucket(bytesPerSec), new Bucket(packetsPerSec), new Bucket(bytesPerSec)];
    this.note = note;
  }

  /** Whether a datagram of `n` bytes may go out (to a destination) or in (to the client). */
  allows(n: number, out: boolean): boolean {
    const [packets, bytes] = out ? this.buckets : this.buckets.slice(2);
    if (packets.empty || bytes.empty) {
      if (!this.noted) this.note();
      this.noted = true;
      return false;
    }
    packets.take(1);
    bytes.take(n);
    return true;
  }
}

/**
 * The socket of a UDP stream: connected to the destination, so the system
 * delivers only its datagrams. Errors of single datagrams (an ICMP port
 * unreachable, a datagram too large) lose that datagram and nothing else.
 */
class GatewayUdpSocket implements WispSocket {
  readonly hostname: string;
  readonly port: number;
  private socket: UdpSocket | null = null;
  private readonly budget: UdpBudget;
  private readonly idleMs: number;
  private readonly queue: Uint8Array[] = [];
  private ended = false;
  private wake: (() => void) | null = null;
  private lastUsed = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(hostname: string, port: number, budget: UdpBudget, idleMs: number) {
    this.hostname = hostname;
    this.port = port;
    this.budget = budget;
    this.idleMs = idleMs;
  }

  async connect(ip: string): Promise<void> {
    const s = createSocket(isIP(ip) === 6 ? 'udp6' : 'udp4');
    await new Promise<void>((resolve, reject) => {
      // Failures of the socket itself (no such address family) come as 'error'; those of
      // connect() (no route, a broadcast address) go to its callback.
      s.once('error', reject);
      s.connect(this.port, ip, (err?: Error | null) => {
        s.off('error', reject);
        if (err) reject(err);
        else resolve();
      });
    }).catch((err) => {
      s.close();
      throw err;
    });
    if (this.ended) {
      s.close(); // closed while connecting
      throw new Error('closed');
    }
    this.socket = s;
    s.on('message', (msg: Buffer) => {
      this.lastUsed = performance.now();
      if (this.queue.length < UDP_QUEUE && this.budget.allows(msg.byteLength, false)) {
        this.queue.push(msg);
        this.poke();
      }
    });
    s.on('error', () => {});
    s.on('close', () => this.end());
    this.lastUsed = performance.now();
    this.armIdle(this.idleMs);
  }

  /** Closes the stream (recv() ends, the library sends CLOSE) once nothing has passed for idleMs. */
  private armIdle(ms: number): void {
    this.timer = setTimeout(() => {
      const left = this.lastUsed + this.idleMs - performance.now();
      if (left > 0) this.armIdle(left);
      else this.end();
    }, ms);
    this.timer.unref();
  }

  private end(): void {
    this.ended = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.poke();
  }

  private poke(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  async recv(): Promise<Uint8Array | null> {
    while (this.queue.length === 0 && !this.ended) await new Promise<void>((resolve) => (this.wake = resolve));
    return this.queue.shift() ?? null;
  }

  async send(data: Uint8Array): Promise<void> {
    const s = this.socket;
    if (!s || this.ended) return;
    this.lastUsed = performance.now();
    if (this.budget.allows(data.byteLength, true)) s.send(data, () => {});
  }

  async close(): Promise<void> {
    this.end();
    this.queue.length = 0;
    const s = this.socket;
    this.socket = null;
    s?.close();
  }

  pause(): void {}
  resume(): void {}
}

/** RFC 1123 host names (as the library checks the names of TCP streams). */
const HOST_NAME = /^(?=.{1,253}\.?$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i;

/** The streams a connection may open by destination (GatewayOptions.allowHosts), and how refusals are logged. */
interface HostPolicy {
  hosts: string[] | null;
  log: (line: string) => void;
  /** Name the destination in the lines (GatewayOptions.verbose). */
  verbose: boolean;
}

interface UdpPolicy {
  ports: PortSet | null;
  policy: DestinationPolicy;
  maxStreams: number;
  packetsPerSec: number;
  bytesPerSec: number;
  idleMs: number;
  lookup: (name: string) => Promise<string>;
  log: (line: string) => void;
}

/**
 * Credit for a TCP stream that a client keeping to the protocol cannot overrun, in place of the
 * library's. A client sets its credit to the value of each CONTINUE and spends one per DATA. The
 * library sends a CONTINUE every half buffer it writes out, worth the room its buffer has then: DATA
 * the client sent before that CONTINUE reached it are not counted, so the credit runs ahead of the
 * buffer, and when such a backlog is routed at once (the gateway busy for a moment) and more than a
 * second buffer's worth waits, the library closes the stream as throttled (0x49), in the middle of
 * an upload. Here a CONTINUE goes out only when the client has spent all the credit it was given (no
 * DATA is on the way) and the buffer is at most half full, worth the room the buffer has: what waits
 * never exceeds one buffer. The cost is a round trip for each half buffer or more.
 */
function creditWhenSpent(stream: wisp.ServerStream): void {
  const size = wisp.options.send_buffer_size;
  const buffer = stream.send_buffer;
  let received = 0;
  // Each stream starts with the credit of the first CONTINUE (on stream 0).
  let granted = size;
  const put = stream.put_data.bind(stream);
  stream.put_data = (data) => {
    received++;
    return put(data);
  };
  stream.ws_to_tcp = async () => {
    for (let data = await buffer.get(); data != null; data = await buffer.get()) {
      await stream.socket.send(data);
      if (received >= granted && buffer.size <= size / 2) {
        const room = size - buffer.size;
        granted = received + room;
        void stream.conn.ws.send(encodeContinue(stream.stream_id, room));
      }
    }
    await stream.close();
  };
}

/** A Wisp connection whose UDP streams are opened here, with the gateway's checks (the top of this file). */
class GatewayConnection extends wisp.ServerConnection {
  private readonly udp: UdpPolicy;
  private readonly hosts: HostPolicy;
  private readonly client: string;
  private readonly budget: UdpBudget;

  constructor(ws: WebSocket, path: string, options: wisp.ConnectionOptions, udp: UdpPolicy, hosts: HostPolicy, client: string) {
    super(ws, path, options);
    this.ws.send_buffer_size = SEND_BUFFER;
    this.udp = udp;
    this.hosts = hosts;
    this.client = client;
    this.budget = new UdpBudget(udp.packetsPerSec, udp.bytesPerSec, () => udp.log(`udp: ${client} goes over its rate, datagrams dropped`));
  }

  /** " to host:port" when destinations are logged, else nothing. */
  private to(hostname: string, port: number): string {
    return this.hosts.verbose ? ` to ${hostname}:${port}` : '';
  }

  create_stream(id: number, type: number, hostname: string, port: number): void {
    const { hosts } = this.hosts;
    if (hosts && !anyHostMatches(hosts, hostname)) {
      this.hosts.log(`refused ${this.client}${this.to(hostname, port)}: not an allowed host`);
      return void this.send_close_packet(id, WISP_BLOCKED);
    }
    if (type !== WISP_UDP) {
      // Before the library resolves the name (it counts streams only after): those resolving count too, so a client
      // keeps at most maxStreams lookups going (each holds a thread of libuv's pool), as UDP below.
      if (Object.keys(this.streams).length >= this.udp.maxStreams) {
        this.hosts.log(`refused ${this.client}${this.to(hostname, port)}: too many streams`);
        return void this.send_close_packet(id, WISP_THROTTLED);
      }
      super.create_stream(id, type, hostname, port);
      // The library registers the stream at once and sets it up (ws_to_tcp) once connected.
      const stream = this.streams[id];
      if (stream) creditWhenSpent(stream);
      return;
    }
    const udp = this.udp;
    const refuse = (reason: number, why: string): void => {
      udp.log(`udp: refused ${this.client}${this.to(hostname, port)}: ${why}`);
      void this.send_close_packet(id, reason);
    };
    if (!udp.ports?.has(port)) return refuse(WISP_BLOCKED, udp.ports ? 'port not allowed' : 'UDP is off');
    if (Object.keys(this.streams).length >= udp.maxStreams) return refuse(WISP_THROTTLED, 'too many streams');
    if (!isIP(hostname) && !HOST_NAME.test(hostname)) return refuse(WISP_INVALID, 'not a host name');
    const stream = new wisp.ServerStream(this, id, type, new GatewayUdpSocket(hostname, port, this.budget, udp.idleMs));
    this.streams[id] = stream;
    void (async () => {
      let ip: string;
      try {
        ip = isIP(hostname) ? hostname : await udp.lookup(hostname);
      } catch {
        return this.close_stream(id, WISP_UNREACHABLE);
      }
      // After resolution, so that a name cannot lead somewhere the address may not.
      if (!addressAllowed(ip, udp.policy)) {
        udp.log(`udp: refused ${this.client}${this.to(hostname, port)}: ${this.hosts.verbose ? `${ip} is ` : ''}not an allowed destination`);
        return this.close_stream(id, WISP_BLOCKED);
      }
      try {
        await stream.setup(ip);
      } catch {
        await this.close_stream(id, WISP_NETWORK_ERROR);
      }
    })();
  }

  /** A TCP stream refused by the destination policy (the library's checks, or GatewaySocket's) is logged here. */
  async close_stream(id: number, reason?: number | null, send_packet?: boolean): Promise<void> {
    const stream = this.streams[id];
    const socket = stream?.socket as (WispSocket & { refused?: boolean }) | undefined;
    // send_packet false: the client closed it, with a reason of its own.
    if (socket && stream.stream_type !== WISP_UDP && send_packet !== false && (reason === WISP_BLOCKED || socket.refused)) {
      this.hosts.log(`refused ${this.client}${this.to(socket.hostname, socket.port)}: not an allowed destination`);
    }
    return super.close_stream(id, reason, send_packet);
  }
}

export async function startGateway(opts: GatewayOptions): Promise<Gateway> {
  checkToken(opts.token, 'startGateway');
  const allowPrivate = !!opts.allowPrivate;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 600000;
  const allowNets = opts.allowNets ?? null;
  const maxStreams = opts.maxStreams ?? 64;
  const udpPorts = opts.udpPorts ?? null;
  const verbose = !!opts.verbose;
  const settings = JSON.stringify([allowPrivate, allowNets?.nets ?? null, opts.ports?.ranges ?? null, maxStreams, !!opts.lookup, udpPorts !== null, verbose]);
  if (running !== null && running !== settings) throw new Error('another gateway with other settings runs in this process');

  // The library's own checks, process-wide.
  const o = wisp.options;
  // The library can only allow the private class as a whole: with single networks
  // allowed, GatewaySocket's check (every connection passes it) is the one that counts.
  o.allow_private_ips = allowPrivate || allowNets !== null;
  o.allow_loopback_ips = allowPrivate || allowNets !== null;
  o.allow_direct_ip = true;
  o.port_whitelist = opts.ports ? opts.ports.ranges.map(([lo, hi]) => (lo === hi ? lo : [lo, hi])) : null;
  o.port_blacklist = null;
  // The library counts the stream being opened among those already open.
  o.stream_limit_total = maxStreams + 1;
  o.stream_limit_per_host = -1;
  // UDP streams never reach the library's checks (GatewayConnection); this only tells Wisp v2 clients.
  o.allow_udp_streams = udpPorts !== null;
  o.allow_tcp_streams = true;
  o.parse_real_ip = false;
  const lookup = opts.lookup;
  o.dns_method = lookup ? (name) => lookup(name) : 'lookup';
  // The library's lines name the destination of each stream: only when asked for.
  wispLogging.set_level(verbose ? wispLogging.INFO : wispLogging.NONE);
  running = settings;

  const log = opts.log ?? (() => {});
  const guard = new Guard({
    token: opts.token,
    origins: opts.origins,
    maxConnections: opts.maxConnections ?? 256,
    maxPerClient: opts.maxPerClient ?? 16,
    log,
  });
  const policy: DestinationPolicy = { allowPrivate, allowNets, ports: opts.ports ?? null };
  const TCPSocket = socketClass(policy, opts.connectTimeoutMs ?? 30000, idleTimeoutMs);
  const udp: UdpPolicy = {
    ports: udpPorts,
    policy: { allowPrivate, allowNets },
    maxStreams,
    packetsPerSec: opts.udpPacketsPerSec ?? 50,
    bytesPerSec: opts.udpBytesPerSec ?? 32768,
    idleMs: Math.min(idleTimeoutMs, UDP_IDLE_MS),
    lookup: lookup ?? (async (name) => (await dnsLookup(name)).address),
    log,
  };

  // The library's routeRequest() would make its own connections (and log the path, which holds
  // the token): the WebSocket is accepted here, as it does, and served by a GatewayConnection.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  const serve = async (ws: WebSocket, req: IncomingMessage): Promise<void> => {
    ws.binaryType = 'arraybuffer';
    // A frame breaking the WebSocket protocol, or over MAX_MESSAGE: ws closes this WebSocket (1002, 1009) and reports
    // it here; unheard, the error would end the process, and every client's connections with it.
    ws.on('error', () => {});
    const conn = new GatewayConnection(
      ws,
      req.url ?? '/',
      {
        TCPSocket,
        // No keep-alive pings: an idle WebSocket is closed (below) rather than kept open.
        ping_interval: 2000000,
        // Wisp v1 always: the kernel's client speaks it alone (src/kernel/net/wisp.ts), and v2's handshake and
        // extensions would be code open to anyone with the token and run by no client of ours.
        wisp_version: 1,
      },
      udp,
      { hosts: opts.allowHosts ?? null, log, verbose },
      req.socket.remoteAddress ?? '?',
    );
    try {
      await conn.setup();
      await conn.run();
    } catch {
      ws.close();
    }
  };

  const server: Server = opts.tls ? createHttpsServer({ cert: opts.tls.cert, key: opts.tls.key }) : createHttpServer();
  server.on('request', (_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found\n');
  });
  // Before the token is checked, connections are anyone's: bounded in number, per client and in time.
  const maxPending = opts.maxPending ?? 64;
  const pending = new Pending({ max: maxPending, perClient: opts.maxPendingPerClient ?? 16, timeoutMs: opts.headTimeoutMs ?? 10000, log });
  server.on('connection', (socket: TcpSocket) => void pending.add(socket));
  server.maxConnections = (opts.maxConnections ?? 256) + maxPending;
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!guard.admit(req, socket)) return;
    pending.release(socket as TcpSocket);
    wss.handleUpgrade(req, socket, head, (ws) => void serve(ws, req));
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
  const url = `${opts.tls ? 'wss' : 'ws'}://${host.includes(':') ? `[${host}]` : host}:${port}${guard.path}`;
  return {
    url,
    port,
    get connections() {
      return guard.size;
    },
    close: async () => {
      guard.destroyAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      running = null;
    },
  };
}
