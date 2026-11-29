// E1: what JSPI's primitives cost and where they stop, in this Node.js and in
// Chromium (page and dedicated worker).
//
//   node prototypes/jspi-threads/micro-bench.mjs [--node] [--chromium] [--browser firefox|webkit] [--quick] [--json <file>]
//
// Node.js needs WebAssembly.Suspending (24 and later); without it the Node part is skipped. --browser runs the
// browser part in another of Playwright's browsers (the results still go under "chromium" in the output's shape,
// with the browser's name and version beside them).

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { microModule } from './micro-wat.mjs';
import { serveIsolated } from './serve.mjs';

/**
 * The benchmark itself: self-contained, so that it runs here and, as source
 * text, in a page or a worker. Times are medians of five runs.
 */
export async function microBench(bytes, opts = {}) {
  const quick = !!opts.quick;
  const R = {};
  const now = () => performance.now();
  const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
  const reps = async (fn, n = 5) => {
    const a = [];
    for (let i = 0; i < n; i++) a.push(await fn());
    return median(a);
  };
  const round = (v, d = 3) => Number(v.toFixed(d));
  const step = (name) => opts.log && console.log(`[step] ${name} at ${Math.round(now())} ms`);
  let suspImpl = (x) => x;
  let enterImpl = (x) => x;
  const mod = new WebAssembly.Module(bytes);
  const instantiate = (susp = (x) => suspImpl(x)) =>
    new WebAssembly.Instance(mod, {
      env: { plain: (x) => x, susp: new WebAssembly.Suspending(susp), enter: (x) => enterImpl(x) },
    });
  const ex = instantiate().exports;
  const P = (f) => WebAssembly.promising(f);
  // A task of the event loop, the cheapest way each host has (an open channel would keep Node.js from exiting).
  const channel = typeof setImmediate === 'function' ? null : new MessageChannel();
  const waitingForTask = [];
  if (channel) channel.port1.onmessage = () => waitingForTask.shift()();
  const macrotask = channel
    ? () => new Promise((r) => (waitingForTask.push(r), channel.port2.postMessage(0)))
    : () => new Promise((r) => setImmediate(r));

  // 1. A plain import, and the same import behind Suspending when it returns a number.
  step('imports');
  {
    const N = quick ? 1e6 : 5e6;
    R.plainImportNs = round(await reps(() => { const t = now(); ex.loop_plain(N); return ((now() - t) / N) * 1e6; }), 1);
    suspImpl = (x) => x;
    R.suspendingNumberNs = round(await reps(async () => { const t = now(); await P(ex.loop_susp)(N); return ((now() - t) / N) * 1e6; }), 1);
    // Does a value that is no promise suspend the stack? A microtask queued in one call has run by the next only if it does.
    let ticks = 0;
    let ran = false;
    suspImpl = (x) => { if (ticks > 0) ran = true; queueMicrotask(() => ticks++); return x; };
    await P(ex.loop_susp)(100);
    R.numberSuspends = ran;
  }

  // 2. Suspending on a promise: already settled, settled by a task.
  step('suspend on a promise');
  {
    const N = quick ? 5e4 : 2e5;
    suspImpl = (x) => Promise.resolve(x);
    R.suspendSettledUs = round(await reps(async () => { const t = now(); await P(ex.loop_susp)(N); return ((now() - t) / N) * 1e3; }));
    const M = quick ? 500 : 3000;
    suspImpl = (x) => macrotask().then(() => x);
    R.suspendTaskUs = round(await reps(async () => { const t = now(); await P(ex.loop_susp)(M); return ((now() - t) / M) * 1e3; }, 3));
    // The same wait without WebAssembly, to tell the task's cost from the stack switch's.
    R.taskAloneUs = round(await reps(async () => { const t = now(); for (let i = 0; i < M; i++) await macrotask(); return ((now() - t) / M) * 1e3; }, 3));
    if (typeof scheduler !== 'undefined' && scheduler.yield) {
      suspImpl = (x) => scheduler.yield().then(() => x);
      R.suspendSchedulerYieldUs = round(await reps(async () => { const t = now(); await P(ex.loop_susp)(M); return ((now() - t) / M) * 1e3; }, 3));
    }
  }

  // 3. A promising call that does not suspend: a stack made and dropped.
  step('promising call');
  {
    const N = quick ? 2e4 : 1e5;
    const nop = P(ex.nop);
    R.promisingCallUs = round(await reps(async () => { const t = now(); for (let i = 0; i < N; i++) await nop(i); return ((now() - t) / N) * 1e3; }));
    R.awaitAloneUs = round(await reps(async () => { const t = now(); for (let i = 0; i < N; i++) await Promise.resolve(i); return ((now() - t) / N) * 1e3; }));
  }

  // 4. Many stacks suspended at once: making them, resuming them.
  step('many stacks');
  R.stacks = [];
  for (const N of opts.stacks ?? (quick ? [1000] : [1000, 10000])) {
    const pend = [];
    suspImpl = () => new Promise((r) => pend.push(r));
    const once = P(ex.once);
    const ps = [];
    let made = 0;
    let error = null;
    const t0 = now();
    try {
      for (; made < N; made++) ps.push(once(made));
    } catch (e) {
      error = `${e?.name}: ${e?.message}`;
    }
    const createUs = ((now() - t0) / Math.max(made, 1)) * 1e3;
    const t1 = now();
    for (const r of pend) r(1);
    const settled = await Promise.allSettled(ps);
    const resumeUs = ((now() - t1) / Math.max(made, 1)) * 1e3;
    const rejected = settled.filter((s) => s.status === 'rejected');
    R.stacks.push({ asked: N, made, createUs: round(createUs), resumeUs: round(resumeUs), error, rejected: rejected.length, firstRejection: rejected[0] ? String(rejected[0].reason) : null });
    if (error || rejected.length) break;
  }

  // 5. Two stacks waking each other in turn: one switch.
  step('switch');
  {
    const N = quick ? 2e4 : 1e5;
    R.switchUs = round(await reps(async () => {
      const waiting = [null, null];
      const sw = (me) => () => {
        const other = waiting[1 - me];
        waiting[1 - me] = null;
        const p = new Promise((r) => (waiting[me] = r));
        if (other) other(0);
        return p;
      };
      const a = P(instantiate(sw(0)).exports.loop_susp);
      const b = P(instantiate(sw(1)).exports.loop_susp);
      const t = now();
      const pa = a(N);
      const pb = b(N);
      await pa;
      waiting[1]?.(0);
      await pb;
      return ((now() - t) / (2 * N)) * 1e3;
    }));
  }

  // 6. How deep a stack goes: the thread's own, and a promising call's. And what a suspension costs at depth.
  step('depth');
  {
    const deepest = async (call) => {
      let lo = 1000;
      let hi = 0;
      for (let d = lo; d <= 1 << 26; d *= 2) {
        try { await call(d); lo = d; } catch { hi = d; break; }
      }
      if (!hi) return lo;
      while (hi - lo > lo / 50) {
        const mid = (lo + hi) >> 1;
        try { await call(mid); lo = mid; } catch { hi = mid; }
      }
      return lo;
    };
    suspImpl = (x) => x;
    R.depthOwnStack = await deepest((d) => ex.rec_plain(d));
    R.depthPromising = await deepest((d) => P(ex.rec)(d));
    let overflow = null;
    try { await P(ex.rec)(R.depthPromising * 4); } catch (e) { overflow = `${e?.name}: ${e?.message}`; }
    R.overflowOnPromising = overflow;
    suspImpl = (x) => Promise.resolve(x);
    R.suspendAtDepthUs = {};
    for (const d of [1, 100, 10000]) {
      if (d > R.depthPromising) continue;
      const rec = P(ex.rec);
      const n = 2000;
      suspImpl = (x) => x;
      const base = await reps(async () => { const t = now(); for (let i = 0; i < n; i++) await rec(d); return ((now() - t) / n) * 1e3; }, 3);
      suspImpl = (x) => Promise.resolve(x);
      const withSuspend = await reps(async () => { const t = now(); for (let i = 0; i < n; i++) await rec(d); return ((now() - t) / n) * 1e3; }, 3);
      R.suspendAtDepthUs[d] = { call: round(base), callAndSuspend: round(withSuspend) };
    }
  }

  // 7. A JavaScript frame between the promising export and the suspending import.
  step('js frames');
  {
    suspImpl = (x) => Promise.resolve(x);
    enterImpl = (x) => ex.once(x);
    try { R.jsFrameSuspend = `returned ${await P(ex.via_js)(7)}`; } catch (e) { R.jsFrameSuspend = `${e?.constructor?.name}: ${e?.message}`; }
    suspImpl = (x) => x + 1;
    try { R.jsFrameNoSuspend = `returned ${await P(ex.via_js)(7)}`; } catch (e) { R.jsFrameNoSuspend = `${e?.constructor?.name}: ${e?.message}`; }
    // The way round it: the JavaScript in between awaits a promising call of its own.
    suspImpl = (x) => Promise.resolve(x + 1);
    const inner = P(ex.once);
    const outer = instantiate((x) => inner(x)).exports;
    try { R.nestedPromising = `returned ${await P(outer.once)(7)}`; } catch (e) { R.nestedPromising = `${e?.constructor?.name}: ${e?.message}`; }
  }

  // 8. Exceptions into a suspended stack: does catch_all see them? (shared/unwind.ts counts on a trap's error passing it.)
  step('exceptions');
  {
    const trap = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array([
      0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 7, 8, 1, 4, 0x74, 0x72, 0x61, 0x70, 0, 0, 10, 5, 1, 3, 0, 0, 0x0b,
    ]))).exports.trap;
    let trapError = null;
    try { trap(); } catch (e) { trapError = e; }
    const probe = async (make) => {
      ex.caught.value = 0;
      suspImpl = make;
      let thrown = null;
      try { await P(ex.guarded)(1); } catch (e) { thrown = e; }
      return { catchAllRan: ex.caught.value === 1, sameObject: thrown === trapError, thrown: thrown === null ? null : thrown?.constructor?.name };
    };
    R.exceptions = {
      errorThrown: await probe(() => { throw new Error('x'); }),
      errorRejected: await probe(() => Promise.reject(new Error('x'))),
      trapThrown: await probe(() => { throw trapError; }),
      trapRejected: await probe(() => Promise.reject(trapError)),
      trapRejectedLater: await probe(() => macrotask().then(() => { throw trapError; })),
    };
  }

  // 9. A check at the head of a loop: none, a byte of memory, a counter; then slices cut by the counter.
  step('loop checks');
  {
    const N = quick ? 5e7 : 2e8;
    suspImpl = () => 0;
    R.spinNoneNs = round(await reps(() => { const t = now(); ex.spin_none(N); return ((now() - t) / N) * 1e6; }));
    R.spinWordNs = round(await reps(() => { const t = now(); ex.spin_word(N); return ((now() - t) / N) * 1e6; }));
    ex.fuel.value = 0x7fffffff;
    R.spinFuelNs = round(await reps(() => { ex.fuel.value = 0x7fffffff; const t = now(); ex.spin_fuel(N); return ((now() - t) / N) * 1e6; }));
    // Slices: the counter runs out every SLICE iterations; the import looks at the clock and yields when 4 ms have passed.
    const SLICE = 1 << 20;
    let yields = 0;
    let polls = 0;
    let sliceStart = now();
    let longest = 0;
    suspImpl = () => {
      polls++;
      ex.fuel.value = SLICE;
      const t = now();
      if (t - sliceStart < 4) return 0;
      longest = Math.max(longest, t - sliceStart);
      yields++;
      return macrotask().then(() => { sliceStart = now(); return 0; });
    };
    ex.fuel.value = SLICE;
    const t = now();
    await P(ex.spin_fuel)(N);
    R.sliced = { nsPerIteration: round(((now() - t) / N) * 1e6), polls, yields, longestSliceMs: round(longest, 2) };
  }

  channel?.port1.close();
  R.features = {
    crossOriginIsolated: typeof crossOriginIsolated === 'undefined' ? null : crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    schedulerYield: typeof scheduler !== 'undefined' && !!scheduler.yield,
  };
  return R;
}

/** Holds `n` stacks suspended `depth` frames deep (globalThis.__held), or lets them go (n = 0). */
export async function holdStacks(bytes, n, depth) {
  const g = globalThis;
  if (n === 0) {
    const h = g.__held;
    g.__held = null;
    if (h) { for (const r of h.pend) r(0); await Promise.allSettled(h.ps); }
    return 0;
  }
  const pend = [];
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, {
    env: { plain: (x) => x, enter: (x) => x, susp: new WebAssembly.Suspending(() => new Promise((r) => pend.push(r))) },
  });
  const rec = WebAssembly.promising(inst.exports.rec);
  const ps = [];
  for (let i = 0; i < n; i++) ps.push(rec(depth));
  g.__held = { pend, ps };
  return pend.length;
}

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const quick = flag('--quick');
const BROWSER = flag('--browser') ? args[args.indexOf('--browser') + 1] : 'chromium';
const log = flag('--log');
const both = !flag('--node') && !flag('--chromium') && !flag('--browser');

/** Stacks held at once, and how many frames deep each is suspended, for the memory figures. */
const STACK_MEMORY = [[2000, 0], [20000, 0], [2000, 1000], [2000, 10000]];
const settle = () => new Promise((r) => setTimeout(r, 300));
/** KiB a stack, the median of the samples (MiB for `n` stacks). */
const perStack = (samples, n) => Number(((samples.sort((a, b) => a - b)[samples.length >> 1] * 1024) / n).toFixed(1));

/** Memory mappings of `pids`, summed (each process may have vm.max_map_count of them). */
function mapCount(pids) {
  let n = 0;
  for (const pid of pids) {
    try {
      n += readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n').length - 1;
    } catch {
      // Gone.
    }
  }
  return n;
}

function rssMb(pids) {
  // Proportional set size: shared pages are counted once across the browser's processes.
  let kb = 0;
  for (const pid of pids) {
    try {
      const m = /^Pss:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'));
      if (m) kb += Number(m[1]);
    } catch {
      // The process is gone.
    }
  }
  return kb / 1024;
}

async function main() {
  const bytes = microModule();
  const out = {};
  if (flag('--memory-child')) {
    const [n, depth] = args.slice(args.indexOf('--memory-child') + 1).map(Number);
    globalThis.gc?.();
    await settle();
    const before = rssMb([process.pid]);
    await holdStacks(bytes, n, depth);
    await settle();
    process.stdout.write(String(rssMb([process.pid]) - before));
    process.exit(0);
  }

  if ((both || flag('--node')) && typeof WebAssembly.Suspending === 'function') {
    out.node = { version: process.version, v8: process.versions.v8, results: await microBench(bytes, { quick, log, stacks: quick ? undefined : [1000, 10000, 100000] }) };
    // Each figure from a process of its own: one that has held stacks before keeps their pages and takes no more.
    out.node.stackMemory = STACK_MEMORY.map(([n, depth]) => {
      const run = () => Number(spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), '--memory-child', String(n), String(depth)], { encoding: 'utf8' }).stdout);
      return { stacks: n, depth, kbPerStack: perStack([run(), run(), run()], n) };
    });
  } else if (both || flag('--node')) {
    out.node = { version: process.version, skipped: 'no WebAssembly.Suspending in this Node.js' };
  }

  if (both || flag('--chromium') || flag('--browser')) {
    const chromium = createRequire(import.meta.url)('playwright')[BROWSER];
    const server = await serveIsolated();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      page.on('console', (m) => process.stderr.write(`[page] ${m.text()}\n`));
      await page.goto(server.url);
      const src = `${microBench.toString()}\n${holdStacks.toString()}`;
      const helpers = `${src}
        window.inWorker = (name, ...args) => {
          const w = (window.__w ??= new Worker(URL.createObjectURL(new Blob([${JSON.stringify(src)} +
            ';onmessage = async (e) => { try { postMessage({ ok: await self[e.data.name](...e.data.args) }); } catch (err) { postMessage({ error: String(err && err.stack || err) }); } };'
          ]))));
          return new Promise((resolve, reject) => {
            w.onmessage = (e) => ('error' in e.data ? reject(new Error(e.data.error)) : resolve(e.data.ok));
            w.postMessage({ name, args });
          });
        };`;
      await page.addScriptTag({ content: helpers });
      const list = [...bytes];
      out.chromium = { browser: BROWSER, version: browser.version() };
      out.chromium.page = await page.evaluate(([b, o]) => microBench(new Uint8Array(b), o), [list, { quick, log }]);
      out.chromium.worker = await page.evaluate(([b, o]) => inWorker('microBench', new Uint8Array(b), o), [list, { quick, log }]);
      // How many stacks a worker can hold suspended: each count in a browser of its own, since past the limit the renderer is gone.
      out.chromium.stackLimit = [];
      for (const n of quick ? [20000] : [20000, 30000, 40000, 50000, 60000, 80000, 100000]) {
        const fresh = await chromium.launch();
        const entry = { stacks: n };
        try {
          const p = await fresh.newPage();
          await p.goto(server.url);
          await p.addScriptTag({ content: helpers });
          await p.evaluate(() => inWorker('holdStacks', new Uint8Array(0), 0, 0));
          const mapsBefore = mapCount(server.browserPids());
          const t = performance.now();
          entry.made = await p.evaluate(([b, n2]) => inWorker('holdStacks', new Uint8Array(b), n2, 0), [list, n]);
          entry.ms = Math.round(performance.now() - t);
          entry.mappings = mapCount(server.browserPids()) - mapsBefore;
          await p.evaluate(() => inWorker('holdStacks', new Uint8Array(0), 0, 0));
          entry.released = true;
        } catch (e) {
          entry.error = String(e?.message ?? e).split('\n')[0];
        } finally {
          await fresh.close().catch(() => {});
        }
        out.chromium.stackLimit.push(entry);
        if (entry.error) break;
      }
      // Memory of suspended stacks, as the browser's processes show it: each figure from a browser of its own.
      out.chromium.stackMemory = [];
      for (const [n, depth] of STACK_MEMORY) {
        const samples = [];
        for (let i = 0; i < 3; i++) {
          const fresh = await chromium.launch();
          try {
            const p = await fresh.newPage();
            await p.goto(server.url);
            await p.addScriptTag({ content: helpers });
            await p.evaluate(() => inWorker('holdStacks', new Uint8Array(0), 0, 0));
            await settle();
            const before = rssMb(server.browserPids());
            await p.evaluate(([b, n2, d]) => inWorker('holdStacks', new Uint8Array(b), n2, d), [list, n, depth]);
            await settle();
            samples.push(rssMb(server.browserPids()) - before);
          } finally {
            await fresh.close();
          }
        }
        out.chromium.stackMemory.push({ stacks: n, depth, kbPerStack: perStack(samples, n) });
      }
    } finally {
      await browser.close();
      server.close();
    }
  }

  const text = JSON.stringify(out, null, 2);
  const file = args[args.indexOf('--json') + 1];
  if (flag('--json') && file) writeFileSync(file, text + '\n');
  console.log(text);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
