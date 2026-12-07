// The view of the desktop's files (docs/desktop.md 文件窗口): the one thing the desktop and a file window both are. It
// shows items (model.ts) as icons or as rows of details, each a button with its picture and name, placed by index (only
// those in sight are in the document, so a directory of ten thousand scrolls as one of ten); and it is where what is
// done to them is done, by the same presses, keys and menus in both: choosing (a press, Ctrl, Shift, a band drawn
// over them, Ctrl+A), opening, renaming in place, the clipboard, removing, dragging out and taking drops. The desktop's
// is filled column by column and does not scroll: what has no room is behind one last tile.

import { sourceOf, type Item } from './model.ts';
import type { Source } from './ops.ts';
import type { FileShell, MenuItem } from './shell.ts';
import { BIN, COMPUTER } from '../home.ts';
import { fill, notepadWords } from './words.ts';

export type ViewLayout = 'icons' | 'details';

/** What the view does when asked (a key, a menu, a file window's buttons): the same thing whoever asks. */
export type ViewAct = 'open' | 'cut' | 'copy' | 'paste' | 'rename' | 'remove' | 'erase' | 'undo' | 'download' | 'upload' | 'newFolder' | 'newFile' | 'selectAll' | 'refresh' | 'properties';

export interface ViewHost {
  /** The desktop's: icons column by column, no scrolling, a tile for what has no room. */
  desktop?: true;
  /** The directory what is pasted, made or dropped here goes into. */
  dir(): string;
  /** Its name for what reads the page aloud (by default the directory's). */
  label?(): string;
  /** Opens `items` (a double press, Enter). */
  open(items: Item[]): void;
  /** What is chosen, or shown, changed. */
  changed?(): void;
  /** A key the view has no use for itself (a file window's: back, up, its address); true: taken. */
  key?(ev: KeyboardEvent): boolean;
  /** The cells of an item's row after its name, in the details. */
  cells?(item: Item): string[];
  /** Whether an item shows as starting (a launcher whose program has no window yet). */
  busy?(item: Item): boolean;
  /** More of the menu on the view itself (not on an item): before the view's own entries. */
  menu?(): MenuItem[];
  /** A file chooser's (picker.ts): what can be chosen (the rest is dimmed), one at most but `many`; it takes no drops and gives no drags. */
  pick?: { can(item: Item): boolean; many: boolean };
  /** The desktop's: the cell of each of `items` (down the columns: column × rows + row) in a grid of `cols` × `rows` that has room for all. */
  spots?(items: Item[], cols: number, rows: number): number[];
  /** The desktop's: `items` dragged onto its blank, the one held let go at (`x`, `y`) of the grid `at` (its cells' size, the room around and between them). */
  put?(items: Item[], held: Item, x: number, y: number, at: Grid): void;
  /** Lays `items` out itself in a view `width` wide, and draws each (This PC's tiles in groups): null, the usual grid. */
  plan?(items: Item[], width: number, layout: ViewLayout): Plan | null;
}

/** A view's grid: how many cells across and down, their size, the room around them and between them, the pictures' size. */
export type Grid = { cols: number; rows: number; cw: number; ch: number; padX: number; padY: number; gap: number; icon: number };

/** Items laid out by their host (ViewHost.plan): all of them in the document, where it puts them. */
export interface Plan {
  /** A cell's size, its picture's, and how many are in a row (where the arrow keys go). */
  cw: number;
  ch: number;
  icon: number;
  cols: number;
  /** Where each item is, in the order given, and how tall all of it is. */
  at: { x: number; y: number }[];
  height: number;
  /** Words among them (a group's title): not options, not read aloud (each item is still one of the list's options). */
  marks: { text: string; x: number; y: number }[];
  /** What, changed, draws an item's element again; what it holds after its picture (its name first, a span), and what a pointer on it says. */
  sig(item: Item): string;
  fill(item: Item): { parts: Node[]; title: string };
}

export interface View {
  /** Its element: what scrolls, takes drops into dir(), and has the keyboard when no item has. */
  readonly el: HTMLElement;
  readonly host: ViewHost;
  /** Shows `items`, in this order; `note`: what to say where there are none. What was chosen stays chosen where it still is. */
  show(items: Item[], note?: string): void;
  /** The items shown (the desktop's: those that have room, and the tile for the rest). */
  items(): readonly Item[];
  layout(to?: ViewLayout): ViewLayout;
  selection(): Item[];
  /** Chooses the items at `paths` (those shown; when they come, if they are not yet), the first with the keyboard's mark. */
  select(paths: string[]): void;
  act(what: ViewAct): void;
  /** Starts renaming the item at `path` in place (when it comes, if it is not shown yet). */
  rename(path: string): void;
  /** Gives it the keyboard (the item with the mark, else itself). */
  focus(): void;
  /** Whether the keyboard is in it. */
  focused(): boolean;
  /** Draws again what is not the items' own: those cut (the clipboard), those starting. */
  redraw(): void;
  remove(): void;
}

/** How far a press moves before it drags, in CSS pixels; two presses this close in time and place are a double press. */
const SLOP = 5;
const DOUBLE_MS = 500;
/** How long typed letters are taken as one name's start. */
const TYPE_MS = 800;
/** Rows drawn beyond those in sight, each way. */
const OVERSCAN = 3;
/** A key of an input method's: while it composes, or (keyCode 229) the one that starts or, in Safari, ends it. */
const composing = (ev: KeyboardEvent): boolean => ev.isComposing || ev.keyCode === 229;
/** The most items the desktop draws (the rest are behind its last tile). */
export const DESK_MAX = 256;

/** The view in `el` (which the caller put on the page). */
export function createView(shell: FileShell, host: ViewHost, el: HTMLElement): View {
  const doc = el.ownerDocument;
  const words = shell.words;
  const desk = host.desktop === true;
  el.classList.add('fv');
  el.tabIndex = -1;
  // What reads the page aloud: a list of options, several of which can be chosen (its name is the directory's: show()).
  el.setAttribute('role', 'listbox');
  el.setAttribute('aria-multiselectable', 'true');
  const box = doc.createElement('div');
  box.className = 'fv-items';
  box.setAttribute('role', 'presentation');
  if (host.label) el.setAttribute('aria-label', host.label());
  const noteEl = doc.createElement('div');
  noteEl.className = 'fv-note';
  noteEl.hidden = true;
  el.append(box, noteEl);
  shell.own(el);

  /** What was given (all of it), and what is laid out: the same, but on the desktop, which has room for so many. */
  let all: Item[] = [];
  let list: Item[] = [];
  let at = new Map<string, number>();
  /** The desktop's: the cell of each item laid out (where its host puts them; null: in their order). */
  let cells: number[] | null = null;
  let layout: ViewLayout = desk ? 'icons' : 'details';
  const chosen = new Set<string>();
  /** The item the keyboard is at (the one Tab comes to), and where a range chosen with Shift starts. */
  let cursor: string | null = null;
  let anchor: string | null = null;
  /** Paths to choose, and one to rename, once the listing has them (what an operation just made). */
  let wanted: string[] | null = null;
  let renameWhenShown: string | null = null;
  const drawn = new Map<string, { el: HTMLButtonElement; sig: string }>();
  const itemOf = new WeakMap<Element, Item>();
  let geo: Grid = { cols: 1, rows: 1, cw: 0, ch: 0, padX: 0, padY: 0, gap: 0, icon: 48 };
  /** The host's layout of the items (ViewHost.plan), where it has one. */
  let plan: Plan | null = null;

  const details = (): boolean => layout === 'details';

  /**
   * The grid for the element's size now, and what is laid out in it of `all`: all of it, but on the desktop, where it is
   * what has room, the last tile standing for the rest.
   */
  const arrange = (): void => {
    const w = el.clientWidth;
    const h = el.clientHeight;
    list = all;
    cells = null;
    if (desk) {
      const icon = parseFloat(getComputedStyle(el).getPropertyValue('--h5box-icon-size')) || 48;
      const [cw, ch, gap, pad] = [icon + 42, icon + 46, 4, 10];
      const rows = Math.max(1, Math.floor((h - 2 * pad + gap) / (ch + gap)));
      geo = { cols: Math.max(1, Math.floor((w - 2 * pad + gap) / (cw + gap))), rows, cw, ch, padX: pad, padY: pad, gap, icon };
      const room = Math.min(DESK_MAX, geo.cols * geo.rows);
      if (all.length > room) {
        const n = all.length - (room - 1);
        list = [...all.slice(0, Math.max(0, room - 1)), { path: `${host.dir()}/\0more`, name: fill(words.more, { n }), dir: false, more: n }];
      } else if (host.spots) {
        // Where the host puts each, in that order (what reads the page aloud, the keys go by it).
        const c = host.spots(all, geo.cols, geo.rows);
        const order = all.map((_, i) => i).sort((a, b) => c[a] - c[b]);
        list = order.map((i) => all[i]);
        cells = order.map((i) => c[i]);
      }
    } else if (details()) {
      geo = { cols: 1, rows: list.length, cw: Math.max(0, w - 8), ch: 30, padX: 4, padY: 2, gap: 0, icon: 20 };
    } else {
      const [cw, ch, gap, pad] = [98, 100, 2, 8];
      const cols = Math.max(1, Math.floor((w - 2 * pad + gap) / (cw + gap)));
      geo = { cols, rows: Math.ceil(list.length / cols), cw, ch, padX: pad, padY: pad, gap, icon: 48 };
    }
    plan = desk ? null : (host.plan?.(list, w, layout) ?? null);
    if (plan) geo = { ...geo, cols: plan.cols, rows: Math.ceil(list.length / plan.cols), cw: plan.cw, ch: plan.ch, icon: plan.icon };
    at = new Map(list.map((item, i) => [item.path, i]));
  };

  /** Where item `i` goes, in the items' box. */
  const place = (i: number): { x: number; y: number } => {
    if (plan) return plan.at[i];
    const k = cells?.[i] ?? i;
    const [col, row] = desk ? [Math.floor(k / geo.rows), k % geo.rows] : [i % geo.cols, Math.floor(i / geo.cols)];
    return { x: geo.padX + col * (geo.cw + geo.gap), y: geo.padY + row * (geo.ch + geo.gap) };
  };

  /** What an item's element shows: drawn again only when this changes (its cells in the details; its picture's kind). */
  const signature = (i: Item): string => [layout, i.name, i.dir, i.app?.id, i.app?.icon, i.app?.comment, i.place?.kind, i.more, i.system?.icon, ...(plan ? [plan.sig(i)] : details() ? (host.cells?.(i) ?? []) : [])].join('\n');

  const fillIn = (b: HTMLButtonElement, item: Item): void => {
    const name = doc.createElement('span');
    name.textContent = item.name;
    const cells = details() && host.cells ? host.cells(item) : [];
    const own = plan?.fill(item);
    b.replaceChildren(shell.picture(item, geo.icon), ...(own ? own.parts : [name, ...cells.map((text) => Object.assign(doc.createElement('i'), { textContent: text }))]));
    b.title = own?.title ?? item.app?.comment ?? item.name;
    // A directory takes what is dropped on it (not one in the trash); a launcher opens files dropped on it.
    const dropOk = !item.trashed && !host.pick;
    if (dropOk && item.dir) b.dataset.drop = item.place?.path ?? item.path;
    else delete b.dataset.drop;
    if (dropOk && item.app) b.dataset.app = item.app.id;
    else delete b.dataset.app;
  };

  /** Each drawn item's marks: chosen, cut, starting; the one the keyboard is at. */
  const mark = (): void => {
    const stop = cursor !== null && at.has(cursor) ? cursor : (list[0]?.path ?? null);
    for (const [path, d] of drawn) {
      const b = d.el;
      const item = itemOf.get(b)!;
      b.classList.toggle('selected', chosen.has(path));
      b.setAttribute('aria-selected', String(chosen.has(path)));
      b.classList.toggle('cut', shell.clip.has(path));
      const busy = host.busy?.(item) === true;
      b.classList.toggle('starting', busy);
      if (busy) b.setAttribute('aria-busy', 'true');
      else b.removeAttribute('aria-busy');
      if (host.pick) b.setAttribute('aria-disabled', String(!host.pick.can(item)));
      if (path === cursor) b.setAttribute('aria-current', 'true');
      else b.removeAttribute('aria-current');
      b.tabIndex = path === stop ? 0 : -1;
    }
    // With no item to stop at, Tab comes to the view itself.
    el.tabIndex = stop === null ? 0 : -1;
  };

  let drawing = 0;
  /** Puts the items in sight into the document, at their places, and takes out those no longer in sight. */
  const draw = (): void => {
    drawing = 0;
    arrange();
    const step = geo.ch + geo.gap;
    box.style.height = desk ? '' : `${plan ? plan.height : geo.padY * 2 + Math.max(0, geo.rows * step - geo.gap)}px`;
    el.style.setProperty('--cw', `${geo.cw}px`);
    el.style.setProperty('--ch', `${geo.ch}px`);
    el.style.setProperty('--is', `${geo.icon}px`);
    const want = new Map<string, number>();
    let [first, last] = [0, list.length - 1];
    if (!desk && !plan) {
      first = Math.max(0, (Math.floor((el.scrollTop - geo.padY) / step) - OVERSCAN) * geo.cols);
      last = Math.min(list.length - 1, (Math.floor((el.scrollTop + el.clientHeight - geo.padY) / step) + OVERSCAN + 1) * geo.cols - 1);
    }
    for (let i = first; i <= last; i++) want.set(list[i].path, i);
    // Always there: the item the keyboard is at (it may have the focus), and the first (where Tab stops with none).
    if (cursor !== null && at.has(cursor)) want.set(cursor, at.get(cursor)!);
    if (list.length) want.set(list[0].path, 0);
    // An item that goes with the keyboard on it (its file went, the view shows another directory): the view keeps the keyboard.
    let keep = false;
    for (const [path, d] of drawn) {
      if (want.has(path)) continue;
      keep ||= d.el === shell.root.activeElement;
      d.el.remove();
      drawn.delete(path);
    }
    if (keep) shell.focus(el);
    for (const [path, i] of want) {
      const item = list[i];
      let d = drawn.get(path);
      if (!d) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = 'icon';
        b.setAttribute('role', 'option');
        drawn.set(path, (d = { el: b, sig: '' }));
        box.append(b);
      }
      itemOf.set(d.el, item);
      const sig = signature(item);
      if (d.sig !== sig) {
        d.sig = sig;
        fillIn(d.el, item);
      }
      const p = place(i);
      d.el.style.transform = `translate(${p.x}px, ${p.y}px)`;
    }
    // In the document in the order shown (what reads the page aloud goes by it): the one with the keyboard stays where it
    // is (moved, it would lose the keyboard), those that go before it are put before it, the rest after.
    const els = [...want].sort((a, b) => a[1] - b[1]).map(([path]) => drawn.get(path)!.el);
    const fixed = Math.max(0, els.indexOf(shell.root.activeElement as HTMLButtonElement));
    for (let i = fixed - 1; i >= 0; i--) if (els[i].nextElementSibling !== els[i + 1]) box.insertBefore(els[i], els[i + 1]);
    for (let i = fixed + 1; i < els.length; i++) if (els[i].previousElementSibling !== els[i - 1]) els[i - 1].after(els[i]);
    // The host's words among them (ViewHost.plan): on the page, not options.
    for (const t of box.querySelectorAll('.fv-group')) t.remove();
    for (const m of plan?.marks ?? []) {
      const t = Object.assign(doc.createElement('h6'), { className: 'fv-group', textContent: m.text });
      t.setAttribute('aria-hidden', 'true');
      t.style.transform = `translate(${m.x}px, ${m.y}px)`;
      box.append(t);
    }
    mark();
  };
  const later = (): void => void (drawing ||= requestAnimationFrame(draw));

  const tell = (): void => {
    // A chooser's: only what it can choose, and one but where it chooses many (the one with the keyboard's mark, else the last).
    const p = host.pick;
    if (p) for (const path of chosen) if (!p.can(list[at.get(path)!]) || (!p.many && chosen.size > 1 && path !== cursor)) chosen.delete(path);
    mark();
    host.changed?.();
  };

  /** Chooses exactly `paths`; the keyboard's mark (and the range's start) at `to`. */
  const choose = (paths: Iterable<string>, to: string | null): void => {
    chosen.clear();
    for (const p of paths) if (at.has(p)) chosen.add(p);
    cursor = anchor = to;
    tell();
  };

  /** Chooses from the range's start to `path`, in the order shown. */
  const range = (path: string): void => {
    const a = at.get(anchor ?? '') ?? at.get(path)!;
    const b = at.get(path)!;
    chosen.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) chosen.add(list[i].path);
    cursor = path;
    tell();
  };

  /** Scrolls so that item `i` is in sight. */
  const reveal = (i: number): void => {
    if (desk) return;
    const y = place(i).y;
    if (y < el.scrollTop) el.scrollTop = y - geo.padY;
    else if (y + geo.ch > el.scrollTop + el.clientHeight) el.scrollTop = y + geo.ch + geo.padY - el.clientHeight;
  };

  /** The keyboard to the item at `path` (drawn first, if out of sight). */
  const focusAt = (path: string): void => {
    const i = at.get(path);
    if (i === undefined) return shell.focus(el);
    reveal(i);
    draw();
    shell.focus(drawn.get(path)!.el);
  };

  const selection = (): Item[] => list.filter((i) => chosen.has(i.path));
  /** What an operation takes of the selection: files and directories of the box (launchers as their files), not places, not the last tile. */
  const sources = (): Source[] => selection().filter((i) => i.entry).map(sourceOf);
  /** Opens what is chosen (not what is in the trash, which is restored first). */
  const opens = (items: Item[]): void => {
    const list = items.filter((i) => !i.trashed);
    if (list.length) host.open(list);
  };

  // --- renaming in place ---
  let renaming: { path: string; end(commit: boolean): void } | null = null;
  const rename = (path: string): void => {
    const item = list[at.get(path) ?? -1];
    if (!item) return void (renameWhenShown = path);
    // A launcher shows its application's name, a place its own: neither is the name of a file here.
    if (!item.entry || item.app || item.trashed || renaming) return;
    choose([path], path);
    reveal(at.get(path)!);
    draw();
    const it = drawn.get(path)!.el;
    const label = it.querySelector('span')!;
    const input = doc.createElement('textarea');
    input.className = 'fv-rename';
    input.value = item.name;
    input.spellcheck = false;
    input.setAttribute('aria-label', words.rename);
    // In the details: from the name on, as wide as it (to the row's end), one line. An icon's: over its label, as wide
    // and wrapped as that (its text where the label's is), as many lines as it takes.
    const row = details();
    const [r, t, b] = [label, it, box].map((e) => e.getBoundingClientRect());
    const left = row ? r.left - b.left - 5 : t.left - b.left - 1;
    const s = input.style;
    Object.assign(s, { left: `${left}px`, top: `${r.top - b.top - 3}px`, width: `${t.width + 2}px`, whiteSpace: row ? 'pre' : '' });
    const fit = (): void => {
      if (row) {
        s.width = '0';
        s.width = `${Math.min(input.scrollWidth + 12, t.right - b.left - left)}px`;
      }
      s.height = '0';
      s.height = `${input.scrollHeight + 2}px`;
    };
    input.addEventListener('input', () => {
      // A name is one line: what is pasted in lines, with spaces.
      const c = input.selectionStart;
      if (input.value.includes('\n')) {
        input.value = input.value.replace(/\n/g, ' ');
        input.setSelectionRange(c, c);
      }
      fit();
    });
    label.style.visibility = 'hidden';
    box.append(input);
    fit();
    let over = false;
    const end = (commit: boolean): void => {
      if (over) return;
      over = true;
      renaming = null;
      const name = input.value.trim();
      const had = input === shell.root.activeElement;
      input.remove();
      label.style.visibility = '';
      if (had) focusAt(path);
      if (!commit || name === item.name) return;
      shell.ops.rename(path, name).then((to) => select([to]), (err) => shell.fail(err));
    };
    renaming = { path, end };
    input.addEventListener('keydown', (ev) => {
      if (composing(ev)) return;
      if (ev.key === 'Enter') end(true);
      else if (ev.key === 'Escape') end(false);
      else return;
      ev.preventDefault();
    });
    input.addEventListener('blur', () => end(true));
    shell.focus(input);
    // The name without its extension, as most are renamed.
    const dot = item.dir ? -1 : item.name.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : item.name.length);
  };

  const select = (paths: string[]): void => {
    if (!paths.every((p) => at.has(p))) return void (wanted = paths);
    wanted = null;
    choose(paths, paths[0] ?? null);
    if (paths[0] === undefined) return later();
    // Where the view has the keyboard (on itself: the item that had it went, renamed or moved), it goes to the first chosen.
    const active = shell.root.activeElement;
    if (active && el.contains(active) && !(active instanceof HTMLTextAreaElement)) return focusAt(paths[0]);
    reveal(at.get(paths[0])!);
    later();
  };

  // --- what is done to them ---
  const act = (what: ViewAct): void => {
    const dir = host.dir();
    const picked = selection();
    const from = sources();
    // Nothing is made in the trash, nor copied out of it (cut, it is moved out); nor in This PC, which is no directory.
    if ((dir === BIN || dir === COMPUTER) && (what === 'copy' || what === 'paste' || what === 'newFolder' || what === 'newFile' || what === 'upload')) return;
    switch (what) {
      case 'open':
        return opens(picked.slice(0, 8));
      case 'cut':
      case 'copy':
        if (from.length) shell.clip.set(from, what === 'cut');
        return;
      case 'undo':
        return void shell.ops.undo().catch(shell.fail);
      case 'paste': {
        const task = shell.ops.paste(dir);
        return void task?.over.then(() => task.made.length && select(task.made));
      }
      case 'rename':
        if (picked.length === 1) rename(picked[0].path);
        return;
      case 'remove':
      case 'erase':
        return void shell.trash.remove(picked, what === 'erase').catch(shell.fail);
      case 'download':
        return shell.download(picked);
      case 'upload':
        return shell.upload(dir);
      case 'newFolder':
        return void shell.ops.mkdir(dir, words.newFolder).then((path) => rename(path), (err) => shell.fail(err));
      case 'newFile':
        return void shell.ops.create(dir, words.newFileName).then((path) => rename(path), (err) => shell.fail(err));
      case 'selectAll':
        return choose(list.filter((i) => i.more === undefined).map((i) => i.path), cursor);
      case 'refresh':
        return shell.dirs.changed([dir]);
      case 'properties':
        if (picked.length) shell.properties(picked);
        return;
    }
  };

  /** The menu on what is chosen, or on the view itself. */
  const menu = (on: Item | null): MenuItem[] => {
    const remove = (ev: MouseEvent): void => act(ev.shiftKey ? 'erase' : 'remove');
    if (!on) {
      const last = shell.ops.undos[shell.ops.undos.length - 1];
      const undo: MenuItem = { label: last ? fill(words.undo, { what: words.undoKinds[last.kind] }) : words.undoNothing, hint: 'Ctrl+Z', disabled: !last, run: () => act('undo') };
      const own = [undo, null, ...(host.menu?.() ?? []), { label: words.refresh, hint: 'F5', run: () => act('refresh') }, null];
      if (host.dir() === BIN) return [...own, { label: words.trash.empty, disabled: !list.length, run: () => void shell.trash.empty() }];
      if (host.dir() === COMPUTER) return own.slice(0, -1);
      return [
        ...own,
        { label: words.paste, hint: 'Ctrl+V', disabled: !shell.clip.sources.length, run: () => act('paste') },
        null,
        { label: words.newFolder, hint: 'Ctrl+Shift+N', run: () => act('newFolder') },
        { label: words.newFile, run: () => act('newFile') },
        { label: words.upload, run: () => act('upload') },
        null,
        { label: desk ? words.openHere : words.openInWindow, run: () => shell.openWindow(host.dir()) },
      ];
    }
    const picked = selection();
    const files = picked.filter((i) => i.entry);
    const one = picked.length === 1 ? picked[0] : null;
    const properties: MenuItem = { label: words.properties, hint: 'Alt+Enter', run: () => act('properties') };
    if (one?.system) return [...one.system.menu(), null, properties];
    if (picked.some((i) => i.trashed)) {
      return [
        { label: words.trash.restore, strong: true, disabled: !picked.some((i) => i.trashed?.origin), run: () => void shell.ops.engine().then((e) => e.restoreItems(shell.trash, picked.filter((i) => i.trashed)), shell.fail) },
        null,
        { label: words.cut, hint: 'Ctrl+X', run: () => act('cut') },
        null,
        { label: words.remove, hint: 'Delete', run: () => act('erase') },
        null,
        properties,
      ];
    }
    // Places (This PC's, the desktop's): they open, nothing is done to them.
    if (one?.place) return [{ label: words.open, strong: true, run: () => act('open') }, { label: words.openInWindow, run: () => shell.openWindow(one.place!.path) }, null, properties];
    const app = one && !one.dir && !one.app ? shell.appFor(one.name) : undefined;
    return [
      { label: app ? fill(words.openWith, { name: app.name }) : one && !one.dir && !one.app && shell.previewOf(one.name) === 'text' ? notepadWords(shell.lang).openInNotepad : words.open, strong: true, run: () => act('open') },
      ...(one?.dir ? [{ label: words.openInWindow, run: () => shell.openWindow(one.path) }] : []),
      null,
      { label: words.cut, hint: 'Ctrl+X', disabled: !files.length, run: () => act('cut') },
      { label: words.copy, hint: 'Ctrl+C', disabled: !files.length, run: () => act('copy') },
      null,
      { label: words.rename, hint: 'F2', disabled: !one?.entry || !!one.app, run: () => act('rename') },
      { label: words.remove, hint: 'Delete', disabled: !files.length, run: remove },
      null,
      { label: words.download, disabled: !files.some((i) => !i.dir), run: () => act('download') },
      null,
      properties,
    ];
  };

  // --- the pointer ---
  const itemAt = (target: EventTarget | null): Item | null => {
    const b = target instanceof Element ? target.closest('.icon') : null;
    return (b && itemOf.get(b)) ?? null;
  };
  /**
   * A press under way: where, on what, and what it has become (a band over the items; a drag is the shell's). `grab`: it
   * is on what an item is dragged by (its picture and name: the rest of a row of details starts a band, as its blank does).
   */
  let press: { id: number; x: number; y: number; item: Item | null; held?: HTMLElement; edge?: number; grab: boolean; was: boolean; plain: boolean; band: { x: number; y: number; base: Set<string>; el: HTMLElement } | null } | null = null;
  /** The last press on an item, to tell a double press: the same item again, soon, at the same place, with no other press on the screen between the two (`n`: which press it was, of all of them). */
  let last: { at: number; x: number; y: number; path: string; n: number } | null = null;

  /** The items a band from (x0, y0) to (x1, y1) of the items' box touches. */
  const under = (x0: number, y0: number, x1: number, y1: number): string[] => {
    const out: string[] = [];
    const [l, t, r, b] = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
    // Placed by the host: each that the band reaches a little inside of.
    if (plan || cells) return list.filter((_, i) => ((p) => p.x + 8 <= r && p.x + geo.cw - 8 >= l && p.y + 8 <= b && p.y + geo.ch - 8 >= t)(place(i))).map((i) => i.path);
    const stepX = geo.cw + geo.gap;
    const stepY = geo.ch + geo.gap;
    // A little inside each cell: the band has to reach the picture or the name.
    const inset = details() ? 0 : 8;
    const c0 = Math.max(0, Math.floor((l - geo.padX - geo.cw + inset) / stepX) + 1);
    const c1 = Math.min(geo.cols - 1, Math.floor((r - geo.padX - inset) / stepX));
    const r0 = Math.max(0, Math.floor((t - geo.padY - geo.ch + inset) / stepY) + 1);
    const r1 = Math.min(geo.rows - 1, Math.floor((b - geo.padY - inset) / stepY));
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const item = list[desk ? col * geo.rows + row : row * geo.cols + col];
        if (item && item.more === undefined) out.push(item.path);
      }
    }
    return out;
  };

  const onDown = (ev: PointerEvent): void => {
    if (!ev.isPrimary || ev.target instanceof HTMLTextAreaElement) return;
    renaming?.end(true);
    const item = itemAt(ev.target);
    const ctrl = ev.ctrlKey || ev.metaKey;
    if (ev.button === 2) {
      // The menu's press: what it is on is chosen, as a press of the first button would (the menu follows, contextmenu).
      if (item && !chosen.has(item.path)) choose([item.path], item.path);
      else if (!item) choose([], null);
      return item ? focusAt(item.path) : shell.focus(el);
    }
    if (ev.button !== 0) return;
    // Taken from the page: no text chosen, nothing dragged by the browser; the keyboard comes by hand.
    ev.preventDefault();
    const n = shell.presses();
    const twice = item !== null && last !== null && last.path === item.path && last.n === n - 1 && ev.timeStamp - last.at < DOUBLE_MS && Math.abs(ev.clientX - last.x) <= SLOP && Math.abs(ev.clientY - last.y) <= SLOP;
    last = item && !twice ? { at: ev.timeStamp, x: ev.clientX, y: ev.clientY, path: item.path, n } : null;
    // What a drag of it is of (of a row of details: its picture and name, up to `edge`).
    const held = item ? drawn.get(item.path)?.el : undefined;
    const edge = details() ? held?.querySelector('span')?.getBoundingClientRect().right : undefined;
    const grab = item !== null && (edge === undefined || ev.clientX <= edge + 12);
    press = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, item, held, edge, grab, was: item !== null && chosen.has(item.path), plain: !ctrl && !ev.shiftKey, band: null };
    if (item) {
      if (ctrl) {
        if (!chosen.delete(item.path)) chosen.add(item.path);
        cursor = anchor = item.path;
        tell();
      } else if (ev.shiftKey) range(item.path);
      else if (!press.was) choose([item.path], item.path);
      else {
        cursor = item.path;
        tell();
      }
      focusAt(item.path);
      if (twice && press.plain) {
        press = null;
        return opens([item]);
      }
    } else {
      if (press.plain) choose([], null);
      shell.focus(el);
    }
    el.setPointerCapture(ev.pointerId);
  };

  const onMove = (ev: PointerEvent): void => {
    const p = press;
    if (!p || ev.pointerId !== p.id) return;
    if (!p.band && Math.hypot(ev.clientX - p.x, ev.clientY - p.y) < SLOP) return;
    // A press that moved is no half of a double press.
    last = null;
    const b = box.getBoundingClientRect();
    if (p.item && p.grab && !host.pick) {
      // A drag of what is chosen: the shell's from here on (it finds where it goes, in whichever view).
      press = null;
      // On the desktop, laid out by its host, anything chosen (to be put elsewhere on it; only files go elsewhere).
      const item = p.item;
      const items = selection().filter((i) => cells || i.entry);
      const put = cells && host.put ? (x: number, y: number) => host.put!(items, item, x - b.left, y - b.top, geo) : undefined;
      // What is dragged is the item pressed, held where it was pressed.
      if (items.length && p.held) shell.drag(ev, el, items, { el: p.held, x: p.x, y: p.y, width: p.edge && p.edge - p.held.getBoundingClientRect().left + 10, put });
      else el.releasePointerCapture(ev.pointerId);
      return;
    }
    if (!p.band) {
      const band = doc.createElement('div');
      band.className = 'fv-band';
      box.append(band);
      p.band = { x: p.x - b.left, y: p.y - b.top, base: new Set(p.plain ? [] : chosen), el: band };
    }
    const { x, y, base, el: band } = p.band;
    const [x1, y1] = [Math.max(0, Math.min(box.clientWidth, ev.clientX - b.left)), Math.max(0, Math.min(box.clientHeight, ev.clientY - b.top))];
    Object.assign(band.style, { left: `${Math.min(x, x1)}px`, top: `${Math.min(y, y1)}px`, width: `${Math.abs(x1 - x)}px`, height: `${Math.abs(y1 - y)}px` });
    // Near the top or the bottom of what is in sight, it scrolls on.
    const r = el.getBoundingClientRect();
    if (!desk) el.scrollTop += ev.clientY < r.top + 24 ? -16 : ev.clientY > r.bottom - 24 ? 16 : 0;
    // What the band touches is chosen; with Ctrl, what was chosen stays so, but what it touches of that is not.
    const hits = new Set(under(x, y, x1, y1));
    chosen.clear();
    for (const path of base) if (!hits.has(path)) chosen.add(path);
    for (const path of hits) if (!base.has(path)) chosen.add(path);
    tell();
  };

  const onUp = (ev: PointerEvent): void => {
    const p = press;
    if (!p || ev.pointerId !== p.id) return;
    press = null;
    if (el.hasPointerCapture(ev.pointerId)) el.releasePointerCapture(ev.pointerId);
    if (p.band) return p.band.el.remove();
    // A press, not moved, on one of several chosen: that one alone.
    if (ev.type === 'pointerup' && p.item && p.was && p.plain && chosen.size > 1) choose([p.item.path], p.item.path);
  };

  /** The menu for `on` (if it is chosen: else the view's own), at (x, y), or by `on`'s element where the place is not in it (the keyboard's). */
  const openMenu = (on: Item | null, x: number, y: number): void => {
    const r = on ? drawn.get(on.path)?.el.getBoundingClientRect() : undefined;
    const inside = r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    shell.menu(menu(on && chosen.has(on.path) ? on : null), r && !inside ? { x: r.left + 12, y: r.bottom - 4 } : { x, y }, el);
  };
  const onMenu = (ev: MouseEvent): void => {
    ev.preventDefault();
    if (!(ev.target instanceof HTMLTextAreaElement)) openMenu(itemAt(ev.target), ev.clientX, ev.clientY);
  };

  // --- the keyboard ---
  let typed = '';
  let typedAt = 0;
  const onKey = (ev: KeyboardEvent): void => {
    // A key between two presses: they are no double press.
    last = null;
    if (ev.target instanceof HTMLTextAreaElement || composing(ev)) return;
    const ctrl = ev.ctrlKey || ev.metaKey;
    const n = list.length;
    const i = cursor !== null ? (at.get(cursor) ?? -1) : -1;
    const page = Math.max(1, Math.floor(el.clientHeight / (geo.ch + geo.gap))) * geo.cols;
    const [next, across] = desk ? [1, geo.rows] : [geo.cols, 1];
    const moves: Record<string, number> = { ArrowDown: i + next, ArrowUp: i - next, ArrowRight: i + across, ArrowLeft: i - across, Home: 0, End: n - 1, PageDown: Math.min(n - 1, i + page), PageUp: Math.max(0, i - page) };
    let go = ev.altKey ? undefined : moves[ev.key];
    if (go !== undefined && cells && i >= 0 && ev.key.startsWith('Arrow')) {
      // On the desktop, by where they are: the nearest that way, in its column (its row) first, else the nearest column (row) with one that way.
      const [dx, dy] = ({ ArrowDown: [0, 1], ArrowUp: [0, -1], ArrowRight: [1, 0], ArrowLeft: [-1, 0] } as Record<string, number[]>)[ev.key];
      const me = place(i);
      let best = Infinity;
      go = n;
      for (let j = 0; j < n; j++) {
        const q = place(j);
        const [x, y] = [q.x - me.x, q.y - me.y];
        const ahead = x * dx + y * dy;
        const d = ahead + 1e4 * Math.abs(x * dy + y * dx);
        if (ahead > 0 && d < best) [best, go] = [d, j];
      }
    } else if (go !== undefined) {
      // Down from the row before the last, under which nothing is: to the last item.
      if (ev.key === 'ArrowDown' && !desk && go >= n && Math.floor(i / geo.cols) < Math.floor((n - 1) / geo.cols)) go = n - 1;
      if (details() && across === 1 && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) go = undefined;
    }
    if (go !== undefined) {
      const item = list[i < 0 && (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') ? 0 : go];
      if (item) {
        if (ev.shiftKey) range(item.path);
        else if (ctrl) {
          cursor = item.path;
          tell();
        } else choose([item.path], item.path);
        focusAt(item.path);
      }
    } else if (ev.key === 'Enter' && ev.altKey) act('properties');
    else if (ev.key === 'Enter') act('open');
    else if (ev.key === 'F2') act('rename');
    else if (ev.key === 'Delete') act(ev.shiftKey ? 'erase' : 'remove');
    else if (ev.key === 'F5') act('refresh');
    else if (ev.key === 'Escape' && (chosen.size || shell.clip.cut)) {
      if (shell.clip.cut) shell.clip.set([], false);
      choose([], cursor);
    } else if (ctrl && !ev.altKey && 'acxvnz'.includes(ev.key.toLowerCase()) && (ev.key.toLowerCase() !== 'n' || ev.shiftKey)) {
      act(({ a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', n: 'newFolder', z: 'undo' } as const)[ev.key.toLowerCase() as 'a']);
    } else if (ev.key === ' ' && ctrl && cursor !== null) {
      if (!chosen.delete(cursor)) chosen.add(cursor);
      tell();
    } else if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) {
      const r = el.getBoundingClientRect();
      openMenu(cursor !== null ? (list[at.get(cursor) ?? -1] ?? null) : null, r.left + 20, r.top + 20);
    } else if (ev.key.length === 1 && !ctrl && !ev.altKey && (ev.key !== ' ' || typed)) {
      // Letters typed one after another: the first item whose name starts so (the same letter again: the next such).
      const now = ev.timeStamp;
      typed = now - typedAt < TYPE_MS ? typed + ev.key.toLowerCase() : ev.key.toLowerCase();
      typedAt = now;
      const from = typed.length === 1 ? i + 1 : Math.max(0, i);
      for (let k = 0; k < n; k++) {
        const item = list[(from + k) % n];
        if (!item.name.toLowerCase().startsWith(typed)) continue;
        choose([item.path], item.path);
        focusAt(item.path);
        break;
      }
    } else if (!host.key?.(ev)) return;
    ev.preventDefault();
  };

  // Tab comes to an item: it has the keyboard's mark from then on, and is the one chosen.
  const onFocus = (ev: FocusEvent): void => {
    const item = itemAt(ev.target);
    if (item && item.path !== cursor && !press) choose([item.path], item.path);
  };

  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
  el.addEventListener('contextmenu', onMenu);
  el.addEventListener('keydown', onKey);
  el.addEventListener('focusin', onFocus);
  el.addEventListener('scroll', later, { passive: true });
  const resized = new ResizeObserver(later);
  resized.observe(el);
  const offClip = shell.clip.on(() => mark());

  const view: View = {
    el,
    host,
    show(items, note = '') {
      all = items;
      arrange();
      for (const p of [...chosen]) if (!at.has(p)) chosen.delete(p);
      if (cursor !== null && !at.has(cursor)) cursor = null;
      if (anchor !== null && !at.has(anchor)) anchor = null;
      if (renaming && !at.has(renaming.path)) renaming.end(false);
      noteEl.textContent = note;
      noteEl.hidden = items.length > 0 || !note;
      // This PC is no directory: nothing is dropped on it (but on its places).
      if (host.dir() !== COMPUTER && !host.pick) el.dataset.drop = host.dir();
      else delete el.dataset.drop;
      el.setAttribute('aria-label', host.label?.() ?? shell.name(host.dir()));
      draw();
      if (wanted?.every((p) => at.has(p))) select(wanted);
      if (renameWhenShown !== null && at.has(renameWhenShown)) {
        const path = renameWhenShown;
        renameWhenShown = null;
        rename(path);
      }
      host.changed?.();
    },
    items: () => list,
    layout(to) {
      if (to && to !== layout && !desk) {
        layout = to;
        el.classList.toggle('details', to === 'details');
        el.scrollTop = 0;
        draw();
      }
      return layout;
    },
    selection,
    select,
    act,
    rename,
    // The item the keyboard was at; with none, the view itself (the first key that moves chooses the first item).
    focus: () => (cursor !== null && at.has(cursor) ? focusAt(cursor) : shell.focus(el)),
    focused: () => el.contains(shell.root.activeElement),
    redraw: mark,
    remove() {
      resized.disconnect();
      offClip();
      if (drawing) cancelAnimationFrame(drawing);
      shell.undrag(el);
      shell.views.delete(view);
      el.replaceChildren();
    },
  };
  el.classList.toggle('details', details());
  shell.views.add(view);
  return view;
}
