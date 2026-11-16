// The WebSocket shim of documents loaded through a portal.
//
// Service workers never see WebSocket connections, so the portal service
// worker puts a script element at the start of every HTML document it serves
// that runs this (the worker's own script, see sw.ts). It replaces
// window.WebSocket: a URL on the page's own origin, which is where a portal
// document's server lives, is opened in the box instead, over a connection
// that the page owning the box opens and hands over through the service
// worker. Any other URL gets the browser's WebSocket. The connection closes
// when the socket does, or when the document goes away.
//
// Not covered: workers started by the document (they keep the browser's
// WebSocket), documents that are not HTML (an SVG image, a PDF), and pages
// whose Content-Security-Policy blocks the script (unless it allows the page's
// origin, or uses a nonce, which the script element then carries).

import {
  CONNECT_REQUEST,
  PORTAL_PREFIX,
  SHIM_ATTRIBUTE,
  type ConnectReply,
  type ConnectRequest,
} from './protocol.ts';
import { BoxWebSocket, type ByteDuplex } from './websocket.ts';

interface Route {
  box: string;
  port: number;
  path: string;
  url: string;
}

/**
 * Asks the page owning `box`, through the service worker, for a connection to
 * `port`. The document holds a Web Lock while it uses the connection: the
 * page closes the connection when the lock is released, by close() or by the
 * document going away.
 */
async function connectThroughPortal(box: string, port: number): Promise<ByteDuplex> {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) throw new Error('this document is not controlled by the portal service worker');
  const lock = `h5box-portal-connection:${crypto.randomUUID()}`;
  let release!: () => void;
  await new Promise<void>((granted) => {
    void navigator.locks.request(lock, () => {
      granted();
      return new Promise<void>((resolve) => (release = resolve));
    });
  });
  const channel = new MessageChannel();
  const reply = await new Promise<ConnectReply>((resolve) => {
    channel.port1.onmessage = (event: MessageEvent) => resolve(event.data as ConnectReply);
    const request: ConnectRequest = { type: CONNECT_REQUEST, box, port, lock };
    worker.postMessage(request, [channel.port2]);
  });
  channel.port1.close();
  if (reply.type !== 'connected') {
    release();
    throw new Error(reply.message);
  }
  return { readable: reply.readable, writable: reply.writable, close: release };
}

/** Installs the shim for the document that `script` (the injected element) belongs to. */
export function installWebSocketShim(script: Element | null): void {
  const m = /^([^/]+)\/(\d+)$/.exec(script?.getAttribute(SHIM_ATTRIBUTE) ?? '');
  const Native = globalThis.WebSocket;
  if (!m || !Native) return;
  const home = { box: m[1], port: Number(m[2]) };
  const portalPath = new RegExp(`^${PORTAL_PREFIX}([^/]+)/(\\d+)(/.*)?$`);

  /** Where a WebSocket URL leads, if it is served by a box. */
  const route = (url: string | URL): Route | null => {
    let u: URL;
    try {
      u = new URL(String(url), document.baseURI);
    } catch {
      return null;
    }
    if (u.protocol === 'http:') u.protocol = 'ws:';
    else if (u.protocol === 'https:') u.protocol = 'wss:';
    // Other schemes and fragments: the browser's WebSocket reports the error.
    if ((u.protocol !== 'ws:' && u.protocol !== 'wss:') || u.host !== location.host || u.hash) return null;
    const p = portalPath.exec(u.pathname);
    if (p) return { box: p[1], port: Number(p[2]), path: (p[3] ?? '/') + u.search, url: u.href };
    // An absolute path: the document's own portal, as for its other requests.
    return { ...home, path: u.pathname + u.search, url: u.href };
  };

  const headers = (): [string, string][] => {
    const list: [string, string][] = [['Origin', location.origin]];
    try {
      if (document.cookie) list.push(['Cookie', document.cookie]);
    } catch {
      // Sandboxed documents have no cookies.
    }
    return list;
  };

  const PortalWebSocket = function (url: string | URL, protocols?: string | string[]): object {
    if (!new.target) throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator.");
    const to = route(url);
    if (!to) return Reflect.construct(Native, protocols === undefined ? [url] : [url, protocols], new.target);
    return new BoxWebSocket(() => connectThroughPortal(to.box, to.port), {
      url: to.url,
      host: `localhost:${to.port}`,
      path: to.path,
      protocols,
      headers: headers(),
    });
  };
  PortalWebSocket.prototype = Native.prototype;
  for (const name of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'] as const) {
    Object.defineProperty(PortalWebSocket, name, { value: Native[name], enumerable: true });
  }
  Object.defineProperty(PortalWebSocket, Symbol.hasInstance, {
    value: (value: unknown) => value instanceof Native || value instanceof BoxWebSocket,
  });
  Object.defineProperty(globalThis, 'WebSocket', { value: PortalWebSocket, writable: true, configurable: true });
}
