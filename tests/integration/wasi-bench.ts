#!/usr/bin/env node
// What it costs to run a WASI program as a process of the box, on the Node host (docs/wasi.md has the numbers):
//
//   node tests/integration/wasi-bench.ts [--ts <dir> [--reps N]] [--only <hello|threads|tsc>]
//
//  * start to exit of a WASI hello run by the kernel, of the same hello as a WALI program, and of the WASI one
//    under the box's node:wasi (prototypes/go-wasm/run-wasi.mjs): each started from the host, one after another;
//  * with --ts <the unpacked @typescript/typescript-wasip1-wasm package>: its tsc.wasm (Go, wasip1) run directly
//    and under node:wasi on the workloads of docs/go-wasm.md: T1 (the react-ts fixture, tsc -b) and T2 (two
//    projects with a reference: a cold build, nothing to do, one file changed);
//  * threads (wasi-threads): a computation shared out among 1, 2 and 4 threads (SPLIT of wasi-wat.ts, 2^29
//    steps), start to exit, and the same programs with nothing to compute: what starting the threads costs.
//
// The hellos run 1 + 30 times, the threads and tsc 1 + reps times (10): the first run and the median of the rest.
// tsc gets faster from run to run for a while (the engine goes on compiling its 53 MB as it runs), so fewer runs
// say less.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { installFile, installTree } from '../../src/node/index.ts';
import { boot, hasNode } from './helpers.ts';
import { HELLO, SPLIT, splitSum, wat } from './wasi-wat.ts';

const { values: opts } = parseArgs({ options: { reps: { type: 'string' }, ts: { type: 'string' }, only: { type: 'string' } } });
const only = new RegExp(opts.only ?? '');
const root = join(import.meta.dirname, '../..');
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const fmt = (ms: number): string => ms.toFixed(ms < 10 ? 2 : 1);

/** The WALI program that does what HELLO does. */
const HELLO_WALI = wat(`(module
  (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
  (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
  (memory (export "memory") 3)
  (data (i32.const 4096) "hello\\n")
  (func (export "_start")
    (drop (call $write (i32.const 1) (i32.const 4096) (i32.const 6)))
    (drop (call $exit (i32.const 0)))))`);

const t = boot({ kernel: { jsExecutables: true } });
t.kernel.writeFile('/bin/hello.wasm', HELLO(0), 0o755);
t.kernel.writeFile('/bin/hello-wali', HELLO_WALI, 0o755);
installFile(t.kernel, join(root, 'prototypes/go-wasm/run-wasi.mjs'), '/opt/run-wasi.mjs', 0o644);
const viaNode = (program: string, args: string[]): string[] => ['/usr/bin/node', '--no-warnings', '/opt/run-wasi.mjs', '--preopen', '/', program, ...args];

/** Runs `argv` 1 + reps times; the first run and the median of the rest, in ms, and every run. */
async function time(argv: string[], reps: number, cwd = '/', before?: () => Promise<void> | void, code = 0): Promise<[[number, number], number[]]> {
  const times: number[] = [];
  for (let i = 0; i <= reps; i++) {
    await before?.();
    const t0 = performance.now();
    const r = await t.exec(argv, { cwd, timeoutMs: 600000 });
    times.push(performance.now() - t0);
    if (r.code !== code) throw new Error(`${argv.join(' ')}: exit ${r.code} signal ${r.signal}\n${r.stdout}${r.stderr}`);
  }
  return [[times[0], median(times.slice(1))], times];
}

// The box's first process starts its first worker: not what is measured.
await t.exec(['/bin/true']);

const rows: string[] = [];
const report = (what: string, [first, mid]: [number, number], all: number[] = []): void => {
  rows.push(`| ${what} | ${fmt(first)} | ${fmt(mid)} |`);
  console.log(`${what}: first ${fmt(first)} ms, median ${fmt(mid)} ms${all.length ? ` (${all.map(fmt).join(' ')})` : ''}`);
};

if (only.test('hello')) {
  const reps = 30;
  const hello = async (argv: string[]): Promise<number> => {
    const t0 = performance.now();
    const r = await t.exec(argv);
    if (r.stdout !== 'hello\n' || r.code !== 0) throw new Error(`${argv.join(' ')}: ${JSON.stringify(r)}`);
    return performance.now() - t0;
  };
  // The two in turns, so that each runs under the same load. Not in turns with Node: the worker of a JavaScript
  // executable is not used again, and the program after it would pay for a new one.
  const [wasiTimes, waliTimes]: number[][] = [[], []];
  for (let i = 0; i <= reps; i++) {
    wasiTimes.push(await hello(['/bin/hello.wasm']));
    waliTimes.push(await hello(['/bin/hello-wali']));
  }
  report('hello, WASI, run by the kernel', [wasiTimes[0], median(wasiTimes.slice(1))]);
  report('hello, WALI', [waliTimes[0], median(waliTimes.slice(1))]);
  if (hasNode()) {
    const times: number[] = [];
    for (let i = 0; i <= reps; i++) times.push(await hello(viaNode('/bin/hello.wasm', [])));
    report('hello, WASI, under node:wasi in the box', [times[0], median(times.slice(1))]);
  }
}

if (only.test('threads')) {
  const reps = Number(opts.reps ?? 10);
  for (const steps of [0, 2 ** 29]) {
    const sum = `${splitSum(steps)}\n`;
    for (const threads of [1, 2, 4]) {
      const path = `/bin/split-${threads}-${steps}.wasm`;
      t.kernel.writeFile(path, SPLIT(threads, steps), 0o755);
      const r = await t.exec([path]);
      if (r.stdout !== sum) throw new Error(`${path}: ${JSON.stringify(r)}, expected ${sum}`);
      report(`${steps ? '2^29 steps' : 'nothing to compute'}, ${threads} thread${threads > 1 ? 's' : ''}`, ...(await time([path], reps)));
    }
  }
}

if (opts.ts && only.test('tsc')) {
  const reps = Number(opts.reps ?? 10);
  const fixture = join(root, 'node_modules/.cache/h5box-fixtures/vite-react-ts');
  if (!existsSync(join(opts.ts, 'lib/tsc.wasm')) || !existsSync(fixture)) throw new Error('needs <--ts>/lib/tsc.wasm and the vite-react-ts fixture (node tools/nodejs/fetch-fixtures.mjs)');
  installTree(t.kernel, opts.ts, '/opt/ts71');
  await t.exec(['/bin/chmod', '755', '/opt/ts71/lib/tsc.wasm']);
  installTree(t.kernel, fixture, '/work/t1');
  const TSC = '/opt/ts71/lib/tsc.wasm';
  const version = await t.exec([TSC, '--version']);
  console.log(`tsc.wasm --version, run directly: ${version.stdout.trim()} (exit ${version.code})`);
  const GREET = 'export function greet(name: string): string {\n  return "hi " + name;\n}\n';
  const files: Record<string, string> = {
    'tsconfig.json': '{"files":[],"references":[{"path":"./pkg-a"},{"path":"./pkg-b"}]}\n',
    'pkg-a/tsconfig.json': '{"compilerOptions":{"composite":true,"declaration":true,"rootDir":"src","outDir":"dist","target":"ES2022","module":"CommonJS","strict":true},"include":["src"]}\n',
    'pkg-a/src/index.ts': GREET,
    'pkg-b/tsconfig.json': '{"compilerOptions":{"composite":true,"rootDir":"src","outDir":"dist","target":"ES2022","module":"CommonJS","strict":true},"references":[{"path":"../pkg-a"}],"include":["src"]}\n',
    'pkg-b/src/index.ts': 'import { greet } from "../../pkg-a/dist/index";\nexport const msg: string = greet("h5box");\n',
  };
  for (const [path, text] of Object.entries(files)) {
    t.kernel.mkdirp(`/work/t2/${path.slice(0, path.lastIndexOf('/') + 1)}`);
    t.kernel.writeFile(`/work/t2/${path}`, text);
  }
  const clean = async (): Promise<void> => {
    t.kernel.writeFile('/work/t2/pkg-a/src/index.ts', GREET);
    await t.exec(['/bin/rm', '-rf', '/work/t2/pkg-a/dist', '/work/t2/pkg-b/dist', '/work/t2/pkg-a/tsconfig.tsbuildinfo', '/work/t2/pkg-b/tsconfig.tsbuildinfo']);
  };
  let rev = 0;
  const edit = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    t.kernel.writeFile('/work/t2/pkg-a/src/index.ts', `export const rev = ${++rev};\n${GREET}`);
  };
  /** What a cold build of T2 leaves: each output's name and sha256. */
  const OUTPUTS = ['pkg-a/dist/index.d.ts', 'pkg-a/dist/index.js', 'pkg-b/dist/index.d.ts', 'pkg-b/dist/index.js', 'pkg-a/tsconfig.tsbuildinfo', 'pkg-b/tsconfig.tsbuildinfo'];
  const outputs = async (): Promise<string> => {
    const sums = [];
    for (const path of OUTPUTS) sums.push(`${path} ${createHash('sha256').update(await t.kernel.readFile(`/work/t2/${path}`)).digest('hex')}`);
    return sums.join('\n');
  };
  const built: string[] = [];
  for (const [how, argv] of [['run by the kernel', [TSC, '-b']], ['under node:wasi in the box', viaNode(TSC, ['-b'])]] as const) {
    if (argv[0] === '/usr/bin/node' && !hasNode()) continue;
    report(`tsc.wasm T1 (react-ts, tsc -b), ${how}`, ...await time([...argv], reps, '/work/t1', async () => void (await t.exec(['/bin/rm', '-rf', '/work/t1/node_modules/.tmp']))));
    report(`tsc.wasm T2 cold build, ${how}`, ...await time([...argv], reps, '/work/t2', clean));
    built.push(await outputs());
    report(`tsc.wasm T2 nothing to do, ${how}`, ...await time([...argv], reps, '/work/t2'));
    report(`tsc.wasm T2 one file changed, ${how}`, ...await time([...argv], reps, '/work/t2', edit));
  }
  if (built.length === 2) console.log(built[0] === built[1] ? `T2: the ${OUTPUTS.length} outputs of a cold build are the same bytes either way` : `T2: THE OUTPUTS DIFFER\n${built.join('\n--\n')}`);
  // A type error is found, and reported with the status tsc gives it.
  t.kernel.writeFile('/work/t2/pkg-a/src/index.ts', GREET.replace('name: string', 'name: number'));
  const wrong = await t.exec([TSC, '-b'], { cwd: '/work/t2', timeoutMs: 600000 });
  console.log(`T2 with greet(name: number): exit ${wrong.code}, ${wrong.stdout.trim().split('\n')[0]}`);
}

console.log('\n| what | first run, ms | median, ms |\n| --- | --: | --: |');
console.log(rows.join('\n'));
t.stop();
