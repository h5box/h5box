// Where the desktop's icons are (docs/desktop.md 桌面图标的位置): the cells of its grid the user put them in, read from
// a file of the box's home directory, which every program of the box can change: what it says is checked item by item
// (a name's bytes, a cell's numbers, how many), and what is not as it should be is left out, a file that is no such
// file whole. And where each icon goes: where it was put, if that is in the grid and no other is there; the rest, in
// their order, the first cells free (down the first column, then the next). The desktop's script has this; what moves,
// orders and writes them is the file windows' (place.ts).

import { DESKTOP, HOME } from '../home.ts';
import type { Item } from './model.ts';

/** The file: the user's configuration directory (XDG), the shell's. */
export const SPOTS = `${HOME}/.config/h5box/desktop.json`;
/** The most bytes of it read (more: as if there were none); the most items it gives; a column's or row's bound. */
export const SPOTS_MAX = 512 << 10;
export const SPOTS_COUNT = 1024;
export const SPOT_END = 1000;

/** A cell: its column and row (from the top left). */
export type Cell = [number, number];
/** By key (keyOf): files by their names, the system icons' ids after a NUL, places by their paths. */
export type Spots = Map<string, Cell>;

/** The file's groups: what a key starts with in each, what a key of it is (a name of ~/Desktop; a system icon's id; an absolute path), its most bytes. */
const GROUPS = [['files', '', /^(?!\.\.?$)[^/\0]+$/, 255], ['system', '\0', /^(computer|trash|browser)$/, 255], ['places', '', /^\//, 4096]] as const;

/** What an item of the desktop is known by in the file: a file of ~/Desktop by its name, a system icon by its id, a place by its path. */
export const keyOf = (i: Item): string => (i.system ? `\0${i.system.id}` : i.path.startsWith(`${DESKTOP}/`) ? i.path.slice(DESKTOP.length + 1) : i.path);

/** The cells in a file's bytes: those that are as they should be (none, where it is no such file). */
export function spotsOf(data: Uint8Array): Spots {
  const out: Spots = new Map();
  try {
    const j = JSON.parse(new TextDecoder().decode(data));
    if (j.version === 1) {
      // A group is an object (an array is none); in it, what is of it, of at most its bytes (a path that names nothing here
      // is no use, and harmless: it is never written back), two whole numbers in bounds.
      for (const [g, pre, key, most] of GROUPS) {
        for (const [k, v] of Object.entries(Array.isArray(j[g]) ? {} : (j[g] ?? {}))) {
          if (out.size < SPOTS_COUNT && key.test(k) && new TextEncoder().encode(k).length <= most && Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n >= 0 && n < SPOT_END)) out.set(pre + k, [v[0], v[1]]);
        }
      }
    }
  } catch {
    // Not JSON, or not an object: no cells.
  }
  return out;
}

/**
 * The cell of each of `cells.length` items (an index down the columns: column × rows + row) in a grid of `cols` × `rows`
 * (as many cells as items at least): its own (`cells[i]`) where that is in the grid and no item before it took it, else the first free one.
 */
export function cellsOf(cells: (Cell | undefined)[], cols: number, rows: number): number[] {
  const taken = new Set<number>();
  const at = cells.map((c) => (c && c[0] < cols && c[1] < rows && !taken.has(c[0] * rows + c[1]) ? (taken.add(c[0] * rows + c[1]), c[0] * rows + c[1]) : -1));
  let free = 0;
  return at.map((c) => {
    if (c >= 0) return c;
    while (taken.has(free)) free++;
    taken.add(free);
    return free;
  });
}
