// The network backend: how the kernel reaches hosts outside the box.
//
// A browser cannot open TCP connections, so the kernel does not either: it
// asks a backend given when the kernel is created. Implementations:
//
//   WispBackend (wisp.ts)            a Wisp server reached by one WebSocket (browsers, Node)
//   DirectBackend (src/node/net.ts)  node:net on the Node host
//   none                             only the box's own addresses are reachable
//
// Backends connect to a host name or an address: the box's DNS server
// (dns.ts) hands out stand-in addresses, and connecting to one of them asks
// the backend for the name, so names are always resolved outside the box.
//
// The kernel never buffers without bound: the backend delivers at most
// `window` bytes that the kernel has not acknowledged with consumed(), and
// write() takes only as many bytes as the backend can hold, announcing more
// room with onWritable().
//
// A backend that needs more of the kernel than the network (the fetch
// network starts a TLS terminator in the box) gets it in attach(), and gives
// the programs the embedder starts what they need (trust in its certificate
// authority) in environment().
//
// UDP is optional (datagram()): a backend without it leaves the box with
// TCP only, and datagrams to other hosts fail with ENETUNREACH. Datagrams
// are never queued without bound either: what the backend cannot send soon
// it drops, as a full network queue does.

import type { HostConnection } from './http.ts';

/** Bytes a connection may deliver before the box reads them (the socket's receive buffer). */
export const NET_WINDOW = 256 * 1024;

/** Receives the events of one connection. */
export interface NetSink {
  /** Bytes from the remote host; never more than the window allows. */
  onData(data: Uint8Array): void;
  /** The remote host sends no more (TCP FIN). */
  onEnd(): void;
  /** write() takes bytes again after it took fewer than offered. */
  onWritable(): void;
  /** The connection is gone: `error` is null after an orderly close, else an errno name ("ECONNRESET"). */
  onClose(error: string | null): void;
}

/** A TCP connection opened by a backend. */
export interface NetConnection {
  /** Queues bytes to send; returns how many were taken (0 when the send window is full). */
  write(data: Uint8Array): number;
  /** Bytes write() would take now. */
  readonly writeRoom: number;
  /** The receiver consumed `n` delivered bytes: that many more may be delivered. */
  consumed(n: number): void;
  /** Half-close: nothing more will be written (a TCP FIN, where the backend can send one). */
  end(): void;
  /** Closes the connection: queued bytes are still sent, incoming bytes are dropped, no more events. */
  close(): void;
  /**
   * Aborts the connection (SO_LINGER with a zero time): queued bytes are
   * dropped and the remote host sees a reset (TCP RST). A backend that
   * cannot send one (Wisp) closes instead.
   */
  reset?(): void;
}

export interface NetBackend {
  /**
   * Opens a TCP connection to `host` (a name or an address literal) and
   * `port`. Events go to `sink` from the moment the promise resolves;
   * `window` bytes may be delivered before the first consumed(). Rejects
   * with a NetError. A backend may resolve before the remote host has
   * answered (Wisp cannot tell): a failure then arrives as onClose(error).
   */
  connect(host: string, port: number, sink: NetSink, window: number): Promise<NetConnection>;
  /**
   * Opens a UDP endpoint: the backend's side of one of the box's UDP
   * sockets (absent: the backend has no UDP). It may send to any number of
   * destinations, and hears only from those it sent to (as from behind a
   * NAT).
   */
  datagram?(sink: DatagramSink): DatagramEndpoint;
  /** Drops connections and idle resources (the kernel is stopping). */
  close?(): void;
  /** The kernel the backend serves, once it exists. */
  attach?(kernel: BackendKernel): void;
  /**
   * Environment variables for every program the embedder starts (the
   * caller's own take precedence); waits for what they name to exist.
   */
  environment?(): Promise<Record<string, string>>;
}

/**
 * What became of one request (the fetch network) or one connection (a
 * gateway) out of the box: the raw material of an audit, given to
 * `onRequest` where the embedder asks for it. The format is provisional.
 */
export interface NetRecord {
  kind: 'http' | 'websocket' | 'connect';
  /** When it started, in milliseconds since the epoch. */
  time: number;
  host: string;
  port?: number;
  method?: string;
  url?: string;
  /** The status the program got (the fetch network's own 403 when it refused or failed). */
  status?: number;
  /** Response body bytes handed to the program. */
  bytes?: number;
  /**
   * direct: fetch() (and every WebSocket); proxy: the CORS proxy; injected: made by the page with headers
   * added; handler: made by the embedder's handler; gateway: Wisp; refused: the allowlist said no;
   * failed: the browser refused or could not.
   */
  route: 'direct' | 'proxy' | 'injected' | 'handler' | 'gateway' | 'refused' | 'failed';
  ms?: number;
  /** The program left before the end, or the response broke off. */
  cut?: boolean;
}

/** What the kernel offers a backend (backend-kernel.ts). */
export interface BackendKernel {
  /**
   * Registers a helper executable path (K6) so the kernel holds the bytes
   * installed by the host or a plain image rather than reading the box's VFS.
   */
  watchHelper?(path: string): void;
  /** Whether the host or a plain image installed a trusted helper executable at `path`. */
  hasHelper?(path: string): boolean;
  /**
   * Starts a program of the box as a helper of the kernel: named "[argv0]" in
   * the process list, with a small memory, no terminal; its output goes to the kernel log.
   */
  spawnHelper(path: string, argv: string[]): Promise<{ exited: Promise<void>; kill(): void }>;
  writeFile(path: string, data: string, mode: number): void;
  exists(path: string): boolean;
  /**
   * Replaces the regular file at `path` with one that reads as its contents
   * followed by `suffix`, made when first read (the original may be in the
   * image, not downloaded yet) and never in a snapshot. False if there is no such file.
   */
  extendFile(path: string, suffix: string): boolean;
  /** The text of each file directly in `dir` whose name ends in `ext`, by name; none if there is no such directory. */
  readFiles(dir: string, ext: string): Promise<string[]>;
  /**
   * A free TCP port for a helper to listen on, never announced to the
   * embedder (portals); `listening` resolves once something listens there.
   */
  reservePort(): { port: number; listening: Promise<void>; release(): void };
  /**
   * A connection into a TCP port the box listens on, or null; `sink`: the
   * program's connection it carries on (HTTPS to the TLS terminator), whose
   * the audit record counts what goes through it.
   */
  connectInside(port: number, sink?: NetSink): HostConnection | null;
  log(level: 'info' | 'warn', message: string): void;
  /**
   * What became of a request or connection, to the kernel's listeners
   * (NetStack.onRecord); `sink`: the program's connection it was on
   * (NetBackend.connect()), which tells the audit record whose it was.
   */
  record(record: NetRecord, sink?: NetSink): void;
  /** Accounts `delta` bytes of kernel memory held by the backend (+grow, -release); false past box limits. */
  chargeMemory?(delta: number): boolean;
}

/** Receives what a UDP endpoint hears. `host` and `port` are a destination as send() was given it. */
export interface DatagramSink {
  /** A datagram from a destination this endpoint sent to. */
  onDatagram(host: string, port: number, data: Uint8Array): void;
  /**
   * Datagrams to a destination did not or will not arrive, as an ICMP error
   * or a firewall would say: an errno name. EPERM: refused by policy (the
   * destination, the port, or UDP as a whole); EHOSTUNREACH: the name does
   * not resolve or the host cannot be reached; ECONNREFUSED: nothing listens
   * on the port (where the backend can tell); ENETUNREACH: the backend's own
   * network (the gateway) cannot be reached; ENOBUFS: the backend has too
   * many destinations open. Later datagrams to the destination may still go.
   */
  onError(host: string, port: number, code: string): void;
}

/** The backend's side of one UDP socket. */
export interface DatagramEndpoint {
  /**
   * Sends one datagram to `host` (a name or an IPv4 literal) and `port`.
   * Never blocks and never fails at once: problems arrive as onError().
   * Returns false when the datagram was dropped because too much is waiting
   * to be sent. The bytes are copied if they are kept.
   */
  send(host: string, port: number, data: Uint8Array): boolean;
  /** Closes the endpoint: what was sent still goes out, nothing more is heard. */
  close(): void;
}

/**
 * A failure reported by a backend. `code` is an errno name: ECONNREFUSED,
 * ETIMEDOUT, EHOSTUNREACH, ENETUNREACH, ECONNRESET, EPERM (the destination
 * is refused by policy), EACCES (the server refused us).
 */
export class NetError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ? `${code}: ${message}` : code);
    this.code = code;
  }
}

/** The error code of anything a backend threw (a NetError, a Node system error, or something else). */
export function netErrorCode(err: unknown, fallback: string): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9_]+$/.test(code) ? code : fallback;
}
