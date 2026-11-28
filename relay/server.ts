// The h5box relay: public URLs for servers in boxes. A page that shares a
// port (box.share) keeps one WebSocket to the relay; anyone may then open
// the share's URL, https://<id>.<domain>/, and the relay carries the
// connection over that WebSocket to the box, as a stream of the tunnel
// (src/portal/tunnel.ts: Wisp packets with the roles turned around).
//
// One listening socket serves everything. The head of the first request on
// a connection is read (bounded in size and time) and routes it by its Host:
//
//   <id>.<domain>  a share: the head and everything after it, both ways, go
//                  through the tunnel unchanged, so keep-alive, chunked and
//                  streamed responses, server-sent events and WebSocket
//                  upgrades work without the relay understanding them; an
//                  unknown id is answered 404;
//   anything else  the control endpoint: a WebSocket at /<token>/ for pages,
//                  with the gateway's checks (token, browser origins, limits:
//                  src/node/guard.ts); any other request is answered 404.
//
// Each share is an origin of its own, so browsers keep shares apart. The
// relay never opens a connection itself: it is not a proxy. Ids are never
// logged in full.

import { createServer as createTcpServer, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { WebSocketServer, type WebSocket } from 'ws';
import { Guard, Pending, checkToken, refuse } from '../src/node/guard.ts';
import {
  SECRET_PATTERN,
  SHARE_ID_LENGTH,
  TUNNEL_CREDIT,
  TUNNEL_DATA,
  Tunnel,
  TunnelError,
  shareId,
  type ControlMessage,
  type Endpoint,
} from '../src/portal/tunnel.ts';
import { WISP_REFUSED, WISP_VOLUNTARY } from '../src/shared/wisp.ts';

export interface RelayOptions {
  /** Address to listen on. Default 127.0.0.1 (put a TLS proxy in front, or give `tls`). */
  host?: string;
  /** Port to listen on (0: any free port). Default 8091. */
  port?: number;
  /** Serve https: and wss: with this certificate (for the domain and *.domain) and key, PEM. */
  tls?: { cert: string | Buffer; key: string | Buffer };
  /**
   * Where shares are published: a share's URL is <protocol>//<id>.<host>/ of
   * this URL, whose host must be a domain name. Default: http(s)://localhost:<port>.
   */
  publicUrl?: string;
  /** The token, the first path segment pages must use. null: none (only behind something that authenticates). */
  token: string | null;
  /** Browser origins allowed to share ("*": any). Clients that send no Origin (not browsers) need only the token. Default: none. */
  origins?: string[];
  /** Pages connected at once (control WebSockets), in all and per client address. Default 256 and 16. */
  maxClients?: number;
  maxPerClient?: number;
  /** Shares per page connection. Default 8. */
  maxShares?: number;
  /** Public connections to shares at once (routed; those still sending their first request are maxPending's). Default 512. */
  maxConnections?: number;
  /**
   * Connections still sending the head of their first request, or refused and going (before anything is checked:
   * anyone's), at once in all and per client address (an IPv6 /64): default 128 and 32; more are closed at once. A
   * browser sends a request as it connects, so a connection is here for milliseconds; 32 is several browsers behind one
   * address opening a page's connections (at most 6 each). Pages' connections to the control endpoint pass here too,
   * apart from the shares' maxConnections, so that full shares do not keep pages out. Behind a reverse proxy every
   * client has the proxy's address: give it maxPerClient and maxPendingPerClient as large as maxClients and maxPending.
   */
  maxPending?: number;
  maxPendingPerClient?: number;
  /** Public connections at once to one share. Default 64. */
  maxPerShare?: number;
  /** Largest head of a first request. Default 16 KiB. */
  maxHeaderBytes?: number;
  /** Time a public connection has to send the head of its first request. Default 10 s. */
  headTimeoutMs?: number;
  /** Closes a public connection with no traffic for this long. Default 10 minutes. */
  idleTimeoutMs?: number;
  /** How often pages are pinged; one that missed a ping is dropped. Default 30 s. */
  heartbeatMs?: number;
  /** Receives a line for each share and each refusal. */
  log?: (line: string) => void;
}

export interface Relay {
  /** The URL pages connect to (ws: or wss: on the public host), token included. */
  readonly url: string;
  /** Shares are published under this URL's host. */
  readonly publicUrl: string;
  readonly port: number;
  /** Shares registered now. */
  readonly shares: number;
  /** Public connections to shares open now. */
  readonly connections: number;
  /** Connections not yet routed (or refused and going) now (RelayOptions.maxPending). */
  readonly pending: number;
  /** Pages connected now. */
  readonly clients: number;
  /** Bytes waiting now to go out to pages, all of them (at most MAX_BACKLOG and a DATA per stream each). */
  readonly backlog: number;
  /** Stops listening and drops every connection. */
  close(): Promise<void>;
}

/** Bytes read from a public connection ahead of the tunnel before reading pauses. */
const HIGH_WATER = 64 * 1024;
/**
 * Bytes waiting to go out to a page beyond which its streams stop reading their visitors (TunnelOptions.room), until
 * it is below again (looked at every ROOM_POLL_MS): one stream's whole credit (TUNNEL_CREDIT x TUNNEL_DATA), so one
 * stream still moves a full credit per round trip while a page keeps up. A page that does not read then holds the relay
 * to this plus at most one DATA per stream that had read before (each checks before it reads), whatever credit it
 * gives; its visitors' connections stop at TCP.
 */
export const MAX_BACKLOG = TUNNEL_CREDIT * TUNNEL_DATA;
const ROOM_POLL_MS = 10;
/** How long a refused connection may take to go away by itself. */
const LINGER_MS = 5000;
const EMPTY = new Uint8Array(0);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** An id as it may be logged. */
const short = (id: string): string => `${id.slice(0, 6)}…`;

interface RequestHead {
  method: string;
  url: string;
  headers: Record<string, string>;
}

/** Parses a request head (without its blank line), or null if it is malformed. */
function parseHead(text: string): RequestHead | null {
  const [first, ...lines] = text.split('\r\n');
  const m = /^(\S+) (\S+) HTTP\/1\.[01]$/.exec(first);
  if (!m || !TOKEN.test(m[1])) return null;
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).toLowerCase();
    // No folded lines, no space before the colon, one Host.
    if (colon <= 0 || !TOKEN.test(name) || (name === 'host' && 'host' in headers)) return null;
    const value = line.slice(colon + 1).trim();
    headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
  }
  return { method: m[1], url: m[2], headers };
}

/** Closes a connection after a refusal; what the client still sends is ignored. */
function linger(socket: Socket): void {
  socket.resume();
  setTimeout(() => socket.destroy(), LINGER_MS).unref();
}

/** Answers a connection with an error and closes it. */
function turnAway(socket: Socket, status: number, reason: string, body: string): void {
  refuse(socket, status, reason, body);
  linger(socket);
}

/** A public connection, as an end of a tunnel stream. */
class Visitor implements Endpoint {
  private readonly socket: Socket;
  private readonly queue: Buffer[] = [];
  private queued = 0;
  /** 'end': the visitor sent all it will; 'broken': the connection went without that. */
  private state: 'open' | 'end' | 'broken' = 'open';
  private wake: (() => void) | null = null;
  /** Something was sent back. */
  private answered = false;
  /** Called when the connection goes away without its end (reset, idle): the stream may be waiting for credit. */
  onBroken: () => void = () => {};

  constructor(socket: Socket, first: Buffer) {
    this.socket = socket;
    this.push(first);
    socket.on('data', (chunk: Buffer) => this.push(chunk));
    socket.on('end', () => this.settle('end'));
    socket.on('close', () => this.settle('broken'));
    socket.resume();
  }

  private push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.queue.push(chunk);
    this.queued += chunk.length;
    if (this.queued >= HIGH_WATER) this.socket.pause();
    this.poke();
  }

  private settle(state: 'end' | 'broken'): void {
    if (this.state !== 'open') return;
    this.state = state;
    this.poke();
    if (state === 'broken') this.onBroken();
  }

  private poke(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  async read(max: number): Promise<Uint8Array> {
    while (this.queue.length === 0 && this.state === 'open') await new Promise<void>((resolve) => (this.wake = resolve));
    const chunk = this.queue.shift();
    if (!chunk) {
      if (this.state === 'broken') throw new Error('the connection broke');
      return EMPTY;
    }
    if (chunk.length > max) this.queue.unshift(chunk.subarray(max));
    const out = chunk.subarray(0, max);
    this.queued -= out.length;
    if (this.queued < HIGH_WATER / 2 && this.state === 'open') this.socket.resume();
    return out;
  }

  write(data: Uint8Array): Promise<void> {
    this.answered = true;
    return new Promise((resolve, reject) => {
      if (!this.socket.writable) return reject(new Error('the connection is closed'));
      this.socket.write(data, (err) => (err ? reject(err) : resolve()));
    });
  }

  end(): void {
    this.socket.end();
  }

  close(reason?: number): void {
    this.state = this.state === 'open' ? 'broken' : this.state;
    this.poke();
    // Both directions ended: the socket closes once its last bytes are out.
    if (reason === undefined) return void this.socket.end();
    if (this.answered || !this.socket.writable) return void this.socket.destroy();
    // Nothing came back from the box: tell the visitor why, in HTTP.
    const why = reason === WISP_REFUSED ? 'nothing is listening on the shared port in the box\n' : 'the box closed the connection\n';
    turnAway(this.socket, 502, 'Bad Gateway', why);
  }
}

interface Client {
  readonly ws: WebSocket;
  readonly address: string;
  readonly tunnel: Tunnel;
  /** Ids this page registered (and still holds). */
  readonly shares: Set<string>;
  alive: boolean;
}

export async function startRelay(opts: RelayOptions): Promise<Relay> {
  checkToken(opts.token, 'startRelay');
  const host = opts.host ?? '127.0.0.1';
  const maxShares = opts.maxShares ?? 8;
  const maxConnections = opts.maxConnections ?? 512;
  const maxPerShare = opts.maxPerShare ?? 64;
  const maxHeaderBytes = opts.maxHeaderBytes ?? 16 * 1024;
  const headTimeoutMs = opts.headTimeoutMs ?? 10000;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 600000;
  const log = opts.log ?? (() => {});
  const maxClients = opts.maxClients ?? 256;
  const guard = new Guard({ token: opts.token, origins: opts.origins, maxConnections: maxClients, maxPerClient: opts.maxPerClient ?? 16, log });
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: 5 + TUNNEL_DATA });

  const clients = new Set<Client>();
  const shares = new Map<string, { client: Client; port: number }>();
  /** Public connections, and how many each share has. */
  const visitors = new Set<Socket>();
  /** Every public connection, routed or not, for close(). */
  const everyone = new Set<Socket>();
  const perShare = new Map<string, number>();
  /** Set once the port is known: the URL shares are published under, and the Host of a share. */
  let publicBase: URL;
  let sharePattern = /$^/;

  const send = (client: Client, msg: ControlMessage): void => {
    if (client.ws.readyState === 1) client.ws.send(JSON.stringify(msg));
  };

  const control = async (client: Client, text: string): Promise<void> => {
    const msg = JSON.parse(text) as Partial<{ type: string; secret: unknown; port: unknown; id: unknown }>;
    if (msg.type === 'ping') return send(client, { type: 'pong' });
    if (msg.type === 'unshare') {
      const id = String(msg.id);
      if (shares.get(id)?.client !== client) return;
      shares.delete(id);
      client.shares.delete(id);
      // Its connections go with it here too, whatever the page does about them.
      client.tunnel.abort(id, WISP_VOLUNTARY);
      return log(`share ${short(id)} closed`);
    }
    if (msg.type !== 'share') return;
    const { secret, port } = msg;
    if (typeof secret !== 'string' || !SECRET_PATTERN.test(secret) || typeof port !== 'number' || !(port >= 1 && port <= 65535)) {
      throw new TunnelError('a malformed share message');
    }
    if (!client.tunnel.ready) throw new TunnelError('a share before the initial CONTINUE');
    const id = await shareId(secret);
    if (client.ws.readyState !== 1) return;
    const held = shares.get(id);
    if (held?.client !== client && client.shares.size >= maxShares) {
      return send(client, { type: 'refused', id, reason: `at most ${maxShares} shares per connection` });
    }
    if (held && held.client !== client) {
      // Only the page with the secret can make this id: it reconnected, or opened another tab.
      held.client.shares.delete(id);
      held.client.tunnel.abort(id, WISP_VOLUNTARY);
      send(held.client, { type: 'unshared', id, reason: 'claimed by another connection' });
      log(`share ${short(id)} claimed by ${client.address}`);
    } else if (!held) {
      log(`share ${short(id)} (port ${port} in the box) from ${client.address}`);
    }
    shares.set(id, { client, port });
    client.shares.add(id);
    send(client, { type: 'shared', id, url: `${publicBase.protocol}//${id}.${publicBase.host}/` });
  };

  wss.on('connection', (ws: WebSocket, address: string) => {
    // Streams waiting for the page to take what was sent (TunnelOptions.room); they go on as well once it is closed.
    let waiting: (() => void)[] = [];
    let poll: ReturnType<typeof setInterval> | null = null;
    const full = (): boolean => ws.readyState === 1 && ws.bufferedAmount > MAX_BACKLOG;
    const room = (): Promise<void> | null => {
      if (!full()) return null;
      poll ??= setInterval(() => {
        if (full()) return;
        clearInterval(poll as ReturnType<typeof setInterval>);
        poll = null;
        const go = waiting;
        waiting = [];
        for (const resolve of go) resolve();
      }, ROOM_POLL_MS);
      return new Promise((resolve) => waiting.push(resolve));
    };
    const client: Client = {
      ws,
      address,
      tunnel: new Tunnel({
        send: (p) => {
          if (ws.readyState === 1) ws.send(p);
        },
        room,
      }),
      shares: new Set(),
      alive: true,
    };
    clients.add(client);
    client.tunnel.start();
    // In order: a share is registered before the next message is looked at.
    let queue = Promise.resolve();
    const broken = (err: unknown): void => {
      log(`dropped ${address}: ${(err as Error).message}`);
      ws.close(1002, 'protocol error');
    };
    ws.on('message', (data: Buffer, binary: boolean) => {
      if (!binary) {
        queue = queue.then(() => control(client, String(data))).catch(broken);
        return;
      }
      try {
        client.tunnel.receive(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      } catch (err) {
        broken(err);
      }
    });
    ws.on('pong', () => (client.alive = true));
    ws.on('error', () => {});
    ws.on('close', () => {
      clients.delete(client);
      for (const id of client.shares) {
        if (shares.get(id)?.client !== client) continue;
        shares.delete(id);
        log(`share ${short(id)} gone with its page`);
      }
      client.tunnel.close();
    });
  });

  /** Routes a public connection once the head of its first request is in. */
  const route = (socket: Socket, head: RequestHead, bytes: Buffer, end: number): void => {
    const id = sharePattern.exec(head.headers.host ?? '')?.[1]?.toLowerCase();
    if (id === undefined) {
      // The control endpoint. The guard counts what it admits.
      if ((head.headers.upgrade ?? '').toLowerCase() !== 'websocket') return turnAway(socket, 404, 'Not Found', 'not found\n');
      if (!guard.admit({ url: head.url, headers: head.headers, socket }, socket)) return linger(socket);
      const req = { method: head.method, url: head.url, headers: head.headers };
      pending.release(socket);
      wss.handleUpgrade(req as never, socket, bytes.subarray(end), (ws) => wss.emit('connection', ws, socket.remoteAddress ?? '?'));
      socket.resume();
      return;
    }
    const share = shares.get(id);
    if (!share) return turnAway(socket, 404, 'Not Found', 'no such share\n');
    if (visitors.size >= maxConnections) return turnAway(socket, 503, 'Service Unavailable', 'too many connections\n');
    const open = perShare.get(id) ?? 0;
    if (open >= maxPerShare) {
      log(`refused a connection to ${short(id)}: ${open} open`);
      return turnAway(socket, 503, 'Service Unavailable', 'too many connections to this share\n');
    }
    perShare.set(id, open + 1);
    // Routed: it counts as a share's now, no longer as one still to say where it goes.
    pending.release(socket);
    visitors.add(socket);
    socket.once('close', () => {
      visitors.delete(socket);
      const n = (perShare.get(id) ?? 1) - 1;
      if (n > 0) perShare.set(id, n);
      else perShare.delete(id);
    });
    socket.setTimeout(idleTimeoutMs, () => socket.destroy());
    const tunnel = share.client.tunnel;
    const visitor = new Visitor(socket, bytes);
    const stream = tunnel.open(id, share.port, visitor);
    visitor.onBroken = () => tunnel.reset(stream);
  };

  /** A new connection: the head of its first request decides where it goes. */
  const accept = (socket: Socket): void => {
    socket.on('error', () => {});
    // Over pending's limits (counted as it connected, below), it is gone already.
    if (socket.destroyed) return;
    everyone.add(socket);
    socket.once('close', () => everyone.delete(socket));
    let buffered: Buffer = Buffer.alloc(0);
    let done = false;
    const finish = (): void => {
      done = true;
      socket.off('data', onData);
      socket.off('timeout', onTimeout);
      socket.off('end', onEnd);
      socket.setTimeout(0);
      socket.pause();
    };
    const onData = (chunk: Buffer): void => {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end < 0 && buffered.length <= maxHeaderBytes) return;
      finish();
      if (end < 0 || end + 4 > maxHeaderBytes) return turnAway(socket, 431, 'Request Header Fields Too Large', 'request head too large\n');
      const head = parseHead(buffered.subarray(0, end).toString('latin1'));
      if (!head) return turnAway(socket, 400, 'Bad Request', 'malformed request\n');
      route(socket, head, buffered, end + 4);
    };
    const onTimeout = (): void => {
      if (done) return;
      finish();
      turnAway(socket, 408, 'Request Timeout', 'no request\n');
    };
    const onEnd = (): void => {
      finish();
      socket.destroy();
    };
    socket.on('data', onData);
    socket.on('timeout', onTimeout);
    socket.once('end', onEnd);
    socket.setTimeout(headTimeoutMs);
  };

  const server: Server = opts.tls
    ? createTlsServer({
        cert: opts.tls.cert,
        key: opts.tls.key,
        // One connection, one share: HTTP/2 would let a browser coalesce shares onto one connection.
        ALPNProtocols: ['http/1.1'],
        handshakeTimeout: headTimeoutMs,
        allowHalfOpen: true,
      })
    : createTcpServer({ allowHalfOpen: true });
  // Every connection counts from when it connects (a TLS one through its handshake) until it is routed or gone; a
  // refused one (turnAway(), linger()) until it is gone.
  const maxPending = opts.maxPending ?? 128;
  const pending = new Pending({ max: maxPending, perClient: opts.maxPendingPerClient ?? 32, log });
  server.on('connection', (socket: Socket) => void pending.add(socket));
  server.on(opts.tls ? 'secureConnection' : 'connection', accept);
  server.on('tlsClientError', (_err: Error, socket: Socket) => socket.destroy());
  // Everything at once, handshakes included, is bounded too.
  server.maxConnections = maxConnections + maxClients + maxPending;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 8091, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  publicBase = new URL(opts.publicUrl ?? `${opts.tls ? 'https' : 'http'}://localhost:${port}`);
  const domain = publicBase.hostname;
  sharePattern = new RegExp(`^([a-z2-7]{${SHARE_ID_LENGTH}})\\.${domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?::\\d+)?$`, 'i');
  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }, opts.heartbeatMs ?? 30000);
  heartbeat.unref();

  return {
    url: `${publicBase.protocol === 'https:' ? 'wss' : 'ws'}://${publicBase.host}${guard.path}`,
    publicUrl: publicBase.href,
    port,
    get shares() {
      return shares.size;
    },
    get connections() {
      return visitors.size;
    },
    get pending() {
      return pending.size;
    },
    get clients() {
      return guard.size;
    },
    get backlog() {
      let n = 0;
      for (const c of clients) n += c.ws.bufferedAmount;
      return n;
    },
    close: async () => {
      clearInterval(heartbeat);
      for (const c of clients) c.ws.terminate();
      guard.destroyAll();
      for (const s of visitors) s.destroy();
      for (const s of everyone) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
