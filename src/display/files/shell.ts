// The file layer of the desktop (docs/desktop.md 文件窗口): what the desktop and every file window share, made once by
// the desktop (desktop.ts) and handed to the file windows' module (window.ts, dist/desktop.files.js), which has none of
// its own. The box's files and the listings shown, the operations and their tasks, the clipboard, the places, what
// opens what; and what belongs to no one view: the menus, the question before something is removed, the panel of the
// operations under way, a drag from one view to another, a drop from the system, downloads and the upload dialog.
// What the box gives is shown as text (textContent) and as pictures (data: URLs in <img>), never as markup; styles are
// a constructed sheet and CSSOM alone (a frame's policy allows no others).

import type { AppInfo } from '../apps.ts';
import type { FilePlace, PlaceSpace } from '../host.ts';
import { entriesOf } from '../page-drop.ts';
import type { DisplayCall } from '../page.ts';
import { boxFiles, codeOf, dirOf, nameOf, within, type Files } from './client.ts';
import { COMPUTER as COMPUTER_ICON, DESKTOP as DESKTOP_ICON, DRIVE, FOLDER, HOME as HOME_ICON, KIND_ICONS, MORE, ROOT } from './icons.ts';
import { Dirs, itemsOf, sorted, sourceOf, type Item, type Listing, type SystemIcon } from './model.ts';
import { appFor, clipPaths, NOTEPAD_MAX, previewOf, textOf, typeOf } from './open.ts';
import { Ops, type Clip, type Incoming, type Source, type Task } from './ops.ts';
import { BIN, COMPUTER } from '../home.ts';
import { Trash } from './trash.ts';
import { createView, type View, type ViewHost } from './view.ts';
import { fileWords, fill, mountedText, type FileWords } from './words.ts';

/** An entry of a menu (null: a line between two groups); `items`: it opens another menu beside it; `picture`: shown before its word (an application's). */
export type MenuItem = { label: string; hint?: string; title?: string; picture?: HTMLElement; strong?: boolean; disabled?: boolean; checked?: boolean; run?: (ev: MouseEvent) => void; items?: MenuItem[] } | null;
/** How a menu opens: `cls`, a class of its own (the launcher's look); `on`: the entry the keyboard starts on (none by default: a key moves there); `closed` hears when it goes. */
export interface MenuOptions {
  cls?: string;
  label?: string;
  on?: 'first' | 'last';
  closed?: () => void;
}

/** What the desktop gives the file layer. */
export interface FileShellHost {
  /** The screen's shadow root (overlays go there, over the windows), and its element. */
  root: ShadowRoot;
  screen: HTMLElement;
  call: DisplayCall;
  lang: string;
  /** The applications as the desktop last read them. */
  apps(): readonly AppInfo[];
  /** An application's picture, `css` pixels a side (the one of applications without one until it comes). */
  appIcon(id: string | undefined, css: number): HTMLImageElement;
  /** Starts application `id`, with `files` for it to open. */
  launch(id: string, files?: string[]): void;
  /** Opens text file `path` in the notepad (docs/desktop.md 记事本). */
  notepad(path: string): void;
  /** A word of the desktop's (its toast). */
  say(text: string, detail?: string): void;
  /** Gives `el` the keyboard, as the screen takes it (page.ts). */
  focus(el: HTMLElement): void;
  /** `el` is the desktop's own: the screen takes no presses, moves or wheels on it. */
  own(el: HTMLElement): void;
  home: string;
  desktop: string;
  /** What each kind of storage is said to be (This PC, properties), where the embedder gave its own words (windowWords' otherwise). */
  storage: Partial<Record<Storage, string>>;
}

/** What a place's file system is stored on (PlaceSpace.storage). */
export type Storage = NonNullable<PlaceSpace['storage']>;

export interface FileShell {
  readonly root: ShadowRoot;
  readonly words: FileWords;
  readonly lang: string;
  readonly files: Files;
  readonly dirs: Dirs;
  readonly ops: Ops;
  readonly clip: Clip;
  readonly trash: Trash;
  readonly home: string;
  readonly desktop: string;
  readonly storage: Partial<Record<Storage, string>>;
  /** The views there are (the desktop's, each file window's). */
  readonly views: Set<View>;
  /** The applications changed (the desktop read them again). */
  appsChanged(): void;
  /** The places: the home directory, the desktop, what the embedder mounted; `onPlaces` hears when they change, and when the system icons do. */
  places(): readonly FilePlace[];
  /** The system icons, as items (the desktop's first). */
  system(): Item[];
  onPlaces(listener: () => void): () => void;
  /** The display's word (ToPage places): read them again. */
  placesChanged(): void;
  /** Reads the places again, for the room on each (onPlaces hears only of what else changed): them as they are then. */
  room(): Promise<readonly FilePlace[]>;
  /** The properties of `items`, over everything (one such at a time). */
  properties(items: Item[]): void;
  /** The name a directory is shown by: a place's, else its last name. */
  name(path: string): string;
  /** The application that opens a file named `name`, if one is registered for its type. */
  appFor(name: string): AppInfo | undefined;
  /** What a file is by its name, and how the desktop itself shows one no application opens (open.ts: its table is here once). */
  typeOf: typeof typeOf;
  previewOf: typeof previewOf;
  /**
   * The items of a listing (launchers as their applications; with those whose names start with a dot: `hidden`), and
   * items in order: places, directories, the rest, each group by name (from Z with `desc`), or by what `by` says of each.
   */
  items(l: Listing, hidden?: boolean): Item[];
  sort(items: Item[], desc?: boolean, by?: (item: Item) => number | string): Item[];
  createView(host: ViewHost, el: HTMLElement): View;
  picture(item: Item, css: number): HTMLImageElement;
  focus(el: HTMLElement): void;
  own(el: HTMLElement): void;
  /**
   * Opens `items` as a double press does: a directory through `enter` (a file window goes into it) or else in a new
   * file window; a launcher starts; a file in the application registered for its type, else previewed (a picture, a
   * text), else downloaded.
   */
  open(items: Item[], enter?: (path: string) => void): void;
  /** A new file window on `path` (the home directory by default). */
  openWindow(path?: string): void;
  /** Says why a window of the desktop's own did not open (too many of them: in the desktop's words). */
  openFailed(err: unknown): void;
  /** A menu of `items` at `at` of the page (above it where there is no room below); `back` has the keyboard when it closes, if nothing had. */
  menu(items: MenuItem[], at: { x: number; y: number }, back?: HTMLElement, options?: MenuOptions): void;
  /** Asks, over everything: resolves true for `yes` (the button's word), false otherwise. */
  confirm(text: string, detail: string, yes: string): Promise<boolean>;
  /** The same with `answers` (the first the default) and a cancel after them: which was taken, -1 for cancel (Escape). */
  ask(text: string, detail: string, answers: string[]): Promise<number>;
  /** A word of the desktop's (its toast). */
  say(text: string): void;
  /** Says why something did not work (a failure of the box's files, in the desktop's words where it has them). */
  fail(err: unknown): void;
  /** How many presses there were on the screen so far, wherever: two on one item with another between them are no double press. */
  presses(): number;
  /** What a failure's code means here, in the desktop's words; '' where it has none. */
  why(code: string | undefined): string;
  /** Drags `items` (files of the box) from the view whose element `from` holds the pointer, until it is let go. */
  drag(ev: PointerEvent, from: HTMLElement, items: Item[]): void;
  /** Where a drag from the system would go if dropped at `ev`: the element that takes it (its dataset.drop is the directory), or null. */
  dropZone(ev: Event): HTMLElement | null;
  /** Shows `zone` as where a drop goes (null: nowhere). */
  dropOver(zone: HTMLElement | null): void;
  /** What a drop from the system brought goes into `zone`'s directory (read off the event while it lasts). */
  dropInto(zone: HTMLElement, data: DataTransfer): void;
  download(items: Item[]): void;
  /** Asks for files of the user's computer, which go into directory `dir`. */
  upload(dir: string): void;
  /** Where the desktop's words go (its toast): with the operations' cards, one above the other. */
  readonly notices: HTMLElement;
  /** The button that shows again the operations that failed (for the taskbar): there while there are any. */
  readonly tray: HTMLElement;
  /** The module of the file windows (dist/desktop.files.js), loaded when first asked for. */
  windows(): Promise<typeof import('./window.ts')>;
  remove(): void;
}

/** How long an operation runs before the panel shows it, how long one that is done stays there, and one that failed. */
const TASK_SHOW_MS = 400;
const TASK_DONE_MS = 1600;
const TASK_FAILED_MS = 8000;
/** The most cards the panel shows at once (the newest), and the most failures kept to look at again. */
const CARDS = 4;
const KEPT = 20;

export const FILES_STYLE = `
:host { --f-accent: var(--h5box-accent, #6aa8ff); --f-bg: #1f2126; --f-pane: #25282e; --f-bar: #2d3037; --f-fg: #f1f3f6; --f-dim: #a9b0bc;
  --f-line: rgb(255 255 255 / 9%); --f-hover: rgb(255 255 255 / 8%); --f-sel: color-mix(in srgb, var(--f-accent) 34%, transparent);
  --f-font: var(--h5box-font, system-ui, -apple-system, "Segoe UI", sans-serif); }
.fv { position: relative; overflow: hidden auto; outline: none; cursor: default; font: 13px/1.3 var(--f-font); color: var(--f-fg); scrollbar-width: thin; scrollbar-color: rgb(255 255 255 / 25%) transparent; }
.fv-items { position: relative; min-height: 100%; }
.fv .icon { position: absolute; left: 0; top: 0; width: var(--cw); height: var(--ch); box-sizing: border-box; display: flex; flex-direction: column; align-items: center; gap: 4px;
  padding: 6px 3px 4px; border: 1px solid transparent; border-radius: 5px; overflow: hidden; text-align: center; color: inherit; }
.fv .icon img { width: var(--is); height: var(--is); flex: none; pointer-events: none; }
.fv .icon span { max-width: 100%; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; pointer-events: none; }
.fv .icon i { font-style: normal; color: var(--f-dim); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; pointer-events: none; }
.fv .icon:hover { background: var(--f-hover); }
.fv .icon.selected { background: var(--f-sel); border-color: color-mix(in srgb, var(--f-accent) 60%, transparent); }
.fv .icon.cut img, .fv .icon.cut span { opacity: 0.45; }
.fv .icon.drop, .fv .icon.drop:hover { background: color-mix(in srgb, var(--f-accent) 50%, transparent); border-color: var(--f-accent); }
.fv.drop { box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--f-accent) 70%, transparent); }
.fv-note { position: absolute; inset: 56px 0 auto; text-align: center; color: var(--f-dim); pointer-events: none; }
.fv-note[hidden] { display: none; }
.fv-band { position: absolute; z-index: 1; box-sizing: border-box; border: 1px solid color-mix(in srgb, var(--f-accent) 85%, transparent); background: color-mix(in srgb, var(--f-accent) 22%, transparent); pointer-events: none; }
.fv-rename { all: unset; position: absolute; z-index: 2; box-sizing: border-box; padding: 2px 4px; border: 1px solid var(--f-accent); border-radius: 3px; background: #15171a; color: #fff;
  font: inherit; text-align: center; user-select: text; -webkit-user-select: text; cursor: text; }
.desk { position: absolute; inset: 0 0 var(--tb) 0; z-index: 0; overflow: hidden; font-size: 12px; line-height: 1.25; color: var(--h5box-desktop-color, #fff); }
.desk .fv-items { position: absolute; inset: 0; min-height: 0; }
.desk .icon { text-shadow: 0 1px 2px rgb(0 0 0 / 80%); }
.desk .icon img { filter: drop-shadow(0 1px 2px rgb(0 0 0 / 40%)); }
.desk .icon:hover { background: rgb(255 255 255 / 10%); }
.desk .icon.selected { background: color-mix(in srgb, var(--f-accent) 38%, transparent); border-color: color-mix(in srgb, var(--f-accent) 55%, transparent); }
.f-layer { position: absolute; inset: 0; z-index: 3; pointer-events: none; font: 13px/1.35 var(--f-font); color: var(--f-fg); }
.f-layer > * { pointer-events: auto; }
.f-menu { position: absolute; display: flex; flex-direction: column; min-width: 200px; max-width: 320px; max-height: calc(100% - 8px); overflow: hidden auto; box-sizing: border-box; padding: 4px; border-radius: 8px;
  background: #2b2d33; border: 1px solid rgb(255 255 255 / 10%); box-shadow: 0 8px 28px rgb(0 0 0 / 50%); outline: none; animation: f-pop 0.1s ease-out; scrollbar-width: thin; }
.f-menu button { display: flex; flex: none; width: 100%; box-sizing: border-box; align-items: center; gap: 8px; height: 30px; padding: 0 10px 0 28px; border-radius: 4px; justify-content: start; position: relative; }
.f-menu img { width: 24px; height: 24px; flex: none; }
.f-menu.start { min-width: 240px; padding: 6px; border-radius: 10px; background: var(--h5box-taskbar-background, rgb(26 30 40 / 90%)); color: var(--h5box-taskbar-color, #e8e8e8);
  -webkit-backdrop-filter: blur(24px) saturate(1.5); backdrop-filter: blur(24px) saturate(1.5); }
.f-menu.start button { height: 36px; padding: 0 10px; gap: 10px; }
.f-menu button:hover, .f-menu button:focus-visible, .f-menu button.open { background: rgb(255 255 255 / 9%); outline: none; }
.f-menu button[disabled] { opacity: 0.4; pointer-events: none; }
.f-menu button b { font-weight: 600; }
.f-menu button span { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; text-align: start; }
.f-menu button small { color: var(--f-dim); font-size: 12px; margin-inline-start: 16px; }
.f-menu button.checked::before { content: ''; position: absolute; left: 10px; top: 9px; width: 9px; height: 5px; border: solid currentColor; border-width: 0 0 1.6px 1.6px; transform: rotate(-45deg); }
.f-menu button.sub::after { content: ''; width: 6px; height: 6px; border: solid var(--f-dim); border-width: 1.5px 1.5px 0 0; transform: rotate(45deg); }
.f-menu hr { all: unset; display: block; flex: none; height: 1px; margin: 4px 0; background: var(--f-line); }
.f-ghost { position: absolute; left: 0; top: 0; display: flex; align-items: center; gap: 8px; pointer-events: none; z-index: 2; }
.f-ghost img { width: 40px; height: 40px; filter: drop-shadow(0 2px 5px rgb(0 0 0 / 50%)); opacity: 0.9; }
.f-ghost b { min-width: 18px; height: 18px; box-sizing: border-box; padding: 0 5px; margin-inline-start: -20px; align-self: start; border-radius: 9px; background: var(--f-accent); color: #0b1220; font: 600 11px/18px var(--f-font); text-align: center; }
.f-ghost span { padding: 4px 9px; border-radius: 5px; background: #2b2d33; border: 1px solid rgb(255 255 255 / 12%); box-shadow: 0 4px 14px rgb(0 0 0 / 40%); white-space: nowrap; }
.f-ghost span:empty, .f-ghost b:empty { display: none; }
.f-shade { position: absolute; inset: 0; display: grid; place-items: center; background: rgb(0 0 0 / 35%); }
.f-dialog { width: min(400px, calc(100% - 32px)); box-sizing: border-box; border-radius: 8px; background: #2b2d33; border: 1px solid rgb(255 255 255 / 10%); box-shadow: 0 16px 48px rgb(0 0 0 / 55%); overflow: hidden;
  outline: none; animation: f-pop 0.12s ease-out; }
.f-dialog p { margin: 0; padding: 20px 22px 4px; font-size: 14px; overflow-wrap: anywhere; }
.f-dialog small { display: block; padding: 2px 22px 20px; color: var(--f-dim); font-size: 12.5px; }
.f-dialog footer { display: flex; justify-content: end; gap: 8px; padding: 14px 22px; background: #23252a; border-top: 1px solid var(--f-line); }
.f-btn { min-width: 84px; height: 30px; padding: 0 14px; border-radius: 5px; background: rgb(255 255 255 / 9%); border: 1px solid rgb(255 255 255 / 9%); }
.f-btn:hover { background: rgb(255 255 255 / 14%); }
.f-btn.primary { background: var(--f-accent); border-color: transparent; color: #0b1220; font-weight: 600; }
.f-btn.primary:hover { filter: brightness(1.08); }
.f-tasks { position: absolute; right: 10px; bottom: calc(var(--tb, 0px) + 10px); width: min(340px, calc(100% - 20px)); display: flex; flex-direction: column; gap: 8px; }
.f-task { position: relative; padding: 12px 38px 12px 14px; border-radius: 8px; background: #2b2d33; border: 1px solid rgb(255 255 255 / 10%); box-shadow: 0 8px 24px rgb(0 0 0 / 45%); animation: f-pop 0.12s ease-out; }
.f-task[hidden] { display: none; }
.f-task strong { display: block; font-weight: 600; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.f-task small { display: block; margin-top: 3px; color: var(--f-dim); font-size: 12px; overflow-wrap: anywhere; }
.f-task progress { all: unset; display: block; height: 4px; margin-top: 9px; border-radius: 2px; background: rgb(255 255 255 / 12%); overflow: hidden; }
.f-task progress::-webkit-progress-bar { background: transparent; }
.f-task progress::-webkit-progress-value { background: var(--f-accent); border-radius: 2px; }
.f-task progress::-moz-progress-bar { background: var(--f-accent); border-radius: 2px; }
.f-task progress:indeterminate::-moz-progress-bar { background: transparent; }
.f-task.failed { border-color: #e5484d; }
.taskbar button.f-tray { flex: none; min-width: 0; display: inline-flex; align-items: center; gap: 5px; padding: 0 8px; background: transparent; font-size: 12px; }
.taskbar button.f-tray[hidden] { display: none; }
.taskbar button.f-tray:hover, .taskbar button.f-tray[aria-expanded="true"] { background: rgb(255 255 255 / 14%); }
.f-tray b { width: 16px; height: 16px; border-radius: 50%; background: #e5484d; color: #fff; font: 700 11px/16px var(--f-font); text-align: center; }
.f-task.failed strong { color: #ff8589; }
.f-task.failed strong, .f-task.toast strong { white-space: normal; overflow-wrap: anywhere; }
.f-task.failed progress, .f-task.over progress { display: none; }
.f-task .x { position: absolute; right: 8px; top: 8px; width: 24px; height: 24px; }
.f-task .x:hover { background: rgb(255 255 255 / 12%); }
.f-task .x::before, .f-task .x::after { content: ''; position: absolute; left: 6px; top: 11.25px; width: 12px; height: 1.5px; background: currentColor; transform: rotate(45deg); }
.f-task .x::after { transform: rotate(-45deg); }
`;

/** The file layer of a desktop (`h`). */
export function createFileShell(h: FileShellHost): FileShell {
  const doc = h.screen.ownerDocument;
  const words = fileWords(h.lang);
  const files = boxFiles(h.call);
  const dirs = new Dirs(files, (list) => void h.call('watchFiles', list).catch(() => {}));
  const ops = new Ops(files, (list) => dirs.changed(list));
  const clip = ops.clip;
  const trash = new Trash({ files, ops, dirs, words, confirm: (...a) => confirm(...a), say: (text) => h.say(text), open: () => shell.openWindow(BIN), changed: () => tellPlaces() });
  /** This PC (docs/desktop.md 此电脑): what opens the overview of the box's storage; nothing is dropped on it. */
  const computer: SystemIcon = { id: 'computer', name: words.computer, path: COMPUTER, drop: false, icon: COMPUTER_ICON, open: () => shell.openWindow(COMPUTER), menu: () => [{ label: words.open, strong: true, run: () => shell.openWindow(COMPUTER) }] };
  /** The system icons as items, the desktop's first: This PC, then the Recycle Bin. */
  const system = [computer, trash.icon].map((s): Item => ({ path: s.path, name: s.name, dir: s.drop, system: s }));
  const views = new Set<View>();
  /** Names in order: as the language sorts them, numbers in them by value. */
  const collator = new Intl.Collator(h.lang, { numeric: true, sensitivity: 'base' });
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  const button = (cls: string, text = ''): HTMLButtonElement => Object.assign(el('button', cls, text), { type: 'button' as const });

  // Over the windows and the taskbar: the menus, the question, the panel of operations, what is dragged.
  const layer = el('div', 'f-layer');
  h.root.append(layer);
  let presses = 0;
  const pressed = (): void => void presses++;
  h.root.addEventListener('pointerdown', pressed, true);

  // --- applications and places ---
  let byFile = new Map<string, AppInfo>();
  const appsChanged = (): void => {
    byFile = new Map(h.apps().map((a) => [a.file, a]));
  };
  appsChanged();
  let places: FilePlace[] = [
    { path: h.home, name: '', kind: 'home', readOnly: false, granted: false },
    { path: h.desktop, name: '', kind: 'desktop', readOnly: false, granted: false },
  ];
  const placeHeard = new Set<() => void>();
  const tellPlaces = (): void => {
    for (const l of [...placeHeard]) l();
  };
  let asked = 0;
  /** The places read again: told where they changed but for their room (which This PC reads again while it shows). */
  const room = async (): Promise<readonly FilePlace[]> => {
    const n = ++asked;
    const list = (await h.call('places')) as FilePlace[];
    if (n !== asked) return places;
    const bare = (l: FilePlace[]): string => JSON.stringify(l.map(({ total, free, ...p }) => p));
    const same = bare(list) === bare(places);
    places = list;
    if (!same) tellPlaces();
    return places;
  };
  const placesChanged = (): void => {
    // The first word: the desktop's files may be asked for from now on (the trash's icon is watched).
    trash.start();
    room().catch(() => {});
  };
  const name = (path: string): string => {
    const p = places.find((x) => x.path === path);
    return path === COMPUTER ? words.computer : path === BIN ? words.trash.name : p?.kind === 'home' ? words.home : p?.kind === 'desktop' ? words.desktop : path === '/' ? words.root : p?.name || nameOf(path);
  };

  const picture = (item: Item, css: number): HTMLImageElement => {
    if (item.app) return h.appIcon(item.app.id, css);
    const i = el('img');
    i.alt = '';
    i.width = i.height = css;
    i.draggable = false;
    const kind = item.place?.kind;
    i.src = item.system ? item.system.icon : item.more !== undefined ? MORE : kind === 'mount' ? DRIVE : kind === 'home' ? HOME_ICON : kind === 'desktop' ? DESKTOP_ICON : item.path === '/' ? ROOT : item.dir ? FOLDER : KIND_ICONS[typeOf(item.name).kind];
    return i;
  };

  /** What a failure's code means to the user, in the desktop's words. */
  const why = (code: string | undefined): string =>
    code === 'EROFS' || code === 'EACCES' || code === 'EPERM' ? words.readOnly : code === 'EEXIST' ? words.exists : code === 'EINVAL' ? words.badName : code === 'ENOSPC' ? words.noSpace : '';
  const fail = (err: unknown): void => {
    const message = String((err as Error)?.message ?? err);
    // An undo refused: what is there is another thing by now.
    const code = codeOf(err);
    const known = code === 'ESTALE' ? words.notSame : why(code);
    // In the desktop's words where it has them, the kernel's own below them (its path tells which of several it was).
    h.say(known || message, known ? message : '');
  };

  /** A window of the desktop's own did not open: too many open (EAGAIN) said in the desktop's words; else as any failure. */
  const openFailed = (err: unknown): void => (codeOf(err) === 'EAGAIN' ? h.say(words.tooMany) : fail(err));

  // --- menus ---
  let closeMenu = (): void => {};
  const menu = (items: MenuItem[], at: { x: number; y: number }, back?: HTMLElement, options: MenuOptions = {}): void => {
    closeMenu();
    const before = (h.root.activeElement as HTMLElement | null) ?? back ?? null;
    const open: HTMLElement[] = [];
    const bounds = (): DOMRect => layer.getBoundingClientRect();
    const close = (refocus: boolean): void => {
      if (!open.length) return;
      for (const m of open.splice(0)) m.remove();
      h.root.removeEventListener('pointerdown', outside, true);
      doc.defaultView?.removeEventListener('blur', away);
      closeMenu = () => {};
      options.closed?.();
      if (refocus) h.focus(before?.isConnected ? before : (back ?? h.screen));
    };
    const outside = (ev: Event): void => {
      if (!open.some((m) => ev.composedPath().includes(m))) close(false);
    };
    const away = (): void => close(false);
    /** A menu of `list` at (x, y) of the page, kept within the screen (beside `beside`, its parent's entry, on the side with room). */
    const show = (list: MenuItem[], x: number, y: number, level: number, beside?: DOMRect): HTMLElement => {
      for (const m of open.splice(level)) m.remove();
      const m = el('div', `f-menu ${options.cls ?? ''}`);
      m.setAttribute('role', 'menu');
      if (options.label) m.setAttribute('aria-label', options.label);
      m.tabIndex = -1;
      let sep = true;
      for (const item of list) {
        if (!item) {
          if (!sep) m.append(el('hr'));
          sep = true;
          continue;
        }
        sep = false;
        const b = button(item.items ? 'sub' : '');
        b.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemradio');
        if (item.checked !== undefined) b.setAttribute('aria-checked', String(item.checked));
        b.classList.toggle('checked', item.checked === true);
        b.tabIndex = -1;
        b.disabled = item.disabled === true;
        if (item.title) b.title = item.title;
        const label = el('span');
        if (item.strong) label.append(el('b', '', item.label));
        else label.textContent = item.label;
        b.append(...(item.picture ? [item.picture] : []), label, ...(item.hint ? [el('small', '', item.hint)] : []));
        /** Opens the entry's own menu beside it; `keys`: with the keyboard on its first entry (a key opened it), else on itself. */
        const into = (keys: boolean): void => {
          const r = b.getBoundingClientRect();
          for (const o of m.querySelectorAll('.open')) o.classList.remove('open');
          b.classList.add('open');
          const sub = show(item.items!, r.right - 2, r.top - 4, level + 1, r);
          (keys ? sub.querySelector<HTMLElement>('button:not([disabled])') : sub)?.focus({ preventScroll: true });
        };
        b.addEventListener('click', (ev) => {
          // A click that is a key's (Enter, the space bar) has no place.
          if (item.items) return into(ev.detail === 0);
          close(true);
          item.run?.(ev);
        });
        b.addEventListener('pointerenter', () => {
          if (item.items) into(false);
          else {
            for (const o of open.splice(level + 1)) o.remove();
            for (const o of m.querySelectorAll('.open')) o.classList.remove('open');
          }
        });
        b.addEventListener('keydown', (ev) => ev.key === 'ArrowRight' && item.items && (ev.stopPropagation(), into(true)));
        m.append(b);
      }
      if (m.lastElementChild?.localName === 'hr') m.lastElementChild.remove();
      m.addEventListener('keydown', (ev) => {
        const all = [...m.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
        const i = all.indexOf(h.root.activeElement as HTMLButtonElement);
        // With the keyboard on the menu itself (no entry yet): down to the first, up to the last.
        const go = { ArrowDown: (i + 1) % all.length, ArrowUp: i < 0 ? all.length - 1 : (i - 1 + all.length) % all.length, Home: 0, End: all.length - 1 }[ev.key];
        if (ev.key === 'Escape' || (ev.key === 'ArrowLeft' && level > 0)) {
          if (level === 0) close(true);
          else {
            for (const o of open.splice(level)) o.remove();
            open[level - 1].querySelector<HTMLElement>('.open')?.focus({ preventScroll: true });
          }
        } else if (ev.key === 'Tab') close(true);
        else if (go === undefined || !all.length) return;
        else all[go].focus({ preventScroll: true });
        ev.preventDefault();
        ev.stopPropagation();
      });
      m.addEventListener('contextmenu', (ev) => ev.preventDefault());
      layer.append(m);
      open.push(m);
      const r = bounds();
      const w = m.offsetWidth;
      const ht = m.offsetHeight;
      let left = x - r.left;
      if (left + w > r.width - 4) left = beside ? beside.left - r.left - w + 2 : r.width - w - 4;
      let top = y - r.top;
      if (top + ht > r.height - 4) top = beside ? r.height - ht - 4 : Math.max(4, top - ht);
      Object.assign(m.style, { left: `${Math.max(4, left)}px`, top: `${Math.max(4, top)}px` });
      return m;
    };
    const first = show(items, at.x, at.y, 0);
    closeMenu = () => close(false);
    h.root.addEventListener('pointerdown', outside, true);
    doc.defaultView?.addEventListener('blur', away);
    // The keyboard in the menu (its keys are its own): on the entry asked for, else on none of them until a key moves there.
    const entries = first.querySelectorAll<HTMLElement>('button:not([disabled])');
    ((options.on && entries[options.on === 'first' ? 0 : entries.length - 1]) || first).focus({ preventScroll: true });
  };

  // --- the question before something goes for good ---
  const ask = (text: string, detail: string, answers: string[]): Promise<number> =>
    new Promise((resolve) => {
      const before = h.root.activeElement as HTMLElement | null;
      const shade = el('div', 'f-shade');
      const dialog = el('div', 'f-dialog');
      dialog.setAttribute('role', 'alertdialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-label', text);
      const buttons = [...answers, words.cancel].map((label, i) => button(i ? 'f-btn' : 'f-btn primary', label));
      const foot = el('footer');
      foot.append(...buttons);
      dialog.append(el('p', '', text), el('small', '', detail), foot);
      shade.append(dialog);
      const done = (answer: number): void => {
        shade.remove();
        if (before?.isConnected) h.focus(before);
        resolve(answer);
      };
      buttons.forEach((b, i) => b.addEventListener('click', () => done(i < answers.length ? i : -1)));
      shade.addEventListener('pointerdown', (ev) => ev.target === shade && ev.preventDefault());
      shade.addEventListener('keydown', (ev) => {
        // The keys are the question's own while it is asked: Escape is the last answer (cancel); Tab and the arrows go between the buttons.
        ev.stopPropagation();
        const at = buttons.indexOf(h.root.activeElement as HTMLButtonElement);
        const back = ev.key === 'ArrowLeft' || (ev.key === 'Tab' && ev.shiftKey);
        if (ev.key === 'Escape') done(-1);
        else if (ev.key === 'Tab' || ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') buttons[(at + (back ? buttons.length - 1 : 1)) % buttons.length].focus({ preventScroll: true });
        else return;
        ev.preventDefault();
      });
      layer.append(shade);
      buttons[0].focus({ preventScroll: true });
    });
  const confirm = (text: string, detail: string, yes: string): Promise<boolean> => ask(text, detail, [yes]).then((i) => i === 0);

  // --- the operations under way ---
  const panel = el('div', 'f-tasks');
  panel.setAttribute('role', 'status');
  panel.setAttribute('aria-label', words.tasks);
  // A press on a card or a word there leaves the keyboard where it is.
  panel.addEventListener('mousedown', (ev) => ev.preventDefault());
  layer.append(panel);
  /**
   * A card for each operation: `shown` once it has run a while (what is done at once shows nothing) or failed; `kept`, a
   * failure whose time on the screen is over: out of sight until the tray's button shows the kept ones again.
   */
  interface Card {
    el: HTMLElement;
    title: HTMLElement;
    note: HTMLElement;
    bar: HTMLProgressElement;
    shown: boolean;
    kept: boolean;
    failed: boolean;
  }
  const cards = new Map<Task, Card>();
  let expanded = false;
  const tray = button('f-tray');
  const trayCount = el('span');
  tray.append(el('b', '', '!'), trayCount);
  tray.hidden = true;
  tray.addEventListener('mousedown', (ev) => ev.preventDefault());
  /**
   * Which cards are in sight: the newest CARDS of those shown, the kept ones among them only while the tray is open.
   * The tray counts every failure there is, in sight or kept, from when it fails (not only once it is kept).
   */
  const stack = (): void => {
    let [room, kept, failed] = [CARDS, 0, 0];
    for (const c of [...cards.values()].reverse()) {
      if (c.kept) kept++;
      if (c.failed) failed++;
      c.el.hidden = !(c.shown && (expanded || !c.kept) && room-- > 0);
    }
    expanded &&= kept > 0;
    tray.hidden = !failed;
    tray.setAttribute('aria-expanded', String(expanded));
    trayCount.textContent = String(failed);
    tray.title = fill(words.failures, { n: failed });
    tray.setAttribute('aria-label', tray.title);
  };
  tray.addEventListener('click', () => {
    expanded = !expanded;
    stack();
  });
  const offOps = ops.on((t) => {
    let c = cards.get(t);
    if (!ops.tasks.includes(t)) {
      c?.el.remove();
      cards.delete(t);
      return stack();
    }
    if (!c) {
      const card = el('div', 'f-task');
      const x = button('x');
      x.setAttribute('aria-label', words.cancel);
      x.title = words.cancel;
      x.addEventListener('click', () => (t.state === 'running' ? t.stop() : ops.dismiss(t)));
      const made: Card = (c = { el: card, title: el('strong'), note: el('small'), bar: el('progress'), shown: false, kept: false, failed: false });
      card.append(made.title, made.note, made.bar, x);
      cards.set(t, made);
      setTimeout(() => {
        made.shown = true;
        stack();
      }, TASK_SHOW_MS);
      panel.append(card);
      stack();
    }
    const dir = t.dest === undefined ? '' : name(t.dest);
    const titles = { copy: words.copying, move: words.moving, delete: words.deleting, trash: words.trash.putting, upload: words.uploading, download: words.downloading, restore: words.trash.restoring };
    c.title.textContent = fill(titles[t.kind], { n: t.count, dir });
    if (t.state === 'running') {
      c.note.textContent = t.total ? fill(words.progress, { n: Math.min(t.total, t.done + 1), total: t.total, name: t.current }) : words.counting;
      if (t.total) {
        c.bar.max = t.total;
        c.bar.value = t.done + t.part;
      } else c.bar.removeAttribute('value');
      return;
    }
    c.el.classList.add('over');
    c.el.classList.toggle('failed', t.state === 'failed');
    // Of several, how many it was done with when it ended early: the rest are as they were.
    const partly = t.count > 1 && t.state !== 'done' ? fill(words.partly, { n: t.finished, left: t.count - t.finished }) : '';
    // A directory it was in the middle of: whole where it was, and where the part of it that was copied is.
    const unfinished = t.unfinished ? fill(words.unfinished, { name: nameOf(t.unfinished.from), dir: clipPaths(t.unfinished.path), n: t.unfinished.items }) : '';
    if (t.state === 'failed') {
      c.title.textContent = fill(words.could[t.kind], { dir });
      // In the desktop's words where it has them, with the errno; the kernel's own where they say more than that. What
      // a copy or a move is refused as not valid: a directory into itself, or into what it holds.
      const mount = mountedText(words, t.error, t.kind);
      const known = mount || (t.undo && t.code === 'ESTALE' ? words.notSame : t.code === 'EINVAL' && (t.kind === 'copy' || t.kind === 'move') ? words.intoItself : why(t.code));
      // What it did not do of those it was to (an undo, a restore), by name and why (three at most).
      const back = t.left.length ? fill(words.notBack, { n: t.left.length, names: t.left.slice(0, 3).map((l) => fill(words.leftOne, { name: l.name, why: words.reasons[l.code as keyof typeof words.reasons] ?? l.code })).join(' ') }) : '';
      // The kernel's words may hold a path as long as 4096: its start and its end.
      const error = t.error && clipPaths(t.error);
      // Each that was not done says why itself: the task's own error is the first of them.
      c.note.textContent = [partly, back, unfinished, back ? '' : known ? `${known} (${t.error !== t.code && error && !mount ? error : t.code})` : (error ?? '')].filter(Boolean).join(' ');
      c.el.setAttribute('role', 'alert');
      // In sight for a while, then kept behind the tray's button (the oldest of too many kept go).
      const failed = c;
      failed.shown = failed.failed = true;
      setTimeout(() => {
        if (cards.get(t) !== failed) return;
        failed.kept = true;
        for (const old of [...cards].filter(([, k]) => k.kept).slice(0, -KEPT)) ops.dismiss(old[0]);
        stack();
      }, TASK_FAILED_MS);
      stack();
    } else {
      c.note.textContent = [t.state === 'done' ? words.done : words.stopped, partly, unfinished].filter(Boolean).join(' ');
      setTimeout(() => ops.dismiss(t), c.shown ? TASK_DONE_MS : 0);
    }
    // What a move could not take away from where it was: said, however short the task was.
    if (t.kept.length) h.say(t.kept.length === 1 ? fill(words.keptOne, { name: nameOf(t.kept[0]) }) : fill(words.keptMany, { n: t.kept.length }));
  });

  // --- a drag from one view to another ---
  /** The directory `z` takes drops into, if it is one that takes `sources` (not itself, not what is inside it). */
  const destOf = (z: unknown, sources?: Source[]): { zone: HTMLElement; dir: string } | null => {
    const zone = z instanceof Element ? z.closest<HTMLElement>('[data-drop]') : null;
    const dir = zone?.dataset.drop;
    if (!zone || dir === undefined) return null;
    if (sources?.some((s) => s.path === dir || (s.tree && within(dir, s.path)))) return destOf(zone.parentElement, sources);
    return { zone, dir };
  };
  let lit: HTMLElement | null = null;
  const dropOver = (zone: HTMLElement | null): void => {
    if (zone === lit) return;
    lit?.classList.remove('drop');
    lit = zone;
    zone?.classList.add('drop');
  };
  const devs = new Map<string, number>();
  const drag = (ev: PointerEvent, from: HTMLElement, items: Item[]): void => {
    const sources: Source[] = items.map(sourceOf);
    const dev = items[0].entry!.dev;
    const ghost = el('div', 'f-ghost');
    const tip = el('span');
    ghost.append(picture(items[0], 40), el('b', '', items.length > 1 ? String(items.length) : ''), tip);
    layer.append(ghost);
    let target: { dir: string; how: 'move' | 'copy' } | null = null;
    /** The file system of where the pointer is is being asked: until it is known, nothing is said of a move or a copy there. */
    let asking: Promise<unknown> | null = null;
    let let_go = false;
    let [ctrl, shift, x, y] = [ev.ctrlKey || ev.metaKey, ev.shiftKey, ev.clientX, ev.clientY];
    const update = (): void => {
      const r = layer.getBoundingClientRect();
      ghost.style.transform = `translate(${x - r.left + 12}px, ${y - r.top + 14}px)`;
      const d = destOf(h.root.elementFromPoint(x, y), sources);
      target = asking = null;
      if (d) {
        // On one file system a move, onto another a copy; Ctrl copies, Shift moves. Which it is where the directory's file
        // system is not known yet is not guessed (a move said, and a copy made, or the other way round): it is asked.
        const there = dirs.devOf(d.dir) ?? devs.get(d.dir);
        // Into the trash, whatever the file system: deleted (Shift: for good, asked first).
        const how = d.dir === BIN ? 'move' : ctrl ? 'copy' : shift || there === dev ? 'move' : there === undefined ? null : 'copy';
        if (how === null) asking = files.stat(d.dir).then((e) => (devs.set(d.dir, e.dev), ghost.isConnected && update()), () => {});
        // Moved to where it is: nothing to do.
        else if (how === 'copy' || !sources.every((s) => dirOf(s.path) === d.dir)) target = { dir: d.dir, how };
      }
      dropOver(target ? d!.zone : null);
      // Onto the trash with Shift: for good (asked first), as said.
      tip.textContent = !target ? '' : target.dir === BIN && shift ? words.trash.erase : fill(target.how === 'move' ? words.moveTo : words.copyTo, { dir: name(target.dir) });
    };
    const end = (): void => {
      ghost.remove();
      dropOver(null);
      from.removeEventListener('pointermove', move);
      from.removeEventListener('pointerup', up);
      from.removeEventListener('pointercancel', end);
      doc.removeEventListener('keydown', key, true);
      doc.removeEventListener('keyup', key, true);
      if (from.hasPointerCapture(ev.pointerId)) from.releasePointerCapture(ev.pointerId);
    };
    const move = (e: PointerEvent): void => {
      if (let_go) return;
      [ctrl, shift, x, y] = [e.ctrlKey || e.metaKey, e.shiftKey, e.clientX, e.clientY];
      update();
    };
    const up = (): void => {
      // Let go while the place's file system is asked: it goes there once that is known, as it would have been said.
      if (!let_go && asking) return void ((let_go = true), asking.then(up));
      const t = target;
      end();
      if (!t) return;
      if (t.dir === BIN) return void trash.remove(items, shift).catch(fail);
      const task = ops.transfer(sources, t.dir, t.how);
      void task.over.then(() => {
        for (const v of views) if (v.host.dir() === t.dir && task.made.length) v.select(task.made);
      });
    };
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        return end();
      }
      if (let_go) return;
      [ctrl, shift] = [e.ctrlKey || e.metaKey, e.shiftKey];
      update();
    };
    from.addEventListener('pointermove', move);
    from.addEventListener('pointerup', up);
    from.addEventListener('pointercancel', end);
    doc.addEventListener('keydown', key, true);
    doc.addEventListener('keyup', key, true);
    update();
  };

  // --- from and to the user's computer ---
  const incoming = (e: FileSystemEntry): Incoming =>
    e.isDirectory
      ? { name: e.name, children: async () => (await entriesOf(e as FileSystemDirectoryEntry)).map(incoming) }
      : { name: e.name, file: () => new Promise<Blob>((resolve, reject) => (e as FileSystemFileEntry).file(resolve, reject)) };
  const dropInto = (zone: HTMLElement, data: DataTransfer): void => {
    const dir = zone.dataset.drop;
    if (dir === undefined) return;
    // Only now are the files there, and their entries only while the event lasts: taken now, read as they go in.
    const list: Incoming[] = [];
    for (const item of Array.from(data.items)) {
      if (item.kind !== 'file') continue;
      const entry = item.webkitGetAsEntry?.() ?? null;
      const file = item.getAsFile();
      if (entry?.isDirectory) list.push(incoming(entry));
      else if (file) list.push({ name: file.name, file: async () => file });
    }
    if (!list.length) return;
    const task = ops.upload(list, dir);
    void task.over.then(() => {
      for (const v of views) if (v.host.dir() === dir && task.made.length) v.select(task.made);
    });
  };
  const save = (blob: Blob, as: string): void => {
    const url = URL.createObjectURL(blob);
    const a = el('a');
    a.href = url;
    a.download = as;
    layer.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
  const download = (items: Item[]): void => {
    const list = items.filter((i) => i.entry && !i.dir).map((i) => ({ path: i.path, size: i.entry!.size }));
    if (items.some((i) => i.dir)) h.say(words.noFolderDownload);
    if (list.length) ops.download(list, save);
  };
  /** The browser's dialog for files of the user's computer: one input, asked again each time (no browser need say that a dialog was closed with nothing chosen). */
  const picker = el('input');
  picker.type = 'file';
  picker.multiple = true;
  picker.hidden = true;
  let pickedFor = '';
  picker.addEventListener('change', () => {
    const list = Array.from(picker.files ?? []).map((f): Incoming => ({ name: f.name, file: async () => f }));
    picker.value = '';
    if (list.length) ops.upload(list, pickedFor);
  });
  layer.append(picker);
  const upload = (dir: string): void => {
    pickedFor = dir;
    picker.value = '';
    picker.click();
  };

  /** The file windows' module, with its styles on the screen: loaded when a window or a preview first asks, whichever is first (again if it could not be). */
  let module: Promise<typeof import('./window.ts')> | null = null;
  const windows = (): Promise<typeof import('./window.ts')> =>
    (module ??= (import(/* @vite-ignore */ new URL('desktop.files.js', import.meta.url).href) as Promise<typeof import('./window.ts')>).then(
      (m) => {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(m.WINDOW_STYLE);
        h.root.adoptedStyleSheets = [...h.root.adoptedStyleSheets, sheet];
        return m;
      },
      (err) => {
        module = null;
        throw err;
      },
    ));

  /**
   * A file no application opens that may be a text: in the notepad where it is one (what its name says is text and is
   * none is said so; one whose name does not say and whose bytes are none is downloaded); one too large previewed, its start.
   */
  const edit = async (item: Item): Promise<void> => {
    const kind = previewOf(item.name);
    if (kind === 'download') return download([item]);
    if ((await files.stat(item.path)).size > NOTEPAD_MAX) return void windows().then((m) => m.preview(shell, layer, item), fail);
    // Named a text and none: said so (the menu said Notepad), not downloaded unasked; one whose name does not say is downloaded.
    if (textOf(await files.read(item.path, 0, NOTEPAD_MAX), h.lang, kind === 'sniff') === null) return kind === 'sniff' ? download([item]) : h.say(fill(words.notTextFile, { name: item.name }));
    h.notepad(item.path);
  };

  const shell: FileShell = {
    root: h.root,
    words,
    lang: h.lang,
    files,
    dirs,
    ops,
    clip,
    trash,
    home: h.home,
    desktop: h.desktop,
    storage: h.storage,
    views,
    appsChanged,
    places: () => places,
    system: () => system,
    room,
    properties: (items) => void windows().then((m) => m.properties(shell, layer, items), fail),
    onPlaces(listener) {
      placeHeard.add(listener);
      return () => void placeHeard.delete(listener);
    },
    placesChanged,
    name,
    appFor: (file) => appFor(h.apps(), file),
    typeOf,
    previewOf,
    items: (l, hidden) => itemsOf(l, byFile, hidden),
    sort: (items, desc, by) => sorted(items, collator, desc, by),
    createView: (host, at) => createView(shell, host, at),
    picture,
    focus: h.focus,
    own: h.own,
    open(items, enter) {
      let went = false;
      for (const item of items) {
        if (item.system) item.system.open();
        else if (item.more !== undefined) shell.openWindow(dirOf(item.path));
        else if (item.dir) {
          if (enter && !went) enter(item.path);
          else shell.openWindow(item.path);
          went = true;
        } else if (item.app) h.launch(item.app.id);
        else {
          const app = appFor(h.apps(), item.name);
          if (app) h.launch(app.id, [item.path]);
          else if (previewOf(item.name) === 'image') void windows().then((m) => m.preview(shell, layer, item), fail);
          else void edit(item).catch(fail);
        }
      }
    },
    openWindow: (path) => void (h.call('openFiles', ...(path === undefined ? [] : [path])) as Promise<number>).catch(openFailed),
    openFailed,
    menu,
    confirm,
    ask,
    say: (text) => h.say(text),
    fail,
    presses: () => presses,
    why,
    drag,
    // Nothing from the system goes into the trash.
    dropZone: (ev) => ((d) => (d && d.dir !== BIN ? d.zone : null))(destOf(ev.composedPath()[0])),
    dropOver,
    dropInto,
    download,
    upload,
    notices: panel,
    tray,
    windows,
    remove() {
      closeMenu();
      offOps();
      trash.stop();
      h.root.removeEventListener('pointerdown', pressed, true);
      for (const v of [...views]) v.remove();
      void h.call('watchFiles', []).catch(() => {});
      layer.remove();
    },
  };
  return shell;
}
