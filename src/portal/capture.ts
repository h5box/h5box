// box.capturePortal() in a portal document (docs/architecture.md, Portal: 截图): this part is in the shim
// (portal.sw.js, in every document); the drawing is in portal.capture.js, which a document loads when it is asked.
//
// The embedder first posts the document's window a one-time random mark (CaptureMark), which it keeps a while and
// confirms to the window that sent it: a mark, never a request. The request comes from the portal service worker
// (CaptureQuery, then CaptureOp), and only pages of this origin can ask that worker: the embedding page (no frame)
// or the box's frame, for the embedder. Another site that holds this window (its opener, say) can post marks, never
// ask for a picture. The picture goes straight to the requester's MessagePort.

import {
  CAPTURE_GLOBAL,
  CAPTURE_MARK,
  CAPTURE_MARKED,
  CAPTURE_MARK_PATTERN,
  CAPTURE_QUERY,
  CAPTURE_VERSION,
  type CaptureMark,
  type CaptureOp,
  type CaptureQuery,
  type CaptureReply,
  type CaptureScript,
} from './protocol.ts';

/** How long a document keeps a mark it was given, and how many it keeps at most (the oldest go first). */
const MARK_MS = 60_000;
const MARKS = 16;

/** A document's marks: each is taken once, by the request of the service worker that names it. */
export class Marks {
  private readonly held = new Map<string, number>();
  private readonly now: () => number;
  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  /** Keeps `mark` (a CAPTURE_MARK_PATTERN); false for anything else. */
  add(mark: unknown): mark is string {
    if (typeof mark !== 'string' || !CAPTURE_MARK_PATTERN.test(mark)) return false;
    const now = this.now();
    for (const [m, until] of this.held) if (until <= now) this.held.delete(m);
    if (this.held.size >= MARKS) this.held.delete(this.held.keys().next().value as string);
    this.held.set(mark, now + MARK_MS);
    return true;
  }

  /** Whether `mark` was held (and not too long ago); it is not from now on. */
  take(mark: unknown): boolean {
    const until = typeof mark === 'string' ? this.held.get(mark) : undefined;
    if (until === undefined) return false;
    this.held.delete(mark as string);
    return until > this.now();
  }
}

/** The error a capture fails with: its errno name, from the start of its message (EIO where none). */
export function captureError(err: unknown): Extract<CaptureReply, { type: 'error' }> {
  const message = String((err as Error)?.message ?? err);
  return { type: 'error', code: /^(E[A-Z0-9]+):/.exec(message)?.[1] ?? 'EIO', message };
}

/**
 * Lets the embedder capture this document: keeps the marks posted to its window and answers the portal service
 * worker's requests for them by drawing itself with `script` (portal.capture.js), loaded with `nonce`.
 */
export function installCapture(script: string, nonce: string): void {
  const container = navigator.serviceWorker;
  if (!container) return;
  const marks = new Marks();
  let listening = false;
  addEventListener('message', (event: MessageEvent) => {
    const message = event.data as CaptureMark | null;
    if (message?.type !== CAPTURE_MARK || !event.source || !marks.add(message.mark)) return;
    if (!listening) {
      listening = true;
      container.addEventListener('message', (ev: MessageEvent) => {
        const query = ev.data as CaptureQuery | null;
        const port = ev.ports[0];
        if (query?.type !== CAPTURE_QUERY || !port) return;
        if (!marks.take(query.mark)) {
          port.postMessage({ type: 'not-mine' });
          port.close();
          return;
        }
        port.onmessage = (op: MessageEvent) => {
          port.close();
          const capture = op.data as CaptureOp | null;
          const reply = op.ports[0];
          if (capture?.type !== 'capture' || !reply) return;
          drawer(script, nonce).then(
            (drawing) => drawing.capture(capture.settings, reply),
            (err) => (reply.postMessage(captureError(err)), reply.close()),
          );
        };
        port.postMessage({ type: 'mine' });
      });
      // Messages of the worker from now on, not once the document has been parsed.
      container.startMessages();
    }
    const confirm: CaptureMark = { type: CAPTURE_MARKED, mark: message.mark };
    (event.source as WindowProxy).postMessage(confirm, { targetOrigin: event.origin === 'null' ? '*' : event.origin });
  });
}

/** portal.capture.js, loaded once as a script of this document (its policy decides). */
let loading: Promise<CaptureScript> | null = null;

function drawer(src: string, nonce: string): Promise<CaptureScript> {
  loading ??= new Promise<CaptureScript>((resolve, reject) => {
    const element = document.createElement('script');
    let refused = '';
    // A policy that keeps it out says so before the load fails.
    const violation = (ev: SecurityPolicyViolationEvent): void => {
      if (ev.blockedURI && src.startsWith(ev.blockedURI)) refused = ev.originalPolicy ? `"${ev.effectiveDirective}" of the policy "${ev.originalPolicy}"` : `"${ev.effectiveDirective}"`;
    };
    const done = (): void => {
      removeEventListener('securitypolicyviolation', violation);
      element.remove();
    };
    addEventListener('securitypolicyviolation', violation);
    element.onload = () => {
      done();
      const loaded = (globalThis as Record<symbol, CaptureScript | undefined>)[Symbol.for(CAPTURE_GLOBAL)];
      if (loaded?.version === CAPTURE_VERSION) resolve(loaded);
      else reject(new Error(`EOPNOTSUPP: ${src} is not of the version of portal.sw.js (${loaded?.version ?? 'none'}, not ${CAPTURE_VERSION})`));
    };
    element.onerror = () => {
      done();
      reject(
        new Error(
          refused
            ? `EACCES: the document's Content-Security-Policy keeps out ${src}: its ${refused} must allow it ('self')`
            : `EOPNOTSUPP: ${src} did not load: it belongs next to portal.sw.js, from the same version of h5box`,
        ),
      );
    };
    element.src = src;
    if (nonce) element.nonce = nonce;
    (document.head ?? document.documentElement).append(element);
  });
  // Loaded again next time, once it failed.
  loading.catch(() => (loading = null));
  return loading;
}
