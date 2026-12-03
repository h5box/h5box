// The embedder's side of portals: HTTP responses whose bodies stream as the
// server produces them, raw TCP connections into the box, and the answers to
// the portal service worker (given by the frame, for a box in one).
//
// Every stream pulls from the kernel only when its reader wants more, so a
// server never gets further ahead of its reader than the socket buffers.
// Cancelling a stream closes the connection in the box.

import { E } from '../shared/errno.ts';
import { H5BoxError, type FrameKernel } from '../api/link.ts';
import type { HttpHead, HttpRequest } from '../kernel/net/http.ts';
import {
  BROWSER_TAB_REGISTER,
  OWNER_QUERY,
  POLICY,
  POLICY_QUERY,
  portalWorkerUrl,
  type BrowserTabRegister,
  type CaptureReply,
  type CaptureRequest,
  type ConnectOp,
  type ConnectReply,
  type FetchOp,
  type FetchReply,
  type OwnerQuery,
  type Policy,
  type PolicyQuery,
  type PortalNetEvent,
} from './protocol.ts';

const READ_SIZE = 64 * 1024;
/** How long a buffered fetch may take, as before responses streamed. */
const FETCH_TIMEOUT_MS = 30000;
/** How long the portal service worker registered with a policy may take to be the one that serves, and to say so. */
const POLICY_TIMEOUT_MS = 10_000;
/** How often the worker that serves is asked again until it says so; how long one is waited for (it may have just gone). */
const POLICY_POLL_MS = 50;
const POLICY_ASK_MS = 1000;
/** How long a new worker is given to take over before the one there is asked (taking over takes Chromium a second). */
const POLICY_TAKEOVER_MS = 3000;

export interface StreamedResponse extends HttpHead {
  /** The body as the server sends it; cancel it to close the connection. */
  body: ReadableStream<Uint8Array>;
}

export interface BufferedResponse extends HttpHead {
  body: Uint8Array;
}

/** A TCP connection to a server in the box. */
export interface BoxConnection {
  /** What the server sends. It ends when the server closes its side. */
  readonly readable: ReadableStream<Uint8Array>;
  /**
   * What the server reads. Closing it ends the server's input (shutdown);
   * aborting it, like cancelling `readable`, closes the connection.
   */
  readonly writable: WritableStream<Uint8Array>;
  /** Resolves once the connection is closed. */
  readonly closed: Promise<void>;
  /** Closes the connection in both directions. */
  close(): void;
}

/** Closes the connection of a response body that was dropped without being read or cancelled. */
const orphans =
  typeof FinalizationRegistry === 'function' ? new FinalizationRegistry<() => void>((release) => release()) : null;

function message(err: unknown): string {
  return String((err as Error)?.message ?? err);
}

function closer(link: FrameKernel, id: number): () => void {
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    link.call('streamClose', id).catch(() => {});
  };
}

/** A copy that owns its buffer: a view would carry all of its buffer to the kernel worker. */
function bytes(chunk: unknown): Uint8Array {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  if (ArrayBuffer.isView(chunk)) {
    const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    return view.byteLength === chunk.buffer.byteLength && chunk.buffer instanceof ArrayBuffer ? view : view.slice();
  }
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new TypeError('expected bytes or a string');
}

/** Sends a request to `port` and resolves once the response head has arrived. */
export async function openResponse(
  link: FrameKernel,
  port: number,
  req: HttpRequest,
  signal?: AbortSignal | null,
): Promise<StreamedResponse> {
  signal?.throwIfAborted();
  const id = await link.call('httpOpen', port, req);
  const release = closer(link, id);
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const onAbort = (): void => {
    release();
    controller?.error(signal?.reason);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const done = (): void => {
    signal?.removeEventListener('abort', onAbort);
    release();
  };
  if (signal?.aborted) onAbort();
  let head: HttpHead;
  try {
    head = await link.call('httpHead', id);
  } catch (err) {
    done();
    throw signal?.aborted ? signal.reason : err;
  }
  const source: UnderlyingDefaultSource<Uint8Array> = {
    start(c) {
      controller = c;
    },
    async pull(c) {
      let chunk: Uint8Array;
      try {
        chunk = await link.call('streamRead', id, READ_SIZE);
      } catch (err) {
        done();
        throw err;
      }
      if (signal?.aborted) return;
      if (chunk.byteLength > 0) {
        c.enqueue(chunk);
      } else {
        done();
        c.close();
      }
    },
    cancel: done,
  };
  const body = new ReadableStream<Uint8Array>(source);
  // The source, not the stream: WebKit collects a ReadableStream object that
  // only a reader (or a transfer to another context) still uses, while the
  // stream behind it lives on; its source lives as long as the stream does.
  orphans?.register(source, release);
  return { ...head, body };
}

/** Sends a request to `port` and resolves with the whole response. */
export async function fetchResponse(
  link: FrameKernel,
  port: number,
  req: HttpRequest,
  signal?: AbortSignal | null,
): Promise<BufferedResponse> {
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new H5BoxError(`ETIMEDOUT: port ${port} did not respond in time`, E.TIMEDOUT)),
    FETCH_TIMEOUT_MS,
  );
  try {
    const res = await openResponse(link, port, req, signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const body = chunks.length === 1 ? chunks[0] : new Uint8Array(total);
    if (chunks.length !== 1) {
      let off = 0;
      for (const c of chunks) {
        body.set(c, off);
        off += c.byteLength;
      }
    }
    return { status: res.status, statusText: res.statusText, headers: res.headers, body };
  } finally {
    clearTimeout(timer);
  }
}

/** Opens a TCP connection to `port` in the box. */
export async function openConnection(link: FrameKernel, port: number): Promise<BoxConnection> {
  const id = await link.call('connectPort', port);
  const release = closer(link, id);
  let readDone = false;
  let writeDone = false;
  let reading: ReadableStreamDefaultController<Uint8Array>;
  let writing: WritableStreamDefaultController;
  let closedResolve!: () => void;
  const closed = new Promise<void>((resolve) => (closedResolve = resolve));
  const close = (): void => {
    release();
    closedResolve();
    try {
      reading.close();
    } catch {
      // Already closed or cancelled.
    }
    writing.error(new H5BoxError('the connection is closed', E.PIPE));
  };
  const readable = new ReadableStream<Uint8Array>({
    start(c) {
      reading = c;
    },
    async pull(c) {
      let chunk: Uint8Array;
      try {
        chunk = await link.call('streamRead', id, READ_SIZE);
      } catch (err) {
        close();
        throw err;
      }
      if (chunk.byteLength > 0) {
        c.enqueue(chunk);
        return;
      }
      readDone = true;
      c.close();
      if (writeDone) close();
    },
    cancel: close,
  });
  const writable = new WritableStream<Uint8Array>({
    start(c) {
      writing = c;
    },
    async write(chunk) {
      try {
        await link.call('streamWrite', id, bytes(chunk));
      } catch (err) {
        close();
        throw err;
      }
    },
    async close() {
      writeDone = true;
      await link.call('streamShutdown', id).catch(() => {});
      if (readDone) close();
    },
    abort: close,
  });
  return { readable, writable, closed, close };
}

// --- answering the portal service worker ---------------------------------------------

/**
 * The boxes this context serves to the portal service worker, by id: their link; the policy they asked for (null:
 * none), and what hears that the worker adds another one instead (a later call on this origin gave it).
 */
const served = new Map<string, { link: FrameKernel; csp: string | null; replaced?: (csp: string | null) => void }>();
/** This context's registrations, one after another: two calls of this context do not race to be the last. */
let registering: Promise<unknown> = Promise.resolve();
/** The containers whose messages this context answers (one: navigator.serviceWorker). */
const listening = new WeakSet<ServiceWorkerContainer>();
/**
 * This context's portal service worker once servePortals() has it serve: its registration, and whether the one that
 * serves said it forwards capture requests (a portal.sw.js older than this script does not).
 */
let portalWorker: { registration: ServiceWorkerRegistration; capture: boolean } | null = null;

/** Whether this context's portal service worker takes capture requests (requestCapture()). */
export function workerCaptures(): boolean {
  return portalWorker?.capture === true;
}

/**
 * Hands a capture request (box.capturePortal()) to this context's portal service worker, with the port its document
 * answers on: on to the document of the box that holds the request's mark, which answers there.
 */
export function requestCapture(request: CaptureRequest, reply: MessagePort): void {
  const worker = portalWorker?.registration.active;
  if (worker) worker.postMessage(request, [reply]);
  else reply.postMessage({ type: 'error', code: 'EIO', message: 'the portal service worker is not running here' } satisfies CaptureReply);
}

export interface BrowserTabRegistration {
  readonly ready: Promise<void>;
  unregister(): void;
}

/**
 * Registers a browser or automation tab with this origin's portal service worker so its responses inject the page
 * agent (and relax CSP when `auto` is true) and stream Network.* events to `onNet`.
 */
export function registerBrowserTab(
  tabId: string,
  box: string,
  auto: boolean,
  onNet?: (ev: PortalNetEvent) => void,
  agentHash?: string,
): BrowserTabRegistration {
  const swContainer = (globalThis as { navigator?: Navigator }).navigator?.serviceWorker;
  let resolvedWorker: ServiceWorker | null = portalWorker?.registration.active ?? swContainer?.controller ?? null;
  let port: MessagePort | null = null;
  let unregistered = false;
  const ready = (async (): Promise<void> => {
    if (!resolvedWorker && typeof swContainer?.getRegistration === 'function') {
      resolvedWorker = (await swContainer.getRegistration('/'))?.active ?? null;
    }
    if (unregistered || !resolvedWorker) return;
    await new Promise<void>((resolveReady) => {
      const ch = new MessageChannel();
      port = ch.port1;
      const timer = setTimeout(resolveReady, 500);
      port.onmessage = (ev: MessageEvent) => {
        const data = ev.data as PortalNetEvent | { type: 'registered' } | null;
        if (data?.type === 'registered') {
          clearTimeout(timer);
          resolveReady();
          return;
        }
        if (data && onNet) onNet(data);
      };
      const msg: BrowserTabRegister = { type: BROWSER_TAB_REGISTER, op: 'add', tabId, box, auto, ...(agentHash ? { agentHash } : {}) };
      resolvedWorker!.postMessage(msg, [ch.port2]);
    });
  })();
  return {
    ready,
    unregister() {
      unregistered = true;
      port?.close();
      port = null;
      (resolvedWorker ?? portalWorker?.registration.active ?? swContainer?.controller)?.postMessage({
        type: BROWSER_TAB_REGISTER,
        op: 'remove',
        tabId,
      } satisfies BrowserTabRegister);
    },
  };
}

/**
 * Registers the portal service worker of this origin (scope "/") and serves box `box` to it: what it asks of the box
 * goes through `link`. This runs in the page that owns the box, or for a box in a frame, in the frame. Resolves with
 * the policy the worker adds to the portals' responses (null: none) once it is the one that serves (whether it takes
 * capture requests: workerCaptures()).
 *
 * The policy (`csp`, checked: portalPolicyError) is in the URL the worker is registered with: the worker adds it to
 * every response it gives for a box, whoever answers for the box, and has it again when browsers start it again.
 * It is one per origin: every box this worker serves gets the latest call's, which registers the worker again
 * (with another policy, or none) unless the URL is the same; boxes that asked for another hear of it (`replaced`).
 * Called again for `box`, it is served with what this call says (docs/architecture.md, Portal: 嵌入方追加的 CSP).
 *
 * `isolate`: the worker gives the portals' documents a Document-Isolation-Policy (PORTAL_ISOLATION), which puts them
 * in a process of their own in Chromium. The caller says, by where it runs: the page that owns the box (no frame), or
 * a frame that is same-site with the embedder's page; not a frame of another site, whose documents are apart from the
 * embedder's page already and would share the frame's process with it (docs/browser.md, 第 0 段：页面死循环).
 */
export async function servePortals(
  link: FrameKernel,
  box: string,
  serviceWorkerUrl: string | URL,
  csp?: string,
  replaced?: (csp: string | null) => void,
  isolate = false,
): Promise<string | null> {
  const container = (globalThis as { navigator?: Navigator }).navigator?.serviceWorker;
  if (!container) throw new H5BoxError('portals need Service Workers, which this context does not provide');
  if (!listening.has(container)) {
    listening.add(container);
    container.addEventListener('message', answerPortalWorker);
  }
  const url = portalWorkerUrl(new URL(String(serviceWorkerUrl), globalThis.location?.href), csp, isolate);
  const wanted = csp ?? null;
  // Before the worker starts: its notice is then no news for this box.
  const before = served.get(box);
  served.set(box, { link, csp: wanted, replaced });
  const serving = registering.then(() => inForce(container, url, wanted, isolate));
  registering = serving.catch(() => {});
  try {
    return await serving;
  } catch (err) {
    if (before) served.set(box, before);
    else served.delete(box);
    throw err;
  }
}

/**
 * Registers the worker of `url` and waits until the portals get `wanted`, isolated or not as `isolate` says: the worker
 * that serves (the registration's active one) must say it adds it. A new worker takes over at once where the one there has no request in flight;
 * where it has, browsers let the new one wait, and the one there adds the waiting one's policy meanwhile (sw.ts), so
 * this does not wait for the browser to let it take over. A portal.sw.js older than this script says nothing (and
 * adds nothing: the owner did).
 */
async function inForce(container: ServiceWorkerContainer, url: string, wanted: string | null, isolate: boolean): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const expired = new Promise<'expired'>((resolve) => (timer = setTimeout(() => resolve('expired'), POLICY_TIMEOUT_MS)));
  void expired.then(() => (over = true));
  try {
    const registration = await container.register(url, { scope: '/' });
    const wait = (ms: number): Promise<'expired'> => Promise.race([new Promise<'expired'>((resolve) => setTimeout(() => resolve('expired'), ms)), expired]);
    // First without a word to the worker there: one that has a message in flight as the new one is installed makes
    // Chromium keep the new one waiting until a navigation of the origin, which it then loses (browser-quirks.mjs).
    await Promise.race([started(registration.installing ?? registration.waiting ?? registration.active), wait(POLICY_TAKEOVER_MS)]);
    /** What the serving worker said last; undefined: nothing yet. */
    let said: string | null | undefined;
    let isolated: boolean | undefined;
    while (!over) {
      // The registration's active one each time: the one asked may have been replaced meanwhile.
      const active = registration.active;
      const answer = active ? await policyOf(active, wait(POLICY_ASK_MS)) : 'expired';
      if (answer !== 'expired') {
        said = answer.csp;
        isolated = answer.isolate;
      }
      // A portal.sw.js older than this script omits `isolate`; wait for a match only where the worker reports it.
      if (said === wanted && (isolated === undefined || isolated === isolate)) {
        portalWorker = { registration, capture: answer !== 'expired' && answer.capture === true };
        return wanted;
      }
      // Not yet installed (or not yet seen as installed by the worker there): again in a moment.
      if (!over && (answer !== 'expired' || !active)) await wait(POLICY_POLL_MS);
    }
    if (!registration.active) {
      throw new H5BoxError(`ETIMEDOUT: the portal service worker ${url} did not start within ${POLICY_TIMEOUT_MS / 1000} s`, E.TIMEDOUT);
    }
    if (said === undefined) {
      throw new H5BoxError(`EOPNOTSUPP: the portal service worker ${registration.active.scriptURL} does not say which policy it adds: it is older than h5box.js`, E.OPNOTSUPP);
    }
    // Ours not installed in time, or another call on this origin registered its own at the same time.
    const what = `${said === null ? 'no policy' : `"${said}"`}${isolated === undefined || isolated === isolate ? '' : isolated ? ' and isolates' : ' and does not isolate'}`;
    throw new H5BoxError(`ETIMEDOUT: the portal service worker of ${new URL(url).origin} adds ${what} ${POLICY_TIMEOUT_MS / 1000} s after it was registered with this one (one policy per origin)`, E.TIMEDOUT);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves once `worker` has been activated, or has gone (replaced, or it failed to install). */
function started(worker: ServiceWorker | null): Promise<void> {
  return new Promise((resolve) => {
    const settled = (): boolean => !worker || worker.state === 'activated' || worker.state === 'redundant';
    if (settled()) return resolve();
    const onChange = (): void => {
      if (!settled()) return;
      worker?.removeEventListener('statechange', onChange);
      resolve();
    };
    worker?.addEventListener('statechange', onChange);
  });
}

/** What `worker` says it adds to the portals' responses, or 'expired' if it has said nothing by then. */
function policyOf(worker: ServiceWorker, expired: Promise<'expired'>): Promise<Policy | 'expired'> {
  const { port1, port2 } = new MessageChannel();
  const said = new Promise<Policy>((resolve) => {
    port1.onmessage = (ev: MessageEvent) => {
      const reply = ev.data as Policy | null;
      if (reply?.type === POLICY) resolve(reply);
    };
  });
  worker.postMessage({ type: POLICY_QUERY } satisfies PolicyQuery, [port2]);
  return Promise.race([said, expired]).finally(() => port1.close());
}

/**
 * Handles a message from the portal service worker: a query for a box this context serves, which it claims and
 * serves; or the policy it adds from now on, which the boxes that asked for another hear of.
 */
function answerPortalWorker(event: MessageEvent): void {
  const message = event.data as OwnerQuery | Policy | null;
  if (message?.type === POLICY) {
    for (const serving of served.values()) if (serving.csp !== message.csp) serving.replaced?.(message.csp);
    return;
  }
  const port = event.ports[0];
  const serving = message?.type === OWNER_QUERY ? served.get(message.box) : undefined;
  if (!port || !serving) return;
  const { link } = serving;
  const abort = new AbortController();
  port.onmessage = (ev: MessageEvent) => {
    const op = ev.data as FetchOp | ConnectOp | { type: 'cancel' };
    if (op.type === 'cancel') abort.abort(new DOMException('The request was cancelled.', 'AbortError'));
    else if (op.type === 'fetch') serveFetch(link, port, op.port, op.request, abort.signal);
    else if (op.type === 'connect' && ev.ports[0]) serveConnect(link, op, ev.ports[0]);
  };
  port.postMessage({ type: 'owner' });
}

const failed = (port: MessagePort) => (err: unknown): void => port.postMessage({ type: 'error', message: message(err) } satisfies FetchReply);

function serveFetch(link: FrameKernel, port: MessagePort, to: number, request: HttpRequest, signal: AbortSignal): void {
  openResponse(link, to, request, signal).then((res) => reply(port, res, res.body), failed(port));
}

/** Hands a response to the worker, its head as it is (the worker puts the embedder's policy before it) and its body. */
function reply(port: MessagePort, head: HttpHead, body: ReadableStream<Uint8Array>): void {
  const reply: FetchReply = { type: 'response', status: head.status, statusText: head.statusText, headers: head.headers, body };
  try {
    port.postMessage(reply, [body as unknown as Transferable]);
  } catch {
    // This browser cannot transfer streams: send the whole body instead.
    new Response(body).arrayBuffer().then((whole) => port.postMessage({ ...reply, body: new Uint8Array(whole) }), failed(port));
  }
}

function serveConnect(link: FrameKernel, op: ConnectOp, requester: MessagePort): void {
  openConnection(link, op.port).then(
    (conn) => {
      const reply: ConnectReply = { type: 'connected', readable: conn.readable, writable: conn.writable };
      requester.postMessage(reply, [conn.readable, conn.writable] as unknown as Transferable[]);
      // The document is done with the connection, or has gone away, once its lock is free.
      void navigator.locks?.request(op.lock, () => conn.close());
    },
    (err) => requester.postMessage({ type: 'error', message: message(err) } satisfies ConnectReply),
  );
}
