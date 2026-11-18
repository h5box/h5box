// The embedding page's side of a box in a frame on another origin
// (BootOptions.frame; the frame's side is src/frame/frame.ts).
//
// The page loads the frame page in a hidden iframe and hands it two ports:
// one the frame passes on to its kernel worker, so that calls and events go
// straight between this page and the kernel, as they do with a kernel worker
// of this page; and one to the frame itself, for what is tied to its origin
// (the portal service worker). Nothing the frame sends is trusted: replies
// carry no more than success or an error message, and this page derives
// portal URLs itself.

import { FRAME_HELLO, type FrameBoot, type FrameReply, type FrameRequest, type FrameStart } from '../frame/protocol.ts';
import { PORTAL_PREFIX } from '../portal/protocol.ts';
import { E } from '../shared/errno.ts';
import type { PortalHost } from './h5box.ts';
import { H5BoxError, WorkerLink } from './link.ts';

export interface FrameOptions {
  /** URL of frame.html (from h5box's dist/) on the box's origin. */
  url: string | URL;
  /**
   * More URLs that programs in the box may connect to, besides the frame's
   * own origin and the Wisp gateway (BootOptions.network), such as images
   * given to mountImage() from another origin (which must allow CORS). A URL
   * whose path ends in "/" allows everything below it, any other just itself.
   */
  connect?: (string | URL)[];
  /**
   * Where the (hidden) iframe goes: an element or a shadow root in the
   * document, such as the embedder's own root node, so that nothing is added
   * to the body of the site it is embedded in. Default: the document's body.
   * The iframe is removed from it when boot() fails and when the box is shut
   * down. Taking it out of the document ends the box (docs/architecture.md, 隔离的源).
   */
  parent?: Element | ShadowRoot;
}

/** How long the frame page may take to start once it has loaded. */
const START_GRACE_MS = 5000;
/**
 * How long it may take to load, or to start without a load event: a load that a policy refuses fires none in
 * Firefox and WebKit (Chromium loads an error page). frame.html and frame.js are some 10 KB, and the hello goes
 * before anything else is downloaded, so this is many round trips of a slow network, not a busy one's wait.
 */
const LOAD_TIMEOUT_MS = 20_000;

/** The directives of a Content-Security-Policy that decide on iframes, in the order they apply (frame-src falls back). */
const FRAME_DIRECTIVES = ['frame-src', 'child-src', 'default-src'];

/**
 * If `ev` is this page's policy refusing to load `url` in an iframe (an enforced policy, not a report-only
 * one; by one of FRAME_DIRECTIVES; of that URL or of its origin, as browsers report a cross-origin one
 * differently): the directive of the policy that did, with its value. Otherwise null.
 */
function refusedBy(ev: SecurityPolicyViolationEvent, url: URL): string | null {
  const directive = ev.effectiveDirective || ev.violatedDirective?.split(' ')[0];
  if (ev.disposition !== 'enforce' || !FRAME_DIRECTIVES.includes(directive)) return null;
  const blocked = ev.blockedURI;
  if (![url.href, url.href.replace(/#.*/, ''), url.origin, `${url.origin}/`].includes(blocked)) return null;
  // The one the policy has: frame-src, else child-src, else default-src.
  const directives = new Map((ev.originalPolicy ?? '').split(';').map((d) => [d.trim().split(/\s+/)[0].toLowerCase(), d.trim()]));
  return FRAME_DIRECTIVES.map((name) => directives.get(name)).find(Boolean) ?? directive;
}

/** Waits for the frame page in `iframe` to say it runs. */
function started(iframe: HTMLIFrameElement, url: URL): Promise<void> {
  const origin = url.origin;
  return new Promise((resolve, reject) => {
    const done = (): void => {
      removeEventListener('message', onMessage);
      removeEventListener('securitypolicyviolation', onRefused, true);
      iframe.onload = null;
      clearTimeout(timer);
    };
    const fail = (why: string): void => {
      done();
      reject(new H5BoxError(`ETIMEDOUT: the frame ${iframe.src} ${why}`, E.TIMEDOUT));
    };
    let timer = setTimeout(
      () =>
        fail(
          `neither loaded nor started within ${LOAD_TIMEOUT_MS / 1000} s: a policy may refuse it (this page's ` +
            "Content-Security-Policy frame-src, the frame's Cross-Origin-Embedder-Policy or Cross-Origin-Resource-Policy), " +
            'or its address cannot be reached',
        ),
      LOAD_TIMEOUT_MS,
    );
    const onMessage = (ev: MessageEvent): void => {
      if (ev.source !== iframe.contentWindow || ev.origin !== origin || (ev.data as { type?: unknown })?.type !== FRAME_HELLO) return;
      done();
      resolve();
    };
    // This page's policy refused the frame: no need to wait for a load that may never come. The event goes to
    // the iframe (in a shadow root too: it is composed) or to the document, and on to this window either way.
    const onRefused = (ev: Event): void => {
      const directive = refusedBy(ev as SecurityPolicyViolationEvent, url);
      if (!directive) return;
      done();
      reject(new H5BoxError(`EACCES: this page's Content-Security-Policy refuses the frame ${iframe.src}: its "${directive}" must allow ${origin}`, E.ACCES));
    };
    addEventListener('securitypolicyviolation', onRefused, true);
    // An error page (wrong address or headers, refused by a policy) loads too in Chromium, but says nothing. A
    // frame page that runs says hello whether or not the box can run there: one without shared memory says so
    // when it is started (src/frame/frame.ts), at once, with code EOPNOTSUPP.
    iframe.onload = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          fail(
            `did not start within ${START_GRACE_MS / 1000} s of loading: it must be h5box's frame.html, served with ` +
              '"Cross-Origin-Embedder-Policy: require-corp" and "Cross-Origin-Resource-Policy: cross-origin"',
          ),
        START_GRACE_MS,
      );
    };
    addEventListener('message', onMessage);
  });
}

/** Boots a kernel in a frame page on another origin. */
export async function openFrame(options: FrameOptions, boot: FrameBoot): Promise<{ link: WorkerLink; portals: PortalHost }> {
  const url = new URL(String(options.url), location.href);
  const parent = options.parent ?? document.body ?? document.documentElement;
  // An iframe outside the document never loads: boot() would wait for it forever.
  if (!parent.isConnected) throw new H5BoxError('EINVAL: frame.parent is not in the document', E.INVAL);
  const iframe = document.createElement('iframe');
  // Cross-origin isolation (SharedArrayBuffer) reaches another origin's frame of an isolated page only if
  // delegated. A frame page isolated by its own Document-Isolation-Policy does not need it.
  iframe.allow = 'cross-origin-isolated';
  // The frame needs its origin (storage, service worker) and scripts, nothing else: no popups, no navigating this page.
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  iframe.hidden = true;
  iframe.title = 'h5box';
  iframe.src = url.href;
  const ready = started(iframe, url);
  // In a shadow root too: the frame's messages come from its window wherever the element is.
  parent.append(iframe);
  try {
    await ready;
  } catch (err) {
    iframe.remove();
    throw err;
  }

  const kernel = new MessageChannel();
  const control = new MessageChannel();
  const pending = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
  const close = (): void => {
    iframe.remove();
    kernel.port1.close();
    control.port1.close();
    for (const p of pending.values()) p.reject(new H5BoxError('the box was shut down'));
    pending.clear();
  };
  const link = new WorkerLink(kernel.port1, null, close);
  control.port1.onmessage = (ev: MessageEvent) => {
    const reply = ev.data as FrameReply;
    if (reply?.type === 'failed') {
      link.fail(String(reply.message));
    } else if (reply?.type === 'done') {
      const p = pending.get(reply.id);
      pending.delete(reply.id);
      if (reply.error === undefined) p?.resolve();
      else p?.reject(new H5BoxError(String(reply.error)));
    }
  };
  const start: FrameStart = { type: FRAME_HELLO, boot };
  iframe.contentWindow?.postMessage(start, url.origin, [kernel.port2, control.port2]);

  let nextId = 1;
  const portals: PortalHost = async (box) => {
    const id = nextId++;
    await new Promise<void>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      control.port1.postMessage({ type: 'portals', id, box } satisfies FrameRequest);
    });
    return new URL(`${PORTAL_PREFIX}${box}/`, url).href;
  };
  return { link, portals };
}
