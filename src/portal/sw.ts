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
// document (or its workers) are routed back to the same portal, and so are
// navigations that a prefixed document starts (by their referrer). Any other
// navigation without the prefix belongs to the site itself.
//
// HTML documents served through a portal start with a script element that
// loads this same file as a page script. It installs a WebSocket replacement
// (shim.ts), since WebSockets never reach a service worker, and keeps
// front-end routes at the root (routing.ts).
//
// The embedder's Content-Security-Policy (PortalOptions.csp) is in the URL
// the worker was registered with (protocol.ts portalWorkerUrl), so a worker
// that browsers stopped and started again has it too. Every response this
// worker gives for a box, whoever answered for the box, leaves through
// boxResponse() with the policy of the registration's newest installed
// worker: this one's, or that of the one waiting to take its place (another
// call registered it with another policy; browsers let it wait while this one
// has requests in flight, Chromium up to minutes under a steady stream).
// The same URL says whether the documents get a Document-Isolation-Policy
// (PORTAL_ISOLATION): the worker's, never the server's.

import {
  CAPTURE_MARK_PATTERN,
  CAPTURE_QUERY,
  CAPTURE_REQUEST,
  CAPTURE_SCRIPT,
  CONNECT_REQUEST,
  OWNER_QUERY,
  POLICY,
  POLICY_QUERY,
  PORTAL_ISOLATION,
  PORTAL_PREFIX,
  SHIM_ATTRIBUTE,
  portalAt,
  portalName,
  portalWorkerPolicy,
  type CaptureOp,
  type CaptureQuery,
  type CaptureReply,
  type CaptureRequest,
  type ConnectOp,
  type ConnectRequest,
  type FetchOp,
  type FetchReply,
  type OwnerQuery,
  type Policy,
  type PolicyQuery,
  type Portal,
} from './protocol.ts';
import { installCapture } from './capture.ts';
import { installRouting } from './routing.ts';
import { installWebSocketShim } from './shim.ts';

/** How long the pages are given to say which of them owns a box. */
const OWNER_TIMEOUT_MS = 10000;
const NOT_RUNNING = 'The box that serves this address is not running (is its page still open?).';
/** Most bytes held back while looking for the place of the shim in a document. */
const PROLOG_LIMIT = 16 * 1024;
/** Cache that keeps the portal clients while the worker is stopped (browsers stop idle workers). */
const CLIENTS_CACHE = 'h5box-portal-clients';
/** A remembered client that is gone is forgotten after this long (a new one is not there yet). */
const CLIENT_GRACE_MS = 60000;

type Target = Portal & { path: string };

const encoder = new TextEncoder();

function parse(pathname: string, search: string): Target | null {
  const at = pathname.startsWith(PORTAL_PREFIX) ? portalAt(pathname.slice(PORTAL_PREFIX.length)) : null;
  return at && { ...at.portal, path: at.path + search };
}

/** The portal a name (portalName(): the shim's attribute, a remembered client) names. */
const portalOf = (value: string | null | undefined): Portal | null => portalAt(value ?? '')?.portal ?? null;

/**
 * A Location header of the box's server (which is "localhost:<port>" to
 * itself) as the URL of the same place through the portal: otherwise a
 * redirect to "/login" or "/dir/" leaves the portal.
 */
export function portalLocation(value: string, target: Target, origin: string): string {
  const server = `http://localhost:${target.port}`;
  let url: URL;
  try {
    url = new URL(value, server + target.path);
  } catch {
    return value;
  }
  if (url.origin !== server) return value;
  return `${origin}${PORTAL_PREFIX}${portalName(target)}${url.pathname}${url.search}${url.hash}`;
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

/** The worker (exported for tests: it starts in the global scope of a service worker, below). */
export function startServiceWorker(sw: ServiceWorkerGlobalScope): void {
  // The embedder's policy, and this script, which documents load as the shim (without the policy: theirs decide on
  // it, and the address stays short): never routed to a box.
  const mine = portalWorkerPolicy(sw.location.href);
  const { csp: own, script } = mine;
  const shimSrc = script.pathname + script.search;
  /** The script that documents load to draw themselves (capture.ts): never routed to a box either. */
  const captureScript = new URL(CAPTURE_SCRIPT, script).pathname;
  /**
   * The policy of the portals from now on: that of the worker waiting to take this one's place, if one is (the latest
   * registration, one policy per origin), else this one's. Only the registration says either: a page of the box can
   * register a worker only where its own policy lets it (docs/architecture.md, Portal: 信任模型).
   */
  const latest = (): ReturnType<typeof portalWorkerPolicy> => {
    const waiting = sw.registration?.waiting;
    return waiting ? portalWorkerPolicy(waiting.scriptURL) : mine;
  };
  const policyNow = (): string | null => latest().csp;

  /**
   * Every response this worker gives for a box, the server's or its own error, is made here: the embedder's policy
   * first, `headers` after it. First, so that a header of the server cannot run into it (a double quote that is not
   * closed takes in what follows it when the list is split at commas); browsers enforce every policy, so the
   * server's own can only tighten it. Whether the document is isolated is the worker's to say, not the server's: a
   * page of the box that left it out could hold up the embedder's page (or the box's screen in a frame) with a loop.
   */
  function boxResponse(body: BodyInit | null, init: { status: number; statusText?: string; headers: Iterable<[string, string]> }): Response {
    const headers = new Headers();
    const { csp: policy, isolate } = latest();
    if (policy) headers.append('Content-Security-Policy', policy);
    if (isolate) headers.append('Document-Isolation-Policy', PORTAL_ISOLATION);
    for (const [name, value] of init.headers) if (!/^document-isolation-policy$/i.test(name)) headers.append(name, value);
    return new Response(body, { status: init.status, statusText: init.statusText, headers });
  }

  const failure = (status: number, message: string): Response =>
    boxResponse(message + '\n', {
      status,
      headers: [
        ['Content-Type', 'text/plain; charset=utf-8'],
        ['Cross-Origin-Embedder-Policy', 'require-corp'],
        ['Cross-Origin-Resource-Policy', 'cross-origin'],
      ],
    });

  /** Documents loaded through a portal and the workers they started, by client id. */
  const portalClients = new Map<string, Portal>();
  const keyOf = (id: string): string => `${sw.location.origin}${PORTAL_PREFIX}.clients/${encodeURIComponent(id)}`;
  const idOf = (key: Request): string => decodeURIComponent(key.url.slice(key.url.lastIndexOf('/') + 1));

  // The clients are also kept in a cache: a document whose address lost its
  // prefix (routing.ts) has nothing else that tells which portal it is in
  // when this worker starts again. Until they are read, a request of a client
  // this worker does not know waits for them.
  let restored = false;
  const restoring = (async () => {
    try {
      const cache = await sw.caches.open(CLIENTS_CACHE);
      for (const key of await cache.keys()) {
        // A name of what portals no longer serve (an application package's, "<box>/app/<id>") names none: left out.
        const portal = portalOf((await (await cache.match(key))?.json())?.portal);
        if (portal && !portalClients.has(idOf(key))) portalClients.set(idOf(key), portal);
      }
    } catch {
      // No storage (private mode): the clients known from now on.
    }
    restored = true;
  })();

  async function remember(id: string, portal: Portal): Promise<void> {
    const name = portalName(portal);
    portalClients.set(id, portalOf(name)!);
    try {
      const cache = await sw.caches.open(CLIENTS_CACHE);
      await cache.put(keyOf(id), Response.json({ portal: name, at: Date.now() })); // wall clock: kept in the cache across the worker's restarts
      for (const key of await cache.keys()) {
        const entry = await (await cache.match(key))?.json();
        if (Date.now() - (entry?.at ?? 0) > CLIENT_GRACE_MS && !(await sw.clients.get(idOf(key)))) { // wall clock: kept in the cache across the worker's restarts
          portalClients.delete(idOf(key));
          await cache.delete(key);
        }
      }
    } catch {
      // As above.
    }
  }

  /**
   * Sends `query` to each of `windows`, with a MessagePort of its own; resolves with the port of the first that
   * answers `yes` on it, or null once every one has answered something else or `ms` have gone by.
   */
  function firstToSay(windows: readonly Client[], query: OwnerQuery | CaptureQuery, yes: string, ms: number): Promise<MessagePort | null> {
    return new Promise((resolve) => {
      const ports: MessagePort[] = [];
      let settled = false;
      let refused = 0;
      const settle = (claimer: MessagePort | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const p of ports) if (p !== claimer) p.close();
        resolve(claimer);
      };
      const timer = setTimeout(() => settle(null), windows.length ? ms : 0);
      for (const client of windows) {
        const channel = new MessageChannel();
        ports.push(channel.port1);
        channel.port1.onmessage = (event: MessageEvent) => {
          if ((event.data as { type?: string } | null)?.type === yes) settle(channel.port1);
          else if (++refused === windows.length) settle(null);
        };
        try {
          client.postMessage(query, [channel.port2]);
        } catch {
          // Gone since matchAll() (WebKit throws NotFoundError): the others are asked all the same.
          if (++refused === windows.length) settle(null);
        }
      }
    });
  }

  const windowClients = (): Promise<readonly Client[]> => sw.clients.matchAll({ type: 'window', includeUncontrolled: true });

  /** Asks every window whether it owns `box`; resolves with a port to the one that does. */
  async function findOwner(box: string): Promise<MessagePort | null> {
    return firstToSay(await windowClients(), { type: OWNER_QUERY, box }, 'owner', OWNER_TIMEOUT_MS);
  }

  /** `csp`: the server's policies. One with a nonce, the embedder's first, lets the shim run with the same nonce. */
  function shimTag(target: Target, csp: string | null): Uint8Array {
    const nonce = /'nonce-([^']+)'/.exec(`${policyNow() ?? ''} ${csp ?? ''}`)?.[1];
    const attrs = `src="${escapeAttribute(shimSrc)}" ${SHIM_ATTRIBUTE}="${escapeAttribute(portalName(target))}"`;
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

    // In order, as they are (boxResponse puts the embedder's policy before them).
    const headers = new Headers();
    for (const [name, value] of reply.headers) {
      // The body arrives without its transfer coding (and was asked for uncompressed).
      if (/^(connection|keep-alive|transfer-encoding|content-encoding)$/i.test(name)) continue;
      try {
        headers.append(name, /^location$/i.test(name) ? portalLocation(value, target, sw.location.origin) : value);
      } catch {
        // Not a header value that fetch accepts.
      }
    }
    // Let the response be embedded by the (cross-origin isolated) box page.
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    // WebKit answers a later document's request for the same URL from its
    // memory cache without asking this worker: with what another portal's
    // server sent for "/app.js", or with a worker script, whose worker this
    // worker then never learns (resultingClientId).
    if (request.mode !== 'navigate') headers.append('Cache-Control', 'no-store');
    // The whole body, from an owner that cannot transfer streams: as a stream of one chunk (a Blob's stream fails in a
    // worker of a third-party frame in WebKit, NotFoundError).
    const bytes = reply.body;
    const source = bytes instanceof ReadableStream ? bytes : new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(bytes), c.close()) });
    const { status, statusText } = reply;
    const nullBody = status === 204 || status === 205 || status === 304 || request.method === 'HEAD';
    const html = !nullBody && request.mode === 'navigate' && /^\s*text\/html\b/i.test(headers.get('content-type') ?? '');
    const shim = html ? shimTag(target, headers.get('content-security-policy')) : null;
    if (shim) headers.delete('content-length');
    const relayed = nullBody ? null : relay(source, shim);
    const drop = (body: ReadableStream<Uint8Array>): void => void body.cancel().catch(() => {}).then(() => owner.close());
    try {
      const response = boxResponse(relayed ? relayed.body : null, { status, statusText, headers });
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

  /**
   * Hands a capture request to the document of box `request.box` (of its port, unless 0) that holds its mark: the
   * documents this worker served for it are asked, from the clients it knows (also once it was stopped: they are in
   * the cache). That document answers the requester directly; this worker is out of the way.
   */
  async function capture(request: CaptureRequest, requester: MessagePort): Promise<void> {
    const fail = (code: string, message: string): void => {
      requester.postMessage({ type: 'error', code, message } satisfies CaptureReply);
      requester.close();
    };
    if (typeof request.box !== 'string' || !Number.isInteger(request.port) || typeof request.mark !== 'string' || !CAPTURE_MARK_PATTERN.test(request.mark)) {
      return fail('EINVAL', 'a capture request names a box, a port and a mark');
    }
    await restoring;
    const theirs = (await windowClients()).filter((c) => {
      const portal = portalClients.get(c.id);
      return portal?.box === request.box && (!request.port || portal.port === request.port);
    });
    const query: CaptureQuery = { type: CAPTURE_QUERY, mark: request.mark };
    const holder = await firstToSay(theirs, query, 'mine', OWNER_TIMEOUT_MS);
    if (!holder) {
      const which = request.port ? `port ${request.port} of box ${request.box}` : `box ${request.box}`;
      return fail('ENOENT', `no document of ${which} that this service worker served holds the mark (${theirs.length} asked): it went away, or it is not a portal document`);
    }
    holder.postMessage({ type: 'capture', settings: request.settings } satisfies CaptureOp, [requester]);
    holder.close();
  }

  sw.addEventListener('install', (event) => {
    void sw.skipWaiting();
    // The policy of this origin's portals from now on (the worker there adds it once this one waits): the pages whose
    // boxes asked for another hear of it.
    event.waitUntil(
      (async () => {
        const notice: Policy = { type: POLICY, csp: own, isolate: mine.isolate };
        for (const client of await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })) client.postMessage(notice);
      })(),
    );
  });

  sw.addEventListener('activate', (event) => {
    event.waitUntil(sw.clients.claim());
  });

  sw.addEventListener('message', (event) => {
    const request = event.data as ConnectRequest | PolicyQuery | CaptureRequest | null;
    const port = event.ports[0];
    if (!port) return;
    if (request?.type === CONNECT_REQUEST) event.waitUntil(connect(request, port));
    else if (request?.type === CAPTURE_REQUEST) event.waitUntil(capture(request, port));
    else if (request?.type === POLICY_QUERY) {
      const { csp, isolate } = latest();
      port.postMessage({ type: POLICY, csp, isolate, capture: true } satisfies Policy);
    }
  });

  /** Where a request for `url` without the prefix goes: the portal that its requester is in, if any. */
  function requester(event: FetchEvent, url: URL): Portal | undefined {
    const request = event.request;
    // Not by client for a navigation: Chromium names the document it
    // replaces, also when the address bar or the embedding page started it.
    const byClient = request.mode === 'navigate' ? undefined : portalClients.get(event.clientId);
    if (byClient) return byClient;
    const ref = request.referrer ? new URL(request.referrer) : null;
    return (ref?.origin === url.origin && parse(ref.pathname, '')) || undefined;
  }

  function route(event: FetchEvent, target: Target): void {
    // Documents loaded through a portal and their workers: their requests follow.
    if (event.resultingClientId) event.waitUntil(remember(event.resultingClientId, target));
    event.respondWith(forward(event, target));
  }

  sw.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== sw.location.origin || url.pathname === script.pathname || url.pathname === captureScript) return;

    const target = parse(url.pathname, url.search);
    if (target) return route(event, target);
    const path = url.pathname + url.search;
    const owner = requester(event, url);
    if (owner) return route(event, { ...owner, path });
    if (restored || !event.clientId || event.request.mode === 'navigate') return; // the site's own
    // A client this worker may have known before it was stopped.
    event.respondWith(
      restoring.then(() => {
        const known = portalClients.get(event.clientId);
        return known ? forward(event, { ...known, path }) : fetch(event.request);
      }),
    );
  });
}

// One script, two roles: the service worker itself, or the first script of a portal document.
if (typeof ServiceWorkerGlobalScope === 'function' && globalThis instanceof ServiceWorkerGlobalScope) {
  startServiceWorker(globalThis as unknown as ServiceWorkerGlobalScope);
} else if (typeof document === 'object') {
  const shim = document.currentScript as HTMLScriptElement | null;
  const home = portalOf(shim?.getAttribute(SHIM_ATTRIBUTE));
  if (shim && home) {
    installWebSocketShim(home);
    installRouting(portalName(home));
    // Its drawing script, next to this one (with its query, a version say), with this one's nonce (a policy that lets
    // this one in by it).
    installCapture(new URL(CAPTURE_SCRIPT + new URL(shim.src).search, shim.src).href, shim.nonce);
  }
}
