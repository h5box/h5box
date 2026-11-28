// What a file window's module (dist/desktop.files.js) shows of things besides a directory (docs/desktop.md 此电脑与属性):
// what a place is stored on and its room, This PC's numbers read again while it is in sight, and the properties of what
// is chosen, over everything (one at a time), as the preview is: a folder's contents counted as they are read.

import type { FilePlace } from '../host.ts';
import { BIN, COMPUTER } from '../home.ts';
import { dirOf, join, type FileEntry, type Files } from './client.ts';
import type { Item } from './model.ts';
import { extOf, sizeText } from './open.ts';
import type { FileShell } from './shell.ts';
import { overlay } from './window.ts';
import { fill, type WindowWords } from './words.ts';

/** How often This PC reads the room of its places again, at most, while it is in sight (none while it is not). */
export const ROOM_MS = 5000;

/**
 * `run` now (if the last run was `ms` ago or longer, else once it is) and every `ms` after the last one ended, while it
 * is on: no timer is kept while it is off. A run under way when it goes off ends; none follows.
 */
export class Every {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last = -Infinity;
  private running = false;
  private on = false;
  private readonly ms: number;
  private readonly run: () => Promise<unknown>;
  private readonly now: () => number;

  constructor(ms: number, run: () => Promise<unknown>, now = (): number => performance.now()) {
    this.ms = ms;
    this.run = run;
    this.now = now;
  }

  set(on: boolean): void {
    this.on = on;
    if (!on && this.timer !== null) clearTimeout(this.timer);
    if (!on) this.timer = null;
    else if (this.timer === null && !this.running) this.next();
  }

  private next(): void {
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.running = true;
        this.last = this.now();
        void this.run()
          .catch(() => {})
          .finally(() => {
            this.running = false;
            if (this.on) this.next();
          });
      },
      Math.max(0, this.last + this.ms - this.now()),
    );
  }
}

/** What is in a tree so far: files (and links, and anything not a directory), directories below the top, their bytes, what could not be read. */
export interface Tally {
  files: number;
  dirs: number;
  bytes: number;
  unreadable: number;
}

/**
 * Counts what `tops` hold (a directory: all below it; else itself), a page of a listing at a time (Files.page), `told`
 * the tally after each; what is mounted in them is not gone into (it is someone's elsewhere), nor a symbolic link
 * followed; what cannot be read is counted as such. Stops (the tally as far as it got) once `over` says so.
 */
export async function measure(files: Files, tops: { path: string; entry: FileEntry }[], told: (t: Tally) => void, over: () => boolean): Promise<Tally> {
  const t: Tally = { files: 0, dirs: 0, bytes: 0, unreadable: 0 };
  const dirs: string[] = [];
  for (const { path, entry } of tops) {
    if (entry.type === 'directory') dirs.push(path);
    else [t.files, t.bytes] = [t.files + 1, t.bytes + entry.size];
  }
  while (dirs.length && !over()) {
    const dir = dirs.pop()!;
    for (let after: string | undefined; !over(); ) {
      const page = await files.list(dir, after).catch(() => null);
      if (!page) {
        t.unreadable++;
        break;
      }
      for (const e of page) {
        if (e.error === 'ENOENT') continue;
        if (e.error) t.unreadable++;
        else if (e.type !== 'directory') [t.files, t.bytes] = [t.files + 1, t.bytes + e.size];
        else {
          t.dirs++;
          if (!e.mount) dirs.push(join(dir, e.name));
        }
      }
      told(t);
      if (page.length < files.page) break;
      after = page[page.length - 1].name;
    }
  }
  told(t);
  return t;
}

/** Permission bits as `ls -l` writes them, and in octal: "rwxr-xr-x (0755)". */
export function modeText(mode: number): string {
  const bit = (b: number, c: string): string => (mode & b ? c : '-');
  const three = (r: number, w: number, x: number, s: number, c: string): string => bit(r, 'r') + bit(w, 'w') + (mode & s ? (mode & x ? c : c.toUpperCase()) : bit(x, 'x'));
  return `${three(0o400, 0o200, 0o100, 0o4000, 's')}${three(0o40, 0o20, 0o10, 0o2000, 's')}${three(0o4, 0o2, 0o1, 0o1000, 't')} (${(mode & 0o7777).toString(8).padStart(4, '0')})`;
}

/** What an item is, as the details' type column says it. */
export function typeText(shell: FileShell, own: WindowWords, item: Item): string {
  if (item.dir) return own.kinds.folder;
  if (item.app) return own.kinds.app;
  if (item.entry?.type === 'symlink') return own.link;
  const { kind } = shell.typeOf(item.name);
  const ext = extOf(item.name);
  return kind === 'file' && ext ? fill(own.ext, { ext: ext.toUpperCase() }) : own.kinds[kind];
}

/**
 * What a place is stored on, and whether it is read-only or needs a grant to be written (first: cut short, a line keeps
 * those): one line, '' where it says nothing. The storage in the embedder's words (DesktopStrings) where it gave them.
 */
export function storageText(shell: FileShell, own: WindowWords, p: FilePlace): string {
  return [p.readOnly ? own.readOnlyMark : p.granted ? own.grantMark : '', p.storage ? (shell.storage[p.storage] ?? own.storage[p.storage]) : ''].filter(Boolean).join(' · ');
}

/**
 * A place's room as it is said, and how full it is (0 to 1) where a bar shows it: free of all ("12 MB free of 4 GB";
 * the browser's storage: the whole site's), where it can be written to; files given read-only: their size; otherwise
 * what it holds, where it says (in memory with no limit set). null where its storage says nothing.
 */
export function roomOf(own: WindowWords, p: FilePlace): { text: string; used?: number } | null {
  if (p.storage === 'files' && p.total !== undefined) return { text: fill(own.sized, { size: sizeText(p.total) }) };
  if (p.total && p.free !== undefined && !p.readOnly) {
    return { text: fill(p.storage === 'opfs' ? own.roomShared : own.room, { free: sizeText(p.free), total: sizeText(p.total) }), used: Math.min(1, Math.max(0, 1 - p.free / p.total)) };
  }
  const used = p.used ?? (p.total && p.free !== undefined ? p.total - p.free : undefined);
  return used === undefined ? null : { text: fill(own.usedRoom, { used: sizeText(used) }) };
}

/** How full a place is (0 to 1), as a meter is read aloud (`label`: its room in words); red from 90 %. */
export function meter(doc: Document, used: number, label: string): HTMLElement {
  const bar = Object.assign(doc.createElement('b'), { className: used >= 0.9 ? 'fw-bar full' : 'fw-bar' });
  bar.setAttribute('role', 'meter');
  bar.setAttribute('aria-valuenow', String(Math.round(used * 100)));
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-label', label);
  bar.style.setProperty('--used', `${Math.round(used * 1000) / 10}%`);
  return bar;
}

/** The properties open now: what closes them (one at a time). */
let shut: (() => void) | null = null;

/**
 * The properties of `items`, over everything in `layer` (as the preview: Escape, a press beside it or its button
 * closes it): a file's type, where it is, size, time, permissions and, of a link, what it points to; a folder's
 * contents too, counted as they are read until it closes; several: how many, all their contents, whether in one place
 * (places: all in This PC, nothing counted); a place: what it is stored on, where it is mounted, its room; one in the
 * trash: where it was and when it went; the Recycle Bin: how many it holds; This PC: its folders and places. Nothing is
 * changed here.
 */
export function showProperties(shell: FileShell, own: WindowWords, layer: HTMLElement, items: Item[]): void {
  shut?.();
  if (!items.length) return;
  const doc = layer.ownerDocument;
  const w = own.props;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => Object.assign(doc.createElement(tag), cls && { className: cls }, text && { textContent: text });
  const one = items.length === 1 ? items[0] : null;
  const title = one ? fill(w.title, { name: one.name }) : fill(w.many, { n: items.length });
  const list = el('dl');
  const box = overlay(shell, layer, 'fw-props', title, [...(one ? [shell.picture(one, 24)] : []), el('strong', '', title)], (at) => !!at.closest('dd'));
  box.dialog.append(list);
  const close = (): void => {
    if (shut === close) shut = null;
    box.close();
  };
  shut = close;
  const open = box.open;

  /** A line of it: its name, and what it says (a text, or what shows it); the text can be set again (as it is counted). */
  const row = (name: string, value: string | HTMLElement = ''): HTMLElement => {
    const dd = el('dd');
    dd.append(value);
    list.append(el('dt', '', name), dd);
    return dd;
  };
  const bytes = (n: number): string => fill(w.bytes, { size: sizeText(n), n: new Intl.NumberFormat(shell.lang).format(n) });
  const time = new Intl.DateTimeFormat(shell.lang, { dateStyle: 'long', timeStyle: 'medium' });
  /** What a tree holds, as it is counted: the size, the files and folders, and what could not be read. */
  const count = (tops: { path: string; entry: FileEntry }[], dirs: boolean): void => {
    const size = row(own.size, w.counting);
    const holds = dirs ? row(w.contains, w.counting) : null;
    let unread: HTMLElement | null = null;
    const say = (t: Tally, done: boolean): void => {
      size.textContent = bytes(t.bytes) + (done ? '' : ` — ${w.counting}`);
      if (holds) holds.textContent = fill(w.counts, { files: t.files, dirs: t.dirs });
      if (t.unreadable) (unread ??= row('', '')).textContent = fill(w.unreadable, { n: t.unreadable });
    };
    void measure(shell.files, tops, (t) => open() && say(t, false), () => !open()).then((t) => open() && say(t, true));
  };
  const placeOf = (path: string): FilePlace | undefined => shell.places().find((p) => p.path === path);
  /** A place's: what it is stored on, where, its room, whether it can be written (read again for the room). */
  const place = (p: FilePlace): void => {
    row(own.kind, storageText(shell, own, p) || own.kinds.folder);
    row(w.mounted, p.path);
    const cap = row(w.capacity);
    const show = (q: FilePlace): void => {
      const r = roomOf(own, q);
      cap.replaceChildren(...(!r ? [w.unknownRoom] : r.used === undefined ? [r.text] : [meter(doc, r.used, r.text), el('span', '', r.text)]));
    };
    show(p);
    void shell.room().then((all) => open() && ((q) => q && show(q))(all.find((q) => q.path === p.path && q.kind === p.kind)));
  };

  if (!one) {
    // Places (This PC's): how many, all in This PC; nothing of theirs is counted.
    const places = items.every((i) => i.place && !i.entry);
    const tops = items.filter((i) => i.entry && !i.trashed).map((i) => ({ path: i.path, entry: i.entry! }));
    const dirs = new Set(items.map((i) => (places ? COMPUTER : i.trashed ? BIN : dirOf(i.path))));
    row(w.items, String(items.length));
    row(w.where, dirs.size === 1 ? fill(w.sameDir, { dir: shell.name([...dirs][0]) }) : w.mixed);
    if (!places) count([...tops, ...items.filter((i) => i.trashed && i.entry).map((i) => ({ path: i.path, entry: i.entry! }))], tops.some((t) => t.entry.type === 'directory') || items.some((i) => i.trashed && i.dir));
    return;
  }
  if (one.system?.path === COMPUTER) {
    const all = shell.places();
    row(own.type, w.system);
    row(w.contains, fill(w.places, { dirs: all.filter((p) => p.kind === 'home' || p.kind === 'desktop').length, n: all.filter((p) => p.kind === 'root' || p.kind === 'mount').length }));
    return;
  }
  if (one.system?.path === BIN) {
    row(own.type, w.system);
    const n = row(w.items, w.counting);
    // What its directory holds (none yet: none), every page of it.
    void (async () => {
      let total = 0;
      for (let after: string | undefined; ; ) {
        const page = await shell.files.list(BIN, after).catch(() => []);
        total += page.length;
        if (page.length < shell.files.page) break;
        after = page[page.length - 1].name;
      }
      if (open()) n.textContent = fill(w.binItems, { n: total });
    })();
    return;
  }
  const p = one.place ?? (one.entry ? undefined : placeOf(one.path));
  if (p && (p.kind === 'root' || p.kind === 'mount')) return place(p);
  // A file, a folder (a place that is one: the home directory, the desktop): what it is, read now (a link itself).
  void (one.entry && one.entry.type !== 'directory' ? Promise.resolve(one.entry) : shell.files.stat(one.path, true)).then(
    (e) => {
      if (!open()) return;
      // A link is a link, whatever it points to (what that is: its own line).
      row(own.type, typeText(shell, own, { ...one, dir: e.type === 'directory', entry: e }));
      if (one.trashed) {
        row(own.origin, one.trashed.origin ? dirOf(one.trashed.origin) : own.unknown);
        row(own.deleted, one.trashed.date === null ? own.unknown : time.format(one.trashed.date));
      } else row(w.where, one.path === '/' ? '/' : dirOf(one.path));
      if (e.type === 'symlink') {
        row(w.target, e.target ?? '');
        row(w.targetIs, w.targets[e.targetType ?? 'missing']);
      }
      if (e.type === 'directory') count([{ path: one.path, entry: e }], true);
      else row(own.size, bytes(e.size));
      row(w.modified, time.format(e.mtimeMs));
      row(w.mode, modeText(e.mode));
      if (p) row(own.kind, storageText(shell, own, p));
    },
    (err) => {
      close();
      shell.fail(err);
    },
  );
}
