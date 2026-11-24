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
// A package (docs/app-packages.md) has no server: a WebSocket to its addresses
// (in its documents, the page's own origin without a port's prefix) fails as
// one that nothing accepts.
//
// Not covered: workers started by the document (they keep the browser's
// WebSocket), documents that are not HTML (an SVG image, a PDF), and pages
// whose Content-Security-Policy blocks the script (unless it allows the page's
// origin, or uses a nonce, which the script element then carries).

import { CONNECT_REQUEST, PORTAL_PREFIX, portalAt, type ConnectReply, type ConnectRequest, type Portal } from './protocol.ts';
import { BoxWebSocket, type ByteDuplex } from './websocket.ts';

type Route = Portal & { path: string; url: string };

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

/** Installs the shim in a document served by `home`, the portal of a box's port or package. */
export function installWebSocketShim(home: Portal): void {
  const Native = globalThis.WebSocket;
  if (!Native) return;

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
    const p = u.pathname.startsWith(PORTAL_PREFIX) ? portalAt(u.pathname.slice(PORTAL_PREFIX.length)) : null;
    // An absolute path: the document's own portal, as for its other requests.
    return { ...(p ? p.portal : home), path: (p ? p.path : u.pathname) + u.search, url: u.href };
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
    const connect = (): Promise<ByteDuplex> =>
      to.app === undefined ? connectThroughPortal(to.box, to.port) : Promise.reject(new Error(`${to.url}: package ${to.app} has no server`));
    return new BoxWebSocket(connect, {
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
