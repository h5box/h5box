// Web windows on the page (dist/webwin.js, docs/desktop.md 网页窗口): what the screen (page.ts) loads once a layout
// has a web window, and not before. The display stacks, places, sizes and focuses web windows as it does the clients'
// (page.ts puts their elements where it says, at their z-index); this puts an iframe of the window's page (a page of the
// box's own server, through the Portal) into its element once, and keeps it there while the window lives: the iframe is
// never moved again, so that it is not loaded again (raising a window changes its z-index alone). The iframe of a
// window without the keyboard takes no pointer events: a press there is on the window's element, raises the window and
// gives the iframe the keyboard; the press goes no further. A press on a web window's frame is told to the display ahead
// of the input (FromPage press), which moves, resizes or raises the window by it. While a button is down on the screen
// (the screen's element has the class held, page.ts) no iframe takes pointer events either: the screen's pointer capture
// does not keep the moves over another process's iframe (Chromium's frame mode), so a drag across one went to it. Nor
// while the keyboard is away on the embedder's page (the class away, page.ts): a page that takes it then by itself
// (focus() in it, autofocus) has it given back there, and the user's own press comes to the screen first.

import { collectDroppedFiles } from '../browser/agent-protocol.ts';
import type { BrowserHostApi } from '../browser/host.ts';
import {
  CAPTURE_MARK,
  CAPTURE_MARKED,
  CAPTURE_REQUEST,
  PORTAL_PREFIX,
  portalAt,
  type CaptureMark,
  type CaptureReply,
  type CaptureRequest,
} from '../portal/protocol.ts';
import type { DisplayCall } from './page.ts';
import { framePart, type FromPage, type ScreenWindow } from './screen.ts';

/** What the screen gives its web windows. */
export interface WebHost {
  /** The screen's element, its shadow root, and the element it made for window `id`. */
  screen: HTMLElement;
  shadow: ShadowRoot;
  box(id: number): HTMLElement | undefined;
  call: DisplayCall;
  send(m: FromPage): void;
  /** The pointer left the clients' windows for a web window's content. */
  leave(): void;
  /** Where an event is, in output pixels; units per pixel. */
  where(ev: { clientX: number; clientY: number }): { x: number; y: number };
  scale(): number;
  /** The screen has the keyboard (its element or its input method's textarea); give it the keyboard. */
  focused(): boolean;
  focusScreen(): void;
  /** The keyboard is away on the embedder's page; give it back there (from a page of the box's that took it). */
  away(): boolean;
  /** The screen is in a frame: giveBack() posts to the embedder rather than calling focus() in this event. */
  readonly inFrame?: boolean;
  giveBack(): void;
  /** A button is down on the screen (it holds the pointer). */
  pressing(): boolean;
  /** The shell and the desktop again (a window's content finished loading). */
  relayout(): void;
  /** Lazily loads the Page Host (browser.host.js) for host-managed app windows (pywebview / Electron). */
  browserHost?: () => Promise<BrowserHostApi>;
}

export interface WebWindows {
  readonly sheet: CSSStyleSheet;
  /** Whether an event is on a web window's frame (the pointer there is on none of the clients' windows). */
  over(ev: Event): boolean;
  /** The windows changed (the screen's layout, its web windows' elements placed): before the shell's layout. */
  layout(windows: ScreenWindow[]): void;
  /** Updates whether web windows' pages may take focus (when away or window focus changed), without moving focus. */
  sync(): void;
  /** The keyboard where the last layout has it, now that the screen's buttons are up. */
  keyboard(): void;
  /** Captures web window `id`'s DOM as straight RGBA (`width` x `height`), or null if unavailable. */
  capture(id: number, width: number, height: number): Promise<Uint8Array | null>;
  /** Detaches all web window iframes synchronously and closes their windows so Chromium terminates a wedged same-origin DIP renderer. */
  crashAll(): void;
  remove(): void;
}

/** How long a web window's page may take to load before it no longer shows as loading. */
const LOAD_MS = 30_000;
/** Timeout for capturing a web window (within DISPLAY_ANSWER_MS = 20 s and aligned with portal SW's 10 s query limit). */
const CAPTURE_TIMEOUT_MS = 10_000;
/** Timeout for the post-load CAPTURE_MARK handshake with portal.sw.js (fast fail if a page has no shim). */
const CAPTURE_MARK_MS = 3_000;

const STYLE = `
.web { position: absolute; overflow: hidden; background: #fff; color: #222; }
.web > iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; display: block; }
.web.off > iframe, .held .web > iframe, .away .web > iframe { pointer-events: none; }
`;

/** A web window's iframe on the page. */
interface Shown {
  el: HTMLDivElement;
  frame: HTMLIFrameElement | null;
  hostTab?: string;
  host?: BrowserHostApi | null;
  lastSync?: string;
  loading: boolean;
  loadTimer?: ReturnType<typeof setTimeout>;
  ready: Promise<void>;
  markReady: () => void;
  abort: AbortController;
  focused: boolean;
  /** The document whose documentElement we marked inert while unfocused or away (null: none). */
  inertDoc: Document | null;
}

/** Makes the web windows of a screen (`h`). */
export function createWebWindows(h: WebHost): WebWindows {
  const doc = h.screen.ownerDocument;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  const shown = new Map<number, Shown>();
  let windows: ScreenWindow[] = [];
  /** When each opened and its page loaded (performance.timeOrigin + performance.now()), for measurements: h5boxWebWindows on the screen's shadow host. */
  const times: Record<number, { opened: number; loaded?: number }> = ((h.shadow.host as { h5boxWebWindows?: Record<number, { opened: number; loaded?: number }> }).h5boxWebWindows ??= {});
  const now = (): number => performance.timeOrigin + performance.now();

  /**
   * Keeps a same-origin page's documentElement inert while its window does not have the keyboard (unfocused or keyboard
   * away on the embedder's page): focus() and autofocus inside it then become no-ops at the source (no cross-process
   * focus bounce in Firefox) while the page stays visible; if the page is cross-origin or clears inert itself, the
   * focus/blur reclaim paths still take the keyboard back.
   */
  const syncOne = (s: Shown): void => {
    if (!s.frame) return;
    const want = !s.focused || h.away();
    try {
      const d = s.frame.contentDocument;
      const root = d?.documentElement;
      if (!d || !root) return;
      if (want) {
        if (!root.inert) root.inert = true;
        s.inertDoc = d;
      } else if (s.inertDoc === d) {
        root.inert = false;
        s.inertDoc = null;
      }
    } catch {
      // Not reachable.
    }
  };
  const sync = (): void => {
    for (const s of shown.values()) syncOne(s);
  };

  const loaded = (id: number, s: Shown): void => {
    clearTimeout(s.loadTimer);
    s.loadTimer = undefined;
    if (s.frame) s.frame.style.display = '';
    s.markReady();
    if (!s.loading) return;
    s.loading = false;
    if (times[id]) times[id].loaded ??= now();
    const w = windows.find((x) => x.id === id);
    if (w) delete w.loading;
    h.relayout();
  };

  const dispose = (s: Shown): void => {
    clearTimeout(s.loadTimer);
    s.loadTimer = undefined;
    s.markReady();
    s.abort.abort();
  };

  const wireFrameLoad = (id: number, s: Shown, f: HTMLIFrameElement): void => {
    f.addEventListener('load', () => {
      let stole = false;
      try {
        stole = f.contentDocument?.hasFocus() === true;
        f.contentWindow?.addEventListener('focus', () => reclaim(s), true);
        // A press in the page is the user's (an agent's input never goes into it): the display hears of it, as of a press
        // on the screen, whatever the focus does then (Firefox tells nothing of a press into a page that had the keyboard
        // before). A page out of reach: onBlur.
        f.contentWindow?.addEventListener('pointerdown', (ev) => ev.isTrusted && h.send({ type: 'input', events: [] }), true);
      } catch {
        // Not reachable.
      }
      syncOne(s);
      if (stole && (!s.focused || h.away())) {
        if (h.inFrame && h.away()) h.giveBack();
        else queueMicrotask(() => (h.away() ? h.giveBack() : h.focusScreen()));
      }
      loaded(id, s);
    });
  };

  const create = (w: ScreenWindow): Shown => {
    const el = doc.createElement('div');
    el.className = 'web';
    if (w.web?.bg) el.style.background = w.web.bg;
    times[w.id] = { opened: now() };
    // The pointer over a web window is on none of the clients' windows; a press or a move there is not the screen's input.
    el.addEventListener('pointerenter', (ev) => ev.buttons || h.leave());
    for (const type of ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'contextmenu', 'dragenter', 'dragover', 'drop'] as const) el.addEventListener(type, (ev) => ev.stopPropagation());
    // A press that comes to the window's element is the window's, not the page's (no text selection): its iframe takes
    // no pointer events (a window without the keyboard), or the browser sent the press here and not into the page
    // (Chromium's frame mode, a frame after the iframe moved: the default there took the keyboard from the page and gave it
    // nowhere). The screen takes the keyboard, and the iframe once the display says the window has it: its layout, or the
    // answer where nothing changed (keyboard()). Not at the press: Firefox moves the focus after it, to the iframe's
    // element then (its document left without the keyboard).
    el.addEventListener('pointerdown', (ev) => {
      const cur = shown.get(w.id);
      const uiTarget = ev.target instanceof Element && Boolean(ev.target.closest('.h5-app-ui'));
      if (uiTarget || (cur && !cur.frame)) {
        if (cur && !cur.focused) {
          h.send({ type: 'input', events: [] });
          void h.call('update', w.id, { focused: true }).catch(() => {});
        }
        return;
      }
      ev.preventDefault();
      // The user's input, which the screen's own handler does not get (an agent's waits after it, arbiter.ts).
      h.send({ type: 'input', events: [] });
      h.focusScreen();
      h.call('update', w.id, { focused: true }).then(() => cur?.focused && keyboard(), () => {});
    });

    const hostTab = w.web?.hostTab;
    let markReady!: () => void;
    const ready = new Promise<void>((r) => (markReady = r));
    const abort = new AbortController();
    if (hostTab) {
      const s: Shown = { el, frame: null, hostTab, host: null, loading: true, ready, markReady, abort, focused: false, inertDoc: null };
      const hasFiles = (dt: DataTransfer | null): boolean => Boolean(dt && ((dt.files && dt.files.length > 0) || Array.from(dt.types ?? []).includes('Files')));
      el.addEventListener('dragenter', (ev) => {
        if (s.frame && hasFiles(ev.dataTransfer)) ev.preventDefault();
      });
      el.addEventListener('dragover', (ev) => {
        if (s.frame && hasFiles(ev.dataTransfer)) {
          ev.preventDefault();
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
        }
      });
      el.addEventListener('drop', (ev) => {
        if (!s.frame || !s.host) return;
        const collected = collectDroppedFiles(ev.dataTransfer);
        if (!collected) return;
        ev.preventDefault();
        const rect = el.getBoundingClientRect();
        const x = Math.round(ev.clientX - rect.left);
        const y = Math.round(ev.clientY - rect.top);
        const send = (files: { path: string; blob: Blob | null }[]): void => {
          if (files.length && s.host) s.host.dropOnAppWindow(hostTab, files, x, y);
        };
        if (Array.isArray(collected)) send(collected);
        else void collected.then(send);
      });
      void h.browserHost?.().then((host) => {
        if (shown.get(w.id) !== s) return;
        s.host = host;
        const f = host.attachAppWindow(hostTab, w.id, el, {
          setTitle: (title) => h.send({ type: 'title', window: w.id, title }),
          close: () => h.send({ type: 'close', window: w.id }),
        });
        if (!f) {
          loaded(w.id, s);
          const cur = windows.find((x) => x.id === w.id);
          if (cur) s.focused = cur.info.focused;
          if (s.focused && !h.away()) keyboard();
          return;
        }
        s.frame = f;
        f.referrerPolicy = 'no-referrer';
        f.tabIndex = -1;
        f.title = w.info.title;
        wireFrameLoad(w.id, s, f);
        const cur = windows.find((x) => x.id === w.id);
        if (cur) {
          s.focused = cur.info.focused;
          host.syncAppWindow(hostTab, { x: cur.x, y: cur.y, width: cur.width, height: cur.height, state: cur.info.state, hidden: cur.hidden, focused: cur.info.focused });
        }
        syncOne(s);
        if (s.focused && !h.away()) keyboard();
      }, () => {
        if (shown.get(w.id) === s) loaded(w.id, s);
      });
      s.loadTimer = setTimeout(() => loaded(w.id, s), LOAD_MS);
      return s;
    }

    const f = doc.createElement('iframe');
    const s: Shown = { el, frame: f, loading: true, ready, markReady, abort, focused: false, inertDoc: null };
    // The Portal's page as it is: its own policy (enablePortals({ csp })), no sandbox (the Portal's service worker serves
    // no opaque origin), no credentialless (another storage partition, without that worker). Nothing of the page's
    // address goes to the box's server; out of the page's Tab order (the window is reached by its taskbar button).
    f.referrerPolicy = 'no-referrer';
    f.tabIndex = -1;
    f.title = w.info.title;
    wireFrameLoad(w.id, s, f);
    // A window that opens without the keyboard, or while the keyboard is away, shows its page once it has loaded (or has
    // the keyboard): a page that focuses itself as it loads (autofocus, a script) cannot while it is not shown (but in
    // WebKit: load() above), and once it is, it is heard of.
    if (!w.info.focused || h.away()) f.style.display = 'none';
    s.loadTimer = setTimeout(() => loaded(w.id, s), LOAD_MS);
    f.src = w.web!.url;
    el.append(f);
    return s;
  };

  /** The web window whose frame (the shell's, data-window) an event is on. */
  const frameOf = (ev: Event): ScreenWindow | undefined => {
    const f = ev.composedPath().find((n) => (n as HTMLElement).classList?.contains('frame') === true) as HTMLElement | undefined;
    const w = f && windows.find((x) => x.id === Number(f.dataset.window));
    return w?.web && w.frame ? w : undefined;
  };
  // A press on a web window's frame: the display hears of it ahead of the input that follows. Not one on the frame's
  // buttons: those are the shell's, and the display hears of no input of theirs (no release to end what the press began).
  const onPress = (ev: PointerEvent): void => {
    const w = ev.isPrimary && !ev.composedPath().some((n) => (n as Element).localName === 'button') ? frameOf(ev) : undefined;
    if (!w?.frame) return;
    const at = h.where(ev);
    const k = h.scale();
    const part = ev.button === 0 ? framePart(w.frame, at.x / k, at.y / k) : 0;
    h.send({ type: 'press', window: w.id, part, x: at.x, y: at.y });
  };
  h.shadow.addEventListener('pointerdown', onPress as EventListener, true);
  // A page that takes the keyboard itself (focus() in it: autofocus, a script) while its window does not have it, or
  // while the keyboard is away on the embedder's page: it goes back to the screen, where the display has it, or to the
  // embedder's page. What says so: the screen's focusout (Chromium, WebKit), the page's own window's focus (Firefox, which
  // fires nothing here: create()), this document's window losing the focus (the page's: Chromium, WebKit). In a frame
  // where none of these comes (Chromium: the keyboard went from the embedder's page into the page in it), the embedder's
  // page sees it itself (api/frame.ts). The iframe is the active element once the focus moved: at once in the page's
  // document, a task later in a frame's (Chromium). Taken back in the page's focus event itself, the keys still went to
  // the page (Chromium): later, as here.
  const pending = new Set<Shown>();
  const isolated = (f: HTMLIFrameElement): boolean => {
    try {
      return !f.contentDocument;
    } catch {
      return true;
    }
  };
  const back = (page?: Shown, micro = false): boolean => {
    const s = page ?? [...shown.values()].find((x) => x.frame && x.frame === h.shadow.activeElement);
    if (!s || !s.frame || (s.focused && !h.away())) return false;
    // A cross-process iframe (Chromium, DIP): taking the focus back in the microtask of window.blur sets activeElement
    // locally while the browser's focus handoff is still in flight, so keys keep going to the iframe and the later task
    // sees activeElement already moved; leave it to the task (setTimeout).
    if (micro && isolated(s.frame)) return false;
    // The page that said it took it (its window's focus): unless it has let it go again since.
    try {
      if (page && !page.frame?.contentDocument?.hasFocus()) return false;
    } catch {
      return false;
    }
    if (h.away()) {
      // A check that comes after the user went to the embedder's page (this document has lost the focus altogether) finds no theft.
      if (!doc.hasFocus()) return false;
      h.giveBack();
    } else h.focusScreen();
    return true;
  };
  const reclaim = (page?: Shown): void => {
    if (page) {
      // One focus() fires capture focus on document, window and element in turn: handle the burst once.
      if (pending.has(page)) return;
      // In a frame, giveBack() only posts to the embedder (already out of this focus event): send it at once
      // rather than waiting for microtasks, which Firefox holds up for 30-50 ms until focus() returns.
      if (h.inFrame && h.away()) {
        if (back(page)) {
          pending.add(page);
          queueMicrotask(() => pending.delete(page));
        }
        return;
      }
      pending.add(page);
      queueMicrotask(() => {
        pending.delete(page);
        back(page);
      });
      setTimeout(() => back(page));
      return;
    }
    queueMicrotask(() => back(undefined, true));
    setTimeout(() => back());
  };
  /**
   * The focus() calls into an iframe here whose blur of this window has not come (`progs`), until when one may still
   * come: a cross-process one comes a task or more later, maybe after another focus(); each takes one blur, the user's
   * press right after is the user's.
   */
  let progUntil = 0;
  let progs = 0;
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  const onFocusOut = (): void => reclaim();
  const ok = (): boolean => doc.hasFocus() && (view?.navigator as { userActivation?: { isActive?: boolean } } | undefined)?.userActivation?.isActive !== false;
  // The user pressed into the page of the window with the keyboard, a page this document cannot reach to hear the press
  // (isolated(): Chromium's, in a process of its own): the keyboard went into it, and this window lost it.
  const onBlur = (): void => {
    reclaim();
    if (now() < progUntil && progs) return void progs--;
    const s = [...shown.values()].find((x) => x.focused);
    if (!s?.frame || !isolated(s.frame) || s.loading || !ok()) return;
    clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      if ((now() < progUntil && progs) || h.away() || !ok() || !s.focused || s.frame !== h.shadow.activeElement) return;
      h.send({ type: 'input', events: [] });
    });
  };
  const view = doc.defaultView;
  h.screen.addEventListener('focusout', onFocusOut);
  view?.addEventListener('blur', onBlur);

  /**
   * The keyboard where the display has it, while the screen has it: into a web window's iframe, or back to the screen.
   * Not while a button is down on the screen (a press on a web window's frame): the screen losing the focus lets its
   * buttons go, which would end the drag; the screen asks again once they are up. Nor while the keyboard is away on the
   * embedder's page (a frame's document keeps its own element as the active one then).
   */
  const keyboard = (): void => {
    if (h.pressing() || h.away()) return;
    const focused = windows.find((w) => w.info.focused);
    const active = h.shadow.activeElement;
    const inWeb = [...shown.values()].some((s) => s.el.contains(active));
    const target = focused?.web && shown.get(focused.id);
    const el =
      target && !target.frame && target.hostTab && !target.el.contains(active)
        ? target.el.querySelector<HTMLElement>('[data-h5-default], button')
        : target?.frame && (h.focused() || (inWeb && !target.el.contains(active)))
          ? (syncOne(target), target.frame)
          : null;
    if (el) {
      if (el === target?.frame) {
        progs = now() < progUntil ? progs + 1 : 1;
        progUntil = now() + 100;
      }
      el.focus({ preventScroll: true });
    }
    // (No window has it, the one that had it minimized: out of its iframe too, which Firefox leaves the keyboard in hidden.)
    else if (!target && inWeb) h.focusScreen();
  };

  const closing = new Set<number>();

  return {
    sheet,
    over: (ev) => frameOf(ev) !== undefined,
    layout(list) {
      windows = list;
      const seen = new Set<number>();
      const present = new Set<number>();
      for (const w of list) {
        if (!w.web) continue;
        present.add(w.id);
        if (closing.has(w.id)) continue;
        seen.add(w.id);
        let s = shown.get(w.id);
        const box = h.box(w.id);
        if (!box) continue;
        if (!s) shown.set(w.id, (s = create(w)));
        if (s.el.parentNode !== box) box.append(s.el);
        // At a fractional scale the screen puts window elements at the output's corner (page.ts): the iframe goes to its place itself.
        const whole = Number.isInteger(h.scale());
        Object.assign(s.el.style, { left: `${whole ? 0 : w.x}px`, top: `${whole ? 0 : w.y}px`, width: `${w.width}px`, height: `${w.height}px` });
        s.focused = w.info.focused;
        syncOne(s);
        if (s.frame && s.focused && !h.away()) s.frame.style.display = '';
        s.el.classList.toggle('off', !s.focused);
        if (s.loading) w.loading = true;
        if (s.hostTab && s.host) {
          const syncKey = `${w.x},${w.y},${w.width},${w.height},${w.info.state},${w.hidden ? 1 : 0},${w.info.focused ? 1 : 0}`;
          if (syncKey !== s.lastSync) {
            s.lastSync = syncKey;
            s.host.syncAppWindow(s.hostTab, { x: w.x, y: w.y, width: w.width, height: w.height, state: w.info.state, hidden: w.hidden, focused: w.info.focused });
          }
        }
      }
      for (const id of closing) if (!present.has(id)) closing.delete(id);
      for (const [id, s] of shown) {
        if (seen.has(id)) continue;
        shown.delete(id);
        delete times[id];
        dispose(s);
        if (s.hostTab && s.host) s.host.detachAppWindow(s.hostTab);
        s.el.remove();
      }
      keyboard();
    },
    sync,
    keyboard,
    async capture(id: number, width: number, height: number): Promise<Uint8Array | null> {
      const s = shown.get(id);
      const w = windows.find((x) => x.id === id);
      if (!s || !w?.web || width < 1 || height < 1) return null;
      const signal = s.abort.signal;
      if (signal.aborted) return null;
      const deadline = performance.now() + CAPTURE_TIMEOUT_MS;
      const remaining = (): number => Math.max(0, deadline - performance.now());
      // Wait for initial load (iframe visible and portal.sw.js shim installed, or app host attached).
      if (s.loading) {
        const waitMs = remaining();
        if (waitMs <= 0) return null;
        let t: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        await Promise.race([
          s.ready,
          new Promise<void>((resolve) => {
            t = setTimeout(() => {
              timedOut = true;
              resolve();
            }, waitMs);
          }),
        ]);
        clearTimeout(t);
        if (timedOut || signal.aborted || shown.get(id) !== s) return null;
      }
      if (s.hostTab && h.browserHost) {
        if (!s.frame || remaining() <= 0) return null;
        const host = s.host ?? (await h.browserHost());
        if (signal.aborted || shown.get(id) !== s) return null;
        const hostMs = remaining();
        if (hostMs <= 0) return null;
        const got = await host.captureTabRgba(s.hostTab, width, height, hostMs, signal);
        return got ? got.rgba : null;
      }
      const win = s.frame?.contentWindow;
      const swContainer = view?.navigator?.serviceWorker;
      if (!win || !swContainer) return null;
      let parsed: ReturnType<typeof portalAt> = null;
      try {
        const u = new URL(w.web.url, doc.baseURI);
        if (u.pathname.startsWith(PORTAL_PREFIX)) parsed = portalAt(u.pathname.slice(PORTAL_PREFIX.length));
      } catch {
        return null;
      }
      if (!parsed) return null;
      const worker = swContainer.controller ?? (await swContainer.getRegistration('/'))?.active;
      if (!worker || signal.aborted || shown.get(id) !== s) return null;
      const markMs = Math.min(CAPTURE_MARK_MS, remaining());
      if (markMs <= 0) return null;
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      let mark = '';
      for (const b of bytes) mark += b.toString(16).padStart(2, '0');
      const marked = await new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean): void => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          view.removeEventListener('message', onMsg);
          signal.removeEventListener('abort', onAbort);
          resolve(ok);
        };
        const onAbort = (): void => done(false);
        const onMsg = (ev: MessageEvent): void => {
          const m = ev.data as CaptureMark | null;
          if (ev.source === win && m?.type === CAPTURE_MARKED && m.mark === mark) done(true);
        };
        const t = setTimeout(() => done(false), markMs);
        signal.addEventListener('abort', onAbort, { once: true });
        view.addEventListener('message', onMsg);
        try {
          win.postMessage({ type: CAPTURE_MARK, mark } satisfies CaptureMark, doc.defaultView?.location.origin ?? '*');
        } catch {
          done(false);
        }
      });
      if (!marked || signal.aborted || shown.get(id) !== s) return null;
      const reqMs = remaining();
      if (reqMs <= 0) return null;
      const blob = await new Promise<Blob | null>((resolve) => {
        const ch = new MessageChannel();
        let settled = false;
        const done = (b: Blob | null, cancel = false): void => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          signal.removeEventListener('abort', onAbort);
          if (cancel) {
            try {
              ch.port1.postMessage({ type: 'cancel' });
            } catch {
              // Port already closed or unavailable.
            }
          }
          ch.port1.close();
          resolve(b);
        };
        const onAbort = (): void => done(null, true);
        const t = setTimeout(() => done(null, true), reqMs);
        signal.addEventListener('abort', onAbort, { once: true });
        ch.port1.onmessage = (ev: MessageEvent) => {
          const reply = ev.data as CaptureReply | null;
          done(reply?.type === 'captured' ? reply.blob : null);
        };
        const req: CaptureRequest = {
          type: CAPTURE_REQUEST,
          box: parsed.portal.box,
          port: parsed.portal.port,
          mark,
          settings: { fullPage: false, scale: 1, type: 'image/png', delayMs: 0 },
        };
        try {
          worker.postMessage(req, [ch.port2]);
        } catch {
          ch.port2.close();
          done(null);
        }
      });
      if (!blob || signal.aborted || shown.get(id) !== s) return null;
      const bmp = await createImageBitmap(blob);
      try {
        if (signal.aborted) return null;
        const canvas = doc.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(bmp, 0, 0, width, height);
        const data = ctx.getImageData(0, 0, width, height).data;
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
      } finally {
        bmp.close();
      }
    },
    crashAll() {
      for (const [id, s] of [...shown]) {
        closing.add(id);
        dispose(s);
        s.frame?.remove();
        s.el.remove();
        shown.delete(id);
        delete times[id];
        void h.call('close', id).catch(() => {});
      }
    },
    remove() {
      clearTimeout(blurTimer);
      h.shadow.removeEventListener('pointerdown', onPress as EventListener, true);
      h.screen.removeEventListener('focusout', onFocusOut);
      view?.removeEventListener('blur', onBlur);
      for (const s of shown.values()) {
        dispose(s);
        if (s.hostTab && s.host) s.host.detachAppWindow(s.hostTab);
        s.el.remove();
      }
      shown.clear();
      closing.clear();
    },
  };
}
