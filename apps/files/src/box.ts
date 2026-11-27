// The file manager's side of the box (docs/app-packages.md 第 6 步): the directories it has read, as the list of
// FileItems react-file-manager shows (its paths are the box's: "/root/a.txt"; the box's root is its "" folder), and what
// each of its operations does with window.h5box.files. Nothing here draws: main.tsx does, and the tests call this.

import type { FileEntry, PageFiles } from '../../../src/portal/app.ts';

/** A file as react-file-manager takes it. */
export interface Item {
  name: string;
  isDirectory: boolean;
  path: string;
  updatedAt?: string;
  size?: number;
}

/** The directory `path` is in ("" for the root's, as react-file-manager has it). */
export function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}

/** `name` in directory `dir` (a react-file-manager path: "" is the root). */
export function join(dir: string, name: string): string {
  return `${dir}/${name}`;
}

/**
 * `name` if it names one entry (react-file-manager refuses a "/" typed, not one pasted): EINVAL for "", ".", ".." or a
 * name with "/" (it would name another place).
 */
function entryName(name: string): string {
  if (name === '' || name === '.' || name === '..' || name.includes('/')) throw Object.assign(new Error(`EINVAL: not a name: ${name}`), { code: 'EINVAL' });
  return name;
}

/** The box's path of a react-file-manager folder ("" is "/"). */
export const boxPath = (dir: string): string => dir || '/';

function item(dir: string, e: FileEntry): Item {
  const isDirectory = e.type === 'directory' || (e.type === 'symlink' && e.targetType === 'directory');
  return { name: e.name, isDirectory, path: join(dir, e.name), updatedAt: new Date(e.mtimeMs).toISOString(), ...(!isDirectory && { size: e.size }) };
}

/**
 * A name for a copy of `name` in a directory that has `taken`: the name itself if free, else "a (2).txt", "a (3).txt", …
 * (before the extension of a file; a directory's whole name).
 */
export function freeName(name: string, taken: Set<string>, isDirectory: boolean): string {
  if (!taken.has(name)) return name;
  const dot = isDirectory ? -1 : name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 2; ; n++) {
    const next = `${stem} (${n})${ext}`;
    if (!taken.has(next)) return next;
  }
}

/** Whether `path` is `dir` or inside it. */
export const within = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);

/** The directories read so far, and their entries: what the file manager shows. */
export class Tree {
  private readonly dirs = new Map<string, Item[]>();
  private readonly files: PageFiles;
  constructor(files: PageFiles) {
    this.files = files;
  }

  /** Every item read, for react-file-manager's `files`. */
  items(): Item[] {
    return [...this.dirs.values()].flat();
  }

  /** The names in directory `dir`, as last read. */
  names(dir: string): Set<string> {
    return new Set((this.dirs.get(dir) ?? []).map((i) => i.name));
  }

  /** Reads directory `dir` again; what it no longer has goes, with whatever was read below it. */
  async load(dir: string): Promise<void> {
    const items = (await this.files.list(boxPath(dir))).map((e) => item(dir, e));
    const now = new Set(items.filter((i) => i.isDirectory).map((i) => i.path));
    for (const old of this.dirs.get(dir) ?? []) {
      if (old.isDirectory && !now.has(old.path)) this.forget(old.path);
    }
    this.dirs.set(dir, items);
  }

  /** `dir` and every directory above it, from the root down (to show `dir` with its path). */
  async open(dir: string): Promise<void> {
    const levels = [''];
    for (const name of dir.split('/').filter((n) => n !== '')) levels.push(join(levels[levels.length - 1], name));
    for (const d of levels) await this.load(d);
  }

  /** Forgets what was read at and below `dir`. */
  forget(dir: string): void {
    for (const d of [...this.dirs.keys()]) if (within(d, dir)) this.dirs.delete(d);
  }

  /** Reads again the directories `paths` are in (after a change), those still read. */
  async reload(paths: string[]): Promise<void> {
    const dirs = new Set(paths.map(parentOf));
    for (const d of dirs) {
      if (!this.dirs.has(d)) continue;
      try {
        await this.load(d);
      } catch {
        // Gone itself: the one above it shows that.
        this.forget(d);
      }
    }
  }
}

/** What each of the file manager's operations does in the box; each returns the paths it changed. */
export function operations(files: PageFiles, tree: Tree) {
  return {
    async createFolder(dir: string, name: string): Promise<Item> {
      const path = join(dir, entryName(name));
      await files.mkdir(path);
      return { name, isDirectory: true, path };
    },

    async rename(from: string, name: string): Promise<string[]> {
      const to = join(parentOf(from), entryName(name));
      if (to !== from) await files.rename(from, to);
      return [from, to];
    },

    async remove(paths: string[]): Promise<string[]> {
      for (const p of paths) await files.remove(p, { recursive: true });
      return paths;
    },

    /**
     * Copies or moves `items` into directory `dest`. A copy into the directory it is in gets a free name ("a (2).txt");
     * one that would replace a file there fails (EEXIST), as does a folder into itself. A move to another file system
     * (EXDEV) copies and removes.
     */
    async paste(items: Item[], dest: string, how: 'copy' | 'move'): Promise<string[]> {
      const changed: string[] = [];
      const taken = tree.names(dest);
      for (const it of items) {
        if (how === 'move') {
          const to = join(dest, it.name);
          if (to === it.path) continue;
          try {
            await files.rename(it.path, to);
          } catch (err) {
            if ((err as { code?: string }).code !== 'EXDEV') throw err;
            await files.copy(it.path, to, { recursive: true });
            await files.remove(it.path, { recursive: true });
          }
          changed.push(it.path, to);
        } else {
          const name = parentOf(it.path) === dest ? freeName(it.name, taken, it.isDirectory) : it.name;
          taken.add(name);
          const to = join(dest, name);
          await files.copy(it.path, to, { recursive: true });
          changed.push(to);
        }
      }
      return changed;
    },
  };
}
