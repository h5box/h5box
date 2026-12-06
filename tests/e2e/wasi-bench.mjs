#!/usr/bin/env node
// What it costs to run a WASI program as a process of a box on a page (docs/wasi.md has the numbers): the
// measurements of tests/integration/wasi-bench.ts, taken on the page.
//
//   npm run build && [BROWSER=firefox|webkit] node tests/e2e/wasi-bench.mjs [--ts <dir> [--reps N]]
//
//  * start to exit of a WASI hello run by the kernel, of the same hello as a WALI program, and of the WASI one
//    under the box's node:wasi (prototypes/go-wasm/run-wasi.mjs);
//  * a computation shared out among 1, 2 and 4 threads (wasi-threads), and the same with nothing to compute;
//  * with --ts <the unpacked @typescript/typescript-wasip1-wasm package>: its tsc.wasm run directly and under
//    node:wasi on T1 (the react-ts fixture, tsc -b) and T2 (two projects with a reference) of docs/go-wasm.md.
//
// The hellos run 1 + 30 times, the threads and tsc 1 + reps times (10): the first run and the median of the rest. tsc gets faster
// from run to run for a while (the engine goes on compiling its 53 MB as it runs), so fewer runs say less. The box
// is a fresh one (jsExecutables on); the directories go in as one tar each (BusyBox unpacks it).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from '../../scripts/serve.mjs';
import { HELLO, SPLIT, splitSum, wat } from '../integration/wasi-wat.ts';
import { serveHostFiles } from './host-files.mjs';

const { values: opts } = parseArgs({ options: { reps: { type: 'string' }, ts: { type: 'string' } } });
const playwright = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fmt = (ms) => ms.toFixed(ms < 10 ? 2 : 1);

const HELLO_WALI = wat(`(module
  (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
  (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
  (memory (export "memory") 3)
  (data (i32.const 4096) "hello\\n")
  (func (export "_start")
    (drop (call $write (i32.const 1) (i32.const 4096) (i32.const 6)))
    (drop (call $exit (i32.const 0)))))`);

const tarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-wasi-bench-'));
const tars = {};
const tar = (name, dir) => {
  tars[`/${name}.tar`] = path.join(tarDir, `${name}.tar`);
  execFileSync('tar', ['-cf', tars[`/${name}.tar`], '-C', dir, '.']);
};
const fixture = path.join(root, 'node_modules/.cache/h5box-fixtures/vite-react-ts');
if (opts.ts) {
  if (!fs.existsSync(path.join(opts.ts, 'lib/tsc.wasm')) || !fs.existsSync(fixture)) throw new Error('needs <--ts>/lib/tsc.wasm and the vite-react-ts fixture (node tools/nodejs/fetch-fixtures.mjs)');
  tar('ts71', opts.ts);
  tar('t1', fixture);
}

const demo = createServer(path.join(root, 'demo'));
await new Promise((resolve) => demo.listen(0, '127.0.0.1', resolve));
const files = await serveHostFiles((p) => tars[p] ?? null);
const browser = await playwright[process.env.BROWSER ?? 'chromium'].launch();
const rows = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (err) => console.log(`[pageerror] ${err}`));
  await page.goto(`http://127.0.0.1:${demo.address().port}/dev.html?node=1`);
  await page.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
  console.log(`${process.env.BROWSER ?? 'chromium'} ${browser.version()}`);
  // A box of its own, not the page's.
  await page.evaluate(async () => {
    await window.h5box?.shutdown();
    delete window.h5box;
    window.mbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
  });
  const stage = (url, dest) =>
    page.evaluate(
      async ({ origin, url, dest }) => {
        const res = await fetch(origin + url);
        if (!res.ok) throw new Error(`${url}: ${res.status}`);
        await window.mbox.writeFile('/tmp/stage.tar', new Uint8Array(await res.arrayBuffer()));
        const r = await window.mbox.exec(['/bin/sh', '-c', `mkdir -p ${dest} && busybox tar -xf /tmp/stage.tar -C ${dest} && rm -f /tmp/stage.tar`], { timeoutMs: 600000 });
        if (r.exitCode !== 0) throw new Error(`unpacking ${url}: ${r.stderr}`);
      },
      { origin: files.origin, url, dest },
    );
  /** Runs `argv` 1 + reps times on the page: the first run and the median of the rest, in ms. */
  const time = async (what, argv, reps, cwd = '/', before = '') => {
    const times = await page.evaluate(
      async ({ argv, reps, cwd, before }) => {
        const times = [];
        for (let i = 0; i <= reps; i++) {
          if (before) await window.mbox.exec(['/bin/sh', '-c', before.replaceAll('$i', String(i))], { cwd });
          const t0 = performance.now();
          const r = await window.mbox.exec(argv, { cwd, timeoutMs: 600000 });
          times.push(performance.now() - t0);
          if (r.exitCode !== 0) throw new Error(`${argv.join(' ')}: exit ${r.exitCode}\n${r.stdout}${r.stderr}`);
        }
        return times;
      },
      { argv, reps, cwd, before },
    );
    const rest = times.slice(1).sort((a, b) => a - b);
    const mid = rest[Math.floor(rest.length / 2)];
    rows.push(`| ${what} | ${fmt(times[0])} | ${fmt(mid)} |`);
    console.log(`${what}: first ${fmt(times[0])} ms, median ${fmt(mid)} ms${reps <= 12 ? ` (${times.map(fmt).join(' ')})` : ''}`);
  };

  await page.evaluate(
    async ({ files, runner }) => {
      for (const [path, bytes] of files) await window.mbox.writeFile(path, new Uint8Array(bytes), { mode: 0o755 });
      await window.mbox.writeFile('/opt/run-wasi.mjs', runner);
      // The box's first process starts its first worker: not what is measured.
      await window.mbox.exec(['/bin/true']);
    },
    {
      files: [['/bin/hello.wasm', [...HELLO(0)]], ['/bin/hello-wali', [...HELLO_WALI]]],
      runner: fs.readFileSync(path.join(root, 'prototypes/go-wasm/run-wasi.mjs'), 'utf8'),
    },
  );
  const viaNode = (program, args) => ['/usr/bin/node', '--no-warnings', '/opt/run-wasi.mjs', '--preopen', '/', program, ...args];
  const helloReps = 30;
  // Not in turns with Node: the worker of a JavaScript executable is not used again.
  for (let round = 0; round < 2; round++) {
    await time(`hello, WASI, run by the kernel${round ? ' (again)' : ''}`, ['/bin/hello.wasm'], helloReps);
    await time(`hello, WALI${round ? ' (again)' : ''}`, ['/bin/hello-wali'], helloReps);
  }
  await time('hello, WASI, under node:wasi in the box', viaNode('/bin/hello.wasm', []), helloReps);

  // The same programs as tests/integration/wasi-bench.ts times.
  for (const steps of [0, 2 ** 29]) {
    const sum = `${splitSum(steps)}\n`;
    for (const threads of [1, 2, 4]) {
      const path = `/bin/split-${threads}-${steps}.wasm`;
      const out = await page.evaluate(
        async ({ path, bytes }) => {
          await window.mbox.writeFile(path, new Uint8Array(bytes), { mode: 0o755 });
          return (await window.mbox.exec([path])).stdout;
        },
        { path, bytes: [...SPLIT(threads, steps)] },
      );
      if (out !== sum) throw new Error(`${path}: ${JSON.stringify(out)}, expected ${sum}`);
      await time(`${steps ? '2^29 steps' : 'nothing to compute'}, ${threads} thread${threads > 1 ? 's' : ''}`, [path], Number(opts.reps ?? 10));
    }
  }

  if (opts.ts) {
    const reps = Number(opts.reps ?? 10);
    await stage('/ts71.tar', '/opt/ts71');
    await stage('/t1.tar', '/work/t1');
    const TSC = '/opt/ts71/lib/tsc.wasm';
    const GREET = 'export function greet(name: string): string {\\n  return "hi " + name;\\n}\\n';
    const setup = [
      `chmod 755 ${TSC}`,
      'mkdir -p /work/t2/pkg-a/src /work/t2/pkg-b/src && cd /work/t2',
      `printf '%s\\n' '{"files":[],"references":[{"path":"./pkg-a"},{"path":"./pkg-b"}]}' > tsconfig.json`,
      `printf '%s\\n' '{"compilerOptions":{"composite":true,"declaration":true,"rootDir":"src","outDir":"dist","target":"ES2022","module":"CommonJS","strict":true},"include":["src"]}' > pkg-a/tsconfig.json`,
      `printf '%s\\n' '{"compilerOptions":{"composite":true,"rootDir":"src","outDir":"dist","target":"ES2022","module":"CommonJS","strict":true},"references":[{"path":"../pkg-a"}],"include":["src"]}' > pkg-b/tsconfig.json`,
      `printf '%s\\n' 'import { greet } from "../../pkg-a/dist/index";' 'export const msg: string = greet("h5box");' > pkg-b/src/index.ts`,
    ].join(' && ');
    const made = await page.evaluate((cmd) => window.mbox.exec(['/bin/sh', '-c', cmd]), setup);
    if (made.exitCode !== 0) throw new Error(`setting T2 up: ${made.stderr}`);
    const clean = `printf '${GREET}' > pkg-a/src/index.ts; rm -rf pkg-a/dist pkg-b/dist pkg-a/tsconfig.tsbuildinfo pkg-b/tsconfig.tsbuildinfo`;
    const edit = `sleep 0.02; printf 'export const rev = $i;\\n${GREET}' > pkg-a/src/index.ts`;
    for (const [how, argv] of [['run by the kernel', [TSC, '-b']], ['under node:wasi in the box', viaNode(TSC, ['-b'])]]) {
      await time(`tsc.wasm T1 (react-ts, tsc -b), ${how}`, argv, reps, '/work/t1', 'rm -rf node_modules/.tmp');
      await time(`tsc.wasm T2 cold build, ${how}`, argv, reps, '/work/t2', clean);
      await time(`tsc.wasm T2 nothing to do, ${how}`, argv, reps, '/work/t2');
      await time(`tsc.wasm T2 one file changed, ${how}`, argv, reps, '/work/t2', edit);
    }
  }
  console.log('\n| what | first run, ms | median, ms |\n| --- | --: | --: |');
  console.log(rows.join('\n'));
} finally {
  await browser.close();
  await files.close();
  demo.close();
  fs.rmSync(tarDir, { recursive: true, force: true });
}
