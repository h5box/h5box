// The desktop (dist/desktop.js, docs/desktop.md): the default shell's desktop mode, which box.display.attach(el,
// { desktop }) asks for: the box's launchers on the desktop (~/Desktop), a taskbar with a launcher of its
// applications, a button for each window and a clock. It lists, draws and starts applications through the display's
// public calls (apps, icon, launch), as box.display does; it hears from the display, as the shell does, on the
// screen's port: that the applications changed, the launches waiting for a window, and one that quit before it showed
// one. What the box gives it is shown as text (textContent) and as images (data: URLs in <img>), never as markup.

import type { AppIcon, AppInfo } from './apps.ts';
import type { DisplayCall } from './page.ts';
import type { ScreenWindow, ToPage } from './screen.ts';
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
  /** The window frame's buttons. */
  minimize: string;
  maximize: string;
  restore: string;
  close: string;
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
}

/** The built-in words: Chinese for a zh language, else English. */
const STRINGS: Record<'zh' | 'en', DesktopStrings> = {
  zh: { desktop: '桌面', launcher: '程序', taskbar: '任务栏', empty: '没有程序', starting: '正在启动 {name}…', failed: '{name} 没有打开窗口就退出了（{status}）', minimize: '最小化', maximize: '最大化', restore: '还原', close: '关闭' },
  en: { desktop: 'Desktop', launcher: 'Applications', taskbar: 'Taskbar', empty: 'No applications', starting: 'Starting {name}…', failed: '{name} quit without opening a window ({status})', minimize: 'Minimize', maximize: 'Maximize', restore: 'Restore', close: 'Close' },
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
}

export interface Desktop {
  readonly sheet: CSSStyleSheet;
  /** The taskbar's height as styled, in CSS pixels: the panel's of the display's shell metrics. */
  panel(): number;
  /** Where new windows start from the left, in CSS pixels, so as not to cover the first column of icons (ShellMetrics.left). */
  left(): number;
  /** The language the desktop settled on (options.lang, else navigator.language, else 'en'): ScreenInit.lang. */
  lang(): string;
  /** The windows changed (the screen's layout). */
  layout(windows: ScreenWindow[]): void;
  /** The display's word for a desktop. */
  message(m: Extract<ToPage, { type: 'apps' | 'launches' | 'failed' }>): void;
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
/** An icon for applications without one (a window in a box). */
const NO_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect x="4" y="7" width="40" height="34" rx="5" fill="#5b6b82"/><path d="M9 7h30a5 5 0 0 1 5 5v4H4v-4a5 5 0 0 1 5-5z" fill="#3e4b5e"/><rect x="9" y="20" width="30" height="16" rx="2" fill="#dfe5ee"/></svg>')}`;

const STYLE = `
.screen { background: var(--h5box-desktop-background, linear-gradient(160deg, #2c4a74 0%, #1c2c47 55%, #131c2d 100%)); }
.desk { position: absolute; inset: 0 0 var(--tb) 0; z-index: 0; display: grid; grid-auto-flow: column; grid-template-rows: repeat(auto-fill, calc(var(--h5box-icon-size, 48px) + 46px));
  grid-auto-columns: calc(var(--h5box-icon-size, 48px) + 42px); gap: 4px; padding: 10px; align-content: start; justify-content: start; box-sizing: border-box; overflow: hidden;
  font: 12px/1.25 var(--h5box-font, system-ui, -apple-system, "Segoe UI", sans-serif); }
.desk .icon { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 6px 3px 4px; border-radius: 6px; color: var(--h5box-desktop-color, #fff);
  text-shadow: 0 1px 2px rgb(0 0 0 / 80%); text-align: center; overflow: hidden; }
.desk .icon img { width: var(--h5box-icon-size, 48px); height: var(--h5box-icon-size, 48px); flex: none; filter: drop-shadow(0 1px 2px rgb(0 0 0 / 40%)); }
.desk .icon span { max-width: 100%; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.desk .icon:hover { background: rgb(255 255 255 / 10%); }
.desk .icon.selected { background: color-mix(in srgb, var(--h5box-accent, #6aa8ff) 38%, transparent); }
.starting img { animation: h5box-busy 1s ease-in-out infinite alternate; }
@keyframes h5box-busy { to { opacity: 0.45; } }
@media (prefers-reduced-motion: reduce) { .starting img, .spin { animation: none; } }
.panel.taskbar { background: var(--h5box-taskbar-background, rgb(16 20 28 / 94%)); color: var(--h5box-taskbar-color, #e8e8e8); padding: 3px 6px; gap: 4px;
  font-family: var(--h5box-font, system-ui, -apple-system, "Segoe UI", sans-serif); }
.taskbar .tasks { display: flex; flex: 1; min-width: 0; gap: 4px; height: 100%; }
.taskbar .tasks button, .taskbar .launching { display: flex; align-items: center; gap: 6px; color: inherit; background: rgb(255 255 255 / 7%); }
.taskbar .tasks button:hover { background: rgb(255 255 255 / 14%); }
.taskbar .tasks button[aria-pressed="true"] { background: color-mix(in srgb, var(--h5box-accent, #6aa8ff) 32%, transparent); color: #fff; }
.taskbar .tasks img, .taskbar .launching img { width: ${TASK_ICON}px; height: ${TASK_ICON}px; flex: none; }
.taskbar .tasks span, .taskbar .launching span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.taskbar .launching { flex: 0 1 200px; min-width: 40px; height: 100%; padding: 0 10px; box-sizing: border-box; border-radius: 4px; opacity: 0.8; font-style: italic; }
.taskbar button.launcher { flex: none; height: 100%; aspect-ratio: 1; min-width: 0; padding: 0; display: inline-grid; place-items: center; place-content: center; background: transparent; }
.taskbar button.launcher:hover, .taskbar button.launcher[aria-expanded="true"] { background: rgb(255 255 255 / 14%); }
.taskbar button.launcher svg { width: 20px; height: 20px; fill: currentColor; stroke: none; }
.taskbar .pending { display: flex; flex: 0 1 auto; min-width: 0; gap: 4px; height: 100%; }
.taskbar .clock { flex: none; padding: 0 8px; font-size: 13px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.menu { position: absolute; left: 4px; bottom: calc(var(--tb) + 4px); z-index: 2; min-width: 220px; max-width: min(360px, calc(100% - 8px)); max-height: calc(100% - var(--tb) - 8px);
  overflow: auto; box-sizing: border-box; padding: 4px; border-radius: 8px; background: var(--h5box-taskbar-background, rgb(22 26 34 / 97%)); color: var(--h5box-taskbar-color, #e8e8e8);
  box-shadow: 0 0 0 1px rgb(0 0 0 / 60%), 0 8px 28px rgb(0 0 0 / 50%); font: 13px/1.3 var(--h5box-font, system-ui, -apple-system, "Segoe UI", sans-serif); }
.menu[hidden], .toast[hidden] { display: none; }
.menu button { display: flex; width: 100%; align-items: center; gap: 10px; padding: 6px 10px; box-sizing: border-box; border-radius: 5px; justify-content: start; }
.menu button:hover, .menu button:focus-visible { background: color-mix(in srgb, var(--h5box-accent, #6aa8ff) 30%, transparent); outline: none; }
.menu button img { width: ${MENU_ICON}px; height: ${MENU_ICON}px; flex: none; }
.menu button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.menu .empty { padding: 8px 10px; opacity: 0.7; }
.toast { position: absolute; right: 8px; bottom: calc(var(--tb) + 8px); z-index: 2; max-width: min(420px, calc(100% - 16px)); padding: 10px 14px; border-radius: 8px;
  background: rgb(40 20 20 / 95%); color: #fff; box-shadow: 0 6px 20px rgb(0 0 0 / 50%); font: 13px/1.4 var(--h5box-font, system-ui, -apple-system, "Segoe UI", sans-serif); }
.toast small { display: block; margin-top: 4px; opacity: 0.75; overflow-wrap: anywhere; }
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
  const strings = (v: unknown, name: string): void => {
    if (v !== undefined && (typeof v !== 'object' || v === null || Array.isArray(v) || Object.values(v).some((x) => typeof x !== 'string'))) throw failure(`${name} is not an object of strings`);
  };
  if (o.lang !== undefined && typeof o.lang !== 'string') throw failure('lang is not a string');
  if (o.apps !== undefined && (!Array.isArray(o.apps) || o.apps.some((x) => typeof x !== 'string'))) throw failure('apps is not a list of ids');
  strings(o.strings, 'strings');
  strings(o.env, 'env');
  strings(o.style, 'style');
  const bad = Object.keys(o.style ?? {}).find((k) => !/^--h5box-[a-z0-9-]+$/.test(k));
  if (bad !== undefined) throw failure(`style: ${bad.slice(0, 60)} is not a custom property of the desktop's (--h5box-…)`);
  return o;
}

/** Makes the desktop in the shell of a screen (`h`). */
export function createDesktop(h: DesktopHost): Desktop {
  const options = checked(h.options);
  const lang = options.lang || navigator.language || 'en';
  const words: DesktopStrings = { ...STRINGS[/^zh\b/i.test(lang) ? 'zh' : 'en'], ...options.strings };
  const collator = new Intl.Collator(lang);
  const doc = h.screen.ownerDocument;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  for (const [k, v] of Object.entries(options.style ?? {})) h.host.style.setProperty(k, v);
  const { shell } = h;
  shell.labels = { minimize: words.minimize, maximize: words.maximize, restore: words.restore, close: words.close, windows: words.taskbar };
  const panel = shell.panel;
  panel.classList.add('taskbar');
  panel.setAttribute('aria-label', words.taskbar);
  panel.style.setProperty('--p', 'var(--h5box-taskbar-height, 40px)');
  h.host.style.setProperty('--tb', 'var(--h5box-taskbar-height, 40px)');

  const own = (el: HTMLElement): void => {
    // The screen does not take presses on the desktop's things (it would take the keyboard and tell the display).
    for (const type of ['pointerdown', 'pointerup', 'mousedown'] as const) el.addEventListener(type, (ev) => ev.stopPropagation());
  };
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
  /** Applications that should have one window whose launch() this desktop made and is not answered yet. */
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

  // --- the desktop: the launchers in ~/Desktop, a grid from the top left, down first ---
  const desk = doc.createElement('div');
  desk.className = 'desk';
  desk.setAttribute('role', 'group');
  desk.setAttribute('aria-label', words.desktop);
  h.screen.prepend(desk);
  let selected: string | null = null;
  const deskIcons = (): HTMLButtonElement[] => [...desk.children] as HTMLButtonElement[];
  const select = (id: string | null, focus = false): void => {
    selected = id;
    const all = deskIcons();
    for (const b of all) {
      const on = b.dataset.id === id;
      b.classList.toggle('selected', on);
      if (on) b.setAttribute('aria-current', 'true');
      else b.removeAttribute('aria-current');
      b.tabIndex = on || (id === null && b === all[0]) ? 0 : -1;
      if (on && focus) b.focus({ preventScroll: true });
    }
  };
  const drawDesk = (): void => {
    const items = apps.filter((a) => a.desktop).sort((a, b) => collator.compare(a.name, b.name));
    const old = new Map(deskIcons().map((b) => [b.dataset.id!, b]));
    const next = items.map((a) => {
      const key = JSON.stringify([a.name, a.comment, a.icon]);
      let b = old.get(a.id);
      if (!b || b.dataset.key !== key) {
        b = button('icon');
        b.dataset.id = a.id;
        b.dataset.key = key;
        b.title = a.comment ?? a.name;
        b.append(img(a.id, DESK_ICON), span(a.name));
        own(b);
        b.addEventListener('click', () => select(a.id));
        b.addEventListener('focus', () => selected !== a.id && select(a.id));
        b.addEventListener('dblclick', () => launch(a.id));
      }
      return b;
    });
    desk.replaceChildren(...next);
    select(byId.has(selected ?? '') && items.some((a) => a.id === selected) ? selected : null);
    markLaunching();
  };
  desk.addEventListener('keydown', (ev) => {
    const all = deskIcons();
    const i = all.findIndex((b) => b.dataset.id === selected);
    // Down a column first: the icons of one column share its left.
    const rows = Math.max(1, all.filter((b) => b.offsetLeft === all[0]?.offsetLeft).length);
    const go = { ArrowDown: i + 1, ArrowUp: i - 1, ArrowRight: i + rows, ArrowLeft: i - rows, Home: 0, End: all.length - 1 }[ev.key];
    if (ev.key === 'Enter' && selected) launch(selected);
    else if (go === undefined) return;
    else if (all[go]) select(all[go].dataset.id!, true);
    ev.preventDefault();
  });
  // A press on the desktop itself (no launcher): none selected; the screen takes it as ever.
  desk.addEventListener('pointerdown', (ev) => ev.target === desk && select(null));

  // --- the taskbar: the launcher, the windows' buttons (the shell's), launches under way, the clock ---
  const launcher = button('launcher');
  launcher.setAttribute('aria-label', words.launcher);
  launcher.title = words.launcher;
  launcher.setAttribute('aria-haspopup', 'menu');
  launcher.setAttribute('aria-expanded', 'false');
  launcher.append(gridIcon());
  panel.prepend(launcher);
  const pending = doc.createElement('div');
  pending.className = 'pending';
  const clock = doc.createElement('time');
  clock.className = 'clock';
  panel.append(pending, clock);
  shell.decorate = (b, w) => {
    const app = w.info.app ? byId.get(w.info.app) : undefined;
    const title = w.info.title || w.info.appId || `window ${w.id}`;
    const name = app?.name ?? title;
    const key = JSON.stringify([app?.id, name]);
    if (b.dataset.key !== key) {
      b.dataset.key = key;
      b.replaceChildren(img(app?.id, TASK_ICON), span(name));
    }
    b.title = title === name ? name : `${name} — ${title}`;
    // A web window whose content is loading shows as starting, as a program does until its window comes.
    b.classList.toggle('starting', w.loading === true);
    if (w.loading) b.setAttribute('aria-busy', 'true');
    else b.removeAttribute('aria-busy');
  };
  const markLaunching = (): void => {
    const ids = new Set([...launching.map((l) => l.app), ...windows.filter((w) => w.loading && w.info.app).map((w) => w.info.app!)]);
    for (const b of deskIcons()) {
      const on = ids.has(b.dataset.id!);
      b.classList.toggle('starting', on);
      if (on) b.setAttribute('aria-busy', 'true');
      else b.removeAttribute('aria-busy');
    }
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
  const date = new Intl.DateTimeFormat(lang, { dateStyle: 'full', timeStyle: 'short' });
  let tick: ReturnType<typeof setTimeout> | null = null;
  const showTime = (): void => {
    if (tick !== null) clearTimeout(tick);
    tick = null;
    if (doc.hidden) return;
    const now = new Date(); // wall clock: the time the taskbar shows
    clock.textContent = time.format(now);
    clock.dateTime = now.toISOString();
    clock.title = date.format(now);
    tick = setTimeout(showTime, 60_000 - (now.getTime() % 60_000) + 50);
  };
  doc.addEventListener('visibilitychange', showTime);
  showTime();

  // --- the launcher's menu ---
  const menu = doc.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', words.launcher);
  menu.hidden = true;
  h.root.append(menu);
  const items = (): HTMLButtonElement[] => [...menu.querySelectorAll('button')] as HTMLButtonElement[];
  // Programs and links (a page of the box's own server opens in a web window); not the launchers in ~/Desktop.
  const listed = (): AppInfo[] => {
    if (options.apps) return options.apps.map((id) => byId.get(id)).filter((a): a is AppInfo => !!a && !a.desktop);
    return apps.filter((a) => !a.desktop && !a.noDisplay).sort((a, b) => collator.compare(a.name, b.name));
  };
  const drawMenu = (): void => {
    const list = listed();
    menu.replaceChildren(
      ...(list.length
        ? list.map((a) => {
            const b = button('');
            b.setAttribute('role', 'menuitem');
            b.tabIndex = -1;
            b.title = a.comment ?? a.genericName ?? a.name;
            b.append(img(a.id, MENU_ICON), span(a.name));
            b.addEventListener('click', () => {
              close(false);
              launch(a.id);
            });
            return b;
          })
        : [Object.assign(doc.createElement('div'), { className: 'empty', textContent: words.empty })]),
    );
  };
  const open = (last = false): void => {
    drawMenu();
    menu.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    const all = items();
    (last ? all.at(-1) : all[0])?.focus({ preventScroll: true });
  };
  const close = (refocus: boolean): void => {
    if (menu.hidden) return;
    menu.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    if (refocus) launcher.focus({ preventScroll: true });
  };
  launcher.addEventListener('click', () => (menu.hidden ? open() : close(true)));
  launcher.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
    ev.preventDefault();
    open(ev.key === 'ArrowUp');
  });
  menu.addEventListener('keydown', (ev) => {
    const all = items();
    const i = all.indexOf(h.root.activeElement as HTMLButtonElement);
    const go = { ArrowDown: (i + 1) % all.length, ArrowUp: (i - 1 + all.length) % all.length, Home: 0, End: all.length - 1 }[ev.key];
    if (ev.key === 'Escape') close(true);
    else if (ev.key === 'Tab') return close(false);
    else if (go === undefined || !all.length) return;
    else all[go].focus({ preventScroll: true });
    ev.preventDefault();
  });
  // A press anywhere else closes it.
  const outside = (ev: Event): void => {
    const path = ev.composedPath();
    if (!menu.hidden && !path.includes(menu) && !path.includes(launcher)) close(false);
  };
  h.root.addEventListener('pointerdown', outside, true);

  // --- a word of the desktop's: a launch that failed ---
  const toast = doc.createElement('div');
  toast.className = 'toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.hidden = true;
  h.root.append(toast);
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const say = (text: string, detail = ''): void => {
    toast.replaceChildren(text, ...(detail ? [Object.assign(doc.createElement('small'), { textContent: detail })] : []));
    toast.hidden = false;
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), TOAST_MS);
  };
  toast.addEventListener('click', () => (toast.hidden = true));

  /** Starts application `id`: another of it each time (as most desktops do). */
  const launch = (id: string): void => {
    const single = byId.get(id)?.singleMainWindow === true;
    const start = (): void => {
      if (single) starting.add(id);
      (h.call('launch', id, options.env ? { env: options.env } : {}) as Promise<number>).then(
        () => starting.delete(id),
        (err: Error) => (starting.delete(id), say(`${nameOf(id)}: ${err?.message ?? err}`)),
      );
    };
    // One that should have one window (SingleMainWindow=true): not again while it starts; one
    // that has its window: raised instead (one gone meanwhile: started). Its windows are the application's (a launcher on
    // the desktop that is its own entry is named as it).
    if (single && (starting.has(id) || launching.some((l) => l.app === id))) return;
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
        drawDesk();
        if (!menu.hidden) drawMenu();
        shell.layout(windows);
        // Drawn: every icon on the desktop has its picture (or none to have).
        void Promise.all(list.filter((a) => a.desktop).map((a) => iconOf(a.id, DESK_ICON)))
          .then(() => Promise.all(deskIcons().map((b) => b.querySelector('img')!.decode().catch(() => {}))))
          .then(() => requestAnimationFrame(() => (timings.drawn ??= performance.timeOrigin + performance.now())));
      },
      () => {},
    );
  };
  refresh();

  return {
    sheet,
    panel: () => Math.round(panel.getBoundingClientRect().height) || 40,
    // The first column of icons and the padding on both its sides, as styled: new windows start right of it.
    left: () => {
      const s = getComputedStyle(desk);
      return Math.round((parseFloat(s.paddingLeft) || 0) * 2 + (parseFloat(s.gridAutoColumns) || 0));
    },
    lang: () => lang,
    layout(list) {
      windows = list;
      // The applications whose web windows load (the page's flag on the windows it was given, cleared in place).
      const now = list.flatMap((w) => (w.loading && w.info.app ? [w.info.app] : [])).join('\n');
      if (now === loadingApps) return;
      loadingApps = now;
      markLaunching();
    },
    message(m) {
      if (m.type === 'apps') refresh();
      else if (m.type === 'launches') {
        launching = m.launches;
        markLaunching();
      } else {
        const status = m.signal ? `SIG${m.signal}` : String(m.code);
        say(words.failed.replace('{name}', () => nameOf(m.app)).replace('{status}', status), m.stderr);
      }
    },
    remove() {
      if (tick !== null) clearTimeout(tick);
      if (toastTimer !== null) clearTimeout(toastTimer);
      doc.removeEventListener('visibilitychange', showTime);
      h.root.removeEventListener('pointerdown', outside, true);
      shell.decorate = null;
      for (const el of [desk, menu, toast, launcher, pending, clock]) el.remove();
    },
  };
}
