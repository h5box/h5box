// The desktop (dist/desktop.js, docs/desktop.md): the default shell's desktop mode, which box.display.attach(el,
// { desktop }) asks for: what is in ~/Desktop on the desktop (its launchers, its files and folders, and the storage the
// embedder mounted), a taskbar with a launcher of the box's applications, a button for each window
// and a clock; and the file windows (docs/desktop.md 文件窗口), which show a directory the way the desktop shows
// ~/Desktop: the same view (files/view.ts), the same file layer (files/shell.ts). It lists, draws and starts
// applications through the display's public calls (apps, icon, launch), as box.display does; it hears from the display,
// as the shell does, on the screen's port: that the applications changed, the launches waiting for a window, one that
// quit before it showed one, that a directory shown changed, that the mounts did. What the box gives it is shown as
// text (textContent) and as images (data: URLs in <img>), never as markup.

import type { BrowserHostApi } from '../browser/host.ts';
import type { AppIcon, AppInfo } from './apps.ts';
import { FOLDER, NO_ICON } from './files/icons.ts';
import { onDesk, type Item, type Listing } from './files/model.ts';
import { createFileShell, FILES_STYLE } from './files/shell.ts';
import { cellsOf, keyOf, SPOTS, SPOTS_MAX, spotsOf, type Spots } from './files/spots.ts';
import type { FileWindow } from './files/window.ts';
import { fill, notepadWords, taskWords } from './files/words.ts';
import { BIN, DESKTOP as DESKTOP_DIR, HOME } from './home.ts';
import type { DisplayCall } from './page.ts';
import { framePart, type PageWord, type ScreenWindow, type ToPage } from './screen.ts';
import type { Shell } from './shell.ts';

/** The desktop's own words; the built-in ones are Chinese or English, by the language. `{name}`, `{status}` are filled in. */
export interface DesktopStrings {
  /** The launchers on the desktop, as a group. */
  desktop: string;
  /** The taskbar's launcher button, and its menu. */
  launcher: string;
  /** The taskbar. */
  taskbar: string;
  /** The launcher with no application in it. */
  empty: string;
  /** An application starting, until its first window shows: `{name}`. */
  starting: string;
  /** An application that quit before it showed a window: `{name}`, and `{status}` (its exit code, or the signal). */
  failed: string;
  /** An application that cannot start: its program could not be downloaded (unfetched); another reason. `{name}`. */
  unfetched: string;
  cannotOpen: string;
  /** The launcher's entry that asks the browser for a serial port (docs/serial.md), where the browser has Web Serial. */
  serial: string;
  /** The window frame's buttons. */
  minimize: string;
  maximize: string;
  restore: string;
  close: string;
  /**
   * What This PC and the properties say each kind of storage is (docs/desktop.md 此电脑) in place of what is true by
   * default (the box's memory: gone when the page reloads; a volume, the browser's storage (OPFS): kept; a folder of
   * the user's computer; files given read-only): an embedder that keeps the whole box otherwise (a snapshot) says so.
   */
  storageMemory?: string;
  storageVolume?: string;
  storageOpfs?: string;
  storageLocal?: string;
  storageFiles?: string;
}

/** box.display.attach(el, { desktop }): the desktop's options (structured-cloned into a frame: data only). */
export interface DesktopOptions {
  /** The language of the applications' names, the desktop's own words, and (while the display is attached to this page) the default LANG for programs started through launch(): navigator.language by default. */
  lang?: string;
  /** The applications the launcher lists, by id, in this order: by default every one not NoDisplay, by name. */
  apps?: string[];
  /** Words of the desktop's own, in place of the built-in ones. */
  strings?: Partial<DesktopStrings>;
  /**
   * CSS custom properties of the desktop (`--h5box-…`, docs/desktop.md), set on the screen: on a page the container
   * may carry them too, which a box in a frame cannot see.
   */
  style?: Record<string, string>;
  /** More environment for the applications it starts (box.display.launch()'s `env`; takes precedence over the desktop's language). */
  env?: Record<string, string>;
  /**
   * The places of the storage mounted (box.mount()), by mount point: the name shown on the desktop, in This PC and at a
   * file window's side in place of the point's last name, or false: not shown there (a folder all the same).
   */
  places?: Record<string, string | false>;
}

/** The built-in words: Chinese for a zh language, else English. */
const STRINGS: Record<'zh' | 'en', DesktopStrings> = {
  zh: { desktop: '桌面', launcher: '程序', taskbar: '任务栏', empty: '没有程序', starting: '正在启动 {name}…', failed: '{name} 没有打开窗口就退出了（{status}）', unfetched: '“{name}”下载不下来，检查网络后再试', cannotOpen: '打不开“{name}”', serial: '连接串口设备…', minimize: '最小化', maximize: '最大化', restore: '还原', close: '关闭' },
  en: { desktop: 'Desktop', launcher: 'Applications', taskbar: 'Taskbar', empty: 'No applications', starting: 'Starting {name}…', failed: '{name} quit without opening a window ({status})', unfetched: 'Cannot download {name}. Check the network and try again.', cannotOpen: 'Cannot open {name}', serial: 'Connect a serial device…', minimize: 'Minimize', maximize: 'Maximize', restore: 'Restore', close: 'Close' },
};

/** What the page (page.ts) gives the desktop: its screen, the shell, the display's calls. */
export interface DesktopHost {
  /** The screen's shadow host (the style's custom properties go on it), its shadow root, and its element. */
  host: HTMLElement;
  root: ShadowRoot;
  screen: HTMLElement;
  shell: Shell;
  call: DisplayCall;
  options: DesktopOptions;
  /** Gives the screen the keyboard (a window it raised has it from then on). */
  focus(): void;
  /** Tells the display who has the keyboard (FromPage keyboard, numbered): the one way to; claim() below is its one caller. */
  keyboard(window: number | null): void;
  /** Gives element `el` of the desktop's own the keyboard, as the screen takes it. */
  focusOn(el: HTMLElement): void;
  /** `el` is the desktop's own (its icons' view, a file window): the screen takes no presses, moves or wheels on it. */
  own(el: HTMLElement): void;
  /** The element the screen made for window `id`. */
  box(id: number): HTMLElement | undefined;
  send(m: PageWord): void;
  /** Where an event is, in output pixels; units per pixel. */
  where(ev: { clientX: number; clientY: number }): { x: number; y: number };
  scale(): number;
  /** The screen has the keyboard (its element, its input method's textarea): a program's window has it. */
  focused(): boolean;
  /** The keyboard is away on the embedder's page. */
  away(): boolean;
  /** A button is down on the screen (it holds the pointer). */
  pressing(): boolean;
  /** The display's last layout is older than the page's last word of where the keyboard is (FromPage keyboard, its seq). */
  behind(): boolean;
  /** Lazily loads the Page Host (browser.host.js) when the browser window opens. */
  browserHost?: () => Promise<BrowserHostApi>;
}

export interface Desktop {
  readonly sheet: CSSStyleSheet;
  /** The taskbar's height as styled, in CSS pixels: the panel's of the display's shell metrics. */
  panel(): number;
  /** Where new windows start from the left, in CSS pixels, so as not to cover the first column of icons (ShellMetrics.left). */
  left(): number;
  /** The language the desktop settled on (options.lang, else navigator.language, else 'en'): ScreenInit.lang. */
  lang(): string;
  /** The display is attached with this desktop: its calls for a desktop's files and places are answered from now on. */
  attached(): void;
  /** The windows changed (the screen's layout). */
  layout(windows: ScreenWindow[]): void;
  /** The display is about to be taken off the page: what its windows still had to send goes first. */
  detaching(): void;
  /** The display's word for a desktop. */
  message(m: Extract<ToPage, { type: 'apps' | 'launches' | 'failed' | 'files' | 'places' | 'limit' | 'closing' }>): void;
  /** Whether an event is on a file window's frame (the pointer there is on none of the clients' windows). */
  over(ev: Event): boolean;
  /** The keyboard where the display has it, among the desktop's own views and the screen (now that the screen's buttons are up). */
  keyboard(): void;
  /**
   * Captures a desktop-drawn window's DOM content (browser) as RGBA pixels for display.screenshot()/capture(): `top`
   * rows of its title bar over its `height` (what it puts there, Shell.title).
   */
  captureWindow(id: number, width: number, height: number, top?: number): Promise<Uint8Array | null>;
  /**
   * A drag from the system at `ev`: null where it is on nothing of the desktop's own (the screen's: a program's window);
   * else the element of the desktop's that takes files dropped there (null: none does, nothing is dropped).
   */
  dropAt(ev: Event): { zone: HTMLElement | null } | null;
  /** Shows `zone` as where the drop goes (null: nowhere); what was dropped on it goes into its directory. */
  dropOver(zone: HTMLElement | null): void;
  dropInto(zone: HTMLElement, data: DataTransfer): void;
  remove(): void;
}

const EINVAL = 22;
const failure = (message: string): Error => Object.assign(new Error(`EINVAL: desktop: ${message}`), { errno: EINVAL });
/** Sizes of the icons in CSS pixels: on the desktop (the default of --h5box-icon-size), in the launcher, on the taskbar. */
const DESK_ICON = 48;
const MENU_ICON = 24;
const TASK_ICON = 20;
/** How long a word of the desktop's stays (a launch that failed). */
const TOAST_MS = 8000;
/** How long the file windows' script waits at most for the page to be idle before it is loaded ahead (docs/desktop.md 桌面图标的位置). */
const PRELOAD_MS = 2000;
/** The least time between two notices of the same limit (docs/desktop.md 任务管理器). */
const LIMIT_NOTICE_MS = 60_000;
/** The task manager's picture: a window with a line of what is used. */
const TASKS_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="2" y="3" width="20" height="18" rx="2.5" fill="#2f6fd6"/><rect x="4" y="7" width="16" height="12" rx="1" fill="#eaf2ff"/><path d="M5 15h3l2-5 3 7 2-4h4" fill="none" stroke="#2f6fd6" stroke-width="1.6" stroke-linejoin="round"/></svg>')}`;

const NOTEPAD_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="4" y="2.5" width="16" height="19" rx="2" fill="#f4f6fa"/><rect x="4" y="2.5" width="16" height="4" rx="2" fill="#3b8fe0"/><path d="M7.5 10h9M7.5 13h9M7.5 16h6" stroke="#8a94a6" stroke-width="1.4" stroke-linecap="round"/><path d="M15.5 20.5l5-5 1.6 1.6-5 5h-1.6z" fill="#f2b233"/></svg>')}`;

/** The browser's picture: a ring of three colours around a blue centre. */
const BROWSER_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><path d="M24 24 5.8 13.5A21 21 0 0 1 42.2 13.5z" fill="#38bdf8"/><path d="M24 24 42.2 13.5A21 21 0 0 1 24 45z" fill="#34d399"/><path d="M24 24V45A21 21 0 0 1 5.8 13.5z" fill="#6366f1"/><circle cx="24" cy="24" r="10.6" fill="#fff"/><circle cx="24" cy="24" r="8.2" fill="#2f7cf0"/></svg>')}`;

/** A window the desktop draws itself in the element the screen made for it (a file window, the task manager, a notepad, the browser). */
interface OwnWindow {
  readonly el: HTMLElement;
  /** What it shows in its frame's title bar in place of its title (Shell.title): the browser's tabs. */
  readonly title?: HTMLElement;
  layout(w: ScreenWindow, whole: boolean): void;
  focus(): void;
  detaching?(): void;
  /** Asked to close (ToPage closing): a notepad's, which asks its user first where it has changes not saved. */
  closing?(): void;
  capture?(width: number, height: number, top?: number): Promise<Uint8Array | null>;
  remove(): void;
}
/** Whether the desktop draws window `w` itself (ScreenWindow's flag of each such kind). */
const drawn = (w: ScreenWindow | undefined): boolean => !!(w?.files || w?.tasks || w?.notepad || w?.picker || w?.browser);

const STYLE = `
.screen { background: var(--h5box-desktop-background, radial-gradient(85% 70% at 16% 10%, #3f7fdc 0%, transparent 62%), radial-gradient(70% 62% at 90% 92%, #5b41c4 0%, transparent 58%),
  radial-gradient(55% 48% at 74% 20%, #1898c6 0%, transparent 56%), linear-gradient(160deg, #1c2e5c 0%, #121b3a 60%, #0b1026 100%)); }
.starting img { animation: h5box-busy 1s ease-in-out infinite alternate; }
@keyframes h5box-busy { to { opacity: 0.45; } }
@keyframes f-pop { from { opacity: 0; transform: translateY(5px); } }
@media (prefers-reduced-motion: reduce) { .starting img, .spin, .f-menu, .f-task { animation: none; } }
.panel.taskbar { background: var(--h5box-taskbar-background, rgb(18 22 32 / 82%)); color: var(--h5box-taskbar-color, #e8e8e8); padding: 3px 6px; gap: 4px; border-top-color: rgb(255 255 255 / 9%);
  -webkit-backdrop-filter: blur(22px) saturate(1.5); backdrop-filter: blur(22px) saturate(1.5); font-family: var(--h5box-font, system-ui, -apple-system, "Segoe UI", sans-serif); }
.taskbar .tasks { display: flex; flex: 1; min-width: 0; gap: 4px; height: 100%; }
.taskbar .tasks button, .taskbar .launching { position: relative; display: flex; align-items: center; gap: 6px; color: inherit; background: rgb(255 255 255 / 5%); }
.taskbar .tasks button:hover { background: rgb(255 255 255 / 12%); }
.taskbar .tasks button[aria-pressed="true"] { background: rgb(255 255 255 / 15%); color: #fff; }
.taskbar .tasks button::after { content: ''; position: absolute; left: 50%; bottom: 0; width: 6px; height: 3px; margin-left: -3px; border-radius: 2px; background: rgb(255 255 255 / 38%); transition: width 0.12s, margin 0.12s; }
.taskbar .tasks button[aria-pressed="true"]::after { width: 18px; margin-left: -9px; background: var(--h5box-accent, #6aa8ff); }
.taskbar .tasks button.minimized::after { opacity: 0.6; }
.taskbar .tasks img, .taskbar .launching img { width: ${TASK_ICON}px; height: ${TASK_ICON}px; flex: none; }
.taskbar .tasks span, .taskbar .launching span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.taskbar .launching { flex: 0 1 200px; min-width: 40px; height: 100%; padding: 0 10px; box-sizing: border-box; border-radius: 4px; opacity: 0.8; font-style: italic; }
.taskbar button.launcher { flex: none; height: 100%; aspect-ratio: 1; min-width: 0; padding: 0; display: inline-grid; place-items: center; place-content: center; background: transparent; }
.taskbar button.launcher:hover, .taskbar button.launcher[aria-expanded="true"] { background: rgb(255 255 255 / 14%); }
.taskbar button.launcher svg { width: 20px; height: 20px; fill: currentColor; stroke: none; }
.taskbar .pending { display: flex; flex: 0 1 auto; min-width: 0; gap: 4px; height: 100%; }
.taskbar .clock { flex: none; display: flex; flex-direction: column; align-items: end; justify-content: center; padding: 0 8px; font-size: 12px; line-height: 1.3; font-variant-numeric: tabular-nums; white-space: nowrap; }
.taskbar button.show { flex: none; width: 10px; min-width: 0; height: auto; align-self: stretch; margin: -3px -6px -3px 0; padding: 0; border-radius: 0; border-left: 1px solid rgb(255 255 255 / 22%); background: none; }
.taskbar button.show:hover { background: rgb(255 255 255 / 14%); }
.toast { order: 1; }
`;

/** The launcher's icon (a grid of four), drawn by the browser. */
function gridIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  for (const [x, y] of [[2, 2], [11, 2], [2, 11], [11, 11]]) {
    const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    for (const [k, v] of Object.entries({ x, y, width: 7, height: 7, rx: 1.5 })) r.setAttribute(k, String(v));
    svg.append(r);
  }
  return svg;
}

/** An icon's picture as a data: URL (a frame's policy allows data: images, not blob: ones). */
function dataUrl(icon: AppIcon): string {
  let s = '';
  for (let i = 0; i < icon.data.length; i += 0x8000) s += String.fromCharCode(...icon.data.subarray(i, i + 0x8000));
  return `data:${icon.type};base64,${btoa(s)}`;
}

/** Checks the options, which come from the embedder (through a frame: data only). */
function checked(o: DesktopOptions): DesktopOptions {
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw failure('not an object');
  // `names`: of non-empty strings or false (places).
  const strings = (v: unknown, name: string, names?: 1): void => {
    if (v !== undefined && (typeof v !== 'object' || v === null || Array.isArray(v) || Object.values(v).some((x) => (typeof x === 'string' ? names && !x : !(names && x === false))))) throw failure(`${name} is not an object of strings`);
  };
  if (o.lang !== undefined && typeof o.lang !== 'string') throw failure('lang is not a string');
  if (o.apps !== undefined && (!Array.isArray(o.apps) || o.apps.some((x) => typeof x !== 'string'))) throw failure('apps is not a list of ids');
  strings(o.strings, 'strings');
  strings(o.env, 'env');
  strings(o.style, 'style');
  strings(o.places, 'places', 1);
  const bad = Object.keys(o.style ?? {}).find((k) => !/^--h5box-[a-z0-9-]+$/.test(k));
  if (bad !== undefined) throw failure(`style: ${bad.slice(0, 60)} is not a custom property of the desktop's (--h5box-…)`);
  return o;
}

/** Makes the desktop in the shell of a screen (`h`). */
export function createDesktop(h: DesktopHost): Desktop {
  const options = checked(h.options);
  const lang = options.lang || navigator.language || 'en';
  const words: DesktopStrings = { ...STRINGS[/^zh\b/i.test(lang) ? 'zh' : 'en'], ...options.strings };
  const tasks = taskWords(lang);
  const notes = notepadWords(lang);
  const collator = new Intl.Collator(lang);
  const doc = h.screen.ownerDocument;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE + FILES_STYLE);
  for (const [k, v] of Object.entries(options.style ?? {})) h.host.style.setProperty(k, v);
  const { shell } = h;
  shell.labels = { minimize: words.minimize, maximize: words.maximize, restore: words.restore, close: words.close, windows: words.taskbar };
  const panel = shell.panel;
  panel.classList.add('taskbar');
  panel.setAttribute('aria-label', words.taskbar);
  panel.style.setProperty('--p', 'var(--h5box-taskbar-height, 40px)');
  h.host.style.setProperty('--tb', 'var(--h5box-taskbar-height, 40px)');

  const button = (cls: string): HTMLButtonElement => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = cls;
    return b;
  };
  const span = (text: string): HTMLSpanElement => {
    const s = doc.createElement('span');
    s.textContent = text;
    return s;
  };

  // --- applications and their icons ---
  let apps: AppInfo[] = [];
  let byId = new Map<string, AppInfo>();
  let windows: ScreenWindow[] = [];
  let launching: { pid: number; app: string }[] = [];
  /** The applications of the web windows that load, as markLaunching() last drew them. */
  let loadingApps = '';
  /** Applications whose launch() this desktop made (not with files to open) and is not answered yet. */
  const starting = new Set<string>();
  const icons = new Map<string, Promise<string | null>>();
  const iconOf = (id: string | undefined, css: number): Promise<string | null> => {
    if (!id || !byId.get(id)?.icon) return Promise.resolve(null);
    const size = Math.min(1024, Math.ceil(css * (devicePixelRatio || 1)));
    const key = `${id} ${size}`;
    let url = icons.get(key);
    if (!url) icons.set(key, (url = (h.call('icon', id, { size }) as Promise<AppIcon | null>).then((i) => (i ? dataUrl(i) : null), () => null)));
    return url;
  };
  const img = (id: string | undefined, css: number): HTMLImageElement => {
    const i = doc.createElement('img');
    i.alt = '';
    i.width = i.height = css;
    i.draggable = false;
    i.src = NO_ICON;
    void iconOf(id, css).then((url) => url && (i.src = url));
    return i;
  };
  const nameOf = (id: string): string => byId.get(id)?.name ?? id;

  // --- the file layer, which the desktop's view and the file windows share ---
  const fs = createFileShell({
    root: h.root,
    screen: h.screen,
    call: h.call,
    lang,
    apps: () => apps,
    appIcon: (id, css) => img(id, css),
    launch: (id, files) => launch(id, files),
    notepad: (path) => void openNotepad(path),
    say: (text, detail) => say(text, detail),
    focus: (el) => h.focusOn(el),
    own: (el) => h.own(el),
    home: HOME,
    desktop: DESKTOP_DIR,
    places: options.places,
    storage: { memory: words.storageMemory, volume: words.storageVolume, opfs: words.storageOpfs, local: words.storageLocal, files: words.storageFiles },
    loaded: (m) => (mod = m),
  });

  // --- the desktop: the system icons, the embedder's mounts, then what ~/Desktop has (launchers as their applications), down the columns from the top left ---
  const desk = doc.createElement('div');
  desk.className = 'desk';
  h.screen.prepend(desk);
  let listing: Listing | null = null;
  // Where the user put the icons (files/spots.ts; null: not read yet, and nothing is shown until it is), what is shown
  // (place.ts Shown), what the file was last given, the files' names by what they are (a rename takes its cell along).
  let spots: Spots | null = null;
  let shown = { items: [] as Item[], keys: [] as string[], cells: [] as number[], cols: 1, rows: 1 };
  let names = new Map<string, string>();
  /** Something was put or renamed: the file is to say so; what it was last given. */
  let dirty = false;
  const last = {};
  /** The module that moves, orders and writes them (desktop.files.js), once it is there (whatever asked for it: FileShellHost.loaded). */
  let mod: typeof import('./files/window.ts') | undefined;
  const load = (): Promise<typeof import('./files/window.ts')> => fs.windows();
  // Loaded once the desktop is drawn and the page idle (where it cannot be, it is said when it is wanted).
  const [idle, unidle] = 'requestIdleCallback' in globalThis ? [requestIdleCallback, cancelIdleCallback] : [setTimeout, clearTimeout];
  let preload = 0;
  /** The second the desktop waits at most for the file, until it comes. */
  let unread: ReturnType<typeof setTimeout> | undefined;
  const place = (f: (m: typeof import('./files/place.ts'), spots: Spots) => void): void =>
    void load().then((m) => {
      f(m.place, (spots ??= new Map()));
      dirty = true;
      drawDesk();
    }, fs.fail);
  const deskView = fs.createView(
    {
      desktop: true,
      dir: () => DESKTOP_DIR,
      label: () => words.desktop,
      open: (items) => fs.open(items),
      busy: (item) => item.app !== undefined && busy.has(item.app.id),
      spots(items, cols, rows) {
        const keys = items.map(keyOf);
        const s = spots ?? new Map();
        const cells = cellsOf(keys.map((k) => s.get(k)), cols, rows);
        shown = { items, keys, cells, cols, rows };
        // Once some are where the user put them, one shown where it was not put (new, or its cell another's) is kept there, and
        // the file says so (only once ~/Desktop is read: else its files would be taken for gone).
        if (s.size && listing?.state === 'ready' && (dirty || keys.some((k, i) => ((c) => !c || (c[0] < cols && c[1] < rows && c[0] * rows + c[1] !== cells[i]))(s.get(k))))) {
          dirty = false;
          const now = shown;
          void load().then((m) => m.place.keep(s, now, fs.files, last), fs.fail);
        }
        return cells;
      },
      put: (items, held, x, y, grid) => place((m, s) => m.put(s, shown, items, held, x, y, grid)),
      // 排序方式 comes with that module (none until the desktop has it).
      menu: () => (mod ? mod.place.menu(lang, (by) => place((m, s) => m.arrange(s, shown, fs.sort(shown.items, false, by)))) : (load().catch(() => {}), [])),
    },
    desk,
  );
  const drawDesk = (): void => {
    if (!spots) return;
    // Once drawn, whatever ~/Desktop is (there may be none); at most PRELOAD_MS on: a page kept busy (three at once on four cores) may have no idle time for long.
    if (!preload) preload = idle(() => load().catch(() => {}), { timeout: PRELOAD_MS } as never) as number;
    const listed = listing?.state === 'ready' ? fs.items(listing).filter(onDesk) : [];
    // A file of ~/Desktop by another name, the same thing (renamed: here, in a file window, by a program): its cell goes with it.
    const now = new Map(listed.map((i) => [`${i.entry!.dev}:${i.entry!.ino}`, keyOf(i)]));
    for (const [id, k] of now) {
      const was = names.get(id)!;
      if (spots.has(was) && !spots.has(k)) {
        spots.set(k, spots.get(was)!);
        spots.delete(was);
        dirty = true;
      }
    }
    names = now;
    const have = new Set(listed.map((i) => i.path));
    // The launchers the registry has read and the listing has not (yet): as themselves.
    const rest = apps.filter((a) => a.desktop && !have.has(a.id)).map((a): Item => ({ path: a.id, name: a.name, dir: false, app: a }));
    const mounts = fs.places().filter((p) => p.kind === 'mount' && p.path !== HOME).map((p): Item => ({ path: p.path, name: p.name, dir: true, place: p }));
    deskView.show(fs.sort([...fs.system(), browserIcon, ...mounts, ...listed, ...rest]));
  };
  const browserName = /^zh\b/i.test(lang) ? '浏览器' : 'Browser';
  const browserIcon: Item = {
    path: '\0browser',
    name: browserName,
    dir: false,
    system: { id: 'browser', name: browserName, path: '\0browser', drop: false, icon: BROWSER_ICON, open: () => void openBrowser(), menu: () => [{ label: fs.words.open, strong: true, run: () => void openBrowser() }] },
  };
  /** Ends the watch of ~/Desktop, which starts once the display is attached (attached()): its files are a desktop's to ask for. */
  let offDesk = (): void => {};
  const offPlaces = fs.onPlaces(drawDesk);
  /** The applications that start (launches under way, web windows loading): their launchers show it. */
  let busy = new Set<string>();

  // --- the taskbar: the launcher, the windows' buttons (the shell's), launches under way, the clock ---
  const launcher = button('launcher');
  launcher.setAttribute('aria-label', words.launcher);
  launcher.title = words.launcher;
  launcher.setAttribute('aria-haspopup', 'menu');
  launcher.setAttribute('aria-expanded', 'false');
  launcher.append(gridIcon());
  panel.prepend(launcher);
  const picture = (src: string, css: number): HTMLImageElement => Object.assign(doc.createElement('img'), { alt: '', width: css, height: css, draggable: false, src });
  const pending = doc.createElement('div');
  pending.className = 'pending';
  const clock = doc.createElement('time');
  clock.className = 'clock';
  // At its end, a narrow button: show the desktop (winkeys.ts, with the file windows' script).
  const show = button('show');
  show.title = tasks.showDesktop;
  show.setAttribute('aria-label', tasks.showDesktop);
  panel.append(pending, fs.tray, clock, show);
  shell.decorate = (b, w) => {
    const app = w.info.app ? byId.get(w.info.app) : undefined;
    const title = w.info.title || w.info.appId || `window ${w.id}`;
    const name = app?.name ?? title;
    // A file window is the file explorer's: its picture; on the Recycle Bin, the bin's (empty, or not); on This PC, its own.
    const files = w.files && (fs.system().find((i) => i.path === w.files!.path)?.system?.icon ?? FOLDER);
    const key = JSON.stringify([app?.id, name, w.info.kind, files]);
    if (b.dataset.key !== key) {
      b.dataset.key = key;
      // The task manager's, notepad's or browser's own picture; a file window's is above.
      b.replaceChildren(files ? picture(files, TASK_ICON) : w.tasks || w.notepad || w.browser ? picture(w.tasks ? TASKS_ICON : w.browser ? BROWSER_ICON : NOTEPAD_ICON, TASK_ICON) : img(app?.id, TASK_ICON), span(name));
    }
    b.title = title === name ? name : `${name} — ${title}`;
    // A web window whose content is loading shows as starting, as a program does until its window comes.
    b.classList.toggle('starting', w.loading === true);
    if (w.loading) b.setAttribute('aria-busy', 'true');
    else b.removeAttribute('aria-busy');
  };
  const markLaunching = (): void => {
    busy = new Set([...launching.map((l) => l.app), ...windows.filter((w) => w.loading && w.info.app).map((w) => w.info.app!)]);
    deskView.redraw();
    pending.replaceChildren(
      ...launching.map((l) => {
        const d = doc.createElement('div');
        d.className = 'launching starting';
        d.setAttribute('role', 'status');
        d.append(img(l.app, TASK_ICON), span(words.starting.replace('{name}', () => nameOf(l.app))));
        return d;
      }),
    );
  };

  // The clock, by the language; no timer while the page is hidden.
  const time = new Intl.DateTimeFormat(lang, { hour: 'numeric', minute: '2-digit' });
  const day = new Intl.DateTimeFormat(lang, { dateStyle: 'short' });
  const date = new Intl.DateTimeFormat(lang, { dateStyle: 'full', timeStyle: 'short' });
  let tick: ReturnType<typeof setTimeout> | null = null;
  const showTime = (): void => {
    if (tick !== null) clearTimeout(tick);
    tick = null;
    if (doc.hidden) return;
    const now = new Date(); // wall clock: the time the taskbar shows
    clock.replaceChildren(span(time.format(now)), span(day.format(now)));
    clock.dateTime = now.toISOString();
    clock.title = date.format(now);
    tick = setTimeout(showTime, 60_000 - (now.getTime() % 60_000) + 50);
  };
  doc.addEventListener('visibilitychange', showTime);
  showTime();

  // --- the launcher's menu: the file layer's (files/shell.ts), with the applications' pictures ---
  // Programs and links (a page of the box's own server opens in a web window); not the launchers in ~/Desktop.
  const listed = (): AppInfo[] =>
    options.apps ? options.apps.map((id) => byId.get(id)).filter((a): a is AppInfo => !!a && !a.desktop) : apps.filter((a) => !a.desktop && !a.noDisplay).sort((a, b) => collator.compare(a.name, b.name));
  // "Connect a serial device…" (docs/serial.md), where the browser has Web Serial: serial.page.js, loaded as the menu
  // first opens, opens the browser's chooser, the box takes the port chosen, and the desktop says where it is (or, in a
  // frame not given allow: ['serial'], why it cannot).
  const loadSerial = fs.script<typeof import('../serial/page.ts')>('serial.page.js', () => '');
  /** Opens it over the launcher, the keyboard on its first entry (`last`: on its last). */
  const openMenu = (last = false): void => {
    const list = listed();
    const r = launcher.getBoundingClientRect();
    launcher.setAttribute('aria-expanded', 'true');
    fs.menu(
      [
        { label: tasks.taskManager, picture: picture(TASKS_ICON, MENU_ICON), run: () => void openTasks() },
        { label: browserName, picture: picture(BROWSER_ICON, MENU_ICON), run: () => void openBrowser() },
        // With the picture of an application that has none: one of its own is more than desktop.js has room for. Its
        // script starts loading as the menu opens: the chooser needs the click's gesture, which a slow load outlasts.
        ...('serial' in navigator ? (loadSerial().catch(() => {}), [{ label: words.serial, picture: picture(NO_ICON, MENU_ICON), run: () => void loadSerial().then((m) => m.connect(h.call, say, lang), fs.fail) }]) : []),
        null,
        ...(list.length ? list.map((a) => ({ label: a.name, title: a.comment ?? a.genericName ?? a.name, picture: img(a.id, MENU_ICON), run: () => launch(a.id) })) : [{ label: words.empty, disabled: true }]),
      ],
      { x: r.left, y: r.top - 6 },
      launcher,
      { cls: 'start', label: words.launcher, on: last ? 'last' : 'first', closed: () => launcher.setAttribute('aria-expanded', 'false') },
    );
  };
  // A press on the launcher with its menu open closes it (the menu's own doing, as a press anywhere beside it): the click that follows opens none.
  let wasOpen = false;
  launcher.addEventListener('pointerdown', () => (wasOpen = launcher.getAttribute('aria-expanded') === 'true'));
  launcher.addEventListener('click', () => (wasOpen ? (wasOpen = false) : openMenu()));
  launcher.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
    ev.preventDefault();
    openMenu(ev.key === 'ArrowUp');
  });

  // --- a word of the desktop's: a launch that failed ---
  const toast = doc.createElement('div');
  // In the corner with the operations' cards, and as one of them.
  toast.className = 'f-task toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.hidden = true;
  fs.notices.append(toast);
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const say = (text: string, detail = '', title = ''): void => {
    toast.title = title;
    // The detail on a line of its own, apart in what is read too (a line break between, not the two words run together).
    toast.replaceChildren(...[['strong', text], ['small', detail]].filter(([, t]) => t).flatMap(([tag, t], i) => [...(i ? ['\n'] : []), Object.assign(doc.createElement(tag), { textContent: t })]));
    toast.hidden = false;
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), TOAST_MS);
  };
  toast.addEventListener('click', () => (toast.hidden = true));

  /** A launch that cannot be: in words (unfetched: its program could not be downloaded), what the box said in its title and the console. */
  const cannot = (id: string, unfetched: unknown, why: string): void => {
    console.warn(`${id}: ${why}`);
    say((unfetched ? words.unfetched : words.cannotOpen).replace('{name}', () => nameOf(id)), '', why);
  };
  /** Starts application `id`, with `files` for it to open: another of it each time (as most desktops do). */
  const launch = (id: string, files?: string[]): void => {
    const single = byId.get(id)?.singleMainWindow === true && !files;
    const start = (): void => {
      if (!files) starting.add(id);
      (h.call('launch', id, { ...(options.env && { env: options.env }), ...(files && { files }) }) as Promise<number>).then(
        () => starting.delete(id),
        (err: { unfetched?: true; message?: string }) => (starting.delete(id), cannot(id, err?.unfetched, String(err?.message ?? err))),
      );
    };
    // Not again while it starts (until its first window: a download on a slow network may take minutes): its
    // placeholder shows up instead. One that should have one window (SingleMainWindow=true) and has it: raised
    // instead (one gone meanwhile: started). Its windows are the application's (a launcher on the desktop that is its
    // own entry is named as it).
    if (!files && (starting.has(id) || launching.some((l) => l.app === id))) {
      pending.children[launching.findIndex((l) => l.app === id)]?.animate([{ background: '#fff7' }, {}], { duration: 350, iterations: 2 });
      return;
    }
    const own = id.slice(id.lastIndexOf('/') + 1);
    const w = single ? windows.find((x) => x.info.app === id || x.info.app === own) : undefined;
    if (!w) return start();
    (h.call('update', w.id, { focused: true }) as Promise<void>).catch(start);
    h.focus();
  };

  // The applications, as the display has them now (and again each time it says they changed).
  const timings: { listed?: number; drawn?: number } = {};
  (h.host as { h5boxDesktop?: typeof timings }).h5boxDesktop = timings;
  let asked = 0;
  const refresh = (): void => {
    const n = ++asked;
    (h.call('apps', { lang }) as Promise<AppInfo[]>).then(
      (list) => {
        if (n !== asked) return;
        timings.listed ??= performance.timeOrigin + performance.now();
        apps = list;
        byId = new Map(list.map((a) => [a.id, a]));
        icons.clear();
        fs.appsChanged();
        drawDesk();
        // The file windows show launchers too (a registered entry by its application's name and picture).
        for (const d of new Set(windows.flatMap((w) => (w.files ? [(wins.get(w.id) as FileWindow | undefined)?.path() ?? w.files.path] : [])))) fs.dirs.changed([d]);
        shell.layout(windows);
        // Drawn: every icon on the desktop has its picture (or none to have).
        void Promise.all(list.filter((a) => a.desktop).map((a) => iconOf(a.id, DESK_ICON)))
          .then(() => Promise.all([...desk.querySelectorAll('img')].map((i) => i.decode().catch(() => {}))))
          .then(() => requestAnimationFrame(() => (timings.drawn ??= performance.timeOrigin + performance.now())));
      },
      () => {},
    );
  };
  refresh();

  // --- the windows the desktop draws itself: each kind's module loaded with its first window ---
  const wins = new Map<number, OwnWindow>();
  /**
   * A kind of the desktop's own windows: its module (`load`, once: again if it could not), and how one is made of it in
   * element `box` (null until the module is there; the windows are laid out again then).
   */
  const ownKind = <M>(name: string, load: () => Promise<M>, make: (m: M, w: ScreenWindow, box: HTMLElement, whole: boolean) => OwnWindow) => {
    let module: M | null = null;
    let loading = false;
    return (w: ScreenWindow, box: HTMLElement, whole: boolean): OwnWindow | null => {
      if (module) return make(module, w, box, whole);
      if (!loading) {
        loading = true;
        load().then(
          (m) => {
            module = m;
            ownWindows();
            keyboard();
          },
          (err) => {
            loading = false;
            console.error(`[h5box] ${name} could not be shown: its script did not load: ${(err as Error)?.message ?? err}`);
          },
        );
      }
      return null;
    };
  };
  const loadTasks = fs.script<typeof import('./tasks.ts')>('desktop.tasks.js', (m) => m.TASKS_STYLE);
  const loadNotepad = fs.script<typeof import('./notepad.ts')>('desktop.notepad.js', (m) => m.NOTEPAD_STYLE);
  const loadBrowser = fs.script<typeof import('./browser.ts')>('desktop.browser.js', (m) => m.BROWSER_STYLE);
  // Another kind: its flag in drawn(), a line here, its entry (as openTasks()); the display's side in display.ts (kindOf).
  const kinds = {
    // A file window: a view with what a window has around it (files/window.ts, desktop.files.js).
    files: ownKind('file windows', load, (m, w, box, whole): FileWindow => {
      const id = w.id;
      return m.createFileWindow({ shell: fs, box, path: w.files!.path, window: w, whole, went: (path, title) => h.send({ type: 'files', window: id, path, title }), activate: () => claim(id) });
    }),
    // The task manager (tasks.ts, desktop.tasks.js).
    tasks: ownKind('the task manager', loadTasks, (m, w, box, whole) =>
      m.createTaskWindow({ shell: fs, call: h.call, box, window: w, whole, windows: () => windows, app: (id) => byId.get(id), icon: (id, css) => img(id, css), activate: () => claim(w.id) }),
    ),
    // A notepad (notepad.ts, desktop.notepad.js).
    notepad: ownKind('the notepad', loadNotepad, (m, w, box, whole) => m.createNotepad({ shell: fs, box, window: w, whole, send: h.send, call: h.call, windows: () => windows, activate: (id = w.id) => claim(id) })),
    // A file chooser (files/picker.ts, desktop.files.js).
    picker: ownKind('the file chooser', load, (m, w, box, whole) => m.createPicker({ shell: fs, box, window: w, whole, send: h.send, activate: () => claim(w.id) })),
    // The desktop browser (browser.ts, desktop.browser.js).
    browser: ownKind('the browser', loadBrowser, (m, w, box, whole) => m.createBrowserWindow({ shell: fs, box, window: w, whole, send: h.send, activate: () => claim(w.id), getBrowserHost: h.browserHost })),
  };
  /**
   * Where the keyboard is, as the desktop last told the display (a press on the desktop, in a window of its own, a Tab into
   * one): until a layout of the display's has heard it (h.behind()), its layouts say where it was before, and move nothing.
   */
  let said: number | null = null;
  /**
   * The window the display's last layout had the keyboard in, and whether the display has moved the keyboard since this
   * page followed it (keyboard()): only then does the keyboard move here. A layout that says where the keyboard has
   * been all along moves nothing: it may be an old one, on its way while the user pressed elsewhere.
   */
  let lastFocus: number | null = null;
  let moved = false;
  /**
   * The user gave the keyboard to window `id` of the desktop's own, or to the desktop (null). A press is always told: the
   * display may have moved the keyboard since its last layout here. The focus coming in (Tab) is not where the display
   * has it already, as far as this page has heard (its last word, until a layout has heard that).
   */
  const claim = (id: number | null, focus?: boolean): void => {
    if (focus && (h.behind() ? said : (windows.find((w) => w.info.focused)?.id ?? null)) === id) return;
    said = id;
    h.keyboard(id);
  };
  // The keyboard comes into the desktop's view (a press, Tab): no window has it from then on.
  desk.addEventListener('pointerdown', () => claim(null), true);
  desk.addEventListener('focusin', () => claim(null, true));
  const drop = (id: number): void => {
    wins.get(id)!.remove();
    wins.delete(id);
    shell.title(id, null);
  };
  const ownWindows = (): void => {
    const whole = Number.isInteger(h.scale());
    const seen = new Set<number>();
    for (const w of windows) {
      const make = w.files ? kinds.files : w.tasks ? kinds.tasks : w.notepad ? kinds.notepad : w.picker ? kinds.picker : w.browser ? kinds.browser : null;
      const box = make && h.box(w.id);
      if (!make || !box) continue;
      seen.add(w.id);
      let fw = wins.get(w.id);
      if (!fw) {
        fw = make(w, box, whole) ?? undefined;
        if (!fw) continue;
        const id = w.id;
        for (const el of [fw.el, fw.title]) el?.addEventListener('focusin', () => claim(id, true));
        shell.title(id, fw.title ?? null);
        wins.set(id, fw);
      }
      if (fw.el.parentNode !== box) box.append(fw.el);
      fw.layout(w, whole);
    }
    for (const id of wins.keys()) if (!seen.has(id)) drop(id);
  };
  /** Whether `el` is in own window `fw` (its element, its title bar's content). */
  const holds = (fw: OwnWindow, el: Element | null): boolean => !!el && (fw.el.contains(el) || !!fw.title?.contains(el));
  /**
   * The keyboard where the display has just put it: into the file window that has it there (once its content is there);
   * out of the desktop's own views to the screen when a program's window (or a web window) has it. Not while a button
   * is down on the screen (again once they are up), nor while the keyboard is away on the embedder's page (then not at all).
   */
  const keyboard = (): void => {
    const focused = windows.find((w) => w.info.focused);
    if (!moved || h.pressing() || h.behind()) return;
    const fw = drawn(focused) ? wins.get(focused!.id) : undefined;
    if (drawn(focused) && !fw && !h.away()) return;
    moved = false;
    if (h.away()) return;
    // Only from within the screen: the page's focus outside it (on the embedder's page, its body too) is never taken by
    // what the box does (a window opened or closed). A window going with the focus in it gave it to the screen (page.ts).
    const active = h.root.activeElement;
    const own = active !== null && (desk.contains(active) || [...wins.values()].some((w) => holds(w, active)));
    if (fw) {
      if (!holds(fw, active) && (own || h.focused() || h.screen.contains(active))) fw.focus();
    } else if (focused) own && h.focus();
    // No window has it: the desktop's view, from the screen's element (where no key would reach anyone).
    else if (h.focused()) deskView.focus();
  };
  /** The file window whose frame (the shell's, data-window) an event is on. */
  const frameOf = (ev: Event): ScreenWindow | undefined => {
    const f = ev.composedPath().find((n) => (n as HTMLElement).classList?.contains('frame') === true) as HTMLElement | undefined;
    const w = f && windows.find((x) => x.id === Number(f.dataset.window));
    return drawn(w) && w!.frame ? w : undefined;
  };
  // A press on a file window's frame: the display hears of it ahead of the input that follows (as of a web window's,
  // webwin.ts), and moves, resizes or raises the window by it. Not one on the frame's buttons (the shell's), nor on what
  // the window put in its title bar that takes the pointer (Shell.title: its own).
  const onPress = (ev: PointerEvent): void => {
    const w = ev.isPrimary && !ev.composedPath().some((n) => (n as Element).localName === 'button' || (n as Element).classList?.contains('slot')) ? frameOf(ev) : undefined;
    if (!w?.frame) return;
    const at = h.where(ev);
    const k = h.scale();
    h.send({ type: 'press', window: w.id, part: ev.button === 0 ? framePart(w.frame, at.x / k, at.y / k) : 0, x: at.x, y: at.y });
  };
  h.root.addEventListener('pointerdown', onPress as EventListener, true);

  // --- the keys for windows (winkeys.ts, in desktop.files.js): here a look at the modifiers; nothing until that script is here ---
  let wk: import('./winkeys.ts').WinKeys | undefined;
  const winKeys = (m: typeof import('./files/window.ts')) => (wk ??= m.createWinKeys({ call: h.call, windows: () => windows, focus: h.focus, desk: () => deskView.focus() }));
  // Before it is here, such a key asks for it (the key itself is not done afterwards).
  const onKey = (ev: KeyboardEvent): void => void (ev.metaKey && (mod ? winKeys(mod).key(ev) : load().catch(() => {})));
  h.root.addEventListener('keydown', onKey as EventListener, true);
  show.addEventListener('click', () => void load().then((m) => winKeys(m).showDesktop(), fs.fail));

  // --- the task manager (docs/desktop.md 任务管理器): one window at most, from the launcher, the taskbar's menu, a limit's notice ---
  /** Opens it (raises the one there): whether it did. Too many windows of the desktop's own: said so, in its words (as for a file window). */
  function openTasks(): Promise<boolean> {
    h.focus();
    // The one there may have had the keyboard all along: then no layout moves it back in, it is given it here.
    return (h.call('openTasks', tasks.taskManager) as Promise<number>).then(
      (id) => (wins.get(id)?.focus(), true),
      (err: Error) => (fs.openFailed(err), false),
    );
  }

  function openBrowser(): Promise<boolean> {
    h.focus();
    return (h.call('openBrowser', browserName) as Promise<number>).then(
      (id) => (wins.get(id)?.focus(), true),
      (err: Error) => (fs.openFailed(err), false),
    );
  }

  // --- the notepad (docs/desktop.md 记事本): a window a file, from a text file's double press, Enter or menu ---
  /** Opens text file `path` in a notepad (raises the one on it): too many windows of the desktop's own said so, as for the others. */
  function openNotepad(path: string): Promise<boolean> {
    return (h.call('openNotepad', path, fill(notes.title, { name: path.slice(path.lastIndexOf('/') + 1) })) as Promise<number>).then(
      (id) => (wins.get(id)?.focus(), true),
      (err: Error) => (fs.openFailed(err), false),
    );
  }
  // A press of the other button on the taskbar's own room (not on a button of it): its menu.
  const onPanelMenu = (ev: MouseEvent): void => {
    if ((ev.target as Element).closest('button')) return;
    ev.preventDefault();
    fs.menu([{ label: tasks.taskManager, picture: picture(TASKS_ICON, MENU_ICON), run: () => void openTasks() }], { x: ev.clientX, y: ev.clientY }, panel, { label: words.taskbar, on: 'first' });
  };
  panel.addEventListener('contextmenu', onPanelMenu);
  // A limit of the box's took effect: a notice with the cards, one of each limit a minute at most, with the task manager a
  // press away. Its words are the task manager's script's, loaded with the first.
  const notices = new Map<string, ReturnType<typeof setTimeout>>();
  const limitNotice = (kind: string): void => {
    if (notices.has(kind)) return;
    notices.set(kind, setTimeout(() => notices.delete(kind), LIMIT_NOTICE_MS));
    loadTasks().then(
      (m) => m.limitNotice(fs.notices, lang, kind, openTasks, TOAST_MS),
      (err) => {
        // Not shown: the next time the limit takes effect is tried again.
        clearTimeout(notices.get(kind));
        notices.delete(kind);
        console.error(`[h5box] a limit was reached (${kind}); its notice could not be shown: its script did not load: ${(err as Error)?.message ?? err}`);
      },
    );
  };
  return {
    sheet,
    panel: () => Math.round(panel.getBoundingClientRect().height) || 40,
    // The first column of icons and the room on both its sides (files/view.ts): new windows start right of it.
    left: () => Math.round(20 + (parseFloat(getComputedStyle(desk).getPropertyValue('--h5box-icon-size')) || DESK_ICON) + 42),
    lang: () => lang,
    attached() {
      // Where the icons are, before they are shown (a second at most: else as if nowhere, until it comes, if nothing was put meanwhile).
      const got = (s: Spots): void => {
        if (spots?.size || (spots && !s.size)) return;
        spots = s;
        drawDesk();
      };
      void fs.files.load(SPOTS, SPOTS_MAX).then((f) => got(spotsOf(f.data)), () => got(new Map()));
      unread = setTimeout(() => got(new Map()), 1000);
      offDesk = fs.dirs.watch(DESKTOP_DIR, (l) => {
        listing = l;
        drawDesk();
      });
      fs.placesChanged();
    },
    layout(list) {
      windows = list;
      const has = list.find((w) => w.info.focused)?.id ?? null;
      if (has !== lastFocus) {
        lastFocus = has;
        moved = true;
      }
      ownWindows();
      keyboard();
      wk?.layout(list);
      // The applications whose web windows load (the page's flag on the windows it was given, cleared in place).
      const now = list.flatMap((w) => (w.loading && w.info.app ? [w.info.app] : [])).join('\n');
      if (now === loadingApps) return;
      loadingApps = now;
      markLaunching();
    },
    over: (ev) => frameOf(ev) !== undefined,
    detaching: () => {
      for (const w of wins.values()) w.detaching?.();
    },
    keyboard,
    captureWindow: (id, width, height, top) => wins.get(id)?.capture?.(width, height, top) ?? Promise.resolve(null),
    dropAt(ev) {
      const path = ev.composedPath();
      return path.includes(desk) || [...wins.values()].some((w) => path.includes(w.el)) ? { zone: fs.dropZone(ev) } : null;
    },
    dropOver: (zone) => fs.dropOver(zone),
    dropInto: (zone, data) => fs.dropInto(zone, data),
    message(m) {
      if (m.type === 'apps') refresh();
      else if (m.type === 'files') fs.dirs.changed(m.dirs);
      else if (m.type === 'places') fs.placesChanged();
      else if (m.type === 'limit') limitNotice(m.kind);
      else if (m.type === 'closing') {
        // A notepad asks first where it has changes; one whose script is not there yet has none: it goes.
        const w = wins.get(m.window);
        if (w?.closing) w.closing();
        else if (!w) h.send({ type: 'close', window: m.window });
      }
      else if (m.type === 'launches') {
        launching = m.launches;
        markLaunching();
      } else if (m.unfetched) cannot(m.app, true, m.stderr);
      else {
        const status = m.signal ? `SIG${m.signal}` : String(m.code);
        say(words.failed.replace('{name}', () => nameOf(m.app)).replace('{status}', status), m.stderr);
      }
    },
    remove() {
      if (tick !== null) clearTimeout(tick);
      if (toastTimer !== null) clearTimeout(toastTimer);
      doc.removeEventListener('visibilitychange', showTime);
      h.root.removeEventListener('pointerdown', onPress as EventListener, true);
      h.root.removeEventListener('keydown', onKey as EventListener, true);
      shell.decorate = null;
      panel.removeEventListener('contextmenu', onPanelMenu);
      for (const n of notices.values()) clearTimeout(n);
      unidle(preload);
      clearTimeout(unread);
      offDesk();
      offPlaces();
      for (const id of wins.keys()) drop(id);
      fs.remove();
      for (const el of [desk, toast, launcher, pending, fs.tray, clock, show]) el.remove();
    },
  };
}
