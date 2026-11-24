#!/usr/bin/env node
// profile.mjs's measurements in Chromium's page mode: where the time of a
// box's system calls and process starts goes when the kernel runs in a
// browser (it looks for work 0.5 ms before it sleeps, and process workers
// start from the page's script). Two boxes on the demo page, one with kernel-
// call statistics (boot({ stats: true }), read from /proc/kstats around each
// command) and one without (wall times).
//
// Loads: the command list as a whole (net commands aside, 250 ms idle before
// each), Python forking 20 times in a row and with 0.2 s between, and the
// threads section's loads (filescan with 1–8 threads or processes, bench, 8
// fork+exec in a row).
//
// Usage: npm run build && node tests/compat/browser.mjs [--only <regex>] [--out <file>] [--reps N]
// The raw result goes to --out (tests/compat/out/); its summary to tests/compat/profile.json under "chromium".

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from '../../scripts/serve.mjs';
import { FX, REPO, RESET, ROOT, WORK, environment, prepareFixture } from './lib.mjs';
import { FORK_EXEC, STAT_SCAN, THREAD_LOADS, WORK_CALLS, callParts, diff, digest, empty, median, merge, perRun, summarize } from './stats.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const here = dirname(new URL(import.meta.url).pathname);
const { values: opts } = parseArgs({
  options: { only: { type: 'string' }, out: { type: 'string', default: join(here, 'out', 'browser.json') }, reps: { type: 'string', default: '3' } },
});
const REPS = Number(opts.reps);
const only = opts.only ? new RegExp(opts.only) : null;
const want = (name) => !only || only.test(name);
const THINK_MS = 250;
const FILES = 2000;
const forkLoop = (gap) => `python3 -c 'import os, time\nfor i in range(20):\n    time.sleep(${gap})\n    pid = os.fork()\n    if pid == 0: os._exit(0)\n    os.waitpid(pid, 0)'`;

prepareFixture();
const server = createServer(join(REPO, 'demo'));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', (m) => m.type() === 'error' && console.log(`  [console] ${m.text()}`));
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction(() => window.boot, null, { timeout: 120000 });
const version = await page.evaluate(() => navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0]);
await page.evaluate(async () => {
  const rootfs = new URL('rootfs.h5img', location.href).href;
  window.__boxes = {
    on: await window.boot({ rootfs, stats: true, jsExecutables: true }),
    off: await window.boot({ rootfs, jsExecutables: true }),
  };
});
const env = environment('box', 'http://10.0.2.2:1');

/** Runs `cmd` in box `which` ('on' or 'off'); with `stats`, also the statistics of what happened meanwhile. */
async function run(which, cmd, { cwd = '/', timeoutMs = 60000, shell = '/usr/bin/bash', stats = false } = {}) {
  const r = await page.evaluate(
    async ({ which, cmd, cwd, env, timeoutMs, shell, stats }) => {
      const box = window.__boxes[which];
      const snap = async () => (stats ? JSON.parse(await box.readFile('/proc/kstats', 'utf-8')) : null);
      const before = await snap();
      const t0 = performance.now();
      const r = await box.exec(cmd, { cwd, env, timeoutMs, shell });
      const ms = performance.now() - t0;
      return { ms, code: r.exitCode, stdout: r.stdout, stderr: r.stderr, before, after: await snap() };
    },
    { which, cmd, cwd, env, timeoutMs, shell, stats },
  );
  return { ...r, snap: stats ? diff(r.before, r.after) : null };
}

/** Writes a file of this machine into both boxes. */
async function put(hostPath, path, mode = 0o644) {
  const b64 = readFileSync(hostPath).toString('base64');
  await page.evaluate(
    async ({ b64, path, mode }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      for (const box of Object.values(window.__boxes)) await box.writeFile(path, bytes, { mode });
    },
    { b64, path, mode },
  );
}

await put(join(ROOT, 'fx.tar'), `${ROOT}/fx.tar`);
await put(join(ROOT, 'dirtimes.sh'), `${ROOT}/dirtimes.sh`);
for (const p of ['filescan', 'bench']) await put(join(REPO, 'tests/programs/bin', `${p}.wasm`), `/usr/local/bin/${p}`, 0o755);
for (const which of ['on', 'off']) {
  const r = await run(which, `tar -xf ${ROOT}/fx.tar -C ${ROOT} && cd ${FX} && sh ${ROOT}/dirtimes.sh && filescan setup ${FILES}`, { shell: '/bin/sh', timeoutMs: 300000 });
  if (r.code !== 0) throw new Error(`setting up the box failed: ${r.stderr}`);
}

const results = { generated: new Date().toISOString(), host: 'chromium', browser: version, reps: REPS, workloads: [], threads: [] }; // wall clock: when the results were made
const save = () => {
  mkdirSync(dirname(opts.out), { recursive: true });
  let out = results;
  if (only && existsSync(opts.out)) {
    out = JSON.parse(readFileSync(opts.out, 'utf8'));
    const fresh = new Set(results.workloads.map((w) => w.name));
    out.workloads = [...out.workloads.filter((w) => !fresh.has(w.name)), ...results.workloads];
    if (results.threads.length) out.threads = results.threads;
  }
  writeFileSync(opts.out, JSON.stringify(out, null, 1));
  const file = join(here, 'profile.json');
  const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  all.chromium = { ...summarize(out), browser: version };
  writeFileSync(file, JSON.stringify(all, null, 1) + '\n');
};
const idle = () => new Promise((resolve) => setTimeout(resolve, THINK_MS));
const reset = (which) => run(which, RESET, { shell: '/bin/sh', timeoutMs: 120000 });

// The command list as a whole, and the Python fork loops.
const spec = JSON.parse(readFileSync(join(here, 'commands.json'), 'utf8'));
const list = spec.commands.filter((c) => !c.fx || c.fx === 'proj');
const WORKLOADS = [
  { name: 'list', what: '命令清单整体（net 类除外，每条前重置夹具并空闲 250 ms）', list: true },
  { name: 'fork-burst', what: 'Python 连着 fork+waitpid 20 次', cmd: forkLoop(0) },
  { name: 'fork-idle', what: 'Python fork+waitpid 20 次，每次前睡 0.2 s（墙上时间不含睡眠）', cmd: forkLoop(0.2), sleepMs: 4000 },
];
for (const w of WORKLOADS.filter((w) => want(w.name))) {
  process.stdout.write(`${w.name} … `);
  const snap = empty();
  let wall;
  let wallOn;
  if (w.list) {
    wall = wallOn = 0;
    for (const c of list) {
      const cwd = `${WORK}/${c.cwd ?? 'proj'}`;
      const timeoutMs = (c.timeout ?? 20) * 1000;
      for (const which of ['on', 'off']) {
        await reset(which);
        await idle();
        const r = await run(which, c.cmd, { cwd, timeoutMs, stats: which === 'on' });
        if (which === 'on') {
          wallOn += r.ms;
          merge(snap, r.snap);
        } else wall += r.ms;
      }
    }
  } else {
    const off = [];
    const on = [];
    for (let i = 0; i <= REPS; i++) {
      for (const which of ['on', 'off']) {
        await reset(which);
        await idle();
        const r = await run(which, w.cmd, { cwd: `${WORK}/proj`, timeoutMs: 120000, stats: which === 'on' });
        if (i === 0) continue;
        if (which === 'on') {
          on.push(r.ms - (w.sleepMs ?? 0));
          merge(snap, r.snap);
        } else off.push(r.ms - (w.sleepMs ?? 0));
      }
    }
    perRun(snap, REPS);
    wall = median(off);
    wallOn = median(on);
  }
  results.workloads.push({ name: w.name, what: w.what, wallMs: +wall.toFixed(1), wallStatsOnMs: +wallOn.toFixed(1), ...digest(snap, wall) });
  console.log(`${wall.toFixed(0)} ms`);
  save();
}

// The threads section's loads (profile.mjs): where each call's time goes.
if (want('threads')) {
  const wallOf = (out) => Number(out.match(/wall_us (\d+)/)?.[1] ?? NaN) / 1000;
  for (const [mode, t] of THREAD_LOADS) {
    const cmd = mode === 'bench' ? 'bench' : mode === 'forkexec' ? FORK_EXEC : mode === 'statscan' ? STAT_SCAN : `filescan ${mode} ${t} ${FILES}`;
    const parse = (r) => (mode === 'threads' || mode === 'procs' ? wallOf(r.stdout) : r.ms);
    const off = [];
    const on = [];
    const snap = empty();
    let benchOut = '';
    for (let i = 0; i <= REPS; i++) {
      for (const which of ['on', 'off']) {
        await idle();
        const r = await run(which, cmd, { timeoutMs: 300000, stats: which === 'on' });
        if (r.code !== 0) console.warn(`${cmd}: exit ${r.code} ${r.stderr.slice(0, 300)}`);
        if (i === 0) continue;
        if (which === 'on') {
          on.push(parse(r));
          merge(snap, r.snap);
        } else {
          off.push(parse(r));
          benchOut = r.stdout;
        }
      }
    }
    perRun(snap, REPS);
    const wallOn = median(on);
    const { perCall, calls, syncMs } = callParts(snap, WORK_CALLS[mode]);
    results.threads.push({
      mode,
      workers: t,
      kernel: 'chromium',
      wallMs: +median(off).toFixed(1),
      wallStatsOnMs: +wallOn.toFixed(1),
      ...(mode === 'bench' ? { benchOut: benchOut.trim().split('\n').slice(0, 2) } : {}),
      perCall,
      calls,
      kernelBusyShare: +(syncMs / wallOn).toFixed(3),
      queueHist: snap.queueHist,
      wakeHist: snap.wakeHist,
    });
    console.log(`${cmd}: ${median(off).toFixed(1)} ms; per call rt ${perCall.rtUs} = queue ${perCall.queueUs} + kernel ${perCall.kernelUs} + wake ${perCall.wakeUs} µs`);
  }
  save();
}

await browser.close();
server.close();
console.log(`browser profile: ${opts.out}`);
process.exit(0);
