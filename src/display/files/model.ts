// The directories the desktop's views show (docs/desktop.md 文件窗口): each read once for all the views that show it
// (the desktop and a file window on ~/Desktop have the same listing), read again when the display says it changed
// (ToPage files: the kernel watches what is shown here), and the items a view makes of a listing: launchers as their
// applications, the order.

import type { AppInfo } from '../apps.ts';
import type { FilePlace } from '../host.ts';
import { codeOf, isDir, join, type FileEntry, type Files } from './client.ts';
import type { Source } from './ops.ts';
import type { MenuItem } from './shell.ts';

/** A directory as last read. */
export interface Listing {
  path: string;
  /** Its entries, as the box gave them (no order); none while it is first read, or where it could not be. */
  entries: FileEntry[];
  /** Not read yet; read; or what kept it from being read (the errno's name, and the kernel's words). */
  state: 'loading' | 'ready' | 'error';
  code?: string;
  error?: string;
  /** The directory has more than the entries here (the most one call lists: Files.page). */
  truncated: boolean;
  /** The file system it is on (FileEntry.dev of the directory itself); -1 while not known. */
  dev: number;
}

/** What a view shows of a file, a launcher or a place: one icon, one row. */
export interface Item {
  /** Its path in the box: a file's or directory's, a launcher's desktop entry, a place's directory. One item of a path in a view. */
  path: string;
  /** The name shown: the file's, the application's (a launcher), the place's. */
  name: string;
  /** It opens as a directory (a folder, a link to one, a place). */
  dir: boolean;
  /** What the listing says of it; none for a place, or for what stands in for others ('more'). */
  entry?: FileEntry;
  /** A launcher: the application its desktop entry is registered as. */
  app?: AppInfo;
  /** A place the embedder mounted (on the desktop, before the files). */
  place?: FilePlace;
  /** The tile that stands for the `more` items the desktop has no room for. */
  more?: number;
  /** A system icon's (the desktop's first, and at the side of a file window). */
  system?: SystemIcon;
  /** One in the trash (its `name` is the one it had): where it was and when it went. */
  trashed?: Trashed;
}

/**
 * What the desktop shows before the places, the folders and the files (the Recycle Bin): drawn by `icon`, opened by
 * `open`, with a menu of its own; neither renamed, nor removed, nor dragged away. `path` names its item; `drop`: what
 * is dropped on it goes to that directory (Item.dir).
 */
export interface SystemIcon {
  id: string;
  name: string;
  path: string;
  drop: boolean;
  icon: string;
  open(): void;
  menu(): MenuItem[];
}

/** Where a thing in the trash was (null: not known), and when it went there (ms; null: not known). */
export interface Trashed {
  origin: string | null;
  date: number | null;
}

/** What an operation takes of an item of the box's files (one in the trash goes by the name it had). */
export const sourceOf = (i: Item): Source => ({ path: i.path, tree: i.entry?.type === 'directory', ...(i.trashed && { as: i.name }) });

/**
 * The items of a listing: each entry, a desktop entry registered as an application (`apps`, by its file) as that
 * application's launcher, by its name. Entries whose names start with a dot are left out unless `hidden`.
 */
export function itemsOf(l: Listing, apps: ReadonlyMap<string, AppInfo>, hidden = false): Item[] {
  const out: Item[] = [];
  for (const e of l.entries) {
    if (!hidden && e.name.startsWith('.')) continue;
    const path = join(l.path, e.name);
    const app = e.name.endsWith('.desktop') ? apps.get(path) : undefined;
    out.push({ path, name: app?.name ?? e.name, dir: isDir(e), entry: e, ...(app && { app }) });
  }
  return out;
}

/**
 * Whether the desktop shows item `i` of ~/Desktop: not a launcher whose desktop entry is gone, a link named *.desktop
 * that leads nowhere (/etc/skel/Desktop's, once the image has its program no more), which a file window still lists.
 * The display has ~/Desktop listed again when the applications change (an entry that comes back, its launcher with it).
 */
export const onDesk = (i: Item): boolean => i.entry?.targetType !== 'missing' || !i.path.endsWith('.desktop');

/**
 * `items` in order: system icons and places first (as given; by another column or the other way round, places by it too), then directories, then the rest, each group by what `by` says of each
 * item (numbers, or words as `collator` orders them), from the largest with `desc`; by name (numbers in it by value)
 * without `by`, and from A on where `by` does not tell two apart.
 */
export function sorted(items: Item[], collator: Intl.Collator, desc = false, by?: (item: Item) => number | string): Item[] {
  const group = (i: Item): number => (i.more !== undefined ? 3 : i.system || i.place ? 0 : i.dir ? 1 : 2);
  const sign = desc ? -1 : 1;
  return items
    .map((item, at) => ({ item, at, g: group(item), v: by ? by(item) : '' }))
    .sort((a, b) => {
      if (a.g !== b.g) return a.g - b.g;
      // System icons and places as given, but by another column or the other way round (This PC's).
      if (a.g === 0 && !by && !desc) return a.at - b.at;
      const order = typeof a.v === 'number' ? a.v - (b.v as number) : collator.compare(a.v, b.v as string);
      // Those `by` does not tell apart: by name, the usual way round whichever way it goes.
      return order * sign || collator.compare(a.item.name, b.item.name) * (by ? 1 : sign) || a.at - b.at;
    })
    .map((x) => x.item);
}

/** The listings, shared by the views that show a directory. */
export class Dirs {
  private readonly files: Files;
  /** Tells the display which directories are shown (its call watchFiles): the kernel watches those. */
  private readonly watchSet: (dirs: string[]) => void;
  private readonly shown = new Map<string, { listing: Listing; views: Set<(l: Listing) => void>; reading: boolean; again: boolean }>();
  private telling = false;
  private told = '';

  constructor(files: Files, watchSet: (dirs: string[]) => void) {
    this.files = files;
    this.watchSet = watchSet;
  }

  /** The listing of `path` as last read, if a view shows it. */
  get(path: string): Listing | undefined {
    return this.shown.get(path)?.listing;
  }

  /**
   * A view shows `path` from now on: `changed` hears its listing each time it is read (at once with what is there, the
   * first reading under way otherwise). Returns what ends it.
   */
  watch(path: string, changed: (l: Listing) => void): () => void {
    let d = this.shown.get(path);
    if (!d) {
      this.shown.set(path, (d = { listing: { path, entries: [], state: 'loading', truncated: false, dev: -1 }, views: new Set(), reading: false, again: false }));
      // Watched before it is first read: what changes between the two is heard of (read first, a change made before the
      // watch began never would be, and the listing would stay as it was read).
      this.say();
      void this.refresh(path);
    }
    d.views.add(changed);
    changed(d.listing);
    return () => {
      const x = this.shown.get(path);
      if (!x?.views.delete(changed) || x.views.size) return;
      this.shown.delete(path);
      this.tell();
    };
  }

  /** The directories shown, to the display, where they are not those it was last told. */
  private say(): void {
    const dirs = [...this.shown.keys()];
    const now = dirs.join('\0');
    if (now === this.told) return;
    this.told = now;
    this.watchSet(dirs);
  }

  /** The same, once for those that go in one task. */
  private tell(): void {
    if (this.telling) return;
    this.telling = true;
    queueMicrotask(() => {
      this.telling = false;
      this.say();
    });
  }

  /** Reads `path` again if a view shows it (one reading at a time: a change meanwhile makes one more). */
  async refresh(path: string): Promise<void> {
    const d = this.shown.get(path);
    if (!d) return;
    if (d.reading) return void (d.again = true);
    d.reading = true;
    let next: Listing;
    try {
      const [entries, self] = await Promise.all([this.files.list(path), this.files.stat(path)]);
      next = { path, entries, state: 'ready', truncated: entries.length >= this.files.page, dev: self.dev };
    } catch (err) {
      next = { path, entries: [], state: 'error', code: codeOf(err), error: String((err as Error)?.message ?? err), truncated: false, dev: -1 };
    }
    d.reading = false;
    if (this.shown.get(path) !== d) return;
    d.listing = next;
    for (const v of [...d.views]) v(next);
    if (d.again) {
      d.again = false;
      void this.refresh(path);
    }
  }

  /** The display's word that `dirs` changed (ToPage files), or an operation's that it changed them. */
  changed(dirs: Iterable<string>): void {
    for (const d of dirs) void this.refresh(d);
  }

  /** The file system `path` is on, where a listing says: the directory's own, or its entry's in the directory above. */
  devOf(path: string): number | undefined {
    const own = this.shown.get(path)?.listing;
    if (own && own.dev >= 0) return own.dev;
    const at = path.lastIndexOf('/');
    const above = this.shown.get(path.slice(0, at) || '/')?.listing;
    const e = above?.entries.find((x) => x.name === path.slice(at + 1));
    return e && e.type !== 'symlink' ? e.dev : undefined;
  }
}
