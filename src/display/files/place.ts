// Putting the desktop's icons where the user wants them (docs/desktop.md 桌面图标的位置), in the file windows' script
// (desktop.files.js): those dragged onto its blank, each to its cell or the nearest free one; all of them in an order
// (its menu's 排序方式); and the file they are kept in written, whole or not at all. Where they are read and laid out is
// the desktop's script's (spots.ts).

import { codeOf, dirOf, type Files } from './client.ts';
import type { Item } from './model.ts';
import { extOf } from './open.ts';
import { keyOf, SPOTS, SPOTS_COUNT, type Spots } from './spots.ts';
import type { MenuItem } from './shell.ts';
import type { Grid } from './view.ts';
import { windowWords } from './words.ts';

/** What the desktop shows: its items, their keys and cells (down the columns), the grid's size. */
export interface Shown {
  items: Item[];
  keys: string[];
  cells: number[];
  cols: number;
  rows: number;
}

/** What a file window's columns and the desktop's 排序方式 order by (by name: none, the order's own). */
export const BY = {
  name: undefined,
  size: (i: Item) => (i.dir ? 0 : (i.entry?.size ?? 0)),
  time: (i: Item) => i.entry?.mtimeMs ?? 0,
  type: (i: Item) => (i.dir ? '' : i.app ? 'desktop' : extOf(i.name)),
};

/** The desktop's menu 排序方式: each way `run` with what it orders by. */
export const menu = (lang: string, run: (by: (typeof BY)[keyof typeof BY]) => void): MenuItem[] => {
  const w = windowWords(lang);
  return [{ label: w.sortBy, items: (['name', 'time', 'type', 'size'] as const).map((k) => ({ label: w[k], run: () => run(BY[k]) })) }];
};

/**
 * The cells of items at `cells` in a grid of `cols` × `rows` once those `moving` go as the one at `held` goes to
 * (`col`, `row`): each as far and that way as it, where that is in the grid and free, else the free cell nearest to it
 * (the one held first, then in their order); the others stay.
 */
export function land(cells: number[], moving: boolean[], held: number, col: number, row: number, cols: number, rows: number): number[] {
  const out = [...cells];
  const taken = new Set(cells.filter((_, i) => !moving[i]));
  const [dc, dr] = [col - Math.floor(cells[held] / rows), row - (cells[held] % rows)];
  for (const i of [held, ...moving.flatMap((m, i) => (m && i !== held ? [i] : []))]) {
    const [c, r] = [Math.floor(cells[i] / rows) + dc, (cells[i] % rows) + dr];
    let best = -1;
    let far = Infinity;
    for (let k = 0; k < cols * rows && far > 0; k++) {
      const d = (Math.floor(k / rows) - c) ** 2 + ((k % rows) - r) ** 2;
      if (!taken.has(k) && d < far) [best, far] = [k, d];
    }
    taken.add(best);
    out[i] = best;
  }
  return out;
}

/** The file's text for `keys` (of the items there are now: what is gone is not kept; the first SPOTS_COUNT), each where `spots` says. */
export function spotsText(spots: Spots, keys: string[]): string {
  const out: Record<string, [string, unknown][]> = { files: [], system: [], places: [] };
  for (const k of keys.slice(0, SPOTS_COUNT)) if (spots.has(k)) out[k[0] === '\0' ? 'system' : k[0] === '/' ? 'places' : 'files'].push([k.replace('\0', ''), spots.get(k)]);
  return JSON.stringify({ version: 1, ...Object.fromEntries(Object.entries(out).map(([g, e]) => [g, Object.fromEntries(e)])) });
}

/** Puts each shown where `cells` says, but one out of the grid (shown in a free cell meanwhile) where it was put. */
function pin(spots: Spots, s: Shown, cells: number[], moved: (i: number) => boolean): void {
  s.keys.forEach((k, i) => {
    const c = spots.get(k);
    if (moved(i) || !c || (c[0] < s.cols && c[1] < s.rows)) spots.set(k, [Math.floor(cells[i] / s.rows), cells[i] % s.rows]);
  });
}

/** `items` dragged onto the desktop's blank, `held` let go at (`x`, `y`) of `grid`, in the cell there (the nearest, beyond it): where they go, and every other where it is, in `spots`. */
export function put(spots: Spots, s: Shown, items: Item[], held: Item, x: number, y: number, grid: Grid): void {
  const cell = (d: number, n: number, size: number): number => Math.max(0, Math.min(n - 1, Math.floor(d / (size + grid.gap))));
  const [col, row] = [cell(x - grid.padX, s.cols, grid.cw), cell(y - grid.padY, s.rows, grid.ch)];
  const moving = new Set(items.map(keyOf));
  const m = s.keys.map((k) => moving.has(k));
  const h = s.keys.indexOf(keyOf(held));
  if (h >= 0) pin(spots, s, land(s.cells, m, h, col, row, s.cols, s.rows), (i) => m[i]);
}

/** All of them in `order` (the system icons first), from the top of the first column on, in `spots`. */
export function arrange(spots: Spots, s: Shown, order: Item[]): void {
  order.forEach((item, i) => spots.set(keyOf(item), [Math.floor(i / s.rows), i % s.rows]));
}

/**
 * Keeps each shown where it is (one out of the grid, where it was put), and the file saying so, a little later, where it
 * does not already (`last`: what it was last given). Those gone stay known (a restore brings one back to its cell), but no
 * more than SPOTS_COUNT are known in all: the oldest of those gone go first.
 */
export function keep(spots: Spots, s: Shown, files: Files, last: { text?: string; timer?: ReturnType<typeof setTimeout> }): void {
  pin(spots, s, s.cells, () => false);
  const shown = new Set(s.keys);
  for (const k of spots.keys()) {
    if (spots.size <= SPOTS_COUNT) break;
    if (!shown.has(k)) spots.delete(k);
  }
  const text = spotsText(spots, s.keys);
  if (text === last.text) return;
  last.text = text;
  clearTimeout(last.timer);
  last.timer = setTimeout(() => void save(files, text).catch((err) => console.warn(`[h5box] ${SPOTS}: ${err?.message ?? err}`)), 300);
}

/**
 * Writes the file: a new one beside it, renamed over it (it is the one or the other, whole; a link there is replaced,
 * not followed). Its directories are made where they are not there, and each must be one, not a link: a program of the
 * box could put one there, and what is written would go where it points.
 */
export async function save(files: Files, text: string): Promise<void> {
  for (const d of [dirOf(dirOf(SPOTS)), dirOf(SPOTS)]) {
    await files.mkdir(d, { mode: 0o700 }).catch((err) => {
      if (codeOf(err) !== 'EEXIST') throw err;
    });
    if ((await files.stat(d, true)).type !== 'directory') throw new Error(`ENOTDIR: ${d} is not a directory`);
  }
  const tmp = `${SPOTS}.new`;
  await files.unlink(tmp).catch(() => {});
  await files.save(tmp, new TextEncoder().encode(text), 'new');
  await files.rename(tmp, SPOTS, { exclusive: false });
}
