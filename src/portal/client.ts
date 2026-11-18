// The embedder's side of portals: HTTP responses whose bodies stream as the
// server produces them, raw TCP connections into the box, and the answers to
// the portal service worker (given by the frame, for a box in one).
//
// Every stream pulls from the kernel only when its reader wants more, so a
// server never gets further ahead of its reader than the socket buffers.
// Cancelling a stream closes the connection in the box.

import { E } from '../shared/errno.ts';
import { H5BoxError, type KernelLink } from '../api/link.ts';
import type { HttpHead, HttpRequest } from '../kernel/net/http.ts';
import {
  OWNER_QUERY,
  type ConnectOp,
  type ConnectReply,
  type FetchOp,
  type FetchReply,
  type OwnerQuery,
} from './protocol.ts';

const READ_SIZE = 64 * 1024;
/** How long a buffered fetch may take, as before responses streamed. */
const FETCH_TIMEOUT_MS = 30000;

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

function closer(link: KernelLink, id: number): () => void {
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
  link: KernelLink,
  port: number,
  req: HttpRequest,
  signal?: AbortSignal | null,
): Promise<StreamedResponse> {
  signal?.throwIfAborted();
  const id = await link.call<number>('httpOpen', port, req);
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
    head = await link.call<HttpHead>('httpHead', id);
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
        chunk = await link.call<Uint8Array>('streamRead', id, READ_SIZE);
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
  link: KernelLink,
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
export async function openConnection(link: KernelLink, port: number): Promise<BoxConnection> {
  const id = await link.call<number>('connectPort', port);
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
        chunk = await link.call<Uint8Array>('streamRead', id, READ_SIZE);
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

/** The boxes this context serves to the portal service worker, by id: their link, and the policy their responses carry. */
const served = new Map<string, { link: KernelLink; csp?: string }>();

/**
 * Registers the portal service worker of this origin (scope "/") and serves
 * box `box` to it: what it asks of the box goes through `link`. This runs in
 * the page that owns the box, or for a box in a frame, in the frame. With
 * `csp` (checked: portalPolicyError), every response carries that policy
 * besides the server's own; called again, the box is served with what this
 * call says.
 *
 * The policy travels with each response, from here: the service worker keeps
 * nothing of it. Browsers stop an idle service worker and start it again on
 * the next request, with nothing in memory; it then asks again which window
 * owns the box, and that window puts the policy into the very response it
 * hands over. So no response of a box that has a policy goes out without it:
 * a box whose owner does not answer gets the worker's 502, not the server's
 * page (docs/architecture.md, Portal: 嵌入方追加的 CSP).
 */
export async function servePortals(link: KernelLink, box: string, serviceWorkerUrl: string | URL, csp?: string): Promise<void> {
  const sw = (globalThis as { navigator?: Navigator }).navigator?.serviceWorker;
  if (!sw) throw new H5BoxError('portals need Service Workers, which this context does not provide');
  await sw.register(String(serviceWorkerUrl), { scope: '/' });
  await sw.ready;
  if (!served.has(box)) sw.addEventListener('message', (event: MessageEvent) => answerPortalWorker(box, event));
  served.set(box, { link, csp });
}

/**
 * Handles a message from the portal service worker: if it asks for box
 * `box`, claims the request and serves it.
 */
function answerPortalWorker(box: string, event: MessageEvent): void {
  const query = event.data as OwnerQuery | null;
  const port = event.ports[0];
  const serving = served.get(box);
  if (!query || query.type !== OWNER_QUERY || query.box !== box || !port || !serving) return;
  const { link, csp } = serving;
  const abort = new AbortController();
  port.onmessage = (ev: MessageEvent) => {
    const op = ev.data as FetchOp | ConnectOp | { type: 'cancel' };
    if (op.type === 'cancel') abort.abort(new DOMException('The request was cancelled.', 'AbortError'));
    else if (op.type === 'fetch') serveFetch(link, port, op, abort.signal, csp);
    else if (op.type === 'connect' && ev.ports[0]) serveConnect(link, op, ev.ports[0]);
  };
  port.postMessage({ type: 'owner' });
}

function serveFetch(link: KernelLink, port: MessagePort, op: FetchOp, signal: AbortSignal, csp: string | undefined): void {
  const fail = (err: unknown): void => port.postMessage({ type: 'error', message: message(err) } satisfies FetchReply);
  openResponse(link, op.port, op.request, signal).then((res) => {
    // The embedder's policy goes first, the server's headers after it as they are: browsers enforce every
    // policy, so it only tightens what the server's own allow; first, a server's header cannot run into it
    // (a double quote that is not closed takes in what follows it when the list is split at commas). The
    // service worker copies the list in order: one older than this page does too.
    const headers: [string, string][] = csp === undefined ? res.headers : [['Content-Security-Policy', csp], ...res.headers];
    const reply: FetchReply = { type: 'response', status: res.status, statusText: res.statusText, headers, body: res.body };
    try {
      port.postMessage(reply, [res.body as unknown as Transferable]);
    } catch {
      // This browser cannot transfer streams: send the whole body instead.
      new Response(res.body).arrayBuffer().then((body) => port.postMessage({ ...reply, body: new Uint8Array(body) }), fail);
    }
  }, fail);
}

function serveConnect(link: KernelLink, op: ConnectOp, requester: MessagePort): void {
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
