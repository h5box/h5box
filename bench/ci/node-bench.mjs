#!/usr/bin/env node
// Category 7 (Node.js & Frontend/TS Build) benchmark workloads.
// Runs identically under native Node.js and inside h5box (/usr/bin/node with jsExecutables: true).
// Prints one line per measurement: "<name> <ms> <check>" plus "info-node <version>".
//
// Usage:
//   node bench/ci/node-bench.mjs [--scale full|small] [--tmpdir <dir>]
//     [--vite-dir <dir>] [--tsc-js <path>] [--only a,b,...]

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

const { values: opts } = parseArgs({
  options: {
    scale: { type: 'string', default: 'full' },
    tmpdir: { type: 'string', default: '' },
    'vite-dir': { type: 'string', default: '' },
    'tsc-js': { type: 'string', default: '' },
    only: { type: 'string', default: '' },
  },
});

const small = opts.scale === 'small';
const only = opts.only ? new Set(opts.only.split(',').filter(Boolean)) : null;
const want = (name) => !only || only.has(name);

const baseTmp = opts.tmpdir || process.env.TMPDIR || os.tmpdir();
fs.mkdirSync(baseTmp, { recursive: true });
const work = fs.mkdtempSync(path.join(baseTmp, 'h5bench-node-'));

const childEnv = { ...process.env };
delete childEnv.NODE_OPTIONS;

function runNode(args, cwd = work) {
  const r = spawnSync(process.execPath, args, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    maxBuffer: 1 << 26,
    timeout: 300_000,
  });
  if (r.status !== 0) {
    throw new Error(`node ${args.join(' ')} exited ${r.status}: ${(r.stderr || r.stdout || '').slice(-500)}`);
  }
  return (r.stdout || '').trim();
}

function hashTree(dir) {
  const h = createHash('sha256');
  const files = [];
  const walk = (d, rel) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = path.join(d, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(p, r);
      else if (ent.isFile()) files.push([r, p]);
    }
  };
  walk(dir, '');
  for (const [rel, full] of files) {
    const data = fs.readFileSync(full);
    h.update(`${rel}\0${data.length}\0`);
    h.update(data);
  }
  return `${files.length}:${h.digest('hex').slice(0, 16)}`;
}

function buildTsProject(dir, moduleCount) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          declaration: true,
          noEmitOnError: true,
          skipLibCheck: true,
          rootDir: 'src',
          outDir: 'dist',
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(dir, 'src/types.ts'),
    [
      'export type Scalar = string | number | boolean;',
      'export interface Entity<K extends string, V> {',
      '  readonly kind: K;',
      '  readonly id: number;',
      '  readonly payload: V;',
      '  readonly tags: readonly string[];',
      '}',
      'export type ReadonlyDeep<T> = { readonly [P in keyof T]: T[P] extends object ? ReadonlyDeep<T[P]> : T[P] };',
      'export type Result<T, E extends string = string> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };',
      'export function mapResult<T, U, E extends string>(r: Result<T, E>, fn: (v: T) => U): Result<U, E> {',
      '  return r.ok ? { ok: true, value: fn(r.value) } : r;',
      '}',
      'export function foldResults<T, E extends string>(items: readonly Result<T, E>[]): Result<readonly T[], E> {',
      '  const out: T[] = [];',
      '  for (const item of items) {',
      '    if (!item.ok) return item;',
      '    out.push(item.value);',
      '  }',
      '  return { ok: true, value: out };',
      '}',
    ].join('\n') + '\n',
  );
  for (let i = 0; i < moduleCount; i++) {
    const id = String(i).padStart(2, '0');
    const prev = i > 0 ? String(i - 1).padStart(2, '0') : null;
    const lines = [
      `import { type Entity, type ReadonlyDeep, type Result, mapResult, foldResults } from './types.js';`,
      ...(prev ? [`import { buildBatch${prev}, type Record${prev} } from './m${prev}.js';`] : []),
      `export interface Record${id} {`,
      `  readonly code: 'M${id}';`,
      `  readonly seq: number;`,
      `  readonly weight: number;`,
      `  readonly meta: { readonly label: string; readonly active: boolean };`,
      `}`,
      `export type Event${id} =`,
      `  | { readonly type: 'add'; readonly rec: ReadonlyDeep<Record${id}> }`,
      `  | { readonly type: 'scale'; readonly factor: number }`,
      `  | { readonly type: 'reset' };`,
      `export function makeEntity${id}(seq: number): Entity<'M${id}', Record${id}> {`,
      `  return { kind: 'M${id}', id: seq * ${i + 3}, payload: { code: 'M${id}', seq, weight: (seq * 17 + ${i}) % 97, meta: { label: 'item-' + seq, active: seq % 2 === 0 } }, tags: ['m${id}', seq % 3 === 0 ? 'even' : 'odd'] };`,
      `}`,
      `export function reduce${id}(events: readonly Event${id}[]): Result<number, 'empty' | 'overflow'> {`,
      `  if (events.length === 0) return { ok: false, error: 'empty' };`,
      `  let acc = ${i + 1};`,
      `  for (const ev of events) {`,
      `    if (ev.type === 'add') acc += ev.rec.weight + (ev.rec.meta.active ? 1 : 0);`,
      `    else if (ev.type === 'scale') acc = Math.trunc(acc * ev.factor);`,
      `    else acc = 0;`,
      `    if (acc > 1e9) return { ok: false, error: 'overflow' };`,
      `  }`,
      `  return { ok: true, value: acc };`,
      `}`,
      `export function buildBatch${id}(n: number): Result<readonly number[], 'empty' | 'overflow'> {`,
      `  const list: Result<number, 'empty' | 'overflow'>[] = [];`,
      `  for (let k = 0; k < n; k++) {`,
      `    const e = makeEntity${id}(k);`,
      `    list.push(reduce${id}([{ type: 'add', rec: e.payload }, { type: 'scale', factor: 2 }]));`,
      `  }`,
      ...(prev
        ? [
            `  const prevRes = buildBatch${prev}(Math.max(1, n - 1));`,
            `  const curRes = foldResults(list);`,
            `  return mapResult(curRes, (vals) => (prevRes.ok ? [...vals, prevRes.value.length] : vals));`,
          ]
        : [`  return foldResults(list);`]),
      `}`,
    ];
    fs.writeFileSync(path.join(dir, `src/m${id}.ts`), lines.join('\n') + '\n');
  }
  const imports = Array.from({ length: moduleCount }, (_, i) => {
    const id = String(i).padStart(2, '0');
    return `import { buildBatch${id} } from './m${id}.js';`;
  });
  const calls = Array.from({ length: moduleCount }, (_, i) => `buildBatch${String(i).padStart(2, '0')}(4)`);
  fs.writeFileSync(
    path.join(dir, 'src/index.ts'),
    [...imports, `export const summary = [${calls.join(', ')}];`].join('\n') + '\n',
  );
}

console.log(`info-node ${process.version}`);

try {
  // 1. node-start: 5x `node -e`
  if (want('node-start')) {
    const reps = small ? 2 : 5;
    let out = '';
    const t0 = performance.now();
    for (let i = 0; i < reps; i++) {
      out += runNode(['-e', 'process.stdout.write("1")']);
    }
    const ms = performance.now() - t0;
    console.log(`node-start ${ms.toFixed(1)} ${out}`);
  }

  // 2. node-require-100: 100-module CJS tree (5x so native >= 50 ms)
  if (want('node-require-100')) {
    const treeDir = path.join(work, 'tree');
    fs.mkdirSync(treeDir, { recursive: true });
    for (let i = 0; i < 100; i++) {
      const kids = [3 * i + 1, 3 * i + 2, 3 * i + 3].filter((k) => k < 100);
      fs.writeFileSync(path.join(treeDir, `m${i}.js`), `${kids.map((k) => `require('./m${k}');`).join('\n')}\nmodule.exports = ${i};\n`);
    }
    fs.writeFileSync(path.join(treeDir, 'main.js'), "require('./m0'); console.log(Object.keys(require.cache).length);\n");
    const reps = small ? 2 : 5;
    let total = 0;
    const t0 = performance.now();
    for (let i = 0; i < reps; i++) {
      total += Number(runNode([path.join(treeDir, 'main.js')]));
    }
    const ms = performance.now() - t0;
    console.log(`node-require-100 ${ms.toFixed(1)} ${total}`);
  }

  // 3. node-cpu: primes + JSON stringify/length (from tests/e2e/nodejs-bench.mjs)
  if (want('node-cpu')) {
    const limit = small ? '3e5' : '3e6';
    const jsonN = small ? '3e4' : '3e5';
    const cpuFile = path.join(work, 'cpu.js');
    fs.writeFileSync(
      cpuFile,
      `let n = 0; for (let i = 2; i < ${limit}; i++) { let p = true; for (let d = 2; d * d <= i; d++) if (i % d === 0) { p = false; break; } if (p) n++; }\n` +
        `const o = {}; for (let i = 0; i < ${jsonN}; i++) o['k' + (i % 1000)] = JSON.stringify({ i, s: 'x'.repeat(i % 50) }).length;\n` +
        `console.log(n + '_' + Object.keys(o).length);\n`,
    );
    const t0 = performance.now();
    const out = runNode([cpuFile]);
    const ms = performance.now() - t0;
    console.log(`node-cpu ${ms.toFixed(1)} ${out}`);
  }

  // 4. vite-build: Vite 8 / Rolldown production build with byte-identical dist/ check
  if (want('vite-build') && opts['vite-dir']) {
    const viteDir = path.resolve(opts['vite-dir']);
    const viteBin = path.join(viteDir, 'node_modules/vite/bin/vite.js');
    if (!fs.existsSync(viteBin)) throw new Error(`vite binary not found: ${viteBin}`);
    fs.writeFileSync(path.join(viteDir, 'vite.config.js'), 'export default { build: { cssMinify: false } };\n');
    const distDir = path.join(viteDir, 'dist');
    fs.rmSync(distDir, { recursive: true, force: true });
    const t0 = performance.now();
    runNode([viteBin, 'build'], viteDir);
    const ms = performance.now() - t0;
    const sum = hashTree(distDir);
    console.log(`vite-build ${ms.toFixed(1)} ${sum}`);
  }

  // 5. tsc-build: TypeScript 6.0.3 strict multi-file compile + declaration emit
  if (want('tsc-build') && opts['tsc-js']) {
    const tscJs = path.resolve(opts['tsc-js']);
    if (!fs.existsSync(tscJs)) throw new Error(`tsc.js not found: ${tscJs}`);
    const tsProj = path.join(work, 'ts-proj');
    buildTsProject(tsProj, small ? 6 : 24);
    const distDir = path.join(tsProj, 'dist');
    fs.rmSync(distDir, { recursive: true, force: true });
    const t0 = performance.now();
    runNode([tscJs, '-p', 'tsconfig.json'], tsProj);
    const ms = performance.now() - t0;
    const sum = hashTree(distDir);
    console.log(`tsc-build ${ms.toFixed(1)} ${sum}`);
  }

  console.log('node-bench-done');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
