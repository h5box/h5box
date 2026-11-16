// The portal service worker.
//
// It gives servers running inside a box a URL on the page's own origin:
//
//   /__portal__/<box id>/<port>/<path>
//
// Requests to those URLs never reach the network. The worker finds the page
// that owns the box, which performs the request against the box's TCP port
// and hands back the response with its body as a stream: bytes reach the
// requesting document as the server produces them, and a document that stops
// reading (an aborted fetch, a closed frame) closes the connection in the box.
// Pages loaded through a portal (for example in an iframe) keep working when
// they use absolute paths such as "/style.css": requests made by a portal
// document are routed back to the same portal.
//
// WebSockets never reach a service worker. HTML documents served through a
// portal therefore start with a script element that loads this same file as
// a page script: it then installs a WebSocket replacement (shim.ts) that asks
// this worker for a connection into the box.

import {
  CONNECT_REQUEST,
  OWNER_QUERY,
  PORTAL_PREFIX,
  SHIM_ATTRIBUTE,
  type ConnectOp,
  type ConnectRequest,
  type FetchOp,
  type FetchReply,
  type OwnerQuery,
} from './protocol.ts';
import { installWebSocketShim } from './shim.ts';

/** How long the pages are given to say which of them owns a box. */
const OWNER_TIMEOUT_MS = 10000;
const NOT_RUNNING = 'The box that serves this address is not running (is its page still open?).';
/** Most bytes held back while looking for the place of the shim in a document. */
const PROLOG_LIMIT = 16 * 1024;

interface Target {
  box: string;
  port: number;
  path: string;
}

const encoder = new TextEncoder();

function parse(pathname: string, search: string): Target | null {
  if (!pathname.startsWith(PORTAL_PREFIX)) return null;
  const rest = pathname.slice(PORTAL_PREFIX.length);
  const m = /^([^/]+)\/(\d+)(\/.*)?$/.exec(rest);
  if (!m) return null;
  return { box: m[1], port: Number(m[2]), path: (m[3] ?? '/') + search };
}

function failure(status: number, message: string): Response {
  return new Response(message + '\n', {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

/**
 * Where the shim goes in the start of an HTML document: after a byte order
 * mark, white space, comments and the doctype, so that it neither changes the
 * document's mode nor comes before its doctype. -1: not known yet.
 */
export function shimPosition(bytes: Uint8Array, final: boolean): number {
  let text = '';
  for (const b of bytes.subarray(0, PROLOG_LIMIT)) text += String.fromCharCode(b);
  const end = /^(?:\xef\xbb\xbf)?(?:\s+|<!--[\s\S]*?-->)*(?:<!doctype[^>]*>)?/i.exec(text)?.[0].length ?? 0;
  const next = text.slice(end, end + 9).toLowerCase();
  const unsure = next.startsWith('<!--') || next.startsWith('<!doctype') || '<!doctype'.startsWith(next) || '<!--'.startsWith(next);
  return unsure && !final && bytes.byteLength < PROLOG_LIMIT ? -1 : end;
}

/**
 * Passes a response body through, inserting `shim` near the start of it when
 * given. `done` settles when the body has been read or cancelled.
 */
export function relay(source: ReadableStream<Uint8Array>, shim: Uint8Array | null): { body: ReadableStream<Uint8Array>; done: Promise<void> } {
  const reader = source.getReader();
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  let prolog: Uint8Array | null = shim ? new Uint8Array(0) : null;
  const withShim = (bytes: Uint8Array, at: number): Uint8Array =>
    concat(concat(bytes.subarray(0, at), shim as Uint8Array), bytes.subarray(at));
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        for (;;) {
          let next: ReadableStreamReadResult<Uint8Array>;
          try {
            next = await reader.read();
          } catch (err) {
            finished();
            throw err;
          }
          if (next.done) {
            if (prolog) controller.enqueue(withShim(prolog, shimPosition(prolog, true)));
            controller.close();
            finished();
            return;
          }
          if (!prolog) {
            controller.enqueue(next.value);
            return;
          }
          prolog = concat(prolog, next.value);
          const at = shimPosition(prolog, false);
          if (at >= 0) {
            controller.enqueue(withShim(prolog, at));
            prolog = null;
            return;
          }
        }
      },
      cancel(reason) {
        finished();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return { body, done };
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function startServiceWorker(sw: ServiceWorkerGlobalScope): void {
  // This script, which documents load as the shim: never routed to a box.
  const script = new URL(sw.location.href);
  const shimSrc = script.pathname + script.search;

  /** Documents that were loaded through a portal, by client id. */
  const portalClients = new Map<string, { box: string; port: number }>();

  /** Asks every window whether it owns `box`; resolves with a port to the one that does. */
  async function findOwner(box: string): Promise<MessagePort | null> {
    const windows = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
    return new Promise((resolve) => {
      const ports: MessagePort[] = [];
      let settled = false;
      const settle = (owner: MessagePort | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const p of ports) if (p !== owner) p.close();
        resolve(owner);
      };
      const timer = setTimeout(() => settle(null), windows.length ? OWNER_TIMEOUT_MS : 0);
      for (const client of windows) {
        const channel = new MessageChannel();
        ports.push(channel.port1);
        channel.port1.onmessage = (event: MessageEvent) => {
          if ((event.data as { type?: string } | null)?.type === 'owner') settle(channel.port1);
        };
        const query: OwnerQuery = { type: OWNER_QUERY, box };
        client.postMessage(query, [channel.port2]);
      }
    });
  }

  function shimTag(target: Target, csp: string | null): Uint8Array {
    // A policy with a nonce lets the shim run with the same nonce.
    const nonce = /'nonce-([^']+)'/.exec(csp ?? '')?.[1];
    const attrs = `src="${escapeAttribute(shimSrc)}" ${SHIM_ATTRIBUTE}="${escapeAttribute(`${target.box}/${target.port}`)}"`;
    return encoder.encode(`<script ${attrs}${nonce ? ` nonce="${escapeAttribute(nonce)}"` : ''}></script>`);
  }

  async function forward(event: FetchEvent, target: Target): Promise<Response> {
    const request = event.request;
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const body = hasBody ? new Uint8Array(await request.arrayBuffer()) : null;
    const owner = await findOwner(target.box);
    if (!owner) return failure(502, NOT_RUNNING);
    const replied = new Promise<FetchReply>((resolve) => {
      owner.onmessage = (ev: MessageEvent) => resolve(ev.data as FetchReply);
    });
    const op: FetchOp = {
      type: 'fetch',
      port: target.port,
      request: { method: request.method, path: target.path, headers: [...request.headers], body },
    };
    owner.postMessage(op);
    // The requester gave up: the page closes the connection in the box.
    request.signal?.addEventListener('abort', () => owner.postMessage({ type: 'cancel' }));
    const reply = await replied;
    if (reply.type === 'error') {
      owner.close();
      return failure(502, reply.message);
    }

    const headers = new Headers();
    for (const [name, value] of reply.headers) {
      // The body arrives without its transfer coding (and was asked for uncompressed).
      if (/^(connection|keep-alive|transfer-encoding|content-encoding)$/i.test(name)) continue;
      try {
        headers.append(name, value);
      } catch {
        // Not a header value that fetch accepts.
      }
    }
    // Let the response be embedded by the (cross-origin isolated) box page.
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    const source = reply.body instanceof ReadableStream ? reply.body : (new Response(reply.body as Uint8Array<ArrayBuffer>).body as ReadableStream<Uint8Array>);
    const { status, statusText } = reply;
    const nullBody = status === 204 || status === 205 || status === 304 || request.method === 'HEAD';
    const html = !nullBody && request.mode === 'navigate' && /^\s*text\/html\b/i.test(headers.get('content-type') ?? '');
    const shim = html ? shimTag(target, headers.get('content-security-policy')) : null;
    if (shim) headers.delete('content-length');
    const relayed = nullBody ? null : relay(source, shim);
    const drop = (body: ReadableStream<Uint8Array>): void => void body.cancel().catch(() => {}).then(() => owner.close());
    try {
      const response = new Response(relayed ? relayed.body : null, { status, statusText, headers });
      // Keep the worker alive while the body flows.
      if (relayed) event.waitUntil(relayed.done.then(() => owner.close()));
      else drop(source);
      return response;
    } catch {
      // A status or status text that fetch does not accept.
      drop(relayed ? relayed.body : source);
      return failure(502, `The server in the box answered with status ${status} ${statusText}.`);
    }
  }

  async function connect(request: ConnectRequest, requester: MessagePort): Promise<void> {
    const owner = await findOwner(request.box);
    if (!owner) {
      requester.postMessage({ type: 'error', message: NOT_RUNNING });
      return;
    }
    // The owner answers the requester directly; this worker is out of the way.
    const op: ConnectOp = { type: 'connect', port: request.port, lock: request.lock };
    owner.postMessage(op, [requester]);
    owner.close();
  }

  sw.addEventListener('install', () => {
    void sw.skipWaiting();
  });

  sw.addEventListener('activate', (event) => {
    event.waitUntil(sw.clients.claim());
  });

  sw.addEventListener('message', (event) => {
    const request = event.data as ConnectRequest | null;
    if (request?.type === CONNECT_REQUEST && event.ports[0]) event.waitUntil(connect(request, event.ports[0]));
  });

  sw.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== sw.location.origin || url.pathname === script.pathname) return;

    let target = parse(url.pathname, url.search);
    if (!target) {
      // A request made *by* a portal document for an absolute path.
      let owner = portalClients.get(event.clientId);
      if (!owner && event.request.referrer) {
        const ref = new URL(event.request.referrer);
        const viaReferrer = ref.origin === url.origin ? parse(ref.pathname, '') : null;
        if (viaReferrer) owner = viaReferrer;
      }
      if (!owner) return; // not ours: let the browser handle it normally
      target = { box: owner.box, port: owner.port, path: url.pathname + url.search };
    }

    // Remember documents loaded through a portal so their subresources follow.
    const docClient = event.resultingClientId || (event.request.mode === 'navigate' ? event.clientId : '');
    if (docClient) portalClients.set(docClient, { box: target.box, port: target.port });

    event.respondWith(forward(event, target));
  });
}

// One script, two roles: the service worker itself, or the shim of a portal document.
if (typeof ServiceWorkerGlobalScope === 'function' && globalThis instanceof ServiceWorkerGlobalScope) {
  startServiceWorker(globalThis as unknown as ServiceWorkerGlobalScope);
} else if (typeof document === 'object') {
  installWebSocketShim(document.currentScript);
}
