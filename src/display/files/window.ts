// A file window (dist/desktop.files.js, docs/desktop.md 文件窗口): what the desktop loads with the first of them. The
// view in it is the desktop's own (view.ts, in desktop.js: this module has none of the file layer, the desktop hands it
// over); around it, what a window has and the desktop has not: back, forward and up, the address with each directory
// on the way as a button (or typed), a search of the directory shown, the commands (the view's own, by buttons), the
// places at the side, the details' columns to sort by, and a line of how many there are. And the preview of a picture
// or a text no application opens, which the desktop shows the same way.

// The engine of the operations (files/ops.ts starts them) comes with this script, as `engine`.
export * as engine from './engine.ts';
export * as place from './place.ts';
export { drag } from './drag.ts';
export { trackTasks } from './cards.ts';
export { createPicker } from './picker.ts';
export { createWinKeys } from '../winkeys.ts';
import { BIN, COMPUTER, plainPath } from '../home.ts';
import type { ScreenWindow } from '../screen.ts';
import { CARDS_STYLE } from './cards.ts';
import { restoreItems } from './engine.ts';
import { codeOf, dirOf, join } from './client.ts';
import type { Item, Listing } from './model.ts';
import { jpegSize, pictureSize, sizeText, textOf, timeText } from './open.ts';
import { BY } from './place.ts';
import { Every, meter, ROOM_MS, roomOf, showProperties, storageText, typeText as typeOfItem } from './props.ts';
import type { FileShell, MenuItem } from './shell.ts';
import { readBin, type InfoCache } from './trashinfo.ts';
import type { Plan, View, ViewAct, ViewHost, ViewLayout } from './view.ts';
import { fill, windowWords } from './words.ts';

/** What a window's items are in order by: their names, or one of the details' other columns (the trash's are its own). */
type SortKey = 'name' | 'size' | 'time' | 'type' | 'origin' | 'deleted' | 'kind' | 'free' | 'total';
const COLUMNS: SortKey[] = ['name', 'time', 'type', 'size'];
const BIN_COLUMNS: SortKey[] = ['name', 'origin', 'deleted', 'type', 'size'];
const PC_COLUMNS: SortKey[] = ['name', 'kind', 'free', 'total'];

/** What the desktop gives a file window. */
export interface FileWindowHost {
  shell: FileShell;
  /** The element the screen made for the window (page.ts): its content goes in it. */
  box: HTMLElement;
  /** The directory it opens on. */
  path: string;
  /** Its place and size as it opens (it has them before it shows a thing: a listing that is there already is drawn for that size). */
  window: ScreenWindow;
  whole: boolean;
  /** It shows `path` now, titled `title`: the display hears (FromPage files). */
  went(path: string, title: string): void;
  /** A press in it: it is raised and has the keyboard. */
  activate(): void;
  /**
   * A file chooser's (picker.ts): what it lets be chosen and lists (the view's ViewHost.pick; `shows`: for a pass over a
   * listing, a file the filter leaves in), what opening does (a double press, Enter), what is told when what is shown or chosen changes; its
   * commands in place of the window's, and what goes under it. It makes no file window's way into the box's files: no
   * drops, no drags out, no Recycle Bin; and it goes to no directory until told (FileWindow.go).
   */
  pick?: ViewHost['pick'] & { shows(): (item: Item) => boolean; open(items: Item[]): void; changed(): void; commands: HTMLElement[]; foot: HTMLElement };
}

export interface FileWindow {
  readonly el: HTMLElement;
  readonly view: View;
  /** The directory it shows; goes to directory `to` (or This PC); shows what it lists again (a chooser's filter changed). */
  path(): string;
  go(to: string): void;
  render(): void;
  /** Its place and size as the display has them now (`whole`: the scale is whole, its element is at the window's place). */
  layout(w: ScreenWindow, whole: boolean): void;
  /** Gives it the keyboard: its view. */
  focus(): void;
  remove(): void;
}

/** The most of a text a preview shows, and the most of a picture drawn from its own text (an SVG). */
const TEXT_MAX = 256 << 10;
const SVG_MAX = 2 << 20;
/** The largest file read as a picture, and the most pixels one is decoded with (four bytes each, while it is drawn): a larger one is not shown, only offered to download. */
const PICTURE_MAX = 64 << 20;
const PIXELS_MAX = 50e6;

export const WINDOW_STYLE = `
.fv .icon i { font-style: normal; color: var(--f-dim); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; pointer-events: none; }
.f-ghost { position: absolute; left: 0; top: 0; pointer-events: none; z-index: 2; }
.f-ghost.no-drop { opacity: 0.6; }
.f-ghost.no-drop::after { content: '⊘'; position: absolute; left: -6px; top: -6px; width: 18px; height: 18px; border-radius: 9px; background: #c42b1c; color: #fff; font: 700 12px/18px var(--f-font); text-align: center; }
.f-ghost > b { position: absolute; top: -7px; right: -7px; min-width: 18px; height: 18px; box-sizing: border-box; padding: 0 5px; border-radius: 9px; background: var(--f-accent); color: #0b1220; font: 600 11px/18px var(--f-font); text-align: center; }
.f-ghost > span { position: absolute; top: calc(100% + 6px); padding: 4px 9px; border-radius: 5px; background: #2b2d33; border: 1px solid rgb(255 255 255 / 12%); box-shadow: 0 4px 14px rgb(0 0 0 / 40%); white-space: nowrap; }
.f-ghost.drop-ok > span { border-color: var(--f-accent); }
.f-ghost > :empty { display: none; }
.f-menu button.drop { background: color-mix(in srgb, var(--f-accent) 45%, transparent); outline: 1px solid var(--f-accent); }
.f-dragging iframe { pointer-events: none !important; }
.panel .tasks button.hover, .panel button.launcher.hover { background: rgb(255 255 255 / 18%); }
.f-shade { position: absolute; inset: 0; display: grid; place-items: center; background: rgb(0 0 0 / 35%); }
.f-dialog { width: min(400px, calc(100% - 32px)); box-sizing: border-box; border-radius: 8px; background: #2b2d33; border: 1px solid rgb(255 255 255 / 10%); box-shadow: 0 16px 48px rgb(0 0 0 / 55%); overflow: hidden;
  outline: none; animation: f-pop 0.12s ease-out; }
.f-dialog p { margin: 0; padding: 20px 22px 4px; font-size: 14px; overflow-wrap: anywhere; }
.f-dialog small { display: block; padding: 2px 22px 20px; color: var(--f-dim); font-size: 12.5px; }
.f-dialog footer { display: flex; justify-content: end; gap: 8px; padding: 14px 22px; background: #23252a; border-top: 1px solid var(--f-line); }
@media (prefers-reduced-motion: reduce) { .f-dialog { animation: none; } }
.fwin { position: absolute; display: grid; grid-template: auto auto minmax(0, 1fr) auto / minmax(0, 1fr); overflow: hidden; background: var(--f-bg); color: var(--f-fg); font: 13px/1.3 var(--f-font); cursor: default;
  --cols: 20px minmax(110px, 1fr) 138px 104px 76px; }
.fwin.bin { --cols: 20px minmax(110px, 1fr) minmax(60px, 150px) 138px 90px 76px; }
.fwin.pc { --cols: 20px minmax(110px, 1fr) minmax(60px, 260px) 90px 90px; }
.fwin.pc .fv:not(.details) .icon { flex-direction: row; align-items: center; gap: 10px; padding: 6px 10px; text-align: start; }
.fwin.pc .fv:not(.details) .icon > div { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; }
.fwin.pc .fv:not(.details) .icon span { -webkit-line-clamp: 1; }
.fwin.pc .fv:not(.details) .icon i { font-size: 12px; }
.fv-group { all: unset; position: absolute; left: 0; top: 0; padding: 8px 4px 0; font-size: 12px; font-weight: 600; color: var(--f-dim); pointer-events: none; }
.fv .icon b[role="meter"], .fw-bar { display: block; height: 6px; border-radius: 3px; background: rgb(255 255 255 / 14%) linear-gradient(var(--f-accent), var(--f-accent)) no-repeat; background-size: var(--used) 100%; }
.fv .icon b[role="meter"].full { background-image: linear-gradient(#e5484d, #e5484d); }
.fw-side button.sub { padding-inline-start: 22px; }
.fwin.narrow { --cols: 20px minmax(90px, 1fr) 76px; }
.fwin.narrow .fv .icon i:not(:last-child), .fwin.narrow .fw-head button:not(:first-child, :last-child), .fwin.slim .fw-side, .fwin.slim .fw-find, .fwin.slim .fw-b.wide span { display: none; }
.fwin.slim .fw-body { grid-template-columns: minmax(0, 1fr); }
.fw-nav { display: flex; align-items: center; gap: 2px; padding: 5px 8px 6px; background: #383838; }
.fwin.focused .fw-nav { background: #464c57; }
.fw-b { width: 30px; height: 28px; flex: none; color: var(--f-fg); }
.fw-b:hover, .fw-b[aria-expanded="true"] { background: rgb(255 255 255 / 10%); }
.fw-b[disabled] { opacity: 0.35; pointer-events: none; }
.fw-b.wide { width: auto; padding: 0 8px; display: inline-flex; gap: 6px; align-items: center; }
.fw-addr { flex: 1; min-width: 60px; height: 28px; box-sizing: border-box; margin: 0 6px; display: flex; align-items: center; overflow: hidden; padding: 0 3px; border-radius: 4px;
  background: rgb(0 0 0 / 24%); border: 1px solid rgb(255 255 255 / 8%); cursor: text; }
.fw-addr:focus-within { border-color: var(--f-accent); background: rgb(0 0 0 / 40%); }
.fw-addr button { flex: none; display: block; height: 22px; max-width: 180px; padding: 0 6px; line-height: 22px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.fw-addr button:hover, .fw-addr button.drop { background: rgb(255 255 255 / 12%); }
.fw-addr button.drop { outline: 1px solid var(--f-accent); }
.fw-addr svg { flex: none; width: 12px; height: 12px; color: var(--f-dim); }
.fw-addr input, .fw-search { all: unset; box-sizing: border-box; font: inherit; color: inherit; cursor: text; user-select: text; -webkit-user-select: text; }
.fw-addr input { flex: 1; min-width: 0; height: 100%; padding: 0 5px; }
.fw-find { position: relative; flex: 0 1 180px; min-width: 90px; height: 28px; color: var(--f-dim); }
.fw-find svg { position: absolute; left: 8px; top: 6px; }
.fw-search { width: 100%; height: 100%; padding: 0 8px 0 30px; border-radius: 4px; background: rgb(0 0 0 / 24%); border: 1px solid rgb(255 255 255 / 8%); color: var(--f-fg); }
.fw-search:focus { border-color: var(--f-accent); background: rgb(0 0 0 / 40%); }
.fw-search::placeholder { color: var(--f-dim); opacity: 1; }
.fw-cmd { display: flex; align-items: center; gap: 2px; padding: 4px 8px; background: var(--f-bar); border-bottom: 1px solid var(--f-line); overflow: hidden; }
.fw-cmd hr { all: unset; flex: none; width: 1px; height: 18px; margin: 0 5px; background: var(--f-line); }
.fw-cmd .gap { flex: 1; }
.fw-body { display: grid; grid-template-columns: 168px minmax(0, 1fr); min-height: 0; }
.fw-side { overflow: hidden auto; padding: 6px; background: var(--f-pane); border-inline-end: 1px solid var(--f-line); scrollbar-width: thin; }
.fw-side button { position: relative; display: flex; width: 100%; box-sizing: border-box; align-items: center; gap: 9px; height: 30px; padding: 0 10px; justify-content: start; }
.fw-side button img { width: 18px; height: 18px; flex: none; pointer-events: none; }
.fw-side button span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; pointer-events: none; }
.fw-side button:hover { background: var(--f-hover); }
.fw-side button.on { background: rgb(255 255 255 / 10%); }
.fw-side button.on::before { content: ''; position: absolute; left: 0; top: 8px; bottom: 8px; width: 3px; border-radius: 2px; background: var(--f-accent); }
.fw-side button.drop { background: color-mix(in srgb, var(--f-accent) 50%, transparent); }
.fw-side h6 { all: unset; display: block; padding: 12px 10px 4px; font-size: 11.5px; color: var(--f-dim); }
.fw-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.fw-head { flex: none; display: grid; grid-template-columns: var(--cols); gap: 0 10px; align-items: center; height: 28px; padding: 0 14px; border-bottom: 1px solid var(--f-line); color: var(--f-dim); font-size: 12px; }
.fw-head[hidden] { display: none; }
.fw-head button { display: flex; height: 100%; align-items: center; gap: 4px; justify-content: start; min-width: 0; overflow: hidden; white-space: nowrap; border-radius: 0; }
.fw-head button:first-child { grid-column: 1 / 3; }
.fw-head button:last-child { justify-content: end; }
.fw-head button:hover { color: var(--f-fg); }
.fw-head svg { width: 10px; height: 10px; flex: none; }
.fw-main .fv { flex: 1; min-height: 0; overscroll-behavior: contain; }
.fv.details .icon { display: grid; grid-template-columns: var(--cols, 20px minmax(110px, 1fr)); gap: 0 10px; place-items: center start; padding: 0 10px; text-align: start; }
.fv.details .icon span { display: block; white-space: nowrap; text-overflow: ellipsis; }
.fv.details .icon i { max-width: 100%; }
.fv.details .icon i:last-child { justify-self: end; }
.fv.details .fv-rename { text-align: start; }
.fw-status { display: flex; align-items: center; gap: 16px; height: 26px; padding: 0 6px 0 12px; background: var(--f-pane); border-top: 1px solid var(--f-line); color: var(--f-dim); font-size: 12px; white-space: nowrap; overflow: hidden; }
.fw-status .gap { flex: 1; }
.fw-status .fw-b { width: 24px; height: 20px; }
.fw-status .fw-b[aria-pressed="true"] { background: rgb(255 255 255 / 12%); color: var(--f-fg); }
.fw-pre { z-index: 4; }
.fw-pre .f-dialog { width: auto; min-width: min(360px, calc(100% - 48px)); max-width: calc(100% - 48px); max-height: calc(100% - 48px); display: flex; flex-direction: column; }
.fw-pre .f-dialog.wide { width: min(760px, calc(100% - 48px)); }
.fw-pre header { flex: none; display: flex; align-items: center; gap: 8px; padding: 8px 8px 8px 16px; background: #23252a; border-bottom: 1px solid var(--f-line); }
.fw-pre header strong { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 600; }
.fw-pre .body { flex: 0 1 auto; min-height: 120px; overflow: auto; display: grid; place-items: center; background: #17181b; scrollbar-width: thin; }
.fw-pre .body.said { padding: 28px 32px; color: var(--f-dim); text-align: center; }
.fw-pre canvas, .fw-pre img { position: static; display: block; }
.fw-pre pre { all: unset; display: block; box-sizing: border-box; width: 100%; padding: 14px 18px; place-self: start; font: 12.5px/1.5 ui-monospace, "Cascadia Mono", Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere;
  user-select: text; -webkit-user-select: text; cursor: text; }
.fw-pre .note { flex: none; padding: 7px 16px; color: var(--f-dim); font-size: 12px; border-top: 1px solid var(--f-line); }
.fw-pre .note:empty { display: none; }
.fw-props .f-dialog { width: min(440px, calc(100% - 48px)); }
.fw-props header img { width: 24px; height: 24px; flex: none; }
.fw-props dl { margin: 0; padding: 14px 18px 18px; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 16px; overflow: auto; }
.fw-props dt { color: var(--f-dim); }
.fw-props dd { margin: 0; overflow-wrap: anywhere; user-select: text; -webkit-user-select: text; cursor: text; }
.fw-props .fw-bar { margin: 3px 0 5px; }
.fwin.pick { grid-template-rows: auto auto minmax(0, 1fr) auto auto; }
.fv .icon[aria-disabled="true"] { opacity: 0.45; }
.fp-foot { display: grid; grid-template-columns: auto minmax(0, 1fr) minmax(0, 220px); gap: 8px 10px; align-items: center; padding: 10px 12px 12px; background: var(--f-bar); border-top: 1px solid var(--f-line); }
.fp-foot label { color: var(--f-dim); white-space: nowrap; }
.fp-foot input, .fp-foot select { box-sizing: border-box; height: 28px; min-width: 0; padding: 0 8px; border-radius: 4px; border: 1px solid rgb(255 255 255 / 12%); background: rgb(0 0 0 / 24%); color: var(--f-fg); font: inherit; outline: none; }
.fp-foot input { user-select: text; -webkit-user-select: text; cursor: text; }
.fp-foot input:focus, .fp-foot select:focus { border-color: var(--f-accent); }
.fp-foot select option { background: var(--f-bg); color: var(--f-fg); }
.fp-foot select[hidden] { display: none; }
.fp-note { grid-column: 1 / 3; min-height: 1.3em; color: #ff8b8e; font-size: 12px; }
.fp-buttons { display: flex; gap: 8px; justify-content: end; min-width: 0; }
.fp-buttons .f-btn { min-width: 96px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.fp-buttons .f-btn.primary { background: var(--f-accent); color: #0b1020; }
.fp-buttons .f-btn[disabled] { opacity: 0.45; pointer-events: none; }
${CARDS_STYLE}`;

/** The shell's own small pictures, stroked (16 × 16), as the frames' buttons are (shell.ts). */
export const GLYPHS = {
  back: 'M7 3.5 2.5 8 7 12.5M2.5 8h11',
  forward: 'M9 3.5 13.5 8 9 12.5M13.5 8h-11',
  up: 'M3.5 7 8 2.5 12.5 7M8 2.5v11',
  refresh: 'M13 8a5 5 0 1 1-1.6-3.6M13 2.5v3.3H9.7',
  create: 'M8 5v6M5 8h6M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z',
  cut: 'M6.2 10.2 12 2.5M9.8 10.2 4 2.5M4.5 13.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM11.5 13.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  copy: 'M5.5 5.5h7v8h-7zM3.5 10.5v-8h6',
  paste: 'M5.5 3.5h-2v10h9v-10h-2M5.5 2.5h5V5h-5z',
  rename: 'M2.5 5.5h7v5h-7zM11.5 2.5v11M10 2.5h3M10 13.5h3',
  remove: 'M3 4.5h10M6.5 4.5v-2h3v2M4.5 4.5l.6 9h5.8l.6-9M6.8 7v4M9.2 7v4',
  restore: 'M3 6.5h6.5a3.5 3.5 0 0 1 0 7H6M5.5 4 3 6.5 5.5 9',
  // A broom (sweeps the bin out): not the bin of Delete, which is all a narrow window shows of either.
  empty: 'M13.5 2.5 9 7M10 8 8 6 3 9.5 2.5 13.5 6.5 13zM4.6 11.4 7.2 8.8',
  sort: 'M4.5 3v10M2.5 11l2 2 2-2M11.5 13V3M9.5 5l2-2 2 2',
  icons: 'M2.5 2.5H7V7H2.5zM9 2.5h4.5V7H9zM2.5 9H7v4.5H2.5zM9 9h4.5v4.5H9z',
  details: 'M2.5 4h11M2.5 8h11M2.5 12h11',
  upload: 'M8 10.5v-8M4.5 6 8 2.5 11.5 6M2.5 10.5v3h11v-3',
  download: 'M8 2.5v8M4.5 7 8 10.5 11.5 7M2.5 10.5v3h11v-3',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.6 10.6l3.4 3.4',
  down: 'M4 6l4 4 4-4',
  right: 'M6 4l4 4-4 4',
  ascending: 'M3 10l5-5 5 5',
  descending: 'M3 6l5 5 5-5',
  close: 'M4 4l8 8M12 4l-8 8',
  properties: 'M3 2.5h10v11H3zM5.5 5.5h5M5.5 8h5M5.5 10.5h3',
};

export function glyph(doc: Document, name: keyof typeof GLYPHS): SVGSVGElement {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', GLYPHS[name]);
  svg.append(path);
  return svg;
}

/** A file window in `h.box`. */
export function createFileWindow(h: FileWindowHost): FileWindow {
  const { shell, pick } = h;
  const words = shell.words;
  const own = windowWords(shell.lang);
  const doc = h.box.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  /** A button of the window's: its picture, its word (shown, or as its name alone); a press on it leaves the keyboard where it is. */
  const button = (name: keyof typeof GLYPHS | null, label: string, run: (b: HTMLButtonElement, ev: MouseEvent) => void, wide = false): HTMLButtonElement => {
    const b = el('button', wide ? 'fw-b wide' : 'fw-b');
    b.type = 'button';
    if (name) b.append(glyph(doc, name));
    if (wide) b.append(el('span', '', label));
    else b.setAttribute('aria-label', label);
    b.title = label;
    b.addEventListener('mousedown', (ev) => ev.preventDefault());
    b.addEventListener('click', (ev) => run(b, ev));
    return b;
  };

  const root = el('div', 'fwin');
  root.setAttribute('role', 'group');
  let path = h.path;
  let listing: Listing | null = null;
  let stop: (() => void) | null = null;
  let gone = false;
  const history: string[] = [];
  let here = -1;
  let sort: { key: SortKey; desc: boolean } = { key: 'name', desc: false };
  /** It shows the trash (BIN): what is in it, as the trash says (null: being read). */
  let bin = false;
  /** It shows This PC (COMPUTER): the folders and the places, their room read again while it is in sight. */
  let pc = false;
  let inSight = true;
  const roomAgain = new Every(ROOM_MS, () => shell.room().then(() => pc && render()));
  /** The layout of directories, and of This PC (its icons are tiles), each as it was last chosen there. */
  const layouts = { dir: 'details' as ViewLayout, pc: 'icons' as ViewLayout };
  let binned: Item[] | Error | null = null;
  let hidden = false;
  let query = '';
  /** The directory it showed that went from under it, by name, until it has said so. */
  let lost: string | null = null;
  const time = new Intl.DateTimeFormat(shell.lang, { dateStyle: 'short', timeStyle: 'short' });

  // --- back, forward, up, the address, the search ---
  const back = button('back', own.back, () => step(-1));
  const forward = button('forward', own.forward, () => step(1));
  const up = button('up', own.up, () => above());
  /** Up a directory (not out of the trash, whose address is itself alone); from the root to This PC. */
  const above = (): unknown => !pc && !bin && go(path === '/' ? COMPUTER : dirOf(path));
  const refresh = button('refresh', words.refresh, () => view.act('refresh'));
  const addr = el('div', 'fw-addr');
  addr.setAttribute('role', 'navigation');
  addr.setAttribute('aria-label', own.address);
  const find = el('div', 'fw-find');
  const search = el('input', 'fw-search');
  search.type = 'search';
  search.spellcheck = false;
  find.append(glyph(doc, 'search'), search);
  const nav = el('div', 'fw-nav');
  nav.append(back, forward, up, refresh, addr, find);

  /** The address as buttons, one for each directory on the way (what is dropped on one goes into it). */
  const crumbs = (): void => {
    const parts: HTMLElement[] = [];
    let at = '';
    // This PC first, then each directory from the root (the trash: itself alone).
    for (const name of bin ? [BIN] : pc ? [null] : [null, '', ...path.split('/').filter(Boolean)]) {
      at = name === null ? COMPUTER : name === BIN ? BIN : name === '' ? '/' : join(at, name);
      const to = at;
      const b = el('button', '', shell.name(to));
      b.type = 'button';
      b.tabIndex = -1;
      if (to !== COMPUTER && !pick) b.dataset.drop = to;
      b.addEventListener('mousedown', (ev) => ev.preventDefault());
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        go(to);
      });
      if (parts.length) parts.push(glyph(doc, 'right') as unknown as HTMLElement);
      parts.push(b);
    }
    addr.replaceChildren(...parts);
    // The end of a long one is what shows.
    addr.scrollLeft = addr.scrollWidth;
  };
  /**
   * The address as text (`text`, chosen), to type one: Enter goes there, Escape (or leaving it) puts the buttons back.
   * Where there is no such path, said so and back to change it.
   */
  const typeAddress = (text = path): void => {
    if (addr.querySelector('input')) return;
    const input = el('input');
    input.value = text;
    input.spellcheck = false;
    input.setAttribute('aria-label', own.address);
    let over = false;
    const end = (to: string | null): void => {
      if (over) return;
      over = true;
      crumbs();
      view.focus();
      if (to === null || to === path) return;
      // This PC by its name in the desktop's language.
      if (to.toLowerCase() === words.computer.toLowerCase()) return go(COMPUTER);
      // Where there is such a directory; a file's: the directory it is in, the file chosen.
      // As it is written: from the directory shown where it does not start at the root, "~" the home directory.
      const at = plainPath(to.startsWith('/') ? to : to === '~' || to.startsWith('~/') ? shell.home + to.slice(1) : `${path}/${to}`);
      shell.files.stat(at).then(
        (e) => {
          if (e.type === 'directory') return go(at);
          go(dirOf(at));
          view.select([at]);
        },
        (err) => {
          const code = codeOf(err);
          if (code === 'ENOENT' || code === 'ENOTDIR') shell.say(fill(own.noPath, { name: to }));
          else shell.fail(err);
          if (addr.isConnected) typeAddress(to);
        },
      );
    };
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') end(input.value.trim().replace(/(.)\/+$/, '$1') || null);
      else if (ev.key === 'Escape') end(null);
      else return;
      ev.preventDefault();
    });
    input.addEventListener('blur', () => end(null));
    addr.replaceChildren(input);
    shell.focus(input);
    input.select();
  };
  addr.addEventListener('click', (ev) => ev.target === addr && typeAddress());
  search.addEventListener('input', () => {
    query = search.value.trim().toLowerCase();
    render();
  });
  search.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key !== 'Escape' && ev.key !== 'Enter' && ev.key !== 'ArrowDown') return;
    ev.preventDefault();
    if (ev.key === 'Escape' && search.value) {
      search.value = query = '';
      render();
    }
    view.focus();
  });

  // --- the commands: the view's own (view.act), by buttons ---
  const act = (what: ViewAct) => () => view.act(what);
  const open = (b: HTMLButtonElement, items: MenuItem[]): void => {
    const r = b.getBoundingClientRect();
    shell.menu(items, { x: r.left, y: r.bottom + 2 }, view.el);
  };
  const sortBy = (key: SortKey): void => {
    sort = { key, desc: sort.key === key ? !sort.desc : key === 'time' || key === 'size' || key === 'deleted' };
    render();
  };
  const sortMenu = (): MenuItem[] => [
    ...(bin ? BIN_COLUMNS : pc ? PC_COLUMNS : COLUMNS).map((key): MenuItem => ({ label: own[key], checked: sort.key === key, run: () => sort.key !== key && sortBy(key) })),
    null,
    { label: own.ascending, checked: !sort.desc, run: () => sort.desc && sortBy(sort.key) },
    { label: own.descending, checked: sort.desc, run: () => !sort.desc && sortBy(sort.key) },
  ];
  const setLayout = (to: ViewLayout): void => {
    layouts[pc ? 'pc' : 'dir'] = to;
    view.layout(to);
    head.hidden = to !== 'details';
    for (const [b, l] of [[asDetails, 'details'], [asIcons, 'icons']] as const) b.setAttribute('aria-pressed', String(l === to));
  };
  const viewMenu = (): MenuItem[] => [
    { label: own.details, checked: view.layout() === 'details', run: () => setLayout('details') },
    { label: own.icons, checked: view.layout() === 'icons', run: () => setLayout('icons') },
    ...(pc ? [] : [null, { label: own.hidden, hint: 'Ctrl+H', checked: hidden, run: () => ((hidden = !hidden), render()) }]),
  ];
  const create = button('create', own.create, (b) => open(b, [{ label: words.newFolder, hint: 'Ctrl+Shift+N', run: act('newFolder') }, { label: words.newFile, run: act('newFile') }]), true);
  create.append(glyph(doc, 'down'));
  const cut = button('cut', words.cut, act('cut'));
  const copy = button('copy', words.copy, act('copy'));
  const paste = button('paste', words.paste, act('paste'));
  const rename = button('rename', words.rename, act('rename'));
  const remove = button('remove', words.remove, (_, ev) => view.act(ev.shiftKey ? 'erase' : 'remove'));
  const sorting = button('sort', own.sort, (b) => open(b, sortMenu()), true);
  const viewing = button('icons', own.view, (b) => open(b, viewMenu()), true);
  const upload = button('upload', words.upload.replace(/…$/, ''), act('upload'));
  const download = button('download', words.download, act('download'));
  // The trash's: restore, delete (for good), empty it, cut (out of it), sort, view.
  const chosen = (): Item[] => view.selection().filter((i) => i.trashed);
  const restore = button('restore', words.trash.restore, () => restoreItems(shell.trash, chosen()), true);
  const erase = button('remove', words.remove, act('erase'));
  const empty = button('empty', words.trash.empty, () => void shell.trash.empty(), true);
  const props = button('properties', words.properties, act('properties'), true);
  const cmd = el('div', 'fw-cmd');
  cmd.setAttribute('role', 'toolbar');
  /** The commands of a directory, of the trash, or of This PC (nothing is made or changed there). */
  const commands = (): void =>
    cmd.replaceChildren(
      ...(pick ? [...(pc ? [] : pick.commands), sorting, viewing] : bin ? [restore, erase, empty, el('hr'), cut, el('hr'), sorting, viewing] : pc ? [props, el('hr'), sorting, viewing] : [create, el('hr'), cut, copy, paste, rename, remove, el('hr'), sorting, viewing, el('span', 'gap'), upload, download]),
    );

  // --- the places ---
  const side = el('nav', 'fw-side');
  const places = (): void => {
    const all = shell.places();
    const entry = (item: Item, cls = ''): HTMLButtonElement => {
      const b = el('button', cls);
      b.type = 'button';
      b.dataset.path = item.path;
      if (item.dir && !pick) b.dataset.drop = item.path;
      b.title = item.path || item.name;
      b.append(shell.picture(item, 18), el('span', '', item.name));
      b.addEventListener('mousedown', (ev) => ev.preventDefault());
      b.addEventListener('click', () => go(item.path));
      // Its menu (open, in a new window, properties), by the mouse or the keyboard; Alt+Enter: its properties.
      const menu = (x: number, y: number): void =>
        shell.menu([...(item.system ? item.system.menu() : [{ label: words.open, strong: true, run: () => go(item.path) }, { label: words.openInWindow, run: () => shell.openWindow(item.path) }]), null, { label: words.properties, hint: 'Alt+Enter', run: () => shell.properties([item]) }], { x, y }, b);
      b.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        menu(ev.clientX, ev.clientY);
      });
      b.addEventListener('keydown', (ev) => {
        const r = b.getBoundingClientRect();
        if (ev.key === 'Enter' && ev.altKey) shell.properties([item]);
        else if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) menu(r.left + 12, r.bottom - 4);
        else return;
        ev.preventDefault();
        ev.stopPropagation();
      });
      return b;
    };
    const [computer, ...system] = shell.system();
    side.replaceChildren(
      ...all.filter((p) => p.kind === 'home' || p.kind === 'desktop').map((p) => entry({ path: p.path, name: shell.name(p.path), dir: true, place: p })),
      // A chooser's: no Recycle Bin, whose items are no files to open or save over.
      ...(pick ? [] : system.map((i) => entry(i))),
      // This PC, a place of its own, and under it the box's file system and what is mounted.
      entry(computer, 'group'),
      ...all.filter((p) => p.kind === 'root' || (p.kind === 'mount' && p.path !== shell.home)).map((p) => entry({ path: p.path, name: shell.name(p.path), dir: true, place: p }, 'sub')),
    );
    marks();
  };
  /** The place the directory shown is in (the nearest one above it) is the one marked. */
  const marks = (): void => {
    let best: HTMLElement | null = null;
    for (const b of side.querySelectorAll<HTMLElement>('button')) {
      const p = b.dataset.path!;
      b.classList.remove('on');
      if ((path === p || (p !== COMPUTER && path.startsWith(p === '/' ? '/' : `${p}/`))) && (!best || p.length > best.dataset.path!.length)) best = b;
    }
    best?.classList.add('on');
  };

  // --- the view, under the columns' names ---
  const head = el('div', 'fw-head');
  let heads: HTMLButtonElement[] = [];
  /** The columns' names, of a directory or of the trash. */
  const columns = (): void => {
    heads = (bin ? BIN_COLUMNS : pc ? PC_COLUMNS : COLUMNS).map((key) => {
      const b = el('button', '', own[key]);
      b.type = 'button';
      b.tabIndex = -1;
      b.dataset.key = key;
      b.addEventListener('mousedown', (ev) => ev.preventDefault());
      b.addEventListener('click', () => sortBy(key));
      return b;
    });
    head.replaceChildren(...heads);
  };
  const viewEl = el('div');
  const main = el('div', 'fw-main');
  main.append(head, viewEl);
  const body = el('div', 'fw-body');
  body.append(side, main);

  const count = el('span');
  const picked = el('span');
  const asDetails = button('details', own.details, () => setLayout('details'));
  const asIcons = button('icons', own.icons, () => setLayout('icons'));
  const status = el('div', 'fw-status');
  status.append(count, picked, el('span', 'gap'), asDetails, asIcons);

  const typeText = (item: Item): string => typeOfItem(shell, own, item);
  /** This PC's folders (the home directory, the desktop), not its places: no room of their own. */
  const folder = (item: Item): boolean => item.place?.kind === 'home' || item.place?.kind === 'desktop';
  /** A place of This PC's: a folder, or what its file system is stored on. */
  const kindText = (item: Item): string => (!folder(item) && item.place && storageText(shell, own, item.place)) || own.kinds.folder;
  /** This PC's tiles (docs/desktop.md 此电脑): beside the picture, the name, the kind, the bar where there is one, the room; folders, then places, each group under its title. */
  const tiles = (items: Item[], width: number): Plan => {
    const [cw, ch, gap, pad, head] = [264, 72, 6, 10, 30];
    const cols = Math.max(1, Math.floor((width - 2 * pad + gap) / (cw + gap)));
    const at: Plan['at'] = [];
    const marks: Plan['marks'] = [];
    let [y, col, last] = [pad, 0, ''];
    for (const item of items) {
      const g = folder(item) ? own.folders : own.locations;
      if (g !== last) {
        if (col) [y, col] = [y + ch + gap, 0];
        marks.push({ text: g, x: pad, y });
        [y, last] = [y + head, g];
      }
      at.push({ x: pad + col * (cw + gap), y });
      if (++col === cols) [y, col] = [y + ch + gap, 0];
    }
    const lines = (item: Item): string[] => [kindText(item), ...((r) => (r ? [r.text] : []))(!folder(item) && item.place && roomOf(own, item.place))];
    const fill: Plan['fill'] = (item) => {
      const r = !folder(item) && item.place ? roomOf(own, item.place) : null;
      const text = el('div');
      text.append(el('span', '', item.name), el('i', '', kindText(item)), ...(r ? [...(r.used === undefined ? [] : [meter(doc, r.used, r.text)]), el('i', '', r.text)] : []));
      return { parts: [text], title: [item.name, ...lines(item)].join('\n') };
    };
    return { cw, ch, icon: 40, cols, at, height: (col ? y + ch : y - gap) + pad, marks, sig: (item) => JSON.stringify([lines(item), item.place && roomOf(own, item.place)?.used]), fill };
  };
  /** A key that is the window's: where it goes, its address, its search, what it shows. */
  const key = (ev: KeyboardEvent): boolean => {
    const ctrl = ev.ctrlKey || ev.metaKey;
    const k = ev.key.toLowerCase();
    if (ev.altKey && ev.key === 'ArrowLeft') step(-1);
    // Backspace goes back; where the window has nowhere to go back to, up (no dead key in a window just opened).
    else if (ev.key === 'Backspace' && !ctrl) void (here > 0 ? step(-1) : above());
    else if (ev.altKey && ev.key === 'ArrowRight') step(1);
    else if (ev.altKey && ev.key === 'ArrowUp') above();
    else if ((ctrl && k === 'l') || (ev.altKey && k === 'd') || ev.key === 'F4') typeAddress();
    else if (ctrl && (k === 'f' || k === 'e')) shell.focus(search);
    else if (ctrl && k === 'h') (hidden = !hidden), render();
    else return false;
    return true;
  };
  const view = shell.createView(
    {
      dir: () => path,
      open: pick ? pick.open : (items) => shell.open(items, go),
      changed: () => (state(), pick?.changed()),
      pick,
      key,
      // An entry the box could say nothing of: why, in place of a time and a size it has none of.
      cells: (item) => {
        // Read-only: no free space (as its tile, roomOf()).
        if (pc) return [kindText(item), ...(!folder(item) && item.place?.free !== undefined && item.place.total ? [item.place.readOnly ? '' : sizeText(item.place.free), sizeText(item.place.total)] : ['', ''])];
        const size = item.entry && !item.dir ? sizeText(item.entry.size) : '';
        // One in the trash: where it was and when it went, in place of when it was changed.
        if (item.trashed) return [item.trashed.origin ? dirOf(item.trashed.origin) : own.unknown, item.trashed.date === null ? '' : timeText(time, item.trashed.date), typeText(item), size];
        return item.entry?.error ? ['', item.entry.error, ''] : [item.entry ? timeText(time, item.entry.mtimeMs) : '', typeText(item), size];
      },
      menu: () => [
        { label: own.view, items: viewMenu() },
        { label: own.sort, items: sortMenu() },
        null,
      ],
      plan: (items, width, layout) => (pc && layout === 'icons' ? tiles(items, width) : null),
    },
    viewEl,
  );

  /** What the buttons and the line at the bottom say of what is shown and chosen. */
  const state = (): void => {
    const sel = view.selection();
    const files = sel.filter((i) => i.entry);
    for (const b of [cut, copy, remove, erase]) b.disabled = !files.length;
    restore.disabled = !sel.some((i) => i.trashed?.origin);
    empty.disabled = !view.items().length && !query;
    rename.disabled = sel.length !== 1 || !sel[0].entry || !!sel[0].app;
    download.disabled = !files.some((i) => !i.dir);
    paste.disabled = !shell.clip.sources.length;
    back.disabled = here <= 0;
    forward.disabled = here >= history.length - 1;
    up.disabled = pc || bin;
    props.disabled = !sel.length;
    const n = view.items().length;
    count.textContent = [fill(own.items, { n }), listing?.truncated ? fill(own.truncated, { n: listing.entries.length }) : ''].filter(Boolean).join('  ');
    const bytes = files.reduce((sum, i) => sum + (i.dir ? 0 : i.entry!.size), 0);
    picked.textContent = sel.length ? `${fill(own.selected, { n: sel.length })}${files.some((i) => !i.dir) ? `  ${sizeText(bytes)}` : ''}` : '';
    heads.forEach((b) => {
      const on = sort.key === b.dataset.key;
      b.querySelector('svg')?.remove();
      if (on) b.append(glyph(doc, sort.desc ? 'descending' : 'ascending'));
      b.setAttribute('aria-sort', on ? (sort.desc ? 'descending' : 'ascending') : 'none');
    });
  };

  /** Shows the listing as it is now: its items, less those the search leaves out, in the order chosen. */
  const render = (): void => {
    if (bin) return renderBin();
    if (pc) return renderPc();
    const l = listing;
    if (!l) return;
    // A directory that is no more (removed, renamed, or one above it was): the nearest one above it that is (once this
    // listing is told), and a word of it.
    if (l.state === 'error' && (l.code === 'ENOENT' || l.code === 'ENOTDIR') && path !== '/') {
      const gone = path;
      lost ??= shell.name(gone);
      return queueMicrotask(() => path === gone && go(dirOf(gone), true));
    }
    if (lost !== null && l.state === 'ready') {
      shell.say(fill(own.gone, { name: lost, dir: shell.name(path) }));
      lost = null;
    }
    let items = shell.items(l, hidden);
    const shows = pick?.shows();
    if (shows) items = items.filter((i) => i.dir || shows(i));
    if (query) items = items.filter((i) => i.name.toLowerCase().includes(query));
    const note = l.state === 'loading' ? own.loading : l.state === 'error' ? [shell.why(l.code), l.error].filter(Boolean).join(' ') : query ? own.noMatch : own.empty;
    view.show(order(items), note);
    // The columns' names end where the rows do (a scroll bar takes its width of them).
    head.style.paddingInlineEnd = `${14 + viewEl.offsetWidth - viewEl.clientWidth}px`;
    state();
  };

  /** By the column chosen: a directory has no size to go by, a launcher's type is its own; in the trash, where it was and when it went; This PC's places, what they are stored on and their room (given in their order by name). */
  const order = (items: Item[]): Item[] => {
    const by = { ...BY, origin: (i: Item) => i.trashed?.origin ?? '', deleted: (i: Item) => i.trashed?.date ?? 0, kind: kindText, free: (i: Item) => i.place?.free ?? -1, total: (i: Item) => i.place?.total ?? -1 }[sort.key];
    return shell.sort(items, sort.desc, by);
  };
  /**
   * This PC: the home directory and the desktop, then the box's file system and what is mounted (the home directory too
   * where it is a mount: by a key of its own, the folder's path and a slash), each group in the order chosen.
   */
  const renderPc = (): void => {
    const all = shell.places();
    const of = (kinds: string[]): Item[] => all.filter((p) => kinds.includes(p.kind)).map((p) => ({ path: p.kind === 'mount' && p.path === shell.home ? `${p.path}/` : p.path, name: (p.kind === 'mount' && p.name) || shell.name(p.path), dir: true, place: p }));
    let items = [...order(of(['home', 'desktop'])), ...order(of(['root', 'mount']))];
    if (query) items = items.filter((i) => i.name.toLowerCase().includes(query));
    view.show(items, query ? own.noMatch : '');
    head.style.paddingInlineEnd = `${14 + viewEl.offsetWidth - viewEl.clientWidth}px`;
    state();
  };
  /** The room of This PC's places read again, at most every ROOM_MS, while it is in sight; no timer otherwise. */
  const sight = (): void => roomAgain.set(pc && inSight && doc.visibilityState === 'visible');
  doc.addEventListener('visibilitychange', sight);
  /** Shows what is in the trash, less those the search leaves out. */
  const renderBin = (): void => {
    let items = Array.isArray(binned) ? binned : [];
    if (query) items = items.filter((i) => i.name.toLowerCase().includes(query));
    const note = binned === null ? own.loading : binned instanceof Error ? binned.message : query ? own.noMatch : own.binEmpty;
    view.show(order(items), note);
    head.style.paddingInlineEnd = `${14 + viewEl.offsetWidth - viewEl.clientWidth}px`;
    state();
  };

  /**
   * Reads what is in the trash (readBin()) each time its directory changes, from now on (one reading at a time; an Error:
   * it could not be read). Returns what ends it.
   */
  const watchBin = (): (() => void) => {
    let [over, reading, again] = [false, false, false];
    const read = async (): Promise<void> => {
      if (reading) return void (again = true);
      reading = true;
      const got = await readBin(shell.files, shell.trash.putting, said).catch((err: Error) => err);
      reading = false;
      if (over) return;
      binned = got;
      render();
      if (again) {
        again = false;
        void read();
      }
    };
    const off = shell.dirs.watch(BIN, (l) => l.state !== 'loading' && void read());
    return () => {
      over = true;
      off();
    };
  };
  const said: InfoCache = new Map();

  /** Shows directory `to` from now on (the way back is the caller's); nothing once the window is gone (what comes late watches nothing). */
  const show = (to: string): void => {
    if (gone) return;
    stop?.();
    stop = null;
    // Into the trash or This PC or out of them: its columns, its commands, its order (the newest gone first), its layout.
    if ((to === BIN) !== bin || (to === COMPUTER) !== pc || !heads.length) {
      bin = to === BIN;
      pc = to === COMPUTER;
      root.classList.toggle('bin', bin);
      root.classList.toggle('pc', pc);
      sort = bin ? { key: 'deleted', desc: true } : { key: 'name', desc: false };
      columns();
      commands();
      setLayout(layouts[pc ? 'pc' : 'dir']);
    }
    sight();
    path = to;
    search.value = query = '';
    listing = null;
    viewEl.scrollTop = 0;
    search.placeholder = fill(own.search, { name: shell.name(path) });
    h.went(path, shell.name(path));
    crumbs();
    marks();
    binned = null;
    stop = bin
      ? watchBin()
      : pc
        ? shell.onPlaces(() => pc && render())
        : shell.dirs.watch(to, (l) => {
          if (path !== to) return;
          listing = l;
          render();
        });
    if (pc) render();
    state();
  };
  /** Goes to directory `to` (or This PC); `replace`: in place of where it is in the way back (a directory that went). Where it is already: read again. */
  const go = (to: string, replace = false): void => {
    if (to !== COMPUTER) to = plainPath(to);
    if (to === path && stop) return pc ? void shell.room().then(() => pc && render(), () => {}) : view.act('refresh');
    if (replace && here >= 0) history[here] = to;
    else {
      lost = null;
      history.splice(here + 1);
      here = history.push(to) - 1;
    }
    show(to);
  };
  /** One back or forward on the way it came. */
  const step = (by: number): void => {
    const to = history[here + by];
    if (to === undefined) return;
    here += by;
    show(to);
  };

  root.append(nav, cmd, body, status, ...(pick ? [pick.foot] : []));
  shell.own(root);
  // A press anywhere in it: the window's, which is raised and has the keyboard; one on nothing of its own (the bars' gaps) gives the view the keyboard.
  root.addEventListener(
    'pointerdown',
    (ev) => {
      h.activate();
      const on = ev.target as Element;
      if (!on.closest('button, input, select, .fv')) {
        ev.preventDefault();
        view.focus();
      }
    },
    true,
  );
  // The window's keys from its bars too; those from the view came through it already (by the event's path: the item a key
  // was on may be out of the view by now, the directory changed under it).
  root.addEventListener('keydown', (ev) => !(ev.target instanceof HTMLInputElement) && !ev.composedPath().includes(view.el) && key(ev) && ev.preventDefault());
  root.addEventListener('contextmenu', (ev) => !(ev.target instanceof HTMLInputElement) && ev.preventDefault());
  const offPlaces = shell.onPlaces(places);
  const offClip = shell.clip.on(state);
  // Narrow: the date and the type go; narrower: the places and the search too.
  const sized = new ResizeObserver(() => {
    root.classList.toggle('narrow', root.clientWidth < 600);
    root.classList.toggle('slim', root.clientWidth < 430);
    // The end of the address is what shows of one that has no room.
    addr.scrollLeft = addr.scrollWidth;
  });
  sized.observe(root);
  const layout = (w: ScreenWindow, whole: boolean): void => {
    inSight = !w.hidden;
    sight();
    Object.assign(root.style, { left: `${whole ? 0 : w.x}px`, top: `${whole ? 0 : w.y}px`, width: `${w.width}px`, height: `${w.height}px` });
    root.classList.toggle('focused', w.info.focused);
  };
  h.box.append(root);
  layout(h.window, h.whole);
  places();
  setLayout('details');
  path = '';
  if (!pick) go(h.path);

  return {
    el: root,
    view,
    path: () => path,
    go,
    render,
    layout,
    focus: () => view.focus(),
    remove() {
      gone = true;
      stop?.();
      roomAgain.set(false);
      doc.removeEventListener('visibilitychange', sight);
      offPlaces();
      offClip();
      sized.disconnect();
      view.remove();
      root.remove();
    },
  };
}

/** The properties of `items` over everything, in `layer` (props.ts): what the file layer shows them by. */
export const properties = (shell: FileShell, layer: HTMLElement, items: Item[]): void => showProperties(shell, windowWords(shell.lang), layer, items);

/** One of the shell's own small buttons, a picture with its name for what reads the page aloud and for a pointer. */
export function tool(doc: Document, name: keyof typeof GLYPHS, label: string, run: () => void): HTMLButtonElement {
  const b = Object.assign(doc.createElement('button'), { className: 'fw-b', type: 'button', title: label });
  b.setAttribute('aria-label', label);
  b.append(glyph(doc, name));
  b.addEventListener('click', run);
  return b;
}

/**
 * Asks `text` (`detail` under it) before something goes for good (FileShell.ask), in `layer`: `answers`, the first
 * marked and with the keyboard, then Cancel. The answer's index; -1 for Cancel or Escape. The keyboard goes back where it was.
 */
export function ask(shell: FileShell, layer: HTMLElement, text: string, detail: string, answers: string[]): Promise<number> {
  const doc = layer.ownerDocument;
  const el = (tag: string, cls = '', text = ''): HTMLElement => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  return new Promise((resolve) => {
    const before = shell.root.activeElement as HTMLElement | null;
    const shade = el('div', 'f-shade');
    const dialog = el('div', 'f-dialog');
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', text);
    const buttons = [...answers, shell.words.cancel].map((label, i) => Object.assign(el('button', i ? 'f-btn' : 'f-btn primary', label), { type: 'button' }));
    const foot = el('footer');
    foot.append(...buttons);
    dialog.append(el('p', '', text), el('small', '', detail), foot);
    shade.append(dialog);
    const done = (answer: number): void => {
      shade.remove();
      if (before?.isConnected) shell.focus(before);
      resolve(answer);
    };
    buttons.forEach((b, i) => b.addEventListener('click', () => done(i < answers.length ? i : -1)));
    shade.addEventListener('pointerdown', (ev) => ev.target === shade && ev.preventDefault());
    shade.addEventListener('keydown', (ev) => {
      // The keys are the question's own while it is asked: Escape is the last answer (cancel); Tab and the arrows go between the buttons.
      ev.stopPropagation();
      const at = buttons.indexOf(shell.root.activeElement as HTMLButtonElement);
      if (ev.key === 'Escape') done(-1);
      else if (ev.key === 'Tab') return round(shell, dialog, ev);
      else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') buttons[(at + (ev.key === 'ArrowLeft' ? buttons.length - 1 : 1)) % buttons.length].focus({ preventScroll: true });
      else return;
      ev.preventDefault();
    });
    layer.append(shade);
    buttons[0].focus({ preventScroll: true });
  });
}

/**
 * Tab (Shift+Tab) in the modal `root`: round what takes the keyboard in it, never out of it (to the windows behind, out
 * of a frame). From `root` itself, or from outside it, to its first (last).
 */
export function round(shell: FileShell, root: HTMLElement, ev: KeyboardEvent): void {
  const all = [...root.querySelectorAll<HTMLElement>('button, input, select, .fv')].filter((e) => !(e as HTMLButtonElement).disabled && e.tabIndex >= 0 && e.getClientRects().length > 0);
  const [first, last] = ev.shiftKey ? [all.at(-1), all[0]] : [all[0], all.at(-1)];
  const at = shell.root.activeElement;
  if (!first || (at !== last && at !== root && root.contains(at))) return;
  ev.preventDefault();
  shell.focus(first);
}

/**
 * A dialog of the shell's own over everything, in `layer` (the preview, the properties), named `label`: `head` in its
 * title bar before its close button; Escape, a press beside it or that button closes it, and the keyboard goes back
 * where it was. The browser's own menu only on what `menu` lets have it (text to copy). `open()`: not closed yet.
 */
export function overlay(shell: FileShell, layer: HTMLElement, cls: string, label: string, head: Node[], menu: (at: Element) => boolean): { dialog: HTMLElement; close(): void; open(): boolean } {
  const doc = layer.ownerDocument;
  const before = shell.root.activeElement as HTMLElement | null;
  const shade = Object.assign(doc.createElement('div'), { className: `f-shade fw-pre ${cls}`.trim() });
  const dialog = Object.assign(doc.createElement('div'), { className: 'f-dialog', tabIndex: -1 });
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', label);
  let open = true;
  const close = (): void => {
    if (!open) return;
    open = false;
    shade.remove();
    if (before?.isConnected) shell.focus(before);
  };
  const bar = doc.createElement('header');
  bar.append(...head, tool(doc, 'close', windowWords(shell.lang).close, close));
  dialog.append(bar);
  shade.append(dialog);
  // The press beside it does not take the keyboard from where it goes back to.
  shade.addEventListener('pointerdown', (ev) => ev.target === shade && (ev.preventDefault(), close()));
  shade.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') close();
    else if (ev.key === 'Tab') round(shell, dialog, ev);
  });
  shade.addEventListener('contextmenu', (ev) => (ev.target instanceof Element && menu(ev.target)) || ev.preventDefault());
  layer.append(shade);
  // The keyboard on the dialog itself (Escape closes it), no button of it marked.
  dialog.focus({ preventScroll: true });
  return { dialog, close, open: () => open };
}

/** Downloads the files of `items` (FileShell.download()); a folder is said to be none to download. */
export function download(shell: FileShell, layer: HTMLElement, items: Item[]): void {
  const list = items.filter((i) => i.entry && !i.dir).map((i) => ({ path: i.path, size: i.entry!.size }));
  if (items.some((i) => i.dir)) shell.say(windowWords(shell.lang).noFolderDownload);
  if (list.length) shell.ops.download(list, layer);
}

/**
 * Shows `item` (a file no application opens) over everything, in `layer`: a picture drawn from its bytes (a canvas,
 * no larger than it is shown; an SVG as an image of a data: URL, which runs nothing; one too large to decode is only
 * said to be), a text as text (its first TEXT_MAX bytes); a file named as a text that is none, or one whose name does
 * not say what it is and whose start is no text, is downloaded. Escape, a press beside it or its button closes it.
 */
export function preview(shell: FileShell, layer: HTMLElement, item: Item): void {
  const doc = layer.ownerDocument;
  const words = shell.words;
  const own = windowWords(shell.lang);
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => Object.assign(doc.createElement(tag), cls && { className: cls }, text && { textContent: text });
  const body = el('div', 'body', own.loading);
  const note = el('div', 'note');
  const { dialog, close, open: shown } = overlay(shell, layer, '', item.name, [el('strong', '', item.name), tool(doc, 'download', words.download, () => shell.download([item]))], (at) => at instanceof HTMLPreElement);
  dialog.append(body, note);

  /** Says `text` in place of the content (it cannot be shown: the buttons above still download it). */
  const say = (text: string): void => {
    body.classList.add('said');
    body.replaceChildren(text);
  };
  const picture = async (): Promise<void> => {
    const { mime } = shell.typeOf(item.name);
    const room = layer.getBoundingClientRect();
    const fit = (w: number, h: number): number => Math.min(1, (room.width - 96) / w, (room.height - 150) / h);
    // The file's own size, a link followed (a listing says a link's own).
    const fileSize = (await shell.files.stat(item.path)).size;
    if (mime === 'image/svg+xml') {
      // Not drawn from a Blob everywhere (createImageBitmap takes none in Firefox): as an image of its own text, which runs no script.
      const blob = fileSize > SVG_MAX ? null : await shell.files.blob(item.path, mime);
      if (!blob || !shown()) return void (shown() && say(own.tooLarge));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const img = el('img');
      img.alt = item.name;
      img.src = `data:image/svg+xml;base64,${btoa(s)}`;
      await img.decode();
      // A small one larger (it is drawn from its shapes), a large one to fit.
      const [w, h] = [img.naturalWidth || 300, img.naturalHeight || 150];
      const k = Math.min((room.width - 96) / w, (room.height - 150) / h, Math.max(1, 256 / Math.max(w, h)));
      img.width = Math.max(1, Math.round(w * k));
      img.height = Math.max(1, Math.round(h * k));
      return body.replaceChildren(img);
    }
    // How large it is, by what its file says at its start: one too large to decode is not read at all.
    const head = await shell.files.read(item.path, 0, TEXT_MAX);
    const size = pictureSize(head) ?? (mime === 'image/jpeg' ? await jpegSize((at, n) => (at + n <= head.length ? Promise.resolve(head.subarray(at, at + n)) : shell.files.read(item.path, at, n))) : null);
    if (size) note.textContent = `${size[0]} × ${size[1]}`;
    if (fileSize > PICTURE_MAX || (size && size[0] * size[1] > PIXELS_MAX)) return say(own.tooLarge);
    const blob = await shell.files.blob(item.path, mime ?? '');
    if (!blob || !shown()) return;
    // Decoded no larger than it is shown: a large picture is sampled down as it is decoded (by its width alone: the
    // file's width may be its height once it is turned as the camera says), not kept whole.
    const dpr = devicePixelRatio || 1;
    const wide = size ? Math.ceil(size[0] * fit(size[0], size[1]) * dpr) : 0;
    const bitmap = await (wide && wide < size![0] ? createImageBitmap(blob, { resizeWidth: wide, resizeQuality: 'high' }).catch(() => createImageBitmap(blob)) : createImageBitmap(blob));
    // Its own size: the file's, turned where the bitmap is; the bitmap's where the file did not say.
    const turned = size !== null && size[0] > size[1] !== bitmap.width > bitmap.height;
    const [w, h] = !size ? [bitmap.width, bitmap.height] : turned ? [size[1], size[0]] : size;
    const k = fit(w, h);
    // In the content's flow, which sizes the frame around it (the screen's own canvases are placed by hand: .fw-pre canvas).
    const canvas = el('canvas');
    canvas.width = Math.max(1, Math.min(bitmap.width, Math.round(w * k * dpr)));
    canvas.height = Math.max(1, Math.round((canvas.width * h) / w));
    canvas.style.width = `${Math.max(1, Math.round(w * k))}px`;
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    note.textContent = `${w} × ${h}`;
    bitmap.close();
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', item.name);
    body.replaceChildren(canvas);
  };
  const show = async (): Promise<void> => {
    const kind = shell.previewOf(item.name);
    if (kind === 'image') return picture().catch(() => say(own.cannotShow));
    // A text by its name, or a file whose name does not say: looked at first. What is no text is downloaded, not shown as one.
    const bytes = kind === 'download' ? null : await shell.files.read(item.path, 0, TEXT_MAX);
    const more = bytes !== null && bytes.byteLength >= TEXT_MAX;
    const text = bytes && textOf(bytes, shell.lang, kind === 'sniff', more);
    if (text === null) {
      close();
      return shell.download([item]);
    }
    if (!shown()) return;
    // A text has its lines' room whatever it holds; a picture's frame is as large as the picture.
    dialog.classList.add('wide');
    body.replaceChildren(el('pre', '', text || ' '));
    note.textContent = more && (item.entry?.size ?? 0) > TEXT_MAX ? fill(own.firstPart, { n: TEXT_MAX >> 10 }) : '';
  };
  show().catch((err) => {
    close();
    shell.fail(err);
  });
}
