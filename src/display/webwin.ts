// Web windows on the page (dist/webwin.js, docs/desktop.md 网页窗口): what the screen (page.ts) loads once a layout
// has a web window, and not before. The display stacks, places, sizes and focuses web windows as it does the clients'
// (page.ts puts their elements where it says, at their z-index); this puts an iframe of the window's page (a page of the
// box's own server, through the Portal) into its element once, and keeps it there while the window lives: the iframe is
// never moved again, so that it is not loaded again (raising a window changes its z-index alone). A window without the
// keyboard has a cover over its iframe: a press there raises it and gives the iframe the keyboard; the press goes no
// further. A press on a web window's frame is told to the display ahead of the input (FromPage press), which moves,
// resizes or raises the window by it. The screen's pointer capture keeps a drag's moves this page's over any iframe.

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
  /** A button is down on the screen (it holds the pointer). */
  pressing(): boolean;
  /** The shell and the desktop again (a window's content finished loading). */
  relayout(): void;
}

export interface WebWindows {
  readonly sheet: CSSStyleSheet;
  /** Whether an event is on a web window's frame (the pointer there is on none of the clients' windows). */
  over(ev: Event): boolean;
  /** The windows changed (the screen's layout, its web windows' elements placed): before the shell's layout. */
  layout(windows: ScreenWindow[]): void;
  /** The keyboard where the last layout has it, now that the screen's buttons are up. */
  keyboard(): void;
  remove(): void;
}

/** How long a web window's page may take to load before it no longer shows as loading. */
const LOAD_MS = 30_000;

const STYLE = `
.web { position: absolute; overflow: hidden; background: #fff; color: #222; }
.web > iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; display: block; }
.web > .cover { position: absolute; inset: 0; }
`;

/** A web window's iframe on the page. */
interface Shown {
  el: HTMLDivElement;
  frame: HTMLIFrameElement;
  cover: HTMLDivElement | null;
  loading: boolean;
  focused: boolean;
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
  const focus = (id: number): void => void h.call('update', id, { focused: true }).catch(() => {});

  const loaded = (id: number, s: Shown): void => {
    s.frame.style.display = '';
    if (!s.loading) return;
    s.loading = false;
    if (times[id]) times[id].loaded ??= now();
    const w = windows.find((x) => x.id === id);
    if (w) delete w.loading;
    h.relayout();
  };

  /** Over the iframe of a window without the keyboard: a press there raises the window and gives the iframe the keyboard. */
  const cover = (id: number, s: Shown, on: boolean): void => {
    if (!on) {
      s.cover?.remove();
      s.cover = null;
      return;
    }
    if (s.cover) return;
    const c = (s.cover = doc.createElement('div'));
    c.className = 'cover';
    c.addEventListener('pointerdown', (ev) => {
      // The press is the window's (no text selection): the screen takes the keyboard, and the iframe once the display's
      // layout says the window has it (keyboard()), which takes the cover away. Not at the press: Firefox moves the focus
      // after it, to the iframe's element then (its document left without the keyboard).
      ev.preventDefault();
      ev.stopPropagation();
      // The user's input, which the screen's own handler does not get now (an agent's waits after it, arbiter.ts).
      h.send({ type: 'input', events: [] });
      h.focusScreen();
      focus(id);
    });
    s.el.append(c);
  };

  const create = (w: ScreenWindow): Shown => {
    const el = doc.createElement('div');
    el.className = 'web';
    const f = doc.createElement('iframe');
    const s: Shown = { el, frame: f, cover: null, loading: true, focused: false };
    times[w.id] = { opened: now() };
    // The pointer over a web window is on none of the clients' windows; a press or a move there is not the screen's input.
    el.addEventListener('pointerenter', (ev) => ev.buttons || h.leave());
    for (const type of ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'contextmenu', 'dragenter', 'dragover', 'drop'] as const) el.addEventListener(type, (ev) => ev.stopPropagation());
    // The Portal's page as it is: its own policy (enablePortals({ csp })), no sandbox (the Portal's service worker serves
    // no opaque origin), no credentialless (another storage partition, without that worker). Nothing of the page's
    // address goes to the box's server; out of the page's Tab order (the window is reached by its taskbar button).
    f.referrerPolicy = 'no-referrer';
    f.tabIndex = -1;
    f.title = w.info.title;
    f.addEventListener('load', () => {
      // Firefox tells the screen's document nothing when the page takes the keyboard itself; the page's own window hears of
      // it, where it is reachable (this origin's; another's, Chromium's frame with DIP, tells the screen: focusout).
      try {
        f.contentWindow?.addEventListener('focus', reclaim, true);
      } catch {
        // Not reachable.
      }
      loaded(w.id, s);
    });
    // A window that opens without the keyboard shows its page once it has loaded (or has the keyboard): a page that
    // focuses itself as it loads (autofocus, a script) cannot while it is not shown, and once it is, it is heard of.
    if (!w.info.focused) f.style.display = 'none';
    setTimeout(() => loaded(w.id, s), LOAD_MS);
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
  // A page that takes the keyboard itself (focus() in it: autofocus, a script) while its window does not have it: the
  // keyboard goes back to the screen, where the display has it. What says so: the screen's focusout (Chromium, WebKit), the
  // page's own window's focus (Firefox, which fires nothing here: create()). The iframe is the active element once the
  // focus moved: at once in the page's document, a task later in a frame's (Chromium). Taken back in the page's focus
  // event itself, the keys still went to the page (Chromium): later, as here.
  const back = (): void => {
    const active = h.shadow.activeElement;
    if ([...shown.values()].some((s) => s.frame === active && !s.focused)) h.focusScreen();
  };
  const reclaim = (): void => {
    queueMicrotask(back);
    setTimeout(back);
  };
  h.screen.addEventListener('focusout', reclaim);

  /**
   * The keyboard where the display has it, while the screen has it: into a web window's iframe, or back to the screen.
   * Not while a button is down on the screen (a press on a web window's frame): the screen losing the focus lets its
   * buttons go, which would end the drag; the screen asks again once they are up.
   */
  const keyboard = (): void => {
    if (h.pressing()) return;
    const focused = windows.find((w) => w.info.focused);
    const active = h.shadow.activeElement;
    const inWeb = [...shown.values()].some((s) => s.el.contains(active));
    const target = focused?.web && shown.get(focused.id);
    if (target && (h.focused() || (inWeb && !target.el.contains(active)))) target.frame.focus({ preventScroll: true });
    // (No window has it, the one that had it minimized: out of its iframe too, which Firefox leaves the keyboard in hidden.)
    else if (!target && inWeb) h.focusScreen();
  };

  return {
    sheet,
    over: (ev) => frameOf(ev) !== undefined,
    layout(list) {
      windows = list;
      const seen = new Set<number>();
      for (const w of list) {
        if (!w.web) continue;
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
        if (s.focused) s.frame.style.display = '';
        cover(w.id, s, !s.focused);
        if (s.loading) w.loading = true;
      }
      for (const [id, s] of shown) {
        if (seen.has(id)) continue;
        shown.delete(id);
        delete times[id];
        s.el.remove();
      }
      keyboard();
    },
    keyboard,
    remove() {
      h.shadow.removeEventListener('pointerdown', onPress as EventListener, true);
      h.screen.removeEventListener('focusout', reclaim);
      for (const s of shown.values()) s.el.remove();
      shown.clear();
    },
  };
}
