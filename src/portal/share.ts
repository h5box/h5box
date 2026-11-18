// Public URLs for servers in the box, through a relay that anyone can host
// (relay/ in the h5box repository): box.share(port, { relay }).
//
// The page keeps one WebSocket per relay and registers each shared port on
// it with a secret; the relay answers with the share's URL,
// https://<id>.<its domain>/, and carries every connection made to that URL
// over the WebSocket as a stream of the tunnel (tunnel.ts). The page
// connects each stream to the shared port in the box (as box.connect does),
// and only to a port it shared: the relay cannot reach any other.
//
// The id is derived from the secret (shareId), which only the page and the
// relay know: when the WebSocket drops, the page reconnects (with backoff)
// and registers the same secret, so the URL stays the same, and nobody else
// can take it over. What the page sends the relay is not the share's secret
// itself but an HMAC of the relay's host with it, so a secret used with two
// relays does not let one of them claim the URL at the other.

import { E } from '../shared/errno.ts';
import { WISP_INVALID, WISP_NETWORK_ERROR, WISP_REFUSED, WISP_VOLUNTARY, wispUrl } from '../shared/wisp.ts';
import { H5BoxError, type KernelLink } from '../api/link.ts';
import { Tunnel, shareId, type ControlMessage, type Endpoint } from './tunnel.ts';

export interface ShareOptions {
  /**
   * The relay's URL as its operator gives it (wss:, or https:, ws:, http:),
   * the path holding its token; relative URLs are resolved against the page.
   */
  relay: string | URL;
  /**
   * Names the share: the same secret gives the same URL, also in a later
   * page (at least 22 characters, unguessable). Default: a new random one,
   * see PortalShare.secret.
   */
  secret?: string;
}

export type ShareState = 'online' | 'offline' | 'closed';

/** A port of the box, reachable by anyone at `url` while the share is open. */
export interface PortalShare {
  readonly port: number;
  /** The public URL: https://<id>.<the relay's domain>/. */
  readonly url: string;
  /** Pass it to share() again (after a reload, say) to get the same URL. */
  readonly secret: string;
  /**
   * "online": the relay forwards connections; "offline": the connection to
   * the relay dropped and the page is reconnecting; "closed": for good (by
   * close(), or claimed by another page with the same secret).
   */
  readonly state: ShareState;
  /** Called when `state` changes, with the reason. */
  onStatus(listener: (state: ShareState, reason: string) => void): void;
  /** Stops sharing: the URL stops working and open connections are closed. */
  close(): void;
}

/** How often the page shows the relay it is there, and how long it trusts a silent relay. */
const PING_MS = 30000;
const SILENCE_MS = 75000;
/** Reconnection delays: doubling from the first to the last. */
const RETRY_FIRST_MS = 1000;
const RETRY_LAST_MS = 30000;

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** The secret the relay gets: an HMAC of its host, keyed with the share's secret. */
async function relaySecret(secret: string, host: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`h5box share\n${host}`))));
}

function unref(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

/** A connection into the box (KernelService.connectPort) as an end of a tunnel stream. */
function boxEndpoint(link: KernelLink, id: number): Endpoint {
  return {
    read: (max) => link.call<Uint8Array>('streamRead', id, max),
    write: async (data) => {
      await link.call('streamWrite', id, data);
    },
    end: () => void link.call('streamShutdown', id).catch(() => {}),
    close: () => void link.call('streamClose', id).catch(() => {}),
  };
}

/** The shares of one box, grouped by relay. */
export class Shares {
  private readonly link: KernelLink;
  private readonly relays = new Map<string, RelayConnection>();

  constructor(link: KernelLink) {
    this.link = link;
  }

  async share(port: number, options: ShareOptions): Promise<PortalShare> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new H5BoxError(`not a TCP port: ${port}`, E.INVAL);
    const url = wispUrl(options.relay, (globalThis as { location?: { href: string } }).location?.href);
    const secret = options.secret ?? base64url(crypto.getRandomValues(new Uint8Array(32)));
    if (secret.length < 22) throw new H5BoxError('a share secret has at least 22 characters', E.INVAL);
    const wire = await relaySecret(secret, new URL(url).host);
    const share = new Share(port, secret, wire, await shareId(wire));
    let relay = this.relays.get(url);
    if (!relay) {
      relay = new RelayConnection(this.link, url, () => this.relays.delete(url));
      this.relays.set(url, relay);
    }
    return relay.add(share);
  }

  /** Closes every share (the box is shutting down). */
  close(): void {
    for (const relay of [...this.relays.values()]) relay.close();
  }
}

class Share implements PortalShare {
  readonly port: number;
  readonly secret: string;
  /** What the relay gets (relaySecret) and the id it derives. */
  readonly wire: string;
  readonly id: string;
  url = '';
  state: ShareState = 'offline';
  /** Settles share(): until the relay first accepts the share, a failure rejects it. */
  pending: { resolve(): void; reject(err: Error): void } | null = null;
  remove: () => void = () => {};
  private readonly listeners: ((state: ShareState, reason: string) => void)[] = [];

  constructor(port: number, secret: string, wire: string, id: string) {
    this.port = port;
    this.secret = secret;
    this.wire = wire;
    this.id = id;
  }

  onStatus(listener: (state: ShareState, reason: string) => void): void {
    this.listeners.push(listener);
  }

  close(): void {
    this.remove();
  }

  status(state: ShareState, reason: string): void {
    if (state === this.state || this.state === 'closed') return;
    this.state = state;
    for (const l of this.listeners) l(state, reason);
  }

  fail(err: Error): void {
    this.pending?.reject(err);
    this.pending = null;
  }
}

/** One WebSocket to a relay, with the shares registered on it. */
class RelayConnection {
  private readonly link: KernelLink;
  private readonly url: string;
  private readonly done: () => void;
  private readonly shares = new Map<string, Share>();
  private ws: WebSocket | null = null;
  private tunnel: Tunnel | null = null;
  private retryMs = RETRY_FIRST_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  /** When the relay last sent anything. */
  private heard = 0;

  constructor(link: KernelLink, url: string, done: () => void) {
    this.link = link;
    this.url = url;
    this.done = done;
  }

  add(share: Share): Promise<PortalShare> {
    if (this.shares.has(share.id)) throw new H5BoxError(`port ${share.port} is already shared with this secret`, E.EXIST);
    this.shares.set(share.id, share);
    share.remove = () => this.remove(share);
    const registered = new Promise<PortalShare>((resolve, reject) => {
      share.pending = { resolve: () => resolve(share), reject };
    });
    if (this.ws?.readyState === 1) this.register(share);
    else if (!this.ws) this.open();
    return registered;
  }

  /** Closes every share and the WebSocket. */
  close(): void {
    for (const share of [...this.shares.values()]) this.remove(share);
  }

  private remove(share: Share, reason = 'closed'): void {
    if (this.shares.get(share.id) !== share) return;
    this.shares.delete(share.id);
    share.fail(new H5BoxError('the share was closed', E.CANCELED));
    this.send({ type: 'unshare', id: share.id });
    this.tunnel?.abort(share.id, WISP_VOLUNTARY);
    share.status('closed', reason);
    if (this.shares.size > 0) return;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.disconnect();
    this.done();
  }

  private send(msg: ControlMessage): void {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  private register(share: Share): void {
    this.send({ type: 'share', secret: share.wire, port: share.port });
  }

  private open(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      return this.dropped(String((err as Error)?.message ?? err));
    }
    ws.binaryType = 'arraybuffer';
    const tunnel = new Tunnel({
      send: (p) => {
        if (ws.readyState === 1) ws.send(p);
      },
      accept: (host, port) => this.accept(host, port),
    });
    this.ws = ws;
    this.tunnel = tunnel;
    ws.onopen = () => {
      this.heard = performance.now();
      tunnel.start();
      for (const share of this.shares.values()) this.register(share);
      this.pingTimer = setInterval(() => this.ping(), PING_MS);
      unref(this.pingTimer);
    };
    ws.onmessage = (ev: MessageEvent) => {
      this.heard = performance.now();
      try {
        if (typeof ev.data === 'string') this.control(JSON.parse(ev.data) as ControlMessage);
        else tunnel.receive(new Uint8Array(ev.data as ArrayBuffer));
      } catch (err) {
        this.dropped(`the relay broke the protocol (${(err as Error).message})`);
      }
    };
    // Some hosts (Node 22) report a failed WebSocket with "error" and no "close".
    ws.onerror = ws.onclose = () => this.dropped('the connection to the relay closed');
  }

  private ping(): void {
    if (performance.now() - this.heard > SILENCE_MS) this.dropped('the relay stopped answering');
    else this.send({ type: 'ping' });
  }

  private control(msg: ControlMessage): void {
    const share = 'id' in msg ? this.shares.get(msg.id) : undefined;
    if (!share) return;
    if (msg.type === 'shared') {
      // The page may show it as a link: nothing but http: and https:.
      if (!/^https?:$/.test(new URL(msg.url).protocol)) throw new Error(`a share URL ${msg.url}`);
      share.url = msg.url;
      this.retryMs = RETRY_FIRST_MS;
      share.status('online', 'shared');
      share.pending?.resolve();
      share.pending = null;
    } else if (msg.type === 'refused') {
      if (!share.pending) return share.status('offline', msg.reason);
      share.fail(new H5BoxError(`the relay refused to share port ${share.port}: ${msg.reason}`, E.ACCES));
      this.remove(share);
    } else if (msg.type === 'unshared') {
      // Claimed by another connection with the same secret: it has the URL now.
      this.remove(share, msg.reason);
    }
  }

  /** A stream the relay opened: a connection to a shared port, and only to one. */
  private async accept(host: string, port: number): Promise<Endpoint | number> {
    const share = this.shares.get(host);
    if (!share || share.state !== 'online' || share.port !== port) return WISP_INVALID;
    try {
      return boxEndpoint(this.link, await this.link.call<number>('connectPort', port));
    } catch (err) {
      return (err as H5BoxError).code === 'ECONNREFUSED' ? WISP_REFUSED : WISP_NETWORK_ERROR;
    }
  }

  private disconnect(): void {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      ws.close();
    }
    this.tunnel?.close();
    this.tunnel = null;
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  /** The WebSocket is gone: shares go offline, and the page reconnects while it has any. */
  private dropped(reason: string): void {
    this.disconnect();
    for (const share of [...this.shares.values()]) {
      if (!share.pending) {
        share.status('offline', reason);
        continue;
      }
      // It was never shared: share() fails.
      this.shares.delete(share.id);
      share.fail(new H5BoxError(`cannot share port ${share.port}: ${reason}`, E.CONNREFUSED));
    }
    if (this.shares.size === 0) {
      this.done();
      return;
    }
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => this.open(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, RETRY_LAST_MS);
  }
}
