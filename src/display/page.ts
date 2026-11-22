// The display on a page (dist/screen.js, docs/display.md 页面上的屏幕): what box.display.attach() puts into the
// embedder's container (in a frame, into the frame's own document): an element that fills it, a canvas in it for
// each window, at the window's place, and a worker that draws them (the painter, painter.ts). The output is the
// element's size: a unit is a CSS pixel, and the scale devicePixelRatio rounded (1 to 4) unless one is given. The
// element's pointer, wheel and key events go to the display as box.display.input() takes them.

import type { DisplayInfo, InputEvent } from './display.ts';
import { KEY_CODES } from './keys.ts';
import type { FromPage, ScreenInit, ScreenWindow, ToPage, ToPainterFromPage } from './screen.ts';

export interface ScreenOptions {
  /** Pixels per CSS pixel (wl_output.scale), 1 to 4: devicePixelRatio rounded by default, and following it. */
  scale?: number;
}

/** The kernel's calls of the display that the screen makes: attach (with a ScreenInit) and detach. */
export type DisplayCall = (op: 'attach' | 'detach', init?: ScreenInit) => Promise<unknown>;

export interface Screen {
  /** The output as it was when attached. */
  readonly info: DisplayInfo;
  /** Takes the screen off the page and the display back to no page. */
  detach(): Promise<void>;
  /** Takes the screen off the page, without telling the display (the box is gone). */
  remove(): void;
}

const EIO = 5;
const EINVAL = 22;
const MAX_SIDE = 8192;
/** PointerEvent.button to the display's buttons. */
const BUTTONS = ['left', 'middle', 'right', 'side', 'extra'] as const;
/** PointerEvent.buttons' bit of each of BUTTONS. */
const BUTTON_BITS = [1, 4, 2, 8, 16];
/** What a wheel step is: CSS pixels (Chromium's notch), lines (Firefox's), pages (WheelEvent.deltaMode 0, 1, 2). */
const STEP = [100, 3, 1];

/** An error with its errno, as the display's (DisplayError, which this module does not load). */
const failure = (errno: number, message: string): Error => Object.assign(new Error(message), { errno });

/** The scale for `devicePixelRatio`: rounded, 1 to 4. */
const scaleFor = (ratio: number): number => Math.min(4, Math.max(1, Math.round(ratio || 1)));

/**
 * Puts the display on the page in `container` (the element made fills it: give the container a size), with a
 * painter that `painter` starts, through `call`. Rejects with the display's error (ENODEV: not enabled; EBUSY:
 * on a page already; EINVAL) after taking what it put there away again.
 */
export async function attachScreen(container: Element, call: DisplayCall, painter: () => Worker | Promise<Worker>, options: ScreenOptions = {}): Promise<Screen> {
  const scale = options.scale;
  if (scale !== undefined && !(Number.isInteger(scale) && scale >= 1 && scale <= 4)) throw failure(EINVAL, `EINVAL: scale: not an integer from 1 to 4: ${String(scale)}`);
  const screen = new PageScreen(container, call, scale);
  try {
    await screen.start(await painter());
  } catch (err) {
    screen.remove();
    throw err;
  }
  return screen;
}

class PageScreen implements Screen {
  info!: DisplayInfo;
  private readonly root: HTMLDivElement;
  private readonly call: DisplayCall;
  private readonly fixedScale: number | undefined;
  private worker: Worker | null = null;
  private readonly page = new MessageChannel();
  private readonly canvases = new Map<number, HTMLCanvasElement>();
  /** The keys (KeyboardEvent.code) and buttons this screen pressed and has not released. */
  private readonly keys = new Set<string>();
  private readonly buttons = new Set<number>();
  /** Wheel movement short of a step, in steps. */
  private wheel = { x: 0, y: 0 };
  private output = { width: 0, height: 0, scale: 0 };
  /** Where the pointer was last sent to. */
  private pointer = { x: NaN, y: NaN };
  private readonly off: (() => void)[] = [];
  private gone = false;

  constructor(container: Element, call: DisplayCall, scale: number | undefined) {
    this.call = call;
    this.fixedScale = scale;
    const root = (this.root = document.createElement('div'));
    // Focusable, so that keys come to it; no scrolling, panning or selecting of the page from it.
    root.tabIndex = 0;
    Object.assign(root.style, { position: 'relative', width: '100%', height: '100%', overflow: 'hidden', background: '#202020', outline: 'none', touchAction: 'none', userSelect: 'none', webkitUserSelect: 'none' });
    container.append(root);
  }

  async start(worker: Worker): Promise<void> {
    this.worker = worker;
    const painter = new MessageChannel();
    let started = false;
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = () => {
        started = true;
        resolve();
      };
      // Not started: attach() fails. Later: the page's console hears of it (a window would stop being drawn).
      worker.onerror = (ev) => {
        ev.preventDefault();
        if (!started) reject(failure(EIO, `EIO: the display's worker (display.worker.js) did not start: ${ev.message || 'it could not be loaded'}`));
        else console.error(`[h5box] the display's worker failed: ${ev.message}`);
      };
      worker.postMessage({ type: 'start', port: painter.port1 } satisfies ToPainterFromPage, [painter.port1]);
    });
    const port = this.page.port1;
    port.onmessage = (ev: MessageEvent<ToPage>) => ev.data.type === 'layout' && this.layout(ev.data.windows);
    this.output = this.measure();
    const init: ScreenInit = { page: this.page.port2, painter: painter.port2, ...this.output, visible: !document.hidden, shell: null, clipboard: false };
    this.info = (await this.call('attach', init)) as DisplayInfo;
    this.listen();
  }

  /** The output for the element's size now. */
  private measure(): { width: number; height: number; scale: number } {
    const scale = this.fixedScale ?? scaleFor(devicePixelRatio);
    const units = (css: number): number => Math.max(1, Math.min(Math.floor(MAX_SIDE / scale), Math.floor(css)));
    return { width: units(this.root.clientWidth) * scale, height: units(this.root.clientHeight) * scale, scale };
  }

  private send(m: FromPage): void {
    if (!this.gone) this.page.port1.postMessage(m);
  }

  private input(events: InputEvent[]): void {
    if (events.length) this.send({ type: 'input', events });
  }

  private resized(): void {
    const o = this.measure();
    if (o.width === this.output.width && o.height === this.output.height && o.scale === this.output.scale) return;
    this.output = o;
    this.send({ type: 'output', ...o });
  }

  /** The pointer's move to where an event is, in output pixels: none if it is where it was. */
  private at(ev: { clientX: number; clientY: number }): InputEvent[] {
    const r = this.root.getBoundingClientRect();
    const k = this.output.scale;
    const x = ((ev.clientX - r.left) * this.root.clientWidth * k) / (r.width || 1);
    const y = ((ev.clientY - r.top) * this.root.clientHeight * k) / (r.height || 1);
    if (x === this.pointer.x && y === this.pointer.y) return [];
    this.pointer = { x, y };
    return [{ type: 'pointer', x, y }];
  }

  private on<K extends keyof HTMLElementEventMap>(type: K, handler: (ev: HTMLElementEventMap[K]) => void, passive = true): void {
    this.root.addEventListener(type, handler, { passive });
    this.off.push(() => this.root.removeEventListener(type, handler));
  }

  private listen(): void {
    const root = this.root;
    const resize = new ResizeObserver(() => this.resized());
    resize.observe(root);
    this.off.push(() => resize.disconnect());
    // devicePixelRatio changes (zoom, another screen): a query of the ratio now, asked again each time.
    let ratio: MediaQueryList | null = null;
    const onRatio = (): void => {
      ratio?.removeEventListener('change', onRatio);
      ratio = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
      ratio.addEventListener('change', onRatio);
      this.resized();
    };
    onRatio();
    this.off.push(() => ratio?.removeEventListener('change', onRatio));
    const onVisibility = (): void => this.send({ type: 'visible', visible: !document.hidden });
    document.addEventListener('visibilitychange', onVisibility);
    this.off.push(() => document.removeEventListener('visibilitychange', onVisibility));

    // One pointer: the primary one (a mouse, a pen, the first finger). Captured while a button is down, so that a
    // drag out of the element goes on to the window it started on.
    const button = (b: number, pressed: boolean): InputEvent[] => {
      if (b < 0 || b >= BUTTONS.length || this.buttons.has(b) === pressed) return [];
      if (pressed) this.buttons.add(b);
      else this.buttons.delete(b);
      return [{ type: 'button', button: BUTTONS[b], pressed }];
    };
    this.on(
      'pointerdown',
      (ev) => {
        if (!ev.isPrimary) return;
        // Taken from the page: no text selection or dragging; focus is given by hand.
        ev.preventDefault();
        root.focus({ preventScroll: true });
        root.setPointerCapture(ev.pointerId);
        this.input([...this.at(ev), ...button(ev.button, true)]);
      },
      false,
    );
    this.on('pointermove', (ev) => {
      if (!ev.isPrimary) return;
      // A second button pressed or released while one is down comes as a move (chorded buttons).
      const chord = ev.button >= 0 ? button(ev.button, (ev.buttons & BUTTON_BITS[ev.button]) !== 0) : [];
      this.input([...this.at(ev), ...chord]);
    });
    this.on('pointerup', (ev) => {
      if (ev.isPrimary) this.input([...this.at(ev), ...button(ev.button, false)]);
    });
    this.on('pointercancel', (ev) => {
      if (ev.isPrimary) this.input([...this.buttons].flatMap((b) => button(b, false)));
    });
    this.on(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const step = STEP[ev.deltaMode] ?? 1;
        this.wheel.x += ev.deltaX / step;
        this.wheel.y += ev.deltaY / step;
        const dx = Math.trunc(this.wheel.x);
        const dy = Math.trunc(this.wheel.y);
        this.wheel.x -= dx;
        this.wheel.y -= dy;
        if (dx || dy) this.input([...this.at(ev), { type: 'scroll', dx, dy }]);
      },
      false,
    );
    this.on('contextmenu', (ev) => ev.preventDefault(), false);
    this.on(
      'keydown',
      (ev) => {
        if (ev.isComposing || !Object.hasOwn(KEY_CODES, ev.code)) return;
        ev.preventDefault();
        // Repeats are the client's to make (wl_keyboard.repeat_info).
        if (ev.repeat || this.keys.has(ev.code)) return;
        this.keys.add(ev.code);
        this.input([{ type: 'key', key: ev.code, pressed: true }]);
      },
      false,
    );
    this.on(
      'keyup',
      (ev) => {
        if (!this.keys.delete(ev.code)) return;
        ev.preventDefault();
        this.input([{ type: 'key', key: ev.code, pressed: false }]);
      },
      false,
    );
    // Focus gone (elsewhere on the page, another window): what is down would never come up.
    this.on('blur', () => this.releaseAll());
  }

  /** Releases every key and button this screen pressed. */
  private releaseAll(): void {
    const events: InputEvent[] = [...this.keys].map((key) => ({ type: 'key', key, pressed: false }));
    for (const b of this.buttons) events.push({ type: 'button', button: BUTTONS[b], pressed: false });
    this.keys.clear();
    this.buttons.clear();
    if (events.length) this.input(events);
  }

  /** The windows' canvases, at their places, bottom to top; a new one's drawing is the painter's. */
  private layout(windows: ScreenWindow[]): void {
    if (this.gone) return;
    const seen = new Set<number>();
    windows.forEach((w, i) => {
      let c = this.canvases.get(w.id);
      if (!c) {
        c = document.createElement('canvas');
        c.style.position = 'absolute';
        const canvas = c.transferControlToOffscreen();
        this.worker!.postMessage({ type: 'canvas', window: w.id, canvas } satisfies ToPainterFromPage, [canvas]);
        this.canvases.set(w.id, c);
      }
      Object.assign(c.style, { left: `${w.x}px`, top: `${w.y}px`, width: `${w.width}px`, height: `${w.height}px` });
      if (this.root.children[i] !== c) this.root.insertBefore(c, this.root.children[i] ?? null);
      seen.add(w.id);
    });
    for (const [id, c] of this.canvases) {
      if (seen.has(id)) continue;
      c.remove();
      this.canvases.delete(id);
      this.worker!.postMessage({ type: 'gone', window: id } satisfies ToPainterFromPage);
    }
  }

  async detach(): Promise<void> {
    if (this.gone) return;
    this.releaseAll();
    try {
      await this.call('detach');
    } finally {
      this.remove();
    }
  }

  remove(): void {
    this.gone = true;
    for (const off of this.off.splice(0)) off();
    this.root.remove();
    this.worker?.terminate();
    this.page.port1.close();
  }
}
