// The default shell (dist/shell.js, docs/display.md 默认外壳): what box.display.attach() draws around and beside the
// windows unless asked not to: a frame for each window the display frames (a title bar with the window's title, or
// what the window puts there, and buttons to minimize, maximize or restore, and close it; a border to resize it by),
// and a panel along the bottom with a button for each window. The display does what a press on a frame does (it
// hit-tests frames by the same metrics, ShellMetrics): this draws them, where the layout says, and shows the cursor for
// each part. Its buttons act through the window operations box.display has (update, close). A fullscreen window has
// no frame, and no panel over it while it is on top with the keyboard (or the only one). Styles are its own, in the
// screen's shadow root.

import type { WindowChange, WindowInfo } from './display.ts';
import type { Rect } from './positioner.ts';
import { BOTTOM, framePart, LEFT, RIGHT, TITLE, TOP, type ScreenFrame, type ScreenWindow, type ShellMetrics } from './screen.ts';

/** The frame's title bar, its border, the panel: CSS pixels. */
export const METRICS: ShellMetrics = { title: 30, border: 5, panel: 36 };

/** The words of the shell's buttons by default. */
export const LABELS: ShellLabels = { minimize: 'Minimize', maximize: 'Maximize', restore: 'Restore', close: 'Close', windows: 'Windows' };

/** The window operations the shell uses, as box.display has them. */
export interface WindowOps {
  update(window: number, change: WindowChange): Promise<void>;
  close(window: number): Promise<void>;
}

/** Where the shell goes, given by the screen (page.ts). */
export interface ShellHost {
  /**
   * The screen's element: frames go in it, under their window's canvas (a window's canvas at stacking index i, from
   * the bottom, has z-index 2i + 2; its frame 2i + 1).
   */
  screen: HTMLElement;
  /** The shadow root the screen is in: the panel goes there, over the screen. */
  root: ShadowRoot;
  /** Gives the screen the keyboard. */
  focus(): void;
  ops: WindowOps;
}

export interface Shell {
  /** Its styles, for the shadow root. */
  readonly sheet: CSSStyleSheet;
  /** The panel, and the part of it with the windows' buttons (a desktop puts its own things beside it). */
  readonly panel: HTMLElement;
  readonly tasks: HTMLElement;
  /** The words of its buttons, read as they are made (a desktop gives its language's before the first layout). */
  labels: ShellLabels;
  /** Draws a window's button in the panel (a desktop: its application's icon and name); null: the window's title. */
  decorate: ((button: HTMLButtonElement, w: ScreenWindow) => void) | null;
  /** The windows changed (the screen's layout): bottom to top; `snap`, where a window moved now would go if let go (ToPage layout). */
  layout(windows: ScreenWindow[], snap?: Rect): void;
  /**
   * Puts `el` in window `id`'s title bar in place of its title (a desktop's browser: its tabs); null: the title again.
   * Shown while the window has a frame, out of the page while it has none. Only what in it takes the pointer (CSS
   * pointer-events: the rest is the title bar's, as the 40 pixels before the buttons always are) is the window's.
   */
  title(id: number, el: HTMLElement | null): void;
  remove(): void;
}

/** The words of the shell's buttons, and of its panel. */
export interface ShellLabels {
  minimize: string;
  maximize: string;
  restore: string;
  close: string;
  windows: string;
}

const STYLE = `
.frame { position: absolute; box-sizing: border-box; }
.frame .edge { position: absolute; inset: var(--b); border-radius: 7px 7px 0 0; box-shadow: 0 0 0 1px rgb(0 0 0 / 60%), 0 6px 18px rgb(0 0 0 / 40%); pointer-events: none; }
.frame.max .edge { border-radius: 0; box-shadow: none; }
.snap { position: absolute; box-sizing: border-box; border: 1px solid rgb(255 255 255 / 60%); border-radius: 8px; background: rgb(96 160 255 / 26%); box-shadow: inset 0 0 0 1px rgb(0 0 0 / 25%); pointer-events: none;
  animation: h5box-snap 0.12s ease-out; }
@keyframes h5box-snap { from { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .snap { animation: none; } }
.bar { position: absolute; left: var(--b); right: var(--b); top: var(--b); height: var(--t); box-sizing: border-box; display: flex; align-items: center; gap: 2px;
  padding: 0 4px 0 10px; border-radius: 7px 7px 0 0; background: #383838; color: #bbb; font: 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; user-select: none; -webkit-user-select: none; }
.frame.max .bar { border-radius: 0; }
.frame.focused .bar { background: #464c57; color: #fff; }
.bar.flash { animation: h5box-flash 0.16s 4 alternate; }
@keyframes h5box-flash { to { background: var(--h5box-accent, #6aa8ff); color: #fff; } }
.bar .title { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.bar .slot { flex: 1; min-width: 0; align-self: stretch; margin-right: 40px; overflow: clip; pointer-events: none; }
button { all: unset; box-sizing: border-box; display: inline-grid; place-items: center; cursor: default; color: inherit; border-radius: 4px; }
button:focus-visible { outline: 2px solid #6aa8ff; outline-offset: -2px; }
button[hidden] { display: none; }
.bar > button { width: 28px; height: 22px; flex: none; }
.bar > button:hover { background: rgb(255 255 255 / 14%); }
.bar > button.close:hover { background: #c42b1c; color: #fff; }
svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.25; pointer-events: none; }
.panel { position: absolute; left: 0; right: 0; bottom: 0; height: var(--p); box-sizing: border-box; display: flex; align-items: center; gap: 4px; padding: 4px 6px;
  background: rgb(22 22 22 / 94%); border-top: 1px solid #000; z-index: 1; font: 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; }
.panel[hidden] { display: none; }
.tasks { display: contents; }
.panel button { flex: 0 1 200px; min-width: 40px; height: 100%; padding: 0 10px; justify-content: start; background: #2e2e2e; color: #ccc; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; display: block; line-height: calc(var(--p) - 10px); }
.panel button:hover { background: #3a3a3a; }
.panel button[aria-pressed="true"] { background: #464c57; color: #fff; }
.panel button.minimized { color: #888; font-style: italic; }
`;

/** The CSS cursor for a part of a frame. */
const CURSORS: Record<number, string> = {
  [TOP]: 'ns-resize',
  [BOTTOM]: 'ns-resize',
  [LEFT]: 'ew-resize',
  [RIGHT]: 'ew-resize',
  [TOP | LEFT]: 'nwse-resize',
  [BOTTOM | RIGHT]: 'nwse-resize',
  [TOP | RIGHT]: 'nesw-resize',
  [BOTTOM | LEFT]: 'nesw-resize',
  [TITLE]: 'default',
};

/** Icons (16 × 16, stroked): drawn by the browser, sharp at any devicePixelRatio. */
const ICONS = { minimize: 'M3.5 8.5h9', maximize: 'M3.5 3.5h9v9h-9z', restore: 'M5.5 3.5h7v7M3.5 5.5h7v7h-7z', close: 'M4 4l8 8M12 4l-8 8' };

function icon(name: keyof typeof ICONS): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

const nameOf = (info: WindowInfo): string => info.title || info.appId || `window ${info.id}`;

/** A press on one of the shell's buttons is the shell's: the display does not hear of it, the keyboard stays where it is. */
function ownPress(el: HTMLElement): void {
  for (const type of ['pointerdown', 'pointerup', 'mousedown'] as const) {
    el.addEventListener(type, (ev) => {
      ev.stopPropagation();
      if (type !== 'pointerup') ev.preventDefault();
    });
  }
}

class Frame {
  readonly el = document.createElement('div');
  private readonly title = document.createElement('span');
  /** What the window shows in place of its title (Shell.title). */
  private readonly slot = document.createElement('div');
  private readonly max: HTMLButtonElement;
  private readonly min: HTMLButtonElement;
  private readonly bar = document.createElement('div');
  /** How many times a modal window's owner was pressed, as last shown (ScreenWindow.modal): each one more flashes its title bar. */
  private flashed: number | null = null;
  private frame: ScreenFrame | null = null;
  private info: WindowInfo | null = null;
  /** A modal window is over it (ScreenWindow.blocked): its buttons bring that one forward, as a press on it does. */
  private blocked = false;

  private readonly labels: ShellLabels;

  constructor(host: ShellHost, id: number, labels: ShellLabels) {
    this.labels = labels;
    this.el.className = 'frame';
    // Whose frame it is: a press on a web window's frame is told to the display apart (webwin.ts).
    this.el.dataset.window = String(id);
    this.el.setAttribute('role', 'group');
    const edge = document.createElement('div');
    edge.className = 'edge';
    const bar = this.bar;
    bar.className = 'bar';
    this.title.className = 'title';
    this.slot.className = 'slot';
    this.slot.hidden = true;
    const button = (name: string, label: string, act: () => Promise<unknown>): HTMLButtonElement => {
      const b = document.createElement('button');
      b.className = name;
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.title = label;
      ownPress(b);
      b.addEventListener('click', () => void (this.blocked ? host.ops.update(id, { focused: true }) : act()).catch(() => {}));
      return b;
    };
    const min = (this.min = button('minimize', labels.minimize, () => host.ops.update(id, { state: 'minimized' })));
    min.append(icon('minimize'));
    const max = (this.max = button('maximize', '', () => host.ops.update(id, { state: this.info?.state === 'maximized' ? 'normal' : 'maximized' })));
    const close = button('close', labels.close, () => host.ops.close(id));
    close.append(icon('close'));
    bar.append(this.title, this.slot, min, max, close);
    this.el.append(edge, bar);
    // The cursor of the part under the pointer (the display acts on a press by the same parts).
    this.el.addEventListener('pointermove', (ev) => {
      const f = this.frame;
      if (!f || ev.buttons) return;
      const r = host.screen.getBoundingClientRect();
      const part = framePart(f, ev.clientX - r.left, ev.clientY - r.top);
      this.el.style.cursor = CURSORS[part] ?? 'default';
    });
  }

  show(w: ScreenWindow, z: number): void {
    const f = w.frame!;
    this.frame = f;
    const info = (this.info = w.info);
    this.blocked = !!w.blocked;
    // Under a modal window: a press there is the title bar's (it brings that one forward).
    this.slot.inert = this.blocked;
    Object.assign(this.el.style, { left: `${f.x}px`, top: `${f.y}px`, width: `${f.width}px`, height: `${f.height}px`, zIndex: String(z), display: w.hidden ? 'none' : '' });
    this.el.style.setProperty('--b', `${f.border}px`);
    this.el.style.setProperty('--t', `${f.title}px`);
    this.el.classList.toggle('focused', info.focused);
    // Maximized or tiled (no border): square corners, no shadow.
    this.el.classList.toggle('max', !f.border);
    this.el.setAttribute('aria-label', nameOf(info));
    if (this.title.textContent !== nameOf(info)) this.title.textContent = nameOf(info);
    const maximized = info.state === 'maximized';
    const label = maximized ? this.labels.restore : this.labels.maximize;
    if (this.max.getAttribute('aria-label') !== label) {
      this.max.setAttribute('aria-label', label);
      this.max.title = label;
      this.max.replaceChildren(icon(maximized ? 'restore' : 'maximize'));
    }
    // A modal window (a file chooser) has neither: it goes and comes with its owner.
    this.max.hidden = !info.resizable || !!w.modal;
    this.min.hidden = !!w.modal;
    const flash = w.modal?.flash ?? 0;
    if (this.flashed !== null && flash > this.flashed) {
      this.bar.classList.remove('flash');
      void this.bar.offsetWidth;
      this.bar.classList.add('flash');
    }
    this.flashed = flash;
  }

  fill(el: HTMLElement | null): void {
    this.slot.replaceChildren(...(el ? [el] : []));
    this.slot.hidden = !el;
    this.title.hidden = !!el;
  }
}

/** Makes the default shell in `host`'s screen. */
export function createShell(host: ShellHost): Shell {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  const frames = new Map<number, Frame>();
  const slots = new Map<number, HTMLElement>();
  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.setAttribute('role', 'toolbar');
  panel.setAttribute('aria-label', LABELS.windows);
  panel.style.setProperty('--p', `${METRICS.panel}px`);
  // The windows' buttons; of no box of its own (the panel lays them out) unless a desktop gives it one.
  const tasks = document.createElement('div');
  tasks.className = 'tasks';
  panel.append(tasks);
  host.root.append(panel);
  const buttons = new Map<number, HTMLButtonElement>();
  /** The window with the keyboard in the last layout. */
  let focused: number | undefined;
  // Where a window moved would go (ToPage layout's snap): under it, over the others.
  const preview = document.createElement('div');
  preview.className = 'snap';
  const shell: Shell = {
    sheet,
    panel,
    tasks,
    labels: LABELS,
    decorate: null,
    layout(windows, snap) {
      const seen = new Set<number>();
      focused = windows.find((w) => w.info.focused)?.id;
      windows.forEach((w, i) => {
        let f = frames.get(w.id);
        if (w.frame) {
          if (!f) {
            frames.set(w.id, (f = new Frame(host, w.id, shell.labels)));
            f.fill(slots.get(w.id) ?? null);
            host.screen.append(f.el);
          }
          f.show(w, 2 * i + 1);
        } else if (f) {
          f.el.remove();
          frames.delete(w.id);
        }
        // A modal window over another has no button of its own: its owner's brings it forward.
        if (w.modal?.owner != null) return;
        seen.add(w.id);
        let b = buttons.get(w.id);
        if (!b) {
          b = document.createElement('button');
          b.type = 'button';
          b.dataset.window = String(w.id);
          // Raised, shown again if minimized, given the keyboard; the screen has it from then on. The one with the
          // keyboard (as the last layout has it): minimized, the keyboard to the one the display gives it next.
          const id = w.id;
          b.addEventListener('click', () => {
            void host.ops.update(id, id === focused ? { state: 'minimized' } : { focused: true }).catch(() => {});
            host.focus();
          });
          buttons.set(w.id, b);
        }
        if (shell.decorate) shell.decorate(b, w);
        else {
          const name = nameOf(w.info);
          if (b.textContent !== name) b.textContent = name;
          b.title = name;
        }
        // Pressed while it, or the modal window over it, has the keyboard.
        b.setAttribute('aria-pressed', String(w.info.focused || windows.some((x) => x.modal?.owner === w.id && x.info.focused)));
        b.classList.toggle('minimized', w.hidden);
      });
      // The panel in the order the windows came (their stacking changes as they are raised).
      [...buttons.keys()].filter((id) => seen.has(id)).sort((a, b) => a - b).forEach((id, i) => {
        const b = buttons.get(id)!;
        if (tasks.children[i] !== b) tasks.insertBefore(b, tasks.children[i] ?? null);
      });
      for (const [id, f] of frames) if (!windows.some((w) => w.id === id)) (f.el.remove(), frames.delete(id));
      for (const [id, b] of buttons) if (!seen.has(id)) (b.remove(), buttons.delete(id));
      if (snap) {
        // The window moved is the top one shown (a press raises it): between its frame (2i + 1) and the one below.
        const i = windows.findLastIndex((w) => !w.hidden);
        const f = frames.get(windows[i]?.id);
        Object.assign(preview.style, { left: `${snap.x}px`, top: `${snap.y}px`, width: `${snap.width}px`, height: `${snap.height}px`, zIndex: String(2 * i + 1) });
        if (f && preview.nextSibling !== f.el) f.el.before(preview);
        else if (!preview.parentNode) host.screen.append(preview);
      } else if (preview.parentNode) preview.remove();
      // Nothing over the top window when it is fullscreen and has the keyboard (or is the only one: a kiosk).
      const top = windows.findLast((w) => !w.hidden);
      panel.hidden = top?.info.state === 'fullscreen' && (top.info.focused || windows.length === 1);
    },
    title(id, el) {
      if (el) slots.set(id, el);
      else slots.delete(id);
      frames.get(id)?.fill(el);
    },
    remove() {
      for (const f of frames.values()) f.el.remove();
      preview.remove();
      panel.remove();
    },
  };
  return shell;
}
