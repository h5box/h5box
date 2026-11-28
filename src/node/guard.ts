// What the gateway (gateway/) and the relay (relay/) check before they accept
// a WebSocket, and what both answer when they refuse one:
//
// - a token as the URL path prefix (`/<token>/`), compared in constant time;
//   any other path is refused before the WebSocket opens;
// - browser origins: a request with an Origin header must name a listed one
//   ("*": any); clients that send none (not browsers) need only the token;
// - WebSockets open at once, in all and per client address (clientKey(): an IPv6 address counts by its /64).
// - connections not yet upgraded or routed (Pending): at once, in all and per client, and for how long.
//
// Also the command-line options both servers share.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Duplex } from 'node:stream';

export interface GuardOptions {
  /** The first path segment clients must use; null: none (only behind something that authenticates). */
  token: string | null;
  /** Browser origins allowed ("*": any). Default: none. */
  origins?: string[];
  /** WebSockets open at once, in all and per client (clientKey()). */
  maxConnections: number;
  maxPerClient: number;
  /** Receives a line for each refusal. */
  log?: (line: string) => void;
}

/** What the guard reads of a request (an IncomingMessage has it). */
export interface UpgradeRequest {
  url?: string;
  headers: { origin?: string };
  socket: { remoteAddress?: string };
}

/** Throws unless `token` is URL-safe, or null for none (which must be said explicitly). */
export function checkToken(token: string | null | undefined, who: string): void {
  if (token === undefined) throw new Error(`${who}: give a token (or null for none)`);
  if (token !== null && !/^[A-Za-z0-9._~-]+$/.test(token)) throw new Error('the token must be URL-safe ([A-Za-z0-9._~-])');
}

/** Answers a request on a raw socket with an error status, then closes it. */
export function refuse(socket: Duplex, status: number, reason: string, body = ''): void {
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

/**
 * What a client is counted by, for the limits per client: an IPv4 address (also written IPv4-mapped, ::ffff:a.b.c.d),
 * or the /64 an IPv6 address is in: a site is given a whole /64 (RFC 6177) and picks any address of it, so counting
 * single addresses would let one client have as many as it likes.
 */
export function clientKey(address: string | undefined): string {
  if (!address) return '?';
  const plain = address.replace(/%.*$/, '').toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(plain);
  if (mapped) return mapped[1];
  if (!plain.includes(':')) return plain;
  const [head, tail] = plain.split('::') as [string, string | undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':')}::/64`;
}

export interface PendingOptions {
  /** Connections not yet upgraded or routed, at once: in all, and per client (clientKey()). */
  max: number;
  perClient: number;
  /** How long one may stay so; then it is closed. Default: no limit here (the server has its own). */
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** A TCP connection as the limits know it: by its peer, the same for a TLS socket and the one under it. */
const peer = (s: { remoteAddress?: string; remotePort?: number }): string => `${s.remoteAddress}|${s.remotePort}`;

/**
 * Connections that have not yet said what they are (the head of their first request, a TLS handshake): before a
 * token is checked, so anyone's. Counted from when they connect until release() (upgraded, routed) or they close;
 * one over a limit is closed at once, without an answer, so that refusing costs nothing and holds nothing.
 */
export class Pending {
  private readonly opts: PendingOptions;
  private readonly open = new Map<string, { client: string; timer: ReturnType<typeof setTimeout> | null }>();
  private readonly perClient = new Map<string, number>();
  private warned = -Infinity;

  constructor(opts: PendingOptions) {
    this.opts = opts;
  }

  get size(): number {
    return this.open.size;
  }

  /** Counts a new connection; false, and it is destroyed, when it would go over a limit. */
  add(socket: Duplex & { remoteAddress?: string; remotePort?: number }): boolean {
    const client = clientKey(socket.remoteAddress);
    const mine = this.perClient.get(client) ?? 0;
    if (this.open.size >= this.opts.max || mine >= this.opts.perClient) {
      // One line a second at most: a flood would fill the log otherwise.
      if (performance.now() - this.warned >= 1000) {
        this.warned = performance.now();
        const why = mine >= this.opts.perClient ? `${mine} from it` : `${this.open.size} in all`;
        this.opts.log?.(`closed a connection from ${socket.remoteAddress ?? '?'}: ${why} not yet past their first request`);
      }
      socket.destroy();
      return false;
    }
    const key = peer(socket);
    const ms = this.opts.timeoutMs;
    const timer = ms === undefined ? null : setTimeout(() => this.open.has(key) && socket.destroy(), ms);
    (timer as { unref?: () => void } | null)?.unref?.();
    this.open.set(key, { client, timer });
    this.perClient.set(client, mine + 1);
    socket.once('close', () => this.drop(key));
    return true;
  }

  /** It said what it is, or closed: it no longer counts. Either socket of a connection will do (TLS, or the one under it). */
  release(socket: { remoteAddress?: string; remotePort?: number }): void {
    this.drop(peer(socket));
  }

  private drop(key: string): void {
    const e = this.open.get(key);
    if (!e) return;
    this.open.delete(key);
    if (e.timer) clearTimeout(e.timer);
    const n = (this.perClient.get(e.client) ?? 1) - 1;
    if (n > 0) this.perClient.set(e.client, n);
    else this.perClient.delete(e.client);
  }
}

/** Admits WebSocket upgrade requests: token path, origin, limits. */
export class Guard {
  /** The path clients must request: `/<token>/`, or `/`. */
  readonly path: string;
  private readonly origins: Set<string>;
  private readonly maxConnections: number;
  private readonly maxPerClient: number;
  private readonly log: (line: string) => void;
  private readonly sockets = new Set<Duplex>();
  private readonly perClient = new Map<string, number>();

  constructor(opts: GuardOptions) {
    this.path = opts.token === null ? '/' : `/${opts.token}/`;
    this.origins = new Set(opts.origins ?? []);
    this.maxConnections = opts.maxConnections;
    this.maxPerClient = opts.maxPerClient;
    this.log = opts.log ?? (() => {});
  }

  /** WebSockets admitted and still open. */
  get size(): number {
    return this.sockets.size;
  }

  /**
   * Checks an upgrade request. A refused one is answered and closed (false);
   * an admitted socket counts against the limits until it closes.
   */
  admit(req: UpgradeRequest, socket: Duplex): boolean {
    const address = req.socket.remoteAddress ?? '?';
    const client = clientKey(req.socket.remoteAddress);
    const no = (status: number, reason: string): false => {
      this.log(`refused ${address}: ${reason}`);
      refuse(socket, status, reason);
      return false;
    };
    if (!timingSafeEqual(digest(req.url ?? ''), digest(this.path))) return no(404, 'Not Found');
    const origin = req.headers.origin;
    if (origin !== undefined && !this.origins.has('*') && !this.origins.has(origin)) return no(403, 'Origin Not Allowed');
    if (this.sockets.size >= this.maxConnections) return no(503, 'Too Many Connections');
    const mine = this.perClient.get(client) ?? 0;
    if (mine >= this.maxPerClient) return no(503, 'Too Many Connections From Client');
    this.perClient.set(client, mine + 1);
    this.sockets.add(socket);
    socket.once('close', () => {
      this.sockets.delete(socket);
      const n = (this.perClient.get(client) ?? 1) - 1;
      if (n > 0) this.perClient.set(client, n);
      else this.perClient.delete(client);
    });
    return true;
  }

  /** Drops every admitted socket. */
  destroyAll(): void {
    for (const s of this.sockets) s.destroy();
  }
}

// --- command line -------------------------------------------------------------------------

/** Prints a usage error and exits. */
export function usageError(message: string, usage?: string): never {
  console.error(usage ? `${message}\n\n${usage}` : message);
  process.exit(2);
}

/** A --listen value: HOST:PORT ([::1]:PORT for IPv6). */
export function listenAddress(value: string): { host: string; port: number } {
  const m = /^(.*):(\d+)$/.exec(value);
  if (!m) usageError(`--listen: expected HOST:PORT, got ${value}`);
  return { host: m[1].replace(/^\[(.*)\]$/, '$1'), port: Number(m[2]) };
}

/** A positive number given as option `--name`. */
export function positive(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) usageError(`--${name}: not a positive number: ${value}`);
  return n;
}

/** The token: the one given, else from the environment, else a random one; null with `none`. */
export function chooseToken(given: string | undefined, none: boolean): { token: string | null; generated: boolean } {
  if (none) return { token: null, generated: false };
  if (given) return { token: given, generated: false };
  return { token: randomBytes(24).toString('base64url'), generated: true };
}

/** --tls-cert and --tls-key: both (read here) or neither. */
export function tlsFiles(cert: string | undefined, key: string | undefined): { cert: Buffer; key: Buffer } | undefined {
  if ((cert === undefined) !== (key === undefined)) usageError('--tls-cert and --tls-key go together');
  return cert && key ? { cert: readFileSync(cert), key: readFileSync(key) } : undefined;
}
