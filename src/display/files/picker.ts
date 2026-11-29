// The desktop's file chooser (dist/desktop.files.js, docs/desktop.md 选择框): a file window (window.ts) that chooses
// instead of doing: the same places, address, ways back and up, layouts and columns, and under them a name, the filters
// and the buttons to accept and to cancel. It makes and changes nothing in the box but a new folder where it saves or
// chooses a folder; what it answers (the display's FromPage picked) is the paths chosen, which the asker opens itself.
// What it was asked comes from whoever asked (later: any program of the box): its words are only ever text here.

import { COMPUTER, plainPath } from '../home.ts';
import type { PickAnswer, PickFilter, PickOptions } from '../pick.ts';
import type { FromPage, ScreenWindow } from '../screen.ts';
import { codeOf, dirOf, isDir, join, nameOf, type Files } from './client.ts';
import type { Item } from './model.ts';
import { badName, extOf } from './open.ts';
import type { FileShell } from './shell.ts';
import { createFileWindow, glyph, type FileWindow } from './window.ts';
import { fill, pickerWords } from './words.ts';

// --- what is listed and what a name becomes (pure: tested on their own) ---

/** One character of a glob: any (`?`), a set (`[...]`, `[!...]`: ranges of code points), or itself (lower-cased). */
type Glyph = null | { not: boolean; ranges: number[] } | string;
const STAR = 0;

/**
 * A glob (`*`, `?`, `[...]`, `[!...]` or `[^...]`; a `]` first in a set is one of it, an unclosed `[` is itself) as a test of
 * a whole name, not minding case; null for one that is none (empty, or a range backwards). It never backtracks past the
 * last `*`: O(name × glob), whatever it is given.
 */
export function globOf(pattern: string): ((name: string) => boolean) | null {
  const p = Array.from(pattern);
  if (!p.length) return null;
  const glob: (Glyph | typeof STAR)[] = [];
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (glob.at(-1) !== STAR) glob.push(STAR);
    } else if (c === '?') glob.push(null);
    else if (c === '[') {
      const not = p[i + 1] === '!' || p[i + 1] === '^';
      const from = i + (not ? 2 : 1);
      const end = p.indexOf(']', from + 1);
      if (end < 0) {
        glob.push('[');
        continue;
      }
      const ranges: number[] = [];
      for (let k = from; k < end; k++) {
        const lo = p[k].codePointAt(0)!;
        const hi = p[k + 1] === '-' && k + 2 < end ? p[(k += 2)].codePointAt(0)! : lo;
        if (hi < lo) return null;
        ranges.push(lo, hi);
      }
      glob.push({ not, ranges });
      i = end;
    } else glob.push(c.toLowerCase());
  }
  return (name) => {
    const s = Array.from(name);
    const low = s.map((c) => c.toLowerCase());
    let g = 0;
    let n = 0;
    let star = -1;
    let mark = 0;
    while (n < s.length) {
      const t = glob[g];
      if (t === STAR) {
        star = ++g;
        mark = n;
      } else if (g < glob.length && fits(t, s[n], low[n])) {
        g++;
        n++;
      } else if (star >= 0) {
        g = star;
        n = ++mark;
      } else return false;
    }
    return g === glob.length || (g === glob.length - 1 && glob[g] === STAR);
  };
}

function fits(t: Glyph, c: string, low: string): boolean {
  if (t === null) return true;
  if (typeof t === 'string') return t === low;
  const has = (x: string): boolean => {
    const cp = x.codePointAt(0)!;
    for (let k = 0; k < t.ranges.length; k += 2) if (t.ranges[k] <= cp && cp <= t.ranges[k + 1]) return true;
    return false;
  };
  return has(c) || has(low) || has(c.toUpperCase()) ? !t.not : t.not;
}

/**
 * Whether filter `f` keeps a file named so: one of its globs matches it, or its type (by its extension, open.ts) is one
 * of its types (by `table`: the file layer's, which has open.ts's table). Patterns that are none and types the table does not know are left out; a filter left with neither keeps all.
 */
export function filterOf(f: PickFilter | undefined, table: Pick<FileShell, 'typeOf' | 'knownMime'>): (name: string) => boolean {
  const { typeOf } = table;
  const globs = (f?.patterns ?? []).map(globOf).filter((g) => g !== null);
  const mimes = (f?.mimes ?? []).filter(table.knownMime).map((m) => m.toLowerCase());
  if (!globs.length && !mimes.length) return () => true;
  return (name) => {
    if (globs.some((g) => g(name))) return true;
    const mime = typeOf(name).mime;
    return mime !== null && mimes.some((m) => m === mime || (m.endsWith('/*') && mime.startsWith(m.slice(0, -1))));
  };
}

/** A name to save as, with the extension of filter `f` where it has none and the filter's first pattern is `*.<extension>`. */
export function withExtension(name: string, f: PickFilter | undefined): string {
  const m = /^\*\.([^*?[\]/\\]+)$/.exec(f?.patterns[0] ?? '');
  return m && !extOf(name) ? `${name}.${m[1]}` : name;
}

/** What is typed as a path: from the directory shown (the home directory on This PC), `~` the home directory, `.` and `..` named away. */
export function typedPath(text: string, here: string, home: string): string {
  const t = text.trim();
  return plainPath(t.startsWith('/') ? t : t === '~' || t.startsWith('~/') ? home + t.slice(1) : join(here === COMPUTER ? home : here, t));
}

/** The folder each asker (PickOptions.app) last accepted in, while this page lives. */
const lastFolder = new Map<string, string>();

/**
 * The folder a chooser starts in: the one asked for where it is a folder; else the one its asker last accepted in
 * (`last`), where it still is; else the home directory's Documents, else the home directory.
 */
export async function startFolder(files: Pick<Files, 'stat'>, o: Pick<PickOptions, 'currentFolder' | 'app'>, home: string, last: ReadonlyMap<string, string> = lastFolder): Promise<string> {
  const folder = (p: string | undefined): Promise<boolean> => (p?.startsWith('/') ? files.stat(p).then(isDir, () => false) : Promise.resolve(false));
  for (const p of [o.currentFolder && plainPath(o.currentFolder), last.get(o.app), join(home, 'Documents')]) if (p && (await folder(p))) return p;
  return home;
}

// --- the window ---

/** What the desktop gives a file chooser. */
export interface PickerHost {
  shell: FileShell;
  box: HTMLElement;
  /** Its window, with what was asked (ScreenWindow.picker). */
  window: ScreenWindow;
  whole: boolean;
  /** Tells the display (FromPage picked: the answer; notepad: its title in the desktop's words). */
  send(m: FromPage): void;
  activate(): void;
}

export function createPicker(h: PickerHost) {
  const { shell } = h;
  const o = h.window.picker!;
  const id = h.window.id;
  const w = pickerWords(shell.lang);
  const doc = h.box.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  const button = (text: string, cls: string, run: () => void): HTMLButtonElement => {
    const b = el('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', run);
    return b;
  };
  const title = o.title || w.titles[o.kind];
  // Its title in the desktop's words where it was asked for none (the display's is English).
  if (title !== h.window.info.title) h.send({ type: 'notepad', window: id, title });
  let filter = o.filters.length ? (o.currentFilter ?? 0) : -1;
  let keeps = filterOf(o.filters[filter], shell);
  const folders = o.kind === 'folder';

  // --- under the view: the name, the filters, the buttons, what is wrong ---
  const foot = el('div', 'fp-foot');
  const nameId = `fp-name-${id}`;
  const label = el('label', '', folders ? w.folderName : w.fileName);
  label.htmlFor = nameId;
  const name = el('input');
  name.id = nameId;
  name.type = 'text';
  name.spellcheck = false;
  name.setAttribute('autocomplete', 'off');
  const types = el('select');
  types.setAttribute('aria-label', w.fileType);
  types.hidden = !o.filters.length;
  o.filters.forEach((f, i) => types.append(Object.assign(el('option', '', f.name || f.patterns.join(' ') || '*'), { value: String(i) })));
  if (filter >= 0) types.value = String(filter);
  const note = el('div', 'fp-note');
  note.setAttribute('role', 'alert');
  const accept = button(o.acceptLabel || w.accept[o.kind], 'f-btn primary', () => void done());
  const cancelButton = button(w.cancel, 'f-btn', () => cancel());
  const buttons = el('div', 'fp-buttons');
  buttons.append(accept, cancelButton);
  foot.append(label, name, types, note, buttons);
  const say = (text: string): void => void (note.textContent = text);

  // A new folder where it saves or chooses one (named in place at once, as a file window's): nothing else is made here.
  const make = el('button', 'fw-b wide');
  make.type = 'button';
  make.append(glyph(doc, 'create'), el('span', '', w.newFolder));
  make.title = `${w.newFolder} (Ctrl+Shift+N)`;
  make.addEventListener('mousedown', (ev) => ev.preventDefault());
  make.addEventListener('click', () => fw!.view.act('newFolder'));

  let fw: FileWindow | undefined;
  let started: Promise<void> = Promise.resolve();
  /** Whether the name is what the choice put there (not typed). */
  let chosen = true;
  let answered = false;
  const answer = (a: PickAnswer): void => {
    if (answered) return;
    answered = true;
    h.send({ type: 'picked', window: id, answer: a });
  };
  const cancel = (): void => answer({ cancel: true });
  /** The paths chosen: the folder it was accepted in is where this asker starts next time. */
  const give = (paths: string[], where: string): void => {
    lastFolder.set(o.app, where);
    answer({ paths, ...(filter >= 0 && { filter }) });
  };
  const here = (): string => fw!.path();
  const files = (): Item[] => fw!.view.selection().filter((i) => !i.dir);
  const pathOf = (i: Item): string => i.place?.path ?? i.path;

  /** What the name says (several quoted names, where it chooses several), as paths from the folder shown. */
  const typed = (): string[] => {
    const v = name.value.trim();
    const quoted = o.multiple && v.startsWith('"') ? [...v.matchAll(/"([^"]*)"/g)].map((m) => m[1]).filter(Boolean) : [];
    return (quoted.length ? quoted : [v]).map((t) => typedPath(t, here(), shell.home));
  };
  const stat = (p: string) => shell.files.stat(p).catch((err: unknown) => codeOf(err));

  /** Accepting: as the kind asks (docs/desktop.md 选择框). A folder named goes into it; what is wrong is said, and it stays. */
  const done = async (): Promise<void> => {
    // Not before it is in the folder it starts in.
    await started;
    say('');
    const sel = fw!.view.selection();
    if (o.kind === 'open') {
      if (chosen && files().length) return give(files().map(pathOf), here());
      if (chosen && sel.length === 1) return go(pathOf(sel[0]));
      if (!name.value.trim()) return;
      const paths = typed();
      for (const p of paths) {
        const e = await stat(p);
        if (typeof e === 'string') return say(fill(w.notFound, { name: nameOf(p) || p }));
        if (isDir(e)) return paths.length === 1 ? go(p) : say(fill(w.notFile, { name: nameOf(p) }));
      }
      return give(paths, here());
    }
    if (folders) {
      if (name.value.trim() && !chosen) {
        const p = typed()[0];
        const e = await stat(p);
        return typeof e !== 'string' && isDir(e) ? go(p) : say(fill(w.noFolder, { name: name.value.trim() }));
      }
      const at = sel.length ? sel.filter((i) => i.dir).map(pathOf) : here() === COMPUTER ? [] : [here()];
      if (at.length) give(at, here());
      return;
    }
    // Save: a path typed goes where it says; a name is checked, given the filter's extension, asked about where a file has it.
    const v = name.value.trim();
    let folder = here();
    let file = v;
    if (v.includes('/') || v === '~') {
      const p = typedPath(v, folder, shell.home);
      const e = await stat(p);
      if (typeof e !== 'string' && isDir(e)) return go(p);
      [folder, file] = [dirOf(p), nameOf(p)];
      const d = await stat(folder);
      if (typeof d === 'string' || !isDir(d)) return say(fill(w.noFolder, { name: folder }));
    }
    const bad = badName(file);
    if (bad) return say(w[bad]);
    if (folder === COMPUTER) return say(w.noPlace);
    file = withExtension(file, o.filters[filter]);
    const target = join(folder, file);
    const e = await stat(target);
    if (typeof e !== 'string' && isDir(e)) return go(target);
    if (!(await shell.files.writable(folder).catch(() => false))) return say(w.readOnly);
    if (typeof e !== 'string' && !(await shell.confirm(fill(w.replace, { name: file }), w.replaceDetail, w.replaceYes))) return;
    give([target], folder);
  };
  const go = (to: string): void => {
    if (o.kind !== 'save') name.value = '';
    fw!.go(to);
  };
  const ready = (): void => {
    if (!fw) return;
    const sel = fw.view.selection();
    accept.disabled = o.kind === 'save' ? !name.value.trim() : folders ? !sel.length && here() === COMPUTER && !name.value.trim() : !sel.length && !name.value.trim();
  };

  fw = createFileWindow({
    shell,
    box: h.box,
    path: '',
    window: h.window,
    whole: h.whole,
    went: () => (say(''), ready()),
    activate: h.activate,
    pick: {
      many: o.multiple,
      can: (i) => !folders || i.dir,
      shows: (i) => keeps(i.name),
      // A folder: into it; files: accepted (to save as: the name is theirs).
      open: (items) => {
        if (items.length === 1 && items[0].dir) return go(pathOf(items[0]));
        const picked = items.filter((i) => !i.dir);
        if (!picked.length) return;
        if (o.kind === 'save') name.value = picked[0].name;
        chosen = true;
        void done();
      },
      // What is chosen is what the name says: the file's (several quoted), the folder's where folders are chosen; to save as, a file's name taken.
      changed: () => {
        if (!fw) return;
        const sel = fw.view.selection();
        const names = (folders ? sel : sel.filter((i) => !i.dir)).map((i) => i.name);
        if (o.kind === 'save' ? names.length === 1 : chosen || names.length) {
          name.value = names.length > 1 ? names.map((n) => `"${n}"`).join(' ') : (names[0] ?? (o.kind === 'save' ? name.value : ''));
          chosen = true;
        }
        ready();
      },
      commands: o.kind === 'open' ? [] : [make, el('hr')],
      foot,
    },
  });
  const win = fw;
  const root = win.el;
  root.classList.add('pick');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', title);

  /** Tab goes round what takes the keyboard in it, and not out of it (it is modal). */
  const round = (ev: KeyboardEvent): void => {
    const all = [...root.querySelectorAll<HTMLElement>('button, input, select, .fv')].filter((e) => !(e as HTMLButtonElement).disabled && e.tabIndex >= 0 && e.getClientRects().length > 0);
    const [first, last] = [all[0], all[all.length - 1]];
    const at = shell.root.activeElement;
    const to = ev.shiftKey ? (at === first || !root.contains(at) ? last : null) : at === last || !root.contains(at) ? first : null;
    if (!to) return;
    ev.preventDefault();
    shell.focus(to);
  };
  name.addEventListener('input', () => {
    chosen = false;
    say('');
    ready();
  });
  types.addEventListener('change', () => {
    filter = Number(types.value);
    keeps = filterOf(o.filters[filter], shell);
    win.render();
  });
  // The chooser's keys go first: Escape cancels (but in a field of the window's, which it ends); Enter in the name
  // accepts; what would change the box's files (Delete, F2, the clipboard, undo, the menus) does nothing here.
  root.addEventListener(
    'keydown',
    (ev) => {
      // A field of the window's (the address typed, the search) takes its own Escape; an empty search does not.
      const field = ev.target instanceof HTMLInputElement && ev.target !== name && !(ev.target.type === 'search' && !ev.target.value);
      const k = ev.key.toLowerCase();
      const ctrl = ev.ctrlKey || ev.metaKey;
      if (ev.key === 'Escape' && !field) cancel();
      else if (ev.key === 'Enter' && ev.target === name) void done();
      else if (ev.key === 'Tab') return round(ev);
      else if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLSelectElement) {
        // In a field: its own keys (the window's Backspace, Alt+arrows are not for it).
        if (!field) ev.stopPropagation();
        return;
      } else if (!(ev.key === 'Delete' || ev.key === 'F2' || ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey) || (ctrl && 'cxvz'.includes(k)) || (ctrl && k === 'n' && o.kind === 'open'))) return;
      ev.preventDefault();
      ev.stopPropagation();
    },
    true,
  );
  root.addEventListener(
    'contextmenu',
    (ev) => {
      if (ev.target instanceof HTMLInputElement) return;
      ev.preventDefault();
      ev.stopPropagation();
    },
    true,
  );

  name.value = o.kind === 'save' ? o.currentName : '';
  chosen = o.kind !== 'save';
  // The name to save as chosen up to its extension, to type over.
  const dot = name.value.lastIndexOf('.');
  name.setSelectionRange(0, dot > 0 ? dot : name.value.length);
  ready();
  started = startFolder(shell.files, o, shell.home).then((at) => win.go(at));

  return {
    el: root,
    layout: win.layout,
    focus: () => (o.kind === 'save' ? shell.focus(name) : win.focus()),
    remove() {
      win.remove();
      // Gone without an answer (the window closed): the display says so to the asker itself.
      answered = true;
    },
  };
}
