// Where the desktop's icons are (docs/desktop.md 桌面图标的位置), without a page or a kernel: the file read as what a
// program of the box may have written there (files/spots.ts spotsOf: whatever it holds, the desktop starts, with only
// what is as it should be); where each goes in the grid (cellsOf); where those dragged land (place.ts land, put); the
// order of 排序方式 (arrange); what is kept and written (keep, spotsText). Writing the file is the integration test's
// (tests/integration/shell-files.test.ts), against the box's real files.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Files } from '../../src/display/files/client.ts';
import type { Item } from '../../src/display/files/model.ts';
import { arrange, keep, land, put, spotsText, type Shown } from '../../src/display/files/place.ts';
import { cellsOf, keyOf, SPOT_END, SPOTS_COUNT, SPOTS_MAX, spotsOf, type Spots } from '../../src/display/files/spots.ts';
import type { Grid } from '../../src/display/files/view.ts';

const enc = (v: unknown): Uint8Array => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
const file = (name: string): Item => ({ path: `/root/Desktop/${name}`, name, dir: false });
const system = (id: string): Item => ({ path: id, name: id, dir: true, system: { id, name: id, path: id, drop: false, icon: '', open: () => {}, menu: () => [] } });
/** What the desktop shows of `items` in a grid of `cols` × `rows`, laid out by `spots` as the desktop does (desktop.ts). */
const shownOf = (items: Item[], spots: Spots, cols: number, rows: number): Shown => {
  const keys = items.map(keyOf);
  return { items, keys, cells: cellsOf(keys.map((k) => spots.get(k)), cols, rows), cols, rows };
};
/** Cells by name: [column, row]. */
const at = (s: Shown, cells = s.cells): Record<string, number[]> => Object.fromEntries(s.items.map((i, n) => [i.name, [Math.floor(cells[n] / s.rows), cells[n] % s.rows]]));

describe("the desktop's icons where the user put them (files/spots.ts, place.ts)", () => {
  it('keys: a file of ~/Desktop by its name, a system icon by its id (apart from any name), a place by its path', () => {
    assert.equal(keyOf(file('a.txt')), 'a.txt');
    assert.equal(keyOf(system('trash')), '\0trash');
    assert.equal(keyOf({ path: '/mnt/data', name: 'data', dir: true }), '/mnt/data');
    assert.equal(keyOf({ path: '/root/Desktop/term.desktop', name: 'Term', dir: false }), 'term.desktop', 'a launcher by its file');
  });

  it('the file read back as it was written; names of any kind (__proto__, quotes, CJK) as names', () => {
    const spots: Spots = new Map([['a.txt', [0, 2]], ['__proto__', [1, 0]], ['"q".md', [2, 3]], ['文档', [0, 5]], ['\0computer', [0, 0]], ['/mnt/x', [3, 1]], ['gone.txt', [9, 9]]]);
    const text = spotsText(spots, ['a.txt', '__proto__', '"q".md', '文档', '\0computer', '/mnt/x']);
    assert.deepEqual(JSON.parse(text), { version: 1, files: { 'a.txt': [0, 2], ['__proto__']: [1, 0], '"q".md': [2, 3], 文档: [0, 5] }, system: { computer: [0, 0] }, places: { '/mnt/x': [3, 1] } });
    assert.ok(!text.includes('gone.txt'), 'what is not there now is not written');
    const back = spotsOf(enc(text));
    assert.deepEqual([...back].sort(), [...spots].filter(([k]) => k !== 'gone.txt').sort());
  });

  it('a file that is no such file is none, whatever it holds: the desktop is laid out as if there were none', () => {
    for (const bad of ['', 'not json', '{', 'null', '7', '"text"', '[]', '[[0,0]]', '{}', '{"version":2,"files":{"a":[0,0]}}', '{"version":"1","files":{"a":[0,0]}}', '{"files":{"a":[0,0]}}', '﻿{"version":1', '['.repeat(100_000) + ']'.repeat(100_000)]) {
      assert.deepEqual(spotsOf(enc(bad)), new Map(), JSON.stringify(bad.slice(0, 40)));
    }
    assert.deepEqual(spotsOf(new Uint8Array([0xff, 0xfe, 0x00, 0x7b])), new Map(), 'bytes that are no text');
  });

  it("each entry checked: two whole numbers from 0 below the bound; a name's bytes, a path's; how many; groups that are not objects give nothing; keys not known are left", () => {
    const long = 'é'.repeat(128); // 256 bytes
    const s = spotsOf(enc({
      version: 1,
      extra: { 'x.txt': [0, 0] },
      files: {
        ok: [1, 2], neg: [-1, 0], frac: [0.5, 0], big: [SPOT_END, 0], edge: [SPOT_END - 1, SPOT_END - 1], three: [1, 2, 3], one: [1], str: ['1', '2'], obj: { 0: 1, 1: 2, length: 2 }, nul: null, nan: 'NaN', inf: [1e309, 0],
        [long]: [0, 0], [long.slice(1) + 'a']: [0, 1],
      },
      system: { trash: [0, 1], computer: 'x' },
      places: { ['/' + 'p'.repeat(4096)]: [0, 0], '/mnt/ok': [2, 2] },
    }));
    assert.deepEqual(Object.fromEntries(s), { ok: [1, 2], edge: [SPOT_END - 1, SPOT_END - 1], [long.slice(1) + 'a']: [0, 1], '\0trash': [0, 1], '/mnt/ok': [2, 2] });
    for (const g of ['"files"', '"files":"abc"', '"files":7', '"files":true']) assert.deepEqual(spotsOf(enc(`{"version":1,${g.includes(':') ? g : `${g}:null`}}`)), new Map(), g);
    const many = Object.fromEntries(Array.from({ length: SPOTS_COUNT + 500 }, (_, i) => [`f${i}`, [i % 7, i % 5]]));
    assert.equal(spotsOf(enc({ version: 1, files: many })).size, SPOTS_COUNT, 'no more than the bound, of however many');
    // What the desktop reads at most is more than it ever writes: 256 icons of the longest names, each escaped.
    assert.ok(spotsText(new Map(Array.from({ length: 256 }, (_, i) => [`${i}${'\u0001'.repeat(252)}`, [999, 999]])), Array.from({ length: 256 }, (_, i) => `${i}${'\u0001'.repeat(252)}`)).length < SPOTS_MAX);
  });

  it('a group that is an array gives nothing (not items named 0, 1, …)', () => {
    assert.deepEqual(spotsOf(enc({ version: 1, files: [[7, 3]], system: [[1, 1]], places: [[2, 2]] })), new Map());
  });

  it('files: names of ~/Desktop only (no / or NUL, not . or ..): none of them a system icon or a place', () => {
    const s = spotsOf(enc({ version: 1, files: { '\0trash': [7, 3], '/mnt/x': [1, 1], 'a/b': [2, 2], '.': [3, 3], '..': [4, 4], 'a\0b': [5, 5], '.hidden': [6, 6], '..x': [6, 5], 'a\nb': [6, 4] } }));
    assert.deepEqual(Object.fromEntries(s), { '.hidden': [6, 6], '..x': [6, 5], 'a\nb': [6, 4] });
  });

  it('system: the ids of the system icons only (computer, trash)', () => {
    const s = spotsOf(enc({ version: 1, system: { computer: [1, 0], trash: [2, 0], 'a.txt': [3, 0], '/mnt/x': [4, 0], '': [5, 0], toString: [6, 0] } }));
    assert.deepEqual(Object.fromEntries(s), { '\0computer': [1, 0], '\0trash': [2, 0] });
  });

  it('places: absolute paths only', () => {
    const s = spotsOf(enc({ version: 1, places: { '/mnt/x': [1, 0], 'mnt/x': [2, 0], 'a.txt': [3, 0], '\0trash': [4, 0], '': [5, 0] } }));
    assert.deepEqual(Object.fromEntries(s), { '/mnt/x': [1, 0] });
  });

  it('the largest file read (SPOTS_MAX) is read in milliseconds', () => {
    const many = Object.fromEntries(Array.from({ length: 30_000 }, (_, i) => [`n${i}`, [1, 1]]));
    const bytes = enc({ version: 1, files: many });
    assert.ok(bytes.length <= SPOTS_MAX);
    const t0 = performance.now();
    spotsOf(bytes);
    assert.ok(performance.now() - t0 < 200, `${performance.now() - t0} ms`);
  });

  it('laid out: with nothing put, in their order down the columns; each where put if in the grid and free; the rest in the first free cells', () => {
    assert.deepEqual(cellsOf([undefined, undefined, undefined], 3, 2), [0, 1, 2]);
    assert.deepEqual(cellsOf([undefined, [1, 1], undefined, [0, 0]], 3, 2), [1, 3, 2, 0]);
    // Two put in one cell: the first there, the other in the first free one; one out of the grid: the first free one, its own kept.
    assert.deepEqual(cellsOf([[2, 0], [2, 0], [5, 0], [0, 9]], 3, 2), [4, 0, 1, 2]);
    // As many as there are cells: all of them shown.
    assert.deepEqual(cellsOf([[0, 0], undefined, undefined, undefined], 2, 2).sort(), [0, 1, 2, 3]);
  });

  it('dragged onto a free cell: there; the others not moved; a group keeps its shape; onto a taken cell or past the edge: the nearest free one', () => {
    const items = ['A', 'B', 'C', 'D', 'E'].map(file);
    const s = shownOf(items, new Map(), 4, 3);
    assert.deepEqual(at(s), { A: [0, 0], B: [0, 1], C: [0, 2], D: [1, 0], E: [1, 1] });
    const moving = (...names: string[]): boolean[] => items.map((i) => names.includes(i.name));
    assert.deepEqual(at(s, land(s.cells, moving('B'), 1, 3, 2, 4, 3)), { A: [0, 0], B: [3, 2], C: [0, 2], D: [1, 0], E: [1, 1] });
    // B and C, C held, to (3, 1): B to (3, 0), as it was above C.
    assert.deepEqual(at(s, land(s.cells, moving('B', 'C'), 2, 3, 1, 4, 3)), { A: [0, 0], B: [3, 0], C: [3, 1], D: [1, 0], E: [1, 1] });
    // B and C, C held, to (3, 0): B would be above the grid, so the free cell nearest to (3, -1).
    assert.deepEqual(at(s, land(s.cells, moving('B', 'C'), 2, 3, 0, 4, 3)), { A: [0, 0], B: [2, 0], C: [3, 0], D: [1, 0], E: [1, 1] });
    // A onto D: the nearest free cell to D's ((2, 0), not A's own); among those as near, the first down the columns.
    assert.deepEqual(at(s, land(s.cells, moving('A'), 0, 1, 0, 4, 3)), { A: [0, 0], B: [0, 1], C: [0, 2], D: [1, 0], E: [1, 1] }, "its own cell is free again, and as near as (2, 0): the first");
    assert.deepEqual(at(s, land(s.cells, moving('E'), 4, 1, 0, 4, 3)), { A: [0, 0], B: [0, 1], C: [0, 2], D: [1, 0], E: [1, 1] }, 'E onto D: its own cell as near as (2, 0), and first');
    assert.deepEqual(at(s, land(s.cells, moving('E'), 4, 2, 1, 4, 3)), { A: [0, 0], B: [0, 1], C: [0, 2], D: [1, 0], E: [2, 1] });
    assert.deepEqual(at(s, land(s.cells, moving('A'), 0, 1, 2, 4, 3)), { A: [1, 2], B: [0, 1], C: [0, 2], D: [1, 0], E: [1, 1] });
    assert.deepEqual(at(s, land(s.cells, moving('A'), 0, 1, 1, 4, 3)), { A: [1, 2], B: [0, 1], C: [0, 2], D: [1, 0], E: [1, 1] }, 'A onto E, (1, 1): (1, 2) and (2, 1) as near, the first down the columns');
    // All of them one column right: each moves; none lands on another.
    assert.deepEqual(at(s, land(s.cells, moving('A', 'B', 'C', 'D', 'E'), 0, 1, 0, 4, 3)), { A: [1, 0], B: [1, 1], C: [1, 2], D: [2, 0], E: [2, 1] });
  });

  it('put: those dragged where they land, every other where it is shown (one out of the grid where it was put), in the cell under the pointer', () => {
    const items = [system('computer'), ...['A', 'B', 'C', 'X'].map(file)];
    const spots: Spots = new Map([['X', [7, 0]]]);
    const s = shownOf(items, spots, 3, 3);
    assert.deepEqual(at(s), { computer: [0, 0], A: [0, 1], B: [0, 2], C: [1, 0], X: [1, 1] }, 'X out of the grid: shown in the first free cell');
    const grid: Grid = { cols: 3, rows: 3, cw: 90, ch: 94, padX: 10, padY: 10, gap: 4, icon: 48 };
    // The pointer at the middle of cell (2, 2), with A.
    put(spots, s, [items[1]], items[1], 10 + 2 * 94 + 45, 10 + 2 * 98 + 47, grid);
    assert.deepEqual(Object.fromEntries(spots), { '\0computer': [0, 0], A: [2, 2], B: [0, 2], C: [1, 0], X: [7, 0] });
    // Past the grid's edge: the cell at the edge nearest to the pointer, (2, 0).
    put(spots, shownOf(items, spots, 3, 3), [items[2]], items[2], 5000, -40, grid);
    assert.deepEqual(spots.get('B'), [2, 0]);
  });

  it('kept: one shown where it was not put (new, or its cell taken) is put there; one out of the grid stays where it was put; the text says what there is', () => {
    const items = ['A', 'B', 'N'].map(file);
    const spots: Spots = new Map([['A', [0, 0]], ['B', [0, 0]], ['far', [9, 9]], ['gone.txt', [1, 1]]]);
    const s = shownOf([...items, file('far')], spots, 2, 2);
    const writes: string[] = [];
    const files = { save: async () => writes.push('save') } as unknown as Files;
    const last: { text?: string; timer?: ReturnType<typeof setTimeout> } = {};
    keep(spots, s, files, last);
    const first = last.timer;
    clearTimeout(first);
    assert.deepEqual(Object.fromEntries(spots), { A: [0, 0], B: [0, 1], N: [1, 0], far: [9, 9], 'gone.txt': [1, 1] }, 'what is gone stays known (a restore brings it back to its cell)');
    assert.deepEqual(JSON.parse(last.text!).files, { A: [0, 0], B: [0, 1], N: [1, 0], far: [9, 9] });
    const before = last.text;
    keep(spots, s, files, last);
    assert.equal(last.text, before);
    assert.equal(last.timer, first, 'nothing new to write: no write');
    assert.deepEqual(writes, []);
  });

  it('names made and removed 3000 times: no more than SPOTS_COUNT known (the oldest of those gone go first), those shown where they were; the text no more than SPOTS_COUNT', () => {
    const stay = ['A', 'B'].map(file);
    const spots: Spots = new Map([['A', [3, 1]], ['B', [5, 0]]]);
    const last: { text?: string; timer?: ReturnType<typeof setTimeout> } = {};
    for (let i = 0; i < 3000; i++) {
      keep(spots, shownOf([...stay, file(`tmp${i}`)], spots, 8, 4), {} as Files, last);
      clearTimeout(last.timer);
    }
    assert.equal(spots.size, SPOTS_COUNT);
    assert.deepEqual([spots.get('A'), spots.get('B'), spots.has('tmp2999'), spots.has('tmp2998'), spots.has('tmp0')], [[3, 1], [5, 0], true, true, false]);
    const many = Array.from({ length: SPOTS_COUNT + 100 }, (_, i) => `f${i}`);
    const text = spotsText(new Map(many.map((k, i) => [k, [i % 9, i % 7]])), many);
    assert.equal(Object.keys(JSON.parse(text).files).length, SPOTS_COUNT);
  });

  it('排序方式: all in that order down the columns from the top of the first (the order is the caller\'s: the system icons first)', () => {
    const items = [system('trash'), ...['c', 'a', 'b'].map(file)];
    const spots: Spots = new Map([['a', [5, 5]]]);
    const s = shownOf(items, spots, 4, 2);
    arrange(spots, s, [items[0], items[2], items[3], items[1]]);
    assert.deepEqual(Object.fromEntries(spots), { '\0trash': [0, 0], a: [0, 1], b: [1, 0], c: [1, 1] });
  });

  it('500 icons laid out and all of them dragged at once in milliseconds', () => {
    const n = 500;
    const spots: Spots = new Map(Array.from({ length: n }, (_, i) => [`f${i}`, [(i * 7) % 40, (i * 3) % 20] as [number, number]]));
    let t0 = performance.now();
    const cells = cellsOf(Array.from({ length: n }, (_, i) => spots.get(`f${i}`)), 40, 20);
    const lay = performance.now() - t0;
    t0 = performance.now();
    land(cells, cells.map(() => true), 0, 1, 1, 40, 20);
    const drag = performance.now() - t0;
    assert.equal(new Set(cells).size, n);
    assert.ok(lay < 20 && drag < 200, `layout ${lay} ms, drag ${drag} ms`);
  });
});
