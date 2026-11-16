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
  /** Drops connections and idle resources (the kernel is stopping). */
  close?(): void;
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
