// E3: the same programs on the same kernel, with a worker per thread as the
// product has it ('workers') and with every thread in the kernel's thread
// (uni.mjs, 'uni'), under Node.js and in Chromium.
//
//   node prototypes/jspi-threads/uni/bench.mjs [--node] [--chromium] [--browser firefox|webkit] [--reps N] [--json <file>]
//
// Node.js 24 or later for the Node part (WebAssembly.Suspending). In Chromium three boxes: 'workers' and 'uni'
// on a cross-origin isolated page, and 'uni' on a page that is not isolated ('uni-plain').

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { pssMb, serveIsolated, threadCount } from '../serve.mjs';
import { cpuProgram } from './cpu-wat.mjs';
import { fuelize } from './fuel.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => (flag(name) ? args[args.indexOf(name) + 1] : fallback);
const REPS = Number(option('--reps', 5));
const both = !flag('--node') && !flag('--chromium') && !flag('--browser');

/**
 * The workloads, over what a box gives: exec(argv, { stdin }) resolving to { status, ms, stdout }.
 * Self-contained: it also runs as source text in a page.
 */
async function workloads(box, reps) {
  const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
  const round = (v, d = 2) => Number(v.toFixed(d));
  const R = {};
  const ok = (r, what) => {
    if (r.status !== 0) throw new Error(`${what}: status ${r.status}: ${r.stderr || r.stdout}`);
    return r;
  };
  ok(await box.exec(['true']), 'true');

  // The kernel's own benchmark program (tests/programs/bench.c): each line's number, the median of the runs.
  const lines = {};
  for (let i = 0; i < reps; i++) {
    const r = ok(await box.exec(['bench']), 'bench');
    for (const line of r.stdout.trim().split('\n')) {
      const m = /^(.*?): (\d+) (.*?)(?: \(.*)?$/.exec(line);
      if (m) (lines[`${m[1]} (${m[3]})`] ??= []).push(Number(m[2]));
    }
  }
  R.bench = Object.fromEntries(Object.entries(lines).map(([k, v]) => [k, median(v)]));

  // Processes started from outside, one after another.
  const spawn = [];
  for (let i = 0; i < reps; i++) {
    const t = performance.now();
    for (let n = 0; n < 50; n++) await box.exec(['true']);
    spawn.push((performance.now() - t) / 50);
  }
  R.hostSpawnMs = round(median(spawn));

  // A shell that forks and execs a hundred times.
  const script = Array(100).fill('/bin/true').join('; ');
  const shell = [];
  for (let i = 0; i < reps; i++) shell.push(ok(await box.exec(['sh', '-c', script]), 'sh loop').ms / 100);
  R.shellForkExecMs = round(median(shell));

  // Three processes and two pipes.
  const pipe = [];
  let count = '';
  for (let i = 0; i < reps; i++) {
    const r = ok(await box.exec(['sh', '-c', 'seq 1 200000 | grep 7 | wc -l']), 'pipeline');
    pipe.push(r.ms);
    count = r.stdout.trim();
  }
  R.pipelineMs = round(median(pipe));
  R.pipelineLines = count;

  // Four threads and a futex each (tests/programs/threads.c).
  const threads = [];
  for (let i = 0; i < reps; i++) threads.push(ok(await box.exec(['threads']), 'threads').ms);
  R.threadsMs = round(median(threads));

  // Four threads that only compute (cpu-wat.mjs, 200 million loop turns each), and one alone.
  if (box.has?.('cpu')) {
    const one = [];
    const four = [];
    for (let i = 0; i < Math.min(reps, 3); i++) {
      one.push(ok(await box.exec(['cpu', '1']), 'cpu 1').ms);
      four.push(ok(await box.exec(['cpu', '4']), 'cpu 4').ms);
    }
    R.cpuOneThreadMs = round(median(one));
    R.cpuFourThreadsMs = round(median(four));
    // What starting a process costs while another computes: with every thread on one, it waits for the slices to turn.
    const busy = box.exec(['cpu', '1']);
    const waits = [];
    for (let i = 0; i < 10; i++) waits.push(ok(await box.exec(['true']), 'true beside cpu').ms);
    ok(await busy, 'cpu 1');
    R.spawnWhileComputingMs = round(median(waits));
  }
  return R;
}

/** The programs of a box: path in the box, bytes. With `slices`, their loop-head checks count (fuel.mjs). */
function programs(slices) {
  const out = [];
  const dir = join(root, 'tests', 'programs', 'bin');
  const put = (path, file) => {
    const bytes = new Uint8Array(readFileSync(file));
    out.push([path, slices ? fuelize(bytes) : bytes]);
  };
  for (const file of readdirSync(dir)) if (file.endsWith('.wasm')) put(`/bin/${file.replace(/\.wasm$/, '')}`, join(dir, file));
  put('/bin/toolbox', join(root, 'userland', 'bin', 'toolbox.wasm'));
  const cpu = cpuProgram();
  out.push(['/bin/cpu', slices ? fuelize(cpu) : cpu]);
  return out;
}
const applets = JSON.parse(readFileSync(join(root, 'userland', 'applets.json'), 'utf8'));

async function nodeRuns() {
  if (typeof WebAssembly.Suspending !== 'function') return { skipped: 'no WebAssembly.Suspending in this Node.js' };
  const { createUniKernel } = await import('./node.mjs');
  const { createKernel, run } = await import('../../../src/node/index.ts');
  const out = { version: process.version };
  for (const mode of ['workers', 'uni']) {
    const kernel = mode === 'uni' ? createUniKernel({ warnings: false }) : createKernel({ log: () => {} });
    const files = programs(mode === 'uni');
    for (const [path, bytes] of files) kernel.writeFile(path, bytes, 0o755);
    for (const name of applets) kernel.symlink('toolbox', `/bin/${name}`);
    const box = {
      has: (name) => files.some(([path]) => path === `/bin/${name}`),
      exec: async (argv, o = {}) => {
        const t = performance.now();
        const r = await run(kernel, { path: argv[0].includes('/') ? argv[0] : `/bin/${argv[0]}`, argv, env: { HOME: '/root', PATH: '/bin:/usr/bin' }, stdin: o.stdin, timeoutMs: 60000 });
        return { ...r, ms: performance.now() - t };
      },
    };
    out[mode] = await workloads(box, REPS);
    if (kernel.uni) out[mode].stats = { ...kernel.uni.stats };
    kernel.stop();
    kernel.uni?.detach();
    await new Promise((r) => setTimeout(r, 300));
  }
  return out;
}

/** The page's side: a kernel worker and calls to it. */
const PAGE = `
window.kernelWorker = () => {
  const w = new Worker('/web-kernel.js', { type: 'module' });
  let next = 0;
  const waits = new Map();
  const ready = new Promise((resolve, reject) => {
    w.onerror = (e) => reject(new Error('kernel worker: ' + e.message));
    w.onmessage = (e) => {
      if (e.data.ready) return resolve();
      const p = waits.get(e.data.id);
      waits.delete(e.data.id);
      if ('error' in e.data) p[1](new Error(e.data.error));
      else p[0](e.data.ok);
    };
  });
  return {
    call: async (name, args) => {
      await ready;
      return new Promise((resolve, reject) => {
        waits.set(++next, [resolve, reject]);
        w.postMessage({ id: next, name, args });
      });
    },
    terminate: () => w.terminate(),
  };
};
window.bootBox = async (mode, files, links) => {
  const k = kernelWorker();
  const info = await k.call('boot', { mode, processWorkerUrl: '/process.worker.js', files, links });
  return { k, info, has: (name) => files.some(([path]) => path === '/bin/' + name), exec: (argv, o = {}) => k.call('exec', { argv, ...o }) };
};
`;

async function chromiumRuns() {
  const browserName = option('--browser', 'chromium');
  const chromium = createRequire(import.meta.url)('playwright')[browserName];
  const bundle = async (entry, format) => {
    const r = await esbuild.build({ entryPoints: [entry], bundle: true, format, target: 'es2022', write: false, minify: true, logLevel: 'warning', absWorkingDir: root });
    return r.outputFiles[0].contents;
  };
  const files = {
    '/web-kernel.js': await bundle(join(here, 'web-kernel.mjs'), 'esm'),
    '/process.worker.js': await bundle(join(root, 'src', 'runtime', 'worker.web.ts'), 'iife'),
  };
  const lists = { plain: [], sliced: [] };
  for (const [path, bytes] of programs(false)) (files[`/plain${path}.wasm`] = bytes), lists.plain.push([path, `/plain${path}.wasm`]);
  for (const [path, bytes] of programs(true)) (files[`/sliced${path}.wasm`] = bytes), lists.sliced.push([path, `/sliced${path}.wasm`]);
  const links = applets.map((name) => ['toolbox', `/bin/${name}`]);
  const out = { bundleKb: { kernel: Math.round(files['/web-kernel.js'].length / 1024), processWorker: Math.round(files['/process.worker.js'].length / 1024) } };
  const settle = () => new Promise((r) => setTimeout(r, 500));

  const runs = [
    ['workers', true, 'workers', lists.plain],
    ['uni', true, 'uni', lists.sliced],
    ['uni-plain', false, 'uni', lists.sliced],
  ];
  for (const [label, isolated, mode, list] of runs) {
    const server = await serveIsolated({ isolated, files });
    try {
      const browser = await chromium.launch();
      out.browser = browserName;
      out.version = browser.version();
      try {
        const page = await browser.newPage();
        page.on('console', (m) => process.stderr.write(`[${label}] ${m.text()}\n`));
        await page.goto(server.url);
        await page.addScriptTag({ content: `${PAGE}\n${workloads.toString()}` });
        out[label] = await page.evaluate(
          async ([m, f, l, reps]) => {
            const box = await bootBox(m, f, l);
            const r = await workloads(box, reps);
            const s = await box.k.call('stats');
            await box.k.call('stop');
            return { ...r, info: box.info, stats: s.uni, pool: s.pool, logs: s.logs.filter((x) => !x.startsWith('[info]')).slice(0, 5) };
          },
          [mode, list, links, REPS],
        );
      } finally {
        await browser.close();
      }
      // What a sleeping process costs: 32 of them, in a browser of its own, three times.
      const mb = [];
      const threads = [];
      for (let i = 0; i < 3; i++) {
        const fresh = await chromium.launch();
        try {
          const page = await fresh.newPage();
          await page.goto(server.url);
          await page.addScriptTag({ content: PAGE });
          await page.evaluate(async ([m, f, l]) => { window.box = await bootBox(m, f, l); await box.exec(['true']); }, [mode, list, links]);
          await settle();
          const before = server.browserPids();
          const mbBefore = pssMb(before);
          const threadsBefore = threadCount(before);
          await page.evaluate(async () => { window.pids = await box.k.call('hold', { argv: ['sleep', '1000'], count: 32 }); });
          await settle();
          const after = server.browserPids();
          mb.push(pssMb(after) - mbBefore);
          threads.push(threadCount(after) - threadsBefore);
        } finally {
          await fresh.close();
        }
      }
      mb.sort((a, b) => a - b);
      threads.sort((a, b) => a - b);
      out[label].sleepingProcess = { kb: Math.round((mb[1] * 1024) / 32), threads: Number((threads[1] / 32).toFixed(2)) };
    } finally {
      server.close();
    }
  }
  return out;
}

const out = {};
if (both || flag('--node')) out.node = await nodeRuns();
if (both || flag('--chromium') || flag('--browser')) out.chromium = await chromiumRuns();
const text = JSON.stringify(out, null, 2);
if (flag('--json')) writeFileSync(option('--json'), text + '\n');
console.log(text);
process.exit(0);
