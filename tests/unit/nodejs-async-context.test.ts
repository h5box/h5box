// The rewrite behind AsyncLocalStorage in the Node.js runtime
// (src/nodejs/bindings/awaits.ts, src/nodejs/edits.ts), on the host: rewritten
// code keeps its lines, each await resumes in the frame of the code that
// awaited (a stand-in for the runtime's hook, in a vm context), and columns in
// stack traces map back to the program's own, as V8 reports them for the code
// before the rewrite. Needs acorn from the Node.js source tarball.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { awaitEdits } from '../../src/nodejs/bindings/awaits.ts';
import { applyEdits, originalColumn, shiftFirstLine } from '../../src/nodejs/edits.ts';
import { NODE_VERSION } from '../../tools/nodejs/build.mjs';

describe('Node.js runtime: rewriting a source in place', () => {
  it('keeps line breaks and maps columns back, put-in text to where it went', () => {
    const src = 'import {\n  a,\n} from "x";\nlet b = 1; f(b);\n';
    const out = applyEdits(src, [
      { start: 0, end: src.indexOf(';') + 1, text: '' },
      { start: src.indexOf('f('), end: src.indexOf('f('), text: 'HOOK(' },
      { start: src.indexOf('b);') + 1, end: src.indexOf('b);') + 1, text: ')' },
    ], '', 'a.js');
    assert.equal(out, '\n\n\nlet b = 1; HOOK(f(b));\n');
    const line4 = out.split('\n')[3];
    // f( moved by 5; the text put in stands for the place it went.
    assert.equal(originalColumn('a.js', 4, line4.indexOf('f(') + 1), 12);
    assert.equal(originalColumn('a.js', 4, line4.indexOf('HOOK') + 3), 12);
    assert.equal(originalColumn('a.js', 4, 3), 3);
    assert.equal(originalColumn('other.js', 4, 30), 30);
  });

  it('moves the first line by a wrapper put in front of it', () => {
    applyEdits('x();\ny();\n', [], '', 'w.js');
    shiftFirstLine('w.js', 62);
    assert.equal(originalColumn('w.js', 1, 63), 1);
    assert.equal(originalColumn('w.js', 2, 1), 1);
  });
});

const acornDir = join(import.meta.dirname, '../../node_modules/.cache/h5box-nodejs', `node-v${NODE_VERSION}`, 'deps/acorn');
const skip = existsSync(acornDir) ? false : 'needs the Node.js source tarball (node tools/nodejs/build.mjs)';

describe('Node.js runtime: rewriting await for AsyncLocalStorage', { skip }, () => {
  const load = async () => ({
    acorn: await import(pathToFileURL(join(acornDir, 'acorn/dist/acorn.mjs')).href),
    walk: await import(pathToFileURL(join(acornDir, 'acorn-walk/dist/walk.mjs')).href),
  });
  /** `src` rewritten as the runtime rewrites a CommonJS module (an ES module with `module`). */
  const rewrite = async (src: string, file: string, module = false): Promise<string> => {
    const { acorn, walk } = await load();
    const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: module ? 'module' : 'script', allowReturnOutsideFunction: true });
    const top = new Set<string>();
    const edits = awaitEdits(src, ast, walk, module ? top : undefined);
    return applyEdits(src, edits, top.size ? `let ${[...top].join(', ')};` : '', file);
  };
  /** A context with the runtime's hook over its own `frame` (its arrays are of its realm: Array.from them). */
  const context = () => {
    const NONE = Symbol('none');
    const ctx = vm.createContext({ setTimeout, frame: undefined, result: undefined });
    const restore = (n: unknown) => (ctx.frame = n === NONE ? undefined : n);
    ctx.__h5box_ac = { c: () => (ctx.frame === undefined ? NONE : ctx.frame), r: (v: unknown, n: unknown) => (restore(n), v), s: restore };
    return ctx;
  };

  it('resumes each await in the frame of the code that awaited, in every form', async () => {
    const src = `'use strict';
const tick = (v, fail) => new Promise((res, rej) => setTimeout(() => (fail ? rej(new Error(v)) : res(v)), 2));
async function worker(name) {
  'use strict';
  frame = name;
  const seen = [await tick(1) && frame];
  try {
    await tick(2, true);
  } catch {
    seen.push(frame);
  } finally {
    seen.push(frame);
  }
  seen.push((await (await tick(3)) + await tick(4)) && frame);
  outer: for await (const x of [tick(5), tick(6)]) { seen.push(frame); frame = 'changed'; if (x === 6) break outer; }
  seen.push(frame);
  const parenthesized = async () => ({ v: await tick(7) });
  const nextLine = async () =>
    await tick(8);
  await parenthesized(); await nextLine();
  // A for await right at the start of its function (as minified code has it): the locals are declared before it.
  for await (const x of (async function* (src) {for await (const y of src) yield y; })([tick(9)])) seen.push(x && frame);
  seen.push(frame, this === undefined);
  return seen.join();
}
result = Promise.all([worker('A'), worker('B')]);
`;
    const out = await rewrite(src, 'forms.js');
    assert.equal(out.split('\n').length, src.split('\n').length);
    const ctx = context();
    vm.runInContext(out, ctx);
    assert.deepEqual(Array.from(await ctx.result), ['A,A,A,A,A,A,A,A,A,true', 'B,B,B,B,B,B,B,B,B,true']);
  });

  it('notes the frame once the awaited expression is evaluated, as V8 does', async () => {
    const src = `async function before() { frame = 'before'; await 0; }
async function after() { await 0; frame = 'after'; }
result = (async () => { await after(); const x = frame; await before(); return [x, frame]; })();
`;
    const ctx = context();
    vm.runInContext(await rewrite(src, 'enter.js'), ctx);
    assert.deepEqual(Array.from(await ctx.result), [undefined, 'before']);
  });

  it("an ES module's top-level awaits", async () => {
    const src = "frame = 'top';\nawait null;\nconst a = frame;\ntry { await Promise.reject(1); } catch { result = [a, frame]; }\n";
    const out = await rewrite(src, 'top.mjs', true);
    const ctx = context();
    // As the runtime runs a module's body: in an async function.
    await vm.runInContext(`(async () => { ${out} })()`, ctx);
    assert.deepEqual(Array.from(ctx.result), ['top', 'top']);
  });

  it('stack frames give the columns V8 gives for the code as written', async () => {
    const src = [
      "async function f() { await null; throw new Error('x'); }",
      'async function g() {',
      '  const v = await Promise.resolve(1);   await f(); return v;',
      '}',
      'result = g().catch((e) => e.stack);',
      '',
    ].join('\n');
    const frames = (stack: string, file: string, map: boolean) =>
      [...stack.matchAll(new RegExp(`${file}:(\\d+):(\\d+)`, 'g'))].map((m) => `${m[1]}:${map ? originalColumn(file, +m[1], +m[2]) : m[2]}`);
    const native = context();
    vm.runInContext(src, native, { filename: 'native.js' });
    const rewritten = context();
    vm.runInContext(await rewrite(src, 'rewritten.js'), rewritten, { filename: 'rewritten.js' });
    const expected = frames(await native.result, 'native.js', false);
    assert.deepEqual(expected, ['1:40', '3:41']);
    assert.deepEqual(frames(await rewritten.result, 'rewritten.js', true), expected);
  });
});
