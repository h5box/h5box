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

import { FRAME_HELLO, type FrameBoot, type FrameHello, type FrameReply, type FrameRequest, type FrameStart } from '../frame/protocol.ts';
import { PORTAL_PREFIX } from '../portal/protocol.ts';
import { E } from '../shared/errno.ts';
import type { ScreenHost } from './display.ts';
import type { PortalHost } from './h5box.ts';
import { H5BoxError, WorkerLink, type KernelPort, type ToKernelWorker } from './link.ts';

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
   * down. Taking it out of the document ends the box, which then fails every call (H5Box.onFailure;
   * docs/architecture.md, 隔离的源).
   */
  parent?: Element | ShadowRoot;
  /**
   * What the frame may ask the browser for besides its scripts, its origin, downloads (the browser's own download
   * prompt guards them), forms (bounded on the frame document itself by form-action 'self') and cross-origin isolation: none by default (docs/architecture.md, 隔离的源). 'pointer-lock' (the iframe's sandbox gets allow-pointer-lock): the
   * display locks the pointer for a program that asks (games, 3D views); 'fullscreen': the display goes fullscreen
   * for a program that asks in a user's gesture; 'screen-wake-lock': the display keeps the screen on while a program
   * asks (an idle inhibitor); 'autoplay' (sound without a click in the frame); 'clipboard-write': the fallback of a copy
   * to the system's clipboard (writeText, where execCommand('copy') did not take). Each but the first goes into the
   * iframe's allow attribute. An unknown name fails boot() with EINVAL.
   */
  allow?: FrameCapability[];
}

/** What FrameOptions.allow can list, in the order the iframe's attributes have them. */
export const FRAME_CAPABILITIES = ['pointer-lock', 'fullscreen', 'screen-wake-lock', 'autoplay', 'clipboard-write', 'serial'] as const;
export type FrameCapability = (typeof FRAME_CAPABILITIES)[number];

/** The iframe's sandbox and allow attributes with `capabilities` (FrameOptions.allow); EINVAL for one not in FRAME_CAPABILITIES. */
export function frameAttributes(capabilities: readonly FrameCapability[] = []): { sandbox: string; allow: string } {
  if (!Array.isArray(capabilities)) throw new H5BoxError('EINVAL: frame.allow: not a list of capabilities', E.INVAL);
  // By place, not value: an undefined (or a hole) is found too.
  const bad = capabilities.findIndex((c) => !FRAME_CAPABILITIES.includes(c));
  if (bad >= 0) throw new H5BoxError(`EINVAL: frame.allow: unknown capability ${String(JSON.stringify(capabilities[bad]))}: one of ${FRAME_CAPABILITIES.join(', ')}`, E.INVAL);
  const given = FRAME_CAPABILITIES.filter((c) => capabilities.includes(c));
  return {
    // Downloads and forms: the desktop's file windows and pages in the box start them; downloads are guarded by the browser's prompt, and forms in the frame document itself by form-action 'self'.
    sandbox: `allow-scripts allow-same-origin allow-downloads allow-forms${given[0] === 'pointer-lock' ? ' allow-pointer-lock' : ''}`,
    allow: ['cross-origin-isolated', ...given.filter((c) => c !== 'pointer-lock')].join('; '),
  };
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
export function refusedBy(ev: SecurityPolicyViolationEvent, url: URL): string | null {
  const directive = ev.effectiveDirective || ev.violatedDirective?.split(' ')[0];
  if (ev.disposition !== 'enforce' || !FRAME_DIRECTIVES.includes(directive)) return null;
  const blocked = ev.blockedURI;
  if (![url.href, url.href.replace(/#.*/, ''), url.origin, `${url.origin}/`].includes(blocked)) return null;
  // The one the policy has: frame-src, else child-src, else default-src.
  const directives = new Map((ev.originalPolicy ?? '').split(';').map((d) => [d.trim().split(/\s+/)[0].toLowerCase(), d.trim()]));
  return FRAME_DIRECTIVES.map((name) => directives.get(name)).find(Boolean) ?? directive;
}

/** Waits for the frame page in `iframe` to say it runs: its hello. */
function started(iframe: HTMLIFrameElement, url: URL): Promise<FrameHello> {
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
      resolve(ev.data as FrameHello);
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

/** How often the embedder looks at a frame that has started: whether its iframe is in the document, and whether the frame answered. */
export const WATCH_MS = 1000;
/** Looks at which a ping was found unanswered, at the least, before the frame is taken for gone... */
export const MISSES = 3;
/** ...and the least time since that ping (performance.now()). */
export const SILENCE_MS = 10_000;

/**
 * Watches a frame that has started, until `lost` is called (once) or stop(). Each look, a timer of this page:
 * the iframe out of the document is lost at once (`connected`); otherwise a ping goes out (`ping`: to the
 * frame's page and to the box's worker) unless one is owed, and answered() is what a pong of either calls.
 *
 * Both are signs of life of their own: the page's main thread may be held up for long (a page of the box on
 * the same origin shares its event loop where the frame has no Document-Isolation-Policy: a loop, a breakpoint,
 * an alert()) while calls go straight to the worker; the worker may be busy (a long synchronous step, a
 * breakpoint in it) while the page answers. Only when neither answers is the frame gone: a crash, a page
 * navigated away. And only once one has answered: a frame.js older than this script answers no ping, and is
 * then watched as before there were pings (its iframe in the document, its hello), not taken for gone.
 *
 * A ping owed is lost once it was found unanswered at MISSES looks and SILENCE_MS have gone by since it went:
 * 10 to 11 s in a tab in front, or a background tab whose timers run once a second; 3 to 4 minutes where they
 * run once a minute (Chromium, hidden for 5 minutes). Answers come by message events, which are not throttled.
 * After the tab or the computer slept, the timer that is due comes at once, but it is one look: the next two
 * are a second apart at least, and the pong long there by then. No look comes after `lost` or stop().
 */
export function watchFrame(connected: () => boolean, ping: () => void, lost: (why: string) => void): { answered(): void; stop(): void } {
  /** A pong has come: from now on, silence counts. */
  let heard = false;
  /** When the ping that is not answered yet went (-1: none is owed), and the looks since that found it so. */
  let owedAt = -1;
  let misses = 0;
  const send = (): void => {
    owedAt = performance.now();
    misses = 0;
    ping();
  };
  const look = (): void => {
    if (!connected()) return lost('its iframe was taken out of the document');
    if (owedAt < 0) send();
    else if (heard && ++misses >= MISSES && performance.now() - owedAt >= SILENCE_MS) {
      return lost(`neither its page nor the box's worker has answered for ${SILENCE_MS / 1000} s`);
    }
    timer = setTimeout(look, WATCH_MS);
  };
  send();
  let timer = setTimeout(look, WATCH_MS);
  return {
    answered: () => {
      heard = true;
      owedAt = -1;
    },
    stop: () => clearTimeout(timer),
  };
}

/** How long the frame may take to answer box.display.attach() or detach(): a frame.js older than h5box.js answers neither. */
const DISPLAY_ANSWER_MS = 20_000;

/** Boots a kernel in a frame page on another origin. */
export async function openFrame(options: FrameOptions, boot: FrameBoot): Promise<{ link: WorkerLink; portals: PortalHost; screens: ScreenHost }> {
  const url = new URL(String(options.url), location.href);
  const parent = options.parent ?? document.body ?? document.documentElement;
  // An iframe outside the document never loads: boot() would wait for it forever.
  if (!parent.isConnected) throw new H5BoxError('EINVAL: frame.parent is not in the document', E.INVAL);
  // Cross-origin isolation (SharedArrayBuffer) reaches another origin's frame of an isolated page only if
  // delegated (a frame page isolated by its own Document-Isolation-Policy does not need it). The frame needs its
  // origin (storage, service worker) and scripts, nothing else (no popups, no navigating this page) but what the
  // embedder allows.
  const { sandbox, allow } = frameAttributes(options.allow);
  const iframe = document.createElement('iframe');
  iframe.allow = allow;
  iframe.setAttribute('sandbox', sandbox);
  iframe.hidden = true;
  iframe.title = 'h5box';
  iframe.src = url.href;
  const ready = started(iframe, url);
  // In a shadow root too: the frame's messages come from its window wherever the element is.
  parent.append(iframe);
  let hello: FrameHello;
  try {
    hello = await ready;
  } catch (err) {
    iframe.remove();
    throw err;
  }

  const kernel = new MessageChannel();
  const control = new MessageChannel();
  const pending = new Map<number, { resolve: (capture: boolean) => void; reject: (err: Error) => void; csp?: string }>();
  const displays = new Map<number, { resolve: (reply: Extract<FrameReply, { type: 'display' }>) => void; reject: (err: Error) => void }>();
  /** Asked of the frame's document: persistStorage(), and a serial port (what the one chosen says of itself). */
  const persisting = new Map<number, { resolve: (answer: any) => void; reject: (err: Error) => void }>();
  /** While the display is shown in the frame: where the keyboard goes in this page. */
  let keyboard: ReturnType<typeof watchKeyboard> | null = null;
  /**
   * The frame went away (watchFrame: the iframe out of the document, neither its page nor its worker answering,
   * a new page in it): the box ends as a lite box that stops responding does (lite/box.ts), and this page hears
   * of it (WorkerLink.stop, H5Box.onFailure). The frame's word is never needed for it: a frame can only hasten it.
   */
  const lost = (why: string): void => link.stop(new H5BoxError(`the box's frame stopped responding and was shut down (${why}); boot a new one`, E.IO));
  // A page of the frame's origin that says hello again is a new page in the iframe (reloaded, or the iframe moved).
  const onHello = (ev: MessageEvent): void => {
    if (ev.source === iframe.contentWindow && ev.origin === url.origin && (ev.data as { type?: unknown })?.type === FRAME_HELLO) lost('its page was loaded again');
  };
  const close = (): void => {
    watch.stop();
    keyboard?.stop();
    removeEventListener('message', onHello);
    iframe.remove();
    kernel.port1.close();
    control.port1.close();
    for (const p of [...pending.values(), ...displays.values(), ...persisting.values()]) p.reject(link.failure ?? new H5BoxError('the box was shut down'));
    pending.clear();
    displays.clear();
    persisting.clear();
  };
  // Nothing goes to a frame out of the document: a call then fails at once, without waiting for the next look.
  const port: KernelPort = {
    postMessage: (message, transfer) => (iframe.isConnected ? kernel.port1.postMessage(message, transfer ?? []) : lost('its iframe was taken out of the document')),
    get onmessage() {
      return kernel.port1.onmessage;
    },
    set onmessage(handler) {
      kernel.port1.onmessage = handler;
    },
  };
  const link = new WorkerLink(port, null, close);
  control.port1.onmessage = (ev: MessageEvent) => {
    const reply = ev.data as FrameReply;
    // Only a sign of life (as the worker's, link.onPong): the frame's page says nothing this page acts on.
    if (reply?.type === 'pong') watch.answered();
    else if (reply?.type === 'failed') {
      link.fail(String(reply.message));
    } else if (reply?.type === 'done') {
      const p = pending.get(reply.id);
      pending.delete(reply.id);
      if (reply.error !== undefined) p?.reject(new H5BoxError(String(reply.error), typeof reply.errno === 'number' ? reply.errno : undefined));
      // A frame page whose service worker does not say it adds the policy asked for (one older than this script) is
      // not used: its portals would go out without it, or with it added where a page of the box gets around it.
      else if (reply.csp !== p?.csp || (p?.csp !== undefined && reply.worker !== true)) {
        p?.reject(new H5BoxError(`EOPNOTSUPP: the frame ${url.href} does not add the portals' csp in its service worker: it is older than h5box.js`, E.OPNOTSUPP));
      } else p?.resolve(reply.capture === true);
    } else if (reply?.type === 'replaced') {
      replaced.get(String(reply.box))?.(typeof reply.csp === 'string' ? reply.csp : null);
    } else if (reply?.type === 'display') {
      const p = displays.get(reply.id);
      displays.delete(reply.id);
      p?.resolve(reply);
    } else if (reply?.type === 'persisted' || reply?.type === 'serial') {
      const p = persisting.get(reply.id);
      persisting.delete(reply.id);
      if (reply.error !== undefined) p?.reject(new H5BoxError(String(reply.error), typeof reply.errno === 'number' ? reply.errno : undefined));
      else p?.resolve(reply.type === 'serial' ? reply.port : reply.persisted === true);
    } else if (reply?.type === 'keyboard' && (reply.is === 'away' || reply.is === 'taken')) {
      keyboard?.said(reply.is, typeof reply.seq === 'number' ? reply.seq : undefined);
    }
  };
  const start: FrameStart = { type: FRAME_HELLO, boot };
  iframe.contentWindow?.postMessage(start, url.origin, [kernel.port2, control.port2]);
  // From now, booting included: a frame that goes away while its kernel boots fails boot(). The worker answers
  // once it has started (until then the page does); its port takes the ping as it is, in the document or not.
  const watch = watchFrame(
    () => iframe.isConnected,
    () => {
      control.port1.postMessage({ type: 'ping' } satisfies FrameRequest);
      kernel.port1.postMessage({ type: 'ping' } satisfies ToKernelWorker);
    },
    lost,
  );
  link.onPong = () => watch.answered();
  addEventListener('message', onHello);

  let nextId = 1;
  /** What hears, for a box, that the frame's service worker adds another policy than the box asked for. */
  const replaced = new Map<string, (csp: string | null) => void>();
  const portals: PortalHost = async (box, { csp }, onReplaced) => {
    replaced.set(box, onReplaced);
    const id = nextId++;
    const capture = await new Promise<boolean>((resolve, reject) => {
      pending.set(id, { resolve, reject, csp });
      control.port1.postMessage({ type: 'portals', id, box, csp } satisfies FrameRequest);
    });
    // The frame passes a capture request to its service worker; the answer comes from the document, on `reply`.
    portals.capture = capture ? (request, reply) => control.port1.postMessage({ type: 'capture', request } satisfies FrameRequest, [reply]) : null;
    return new URL(`${PORTAL_PREFIX}${box}/`, url).href;
  };
  // box.persistStorage(): the frame's document asks, its origin keeps the box's storage. No time limit: Firefox asks
  // the user, who may take long. A frame.js older than h5box.js says nothing of it in its hello.
  const older = (what: string): H5BoxError => new H5BoxError(`EOPNOTSUPP: ${what}: the frame ${url.href} is older than h5box.js`, E.OPNOTSUPP);
  const asked = <T>(request: FrameRequest & { id: number }): Promise<T> =>
    new Promise((resolve, reject) => {
      persisting.set(request.id, { resolve, reject });
      control.port1.postMessage(request);
    });
  link.persist = async () => {
    if (hello.persist !== true) throw older('box.persistStorage()');
    return asked({ type: 'persist', id: nextId++ });
  };
  // box.serial.request(): the frame's document asks the user, in a gesture of its own: it shows a bar with a button
  // (serial.page.js). A frame that is not shown yet is put over this page's top while a bar is up: hidden again after
  // the last, unless the display was attached meanwhile (its own style then: only the bar's sets top).
  let bars = 0;
  link.pickSerial = async (options) => {
    if (!hello.serial) throw older('box.serial');
    if (iframe.hidden) {
      iframe.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:3em;border:0;z-index:99999';
      iframe.hidden = false;
    }
    bars++;
    return asked({ type: 'serial', id: nextId++, options }).finally(() => {
      if (!--bars && iframe.style.top) {
        iframe.style.cssText = '';
        iframe.hidden = true;
      }
    });
  };
  const watchKeys = (on: boolean): void => {
    keyboard?.stop();
    keyboard = on ? watchKeyboard(iframe, (to, seq, at) => control.port1.postMessage({ type: 'keyboard', to, seq, at, now: performance.now() } satisfies FrameRequest)) : null;
  };
  return { link, portals, screens: frameScreens(iframe, watchKeys, hello, older, (request) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        displays.delete(id);
        reject(new H5BoxError(`ETIMEDOUT: the frame ${url.href} did not answer box.display.${request.op}() within ${DISPLAY_ANSWER_MS / 1000} s: it may be older than h5box.js`, E.TIMEDOUT));
      }, DISPLAY_ANSWER_MS);
      const settle = <T>(f: (v: T) => void) => (v: T): void => {
        clearTimeout(timer);
        f(v);
      };
      displays.set(id, { resolve: settle(resolve), reject: settle(reject) });
      control.port1.postMessage({ type: 'display', id, ...request } satisfies FrameRequest);
    });
  }) };
}

/**
 * The display of a box in a frame: shown in the frame's own document (canvases cannot be handed to a document of
 * another origin in every browser, docs/gui.md), so the frame's iframe is what goes into the container, made
 * visible and as large as it. Moving an iframe in the document loads it again, which would end the box, but for
 * Element.moveBefore(): where a browser has none, only an iframe already in the container (FrameOptions.parent)
 * can be shown there.
 */
type FrameDisplayAsk = FrameRequest extends infer R ? (R extends { type: 'display' } ? Omit<R, 'type' | 'id'> : never) : never;

function frameScreens(iframe: HTMLIFrameElement, watchKeys: (on: boolean) => void, hello: FrameHello, older: (what: string) => H5BoxError, ask: (request: FrameDisplayAsk) => Promise<Extract<FrameReply, { type: 'display' }>>): ScreenHost {
  let shown = false;
  const answer = async (request: Parameters<typeof ask>[0]): Promise<Extract<FrameReply, { type: 'display' }>> => {
    const reply = await ask(request);
    if (reply.error !== undefined) throw new H5BoxError(String(reply.error), typeof reply.errno === 'number' ? reply.errno : undefined);
    return reply;
  };
  const hide = (): void => {
    iframe.style.cssText = '';
    iframe.hidden = true;
  };
  return {
    here: false,
    async attach(container, options) {
      if (shown) throw new H5BoxError('EBUSY: box.display is attached to a page already: detach() first', E.BUSY);
      if ((options.agent?.handoff === 'pause' || options.agent?.controls !== undefined) && hello.agentHandoff !== true) {
        throw older('box.display.attach() agent handoff/controls');
      }
      if (!container.contains(iframe)) {
        const move = (container as Element & { moveBefore?: (node: Node, child: Node | null) => void }).moveBefore;
        if (typeof move !== 'function') {
          throw new H5BoxError(
            "EOPNOTSUPP: box.display.attach(): this browser cannot move the box's frame into the container without loading it again (it has no Element.moveBefore): boot with frame: { parent } in the container",
            E.OPNOTSUPP,
          );
        }
        try {
          move.call(container, iframe, null);
        } catch (err) {
          throw new H5BoxError(`EINVAL: box.display.attach(): the box's frame cannot go into the container: ${(err as Error)?.message ?? err}`, E.INVAL);
        }
      }
      shown = true;
      iframe.hidden = false;
      iframe.style.cssText = 'display: block; width: 100%; height: 100%; border: 0';
      try {
        const { info } = await answer({ op: 'attach', options });
        if (shown) watchKeys(true);
        return info!;
      } catch (err) {
        shown = false;
        hide();
        throw err;
      }
    },
    async detach() {
      if (!shown) return;
      shown = false;
      watchKeys(false);
      try {
        await answer({ op: 'detach' });
      } finally {
        hide();
      }
    },
    async composite(capture) {
      if (!shown) return null;
      try {
        const r = await answer({ op: 'composite', capture });
        return r.png instanceof Uint8Array && r.png.byteLength >= 8 ? r.png : null;
      } catch {
        return null;
      }
    },
    async captureWindow(window, options) {
      if (!shown) return null;
      try {
        const r = await answer({ op: 'captureWindow', window, maxSide: options?.maxSide, maxPixels: options?.maxPixels });
        if (r.png instanceof Uint8Array && r.png.byteLength >= 8 && Number.isInteger(r.width) && (r.width as number) > 0 && Number.isInteger(r.height) && (r.height as number) > 0) {
          return { png: r.png, width: r.width as number, height: r.height as number };
        }
      } catch {
        return null;
      }
      return null;
    },
    // The iframe goes with the box.
    remove() {},
  };
}

/**
 * The keyboard in this page while the display is shown in the box's frame (docs/desktop.md 网页窗口). Where it goes to an
 * element of this page, the frame hears it is away (its web windows' pages may not take it). Where it then comes into the
 * frame, the frame hears of that too (its document hears nothing of it itself in Chromium) and answers `taken` if the
 * screen did not take it since (a press there, the focus coming into it): a page of the box's took it by itself, and it
 * goes back to the element it came from. The frame's answer comes after its word of any press before (one port), and
 * not in the event in which the focus went (taken back there, the keys still went to the page: Chromium). In Firefox
 * activeElement is still body during blur (becoming the iframe on a later task while document.hasFocus() stays true),
 * and the frame's own `taken` notice can arrive before blur finishes updating activeElement: each page focus carries a
 * monotonic `seq` so an early `taken` for the current epoch waits for activeElement to become the iframe and restores
 * a task later without another round trip, while a stale `taken` from an earlier epoch is ignored. A frame that has not
 * said it heard `away` (one older than this script) says nothing more either. Each word that the keyboard went to an
 * element of this page carries `at`, when the gesture was (the focus event's time stamp, this page's `performance.now()`),
 * for the frame to set against its own press: the words come in the order they were sent, which a frame whose document
 * was busy handles after a press that was made before them.
 */
export function watchKeyboard(
  iframe: HTMLIFrameElement,
  tell: (to: 'page' | 'frame', seq: number, at?: number) => void,
): { said(is: 'away' | 'taken', seq?: number): void; stop(): void } {
  const doc = iframe.ownerDocument;
  const view = doc.defaultView!;
  /** The element with the focus, in shadow roots too. */
  const active = (): Element | null => {
    let at = doc.activeElement;
    while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
    return at;
  };
  const now = active();
  let last: HTMLElement | null = now instanceof HTMLElement && now !== iframe && now !== doc.body ? now : null;
  /** The frame speaks this. */
  let armed = false;
  let seq = 0;
  /** `seq` for which the frame already reported `taken` before active() became the iframe (0: none). */
  let takenSeq = 0;
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelBlur = (): void => {
    if (blurTimer === undefined) return;
    clearTimeout(blurTimer);
    blurTimer = undefined;
  };
  const restore = (): void => {
    cancelBlur();
    takenSeq = 0;
    if (last?.isConnected) {
      view.focus?.();
      last.focus({ preventScroll: true });
    } else iframe.blur();
  };
  const intoFrame = (): void => {
    cancelBlur();
    if (takenSeq === seq && seq > 0) blurTimer = setTimeout(restore, 0);
    else if (armed) tell('frame', seq);
  };
  // In Firefox activeElement is still body during window.blur (becoming the iframe on a later task while
  // document.hasFocus() stays true), and after a programmatic restore Firefox can move activeElement straight
  // from `last` to the iframe without firing window.blur at all; focusing before activeElement becomes the iframe
  // is overwritten by Firefox's pending focus update.
  const waitForIframe = (forTaken = false): void => {
    if (!doc.hasFocus()) return;
    if (blurTimer !== undefined) {
      if (!forTaken) return;
      cancelBlur();
    }
    const waiting = (at: Element | null): boolean => at === doc.body || (forTaken && takenSeq === seq && at === last);
    if (!waiting(active())) return;
    const end = performance.now() + 500;
    const check = (): void => {
      blurTimer = undefined;
      const at = active();
      if (at === iframe) return intoFrame();
      if (performance.now() < end && doc.hasFocus() && waiting(at)) blurTimer = setTimeout(check, 4);
      else if (forTaken) takenSeq = 0;
    };
    blurTimer = setTimeout(check, 0);
  };
  const onFocusIn = (ev: FocusEvent): void => {
    const at = ev.composedPath()[0];
    if (at === iframe) return;
    cancelBlur();
    takenSeq = 0;
    last = at instanceof HTMLElement ? at : null;
    tell('page', ++seq, ev.timeStamp);
  };
  // Into the frame: this window loses the focus, the iframe the active element as it does (or a task later in Firefox).
  const onBlur = (): void => {
    cancelBlur();
    if (active() === iframe) return intoFrame();
    const pending = takenSeq === seq && seq > 0;
    if (armed || pending) waitForIframe(pending);
  };
  doc.addEventListener('focusin', onFocusIn, true);
  view.addEventListener('blur', onBlur);
  if (now !== iframe) tell('page', ++seq, performance.now());
  return {
    said(is, replySeq) {
      if (is === 'away') {
        armed = true;
        return;
      }
      if (replySeq !== undefined && replySeq !== seq) return;
      if (active() === iframe) return restore();
      if (replySeq !== undefined) {
        takenSeq = replySeq;
        waitForIframe(true);
      }
    },
    stop() {
      cancelBlur();
      doc.removeEventListener('focusin', onFocusIn, true);
      view.removeEventListener('blur', onBlur);
    },
  };
}
