// The desktop's task manager (docs/desktop.md 任务管理器, src/display/tasks.ts): the rows it makes of the box's processes
// and what they use (the groups, the names, the CPU between two samples), their order, the words in both languages, and
// what its script (dist/desktop.tasks.js) holds.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileWords, opWords, taskWindowWords, taskWords, windowWords } from '../../src/display/files/words.ts';
import type { ScreenWindow } from '../../src/display/screen.ts';
import { cpuText, hitText, limitText, ordered, rowsOf, type TaskSample } from '../../src/display/tasks.ts';

const proc = (pid: number, comm: string, cpuMs: number, memoryBytes: number, argv = [comm], state = 'running') => ({ usage: { pid, comm, memoryBytes, userMs: cpuMs, systemMs: 0 }, ps: { pid, comm, argv, state } });
const sample = (procs: ReturnType<typeof proc>[]): TaskSample => ({
  usage: { processes: procs.map((p) => p.usage), box: { memoryBytes: 0, tasks: 0, processes: procs.length, fsBytes: 0, limits: { memoryBytes: null, processes: 96, tasks: 256, fsBytes: null }, hits: [] } },
  processes: procs.map((p) => p.ps),
});
const win = (id: number, pid: number, title: string, app?: string): ScreenWindow => ({ id, x: 0, y: 0, width: 1, height: 1, hidden: false, frame: null, surfaces: [], info: { id, title, appId: '', x: 0, y: 0, width: 1, height: 1, focused: false, pid, state: 'normal', decorated: true, resizable: true, ...(app && { app }) } });
const names: Record<string, string> = { 'foot.desktop': '终端' };

describe("the desktop's task manager: its rows (tasks.ts)", () => {
  const first = sample([proc(1, 'init', 0, 0), proc(5, 'foot', 100, 8 << 20), proc(7, 'bash', 40, 2 << 20, ['bash', '-l']), proc(9, 'wlwin', 0, 1 << 20), proc(11, 'zz', 0, 0, ['zz'], 'zombie'), proc(12, 'sh', 0, 0, [])]);
  const windows = [win(2, 5, 'foot 1', 'foot.desktop'), win(3, 5, 'foot 2', 'foot.desktop'), win(4, 9, 'Term'), win(6, 0, '任务管理器'), win(8, 0, 'docs')];

  it("applications by the name of the application they were registered as (or a window's title), with how many windows; the rest by command; not init, a zombie, nor the page's own windows", () => {
    const rows = rowsOf(first, 1000, null, windows, (id) => names[id]);
    assert.deepEqual(
      rows.map((r) => [r.pid, r.group, r.name, r.title, r.app ?? null, r.cpu, r.memory]),
      [
        [5, 'apps', '终端 (2)', 'foot 1\nfoot 2', 'foot.desktop', null, 8 << 20],
        [7, 'background', 'bash', 'bash -l', null, null, 2 << 20],
        [9, 'apps', 'Term', 'Term', null, null, 1 << 20],
        [12, 'background', 'sh', 'sh', null, null, 0],
      ],
    );
  });

  it('CPU: the CPU time used since the sample before over the time between them, of one core (more than 100 with threads); none known for one new since', () => {
    const before = rowsOf(first, 1000, null, windows, (id) => names[id]);
    const next = sample([proc(5, 'foot', 100 + 3000, 8 << 20), proc(7, 'bash', 40 + 50, 2 << 20), proc(9, 'wlwin', 0, 1 << 20), proc(13, 'new', 500, 0)]);
    const rows = rowsOf(next, 3000, { at: 1000, cpu: new Map(before.map((r) => [r.pid, r.cpuMs])) }, windows, (id) => names[id]);
    assert.deepEqual(rows.map((r) => [r.pid, r.cpu]), [[5, 150], [7, 2.5], [9, 0], [13, null]]);
    assert.deepEqual([cpuText(150), cpuText(2.5), cpuText(0.04), cpuText(12.4), cpuText(null)], ['150%', '2.5%', '0%', '12%', '—']);
  });

  it('in order within each group (applications first): by name from A by default; a number from the largest down; equal ones by pid, so they stay in place', () => {
    const collator = new Intl.Collator('en', { numeric: true });
    const rows = rowsOf(sample([proc(20, 'b', 0, 5), proc(21, 'a', 0, 5), proc(22, 'a', 0, 9), proc(23, 'w', 0, 1), proc(24, 'v', 0, 7)]), 1, null, [win(1, 23, 'Win'), win(2, 24, 'Viewer')], () => undefined);
    const order = (key: Parameters<typeof ordered>[1], desc: boolean): string[] => ordered(rows, key, desc, collator).map((r) => `${r.name}:${r.pid}`);
    assert.deepEqual(order('name', false), ['Viewer:24', 'Win:23', 'a:21', 'a:22', 'b:20']);
    assert.deepEqual(order('name', true), ['Win:23', 'Viewer:24', 'b:20', 'a:21', 'a:22']);
    assert.deepEqual(order('memory', true), ['Viewer:24', 'Win:23', 'a:22', 'b:20', 'a:21']);
    assert.deepEqual(order('pid', false), ['Win:23', 'Viewer:24', 'b:20', 'a:21', 'a:22']);
    // Read again with the same numbers: the same order (a sort that leaned on what came first would not promise it).
    assert.deepEqual(ordered([...rows].reverse(), 'memory', true, collator).map((r) => r.pid), ordered(rows, 'memory', true, collator).map((r) => r.pid));
    // A CPU not known yet is the least.
    const cpu = rowsOf(sample([proc(30, 'x', 0, 0), proc(31, 'y', 0, 0)]), 2, { at: 1, cpu: new Map([[31, 0]]) }, [], () => undefined);
    assert.deepEqual(ordered(cpu, 'cpu', true, collator).map((r) => r.pid), [31, 30]);
  });

  it('has every word in both languages', () => {
    const keys = (o: object): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? keys(v).map((x) => `${k}.${x}`) : [k])).sort();
    for (const words of [taskWords, taskWindowWords]) {
      assert.deepEqual(keys(words('zh-CN')), keys(words('en')));
      for (const lang of ['zh', 'en']) for (const v of Object.values(words(lang))) if (typeof v === 'string') assert.ok(v.length > 0);
    }
    assert.deepEqual([taskWords('zh-TW').taskManager, taskWords('fr').taskManager], ['任务管理器', 'Task Manager']);
    // How often a limit was met: once is no plural.
    assert.deepEqual([1, 3].map((n) => hitText(taskWindowWords('en'), n)), ['Limit reached once', 'Limit reached 3 times']);
    assert.deepEqual([1, 3].map((n) => hitText(taskWindowWords('zh'), n)), ['撞过上限 1 次', '撞过上限 3 次']);
    assert.deepEqual([limitText('zh', 'memory').title, limitText('en', 'fs').title, limitText('en', 'odd').title], ['内存到上限了', 'The storage limit was reached', 'odd']);
  });

  // Bundled as the build bundles it (scripts/build.mjs), what went in read off the bundler's account: the file layer is the desktop's, handed over.
  it('desktop.tasks.js is the window and its words, with two small functions of the file layer: not the layer, its view, its engine or its tables', async () => {
    const { build } = await import('esbuild');
    const r = await build({ entryPoints: ['src/display/tasks.ts'], absWorkingDir: new URL('../..', import.meta.url).pathname, bundle: true, minify: true, format: 'esm', target: 'es2022', write: false, metafile: true, outfile: 'desktop.tasks.js', logLevel: 'silent' });
    const inputs = Object.entries(Object.values(r.metafile.outputs)[0].inputs).filter(([, v]) => v.bytesInOutput > 0);
    assert.deepEqual(inputs.map(([file]) => file).sort(), ['src/display/files/client.ts', 'src/display/files/open.ts', 'src/display/files/words.ts', 'src/display/tasks.ts']);
    const bytes = Object.fromEntries(inputs.map(([file, v]) => [file.slice(file.lastIndexOf('/') + 1), v.bytesInOutput]));
    assert.ok(bytes['client.ts'] < 300 && bytes['open.ts'] < 400 && bytes['words.ts'] < 3000, JSON.stringify(bytes));
    // None of the file layer's own words.
    for (const word of [fileWords('zh').newFileName, opWords('en').deleteNote, windowWords('en').hidden]) assert.ok(!r.outputFiles[0].text.includes(word), word);
    // The words of a limit's notice are here alone: the desktop's script loads this one with the first.
    const desk = await build({ entryPoints: ['src/display/desktop.ts'], absWorkingDir: new URL('../..', import.meta.url).pathname, bundle: true, minify: true, format: 'esm', target: 'es2022', write: false, logLevel: 'silent' });
    for (const word of [taskWindowWords('en').limitNote, taskWindowWords('en').limit.memory]) {
      assert.ok(r.outputFiles[0].text.includes(word), word);
      assert.ok(!desk.outputFiles[0].text.includes(word), word);
    }
  });
});
