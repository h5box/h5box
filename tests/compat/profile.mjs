#!/usr/bin/env node
// Where the time of a box's system calls and process starts goes, for the
// workloads of an agent that uses the box as its sandbox (docs/compat.md,
// 系统调用与进程启动的画像). Two boxes run each workload: one with kernel-call
// statistics (KernelOptions.stats: counts, kernel time, round trips, queue
// time, start-up phases) and one without (the wall time as it is); this
// machine runs it natively where it can, for scale.
//
// Usage: npm run profile:compat -- [--only <regex>] [--out <file>] [--reps N] [--host-only]
//   --host-only measures only this machine's times and writes them into the existing --out file.
// The raw result goes to --out (tests/compat/out/, not committed); the figures docs/compat.md
// cites go to tests/compat/profile.json (stats.mjs summarize), under "node".
// Needs demo/apps, and for the npm workload the vite fixture
// (node tools/nodejs/fetch-fixtures.mjs vite) and npm registry access to pack it once.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { installFile } from '../../src/node/index.ts';
import { RESET, ROOT, WORK, bootBox, environment, prepareFixture, runHost, startServer } from './lib.mjs';
import { FORK_EXEC, STAT_SCAN, THREAD_LOADS, WORK_CALLS, callParts, digest, empty, median, merge, perRun, summarize } from './stats.mjs';

const here = dirname(new URL(import.meta.url).pathname);
const { values: opts } = parseArgs({
  options: {
    only: { type: 'string' },
    out: { type: 'string', default: join(here, 'out', 'profile.json') },
    reps: { type: 'string', default: '3' },
    'host-only': { type: 'boolean' },
  },
});
const REPS = Number(opts.reps);
const PROF = `${ROOT}/prof`;
const PROGRAMS = join(here, '..', 'programs', 'bin');
const NPM_DIR = '/usr/lib/node_modules/npm';
/**
 * Idle time before each measured command, as an agent leaves between commands: the kernel's
 * warm workers have finished loading by then (it hands out the newest first).
 */
const THINK_MS = 250;
const idle = () => new Promise((resolve) => setTimeout(resolve, THINK_MS));

// --- fixtures of the workloads ------------------------------------------------------------------

/** A repository of 1200 files in 40 directories with 25 commits, made with fixed dates. */
function makeRepo(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, TZ: 'UTC', GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'd@example.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'd@example.com' };
  const git = (args, day = 0) => execFileSync('git', args, { cwd: dir, env: { ...env, GIT_AUTHOR_DATE: `${1705312800 + day * 86400} +0000`, GIT_COMMITTER_DATE: `${1705312800 + day * 86400} +0000` } });
  git(['init', '-q', '-b', 'main']);
  const file = (d, f, rev) => join(dir, `pkg${d}`, `mod${f}.js`);
  for (let c = 0; c < 25; c++) {
    for (let d = 0; d < 40; d++) {
      mkdirSync(join(dir, `pkg${d}`), { recursive: true });
      for (let f = 0; f < 30; f++) {
        if (c > 0 && (d * 30 + f) % 25 !== c) continue;
        const body = Array.from({ length: 20 }, (_, i) => `export const v${i} = ${(d * 31 + f * 7 + i + c) % 997}; // rev ${c}`).join('\n');
        writeFileSync(file(d, f), body + '\n');
      }
    }
    git(['add', '-A'], c);
    git(['commit', '-q', '-m', `change ${c}`], c);
  }
  git(['gc', '-q']);
  // Some work in progress, as an agent's repository has.
  for (let f = 0; f < 5; f++) writeFileSync(file(3, f), `// edited\n`);
  writeFileSync(join(dir, 'NEW.md'), 'new\n');
}

/**
 * The vite fixture's packages as npm publishes them (npm pack, so the lockfile's integrity
 * holds), with an index for startServer's /npm2/ registry, and the project to install.
 */
function packApp(dir) {
  const fixture = fixtureDir('vite');
  if (!fixture) return false;
  const lock = JSON.parse(readFileSync(join(fixture, 'node_modules', '.package-lock.json'), 'utf8'));
  const registry = join(dir, 'registry');
  mkdirSync(registry, { recursive: true });
  const specs = Object.entries(lock.packages).map(([path, p]) => ({ name: path.slice(path.lastIndexOf('node_modules/') + 13), ...p }));
  const file = (s) => s.resolved.slice(s.resolved.lastIndexOf('/') + 1);
  const missing = specs.filter((s) => !existsSync(join(registry, file(s))));
  if (missing.length > 0) execFileSync('npm', ['pack', '--silent', '--pack-destination', registry, ...missing.map((s) => `${s.name}@${s.version}`)], { stdio: ['ignore', 'ignore', 'inherit'] });
  const index = {};
  for (const s of specs) {
    // npm pack names a scoped package's tarball scope-name-version.tgz; the registry's is name-version.tgz.
    if (!existsSync(join(registry, file(s)))) {
      const packed = readdirSync(registry).find((f) => f === `${s.name.replace('@', '').replace('/', '-')}-${s.version}.tgz`);
      execFileSync('mv', [join(registry, packed), join(registry, file(s))]);
    }
    const data = readFileSync(join(registry, file(s)));
    const integrity = 'sha512-' + createHash('sha512').update(data).digest('base64');
    if (integrity !== s.integrity) throw new Error(`${s.name}@${s.version}: packed tarball does not match the lockfile`);
    const pkg = JSON.parse(execFileSync('tar', ['-xzOf', join(registry, file(s)), 'package/package.json'], { encoding: 'utf8' }));
    const doc = (index[s.name] ??= { 'dist-tags': { latest: s.version }, versions: {} });
    doc.versions[s.version] = { ...pkg, dist: { integrity, shasum: createHash('sha1').update(data).digest('hex'), file: file(s) } };
  }
  writeFileSync(join(registry, 'index.json'), JSON.stringify(index));
  const app = join(dir, 'app');
  mkdirSync(app, { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) writeFileSync(join(app, f), readFileSync(join(fixture, f)));
  return true;
}

// --- main ---------------------------------------------------------------------------------------------

prepareFixture();
makeRepo(join(PROF, 'repo'));
const haveApp = packApp(PROF);
const server = await startServer(haveApp ? { registry: join(PROF, 'registry') } : {});
const envFor = (side) => environment(side, server.url(side));
const env = { box: envFor('box'), host: envFor('host') };
const proj = `${WORK}/proj`;

const spec = JSON.parse(readFileSync(join(here, 'commands.json'), 'utf8'));
const listCommands = spec.commands.filter((c) => !c.fx || c.fx === 'proj');
const NPM_INSTALL = `cd ${PROF}/app && rm -rf node_modules && npm install --registry $SRV/npm2/ --no-audit --no-fund --loglevel=error && ls node_modules | wc -l`;

/** A Python loop of 20 forks, each child exiting at once, `gap` seconds of sleep before each. */
const forkLoop = (gap) => `python3 -c 'import os, time\nfor i in range(20):\n    time.sleep(${gap})\n    pid = os.fork()\n    if pid == 0: os._exit(0)\n    os.waitpid(pid, 0)'`;

/** Workloads: a command run in `cwd` (default: the fixture project), `box` ones only in the box. */
const WORKLOADS = [
  { name: 'list', what: '命令清单整体（net 类除外，每条前重置夹具，重置不计）', list: true },
  { name: 'git-status', what: 'git status：1200 个文件、25 个提交的仓库', cmd: 'git status --short | wc -l', cwd: `${PROF}/repo` },
  { name: 'git-log', what: 'git log --oneline 全部，再 git log -p -10', cmd: 'git log --oneline | wc -l && git log -p -10 | wc -l', cwd: `${PROF}/repo` },
  { name: 'python-import', what: 'python3 -c 导入 15 个标准库模块', cmd: `python3 -c 'import json, re, os, sys, subprocess, pathlib, collections, argparse, logging, datetime, typing, dataclasses, http.client, sqlite3, unittest'` },
  { name: 'node-require', what: 'node -e 加载 npm 的 @npmcli/arborist（约两百个模块）', cmd: `node -e 'require("${NPM_DIR}/node_modules/@npmcli/arborist")'`, box: true },
  { name: 'find-node_modules', what: `find 遍历 npm 自带的 node_modules（2600 项）`, cmd: `find ${NPM_DIR} -name '*.js' | wc -l`, box: true },
  { name: 'grep-node_modules', what: 'grep -r 搜 npm 自带的 node_modules', cmd: `grep -r -l 'use strict' ${NPM_DIR} | wc -l`, box: true },
  ...(haveApp ? [{ name: 'npm-install', what: 'npm install：vite 模板项目（20 个包，本地 registry）', cmd: NPM_INSTALL, box: true, timeout: 600 }] : []),
  { name: 'spawn-true', what: 'bash 里 fork+exec /bin/true 100 次', cmd: 'for i in $(seq 100); do /bin/true; done' },
  { name: 'spawn-cat', what: 'bash 里 cat 一个小文件 100 次', cmd: 'for i in $(seq 100); do cat README.md > /dev/null; done' },
  { name: 'spawn-bash', what: 'bash -c : 30 次（bash 自己的启动）', cmd: 'for i in $(seq 30); do bash -c :; done' },
  { name: 'spawn-python', what: 'python3 -c pass 5 次', cmd: 'for i in 1 2 3 4 5; do python3 -c pass; done' },
  { name: 'spawn-node', what: 'node -e 0 5 次', cmd: 'for i in 1 2 3 4 5; do node -e 0; done' },
  { name: 'getppid', what: 'Python 里 os.getppid() 2 万次（最便宜的往返）', cmd: `python3 -c 'import os\nfor _ in range(20000): os.getppid()'` },
  { name: 'fork-burst', what: 'Python 连着 fork+waitpid 20 次', cmd: forkLoop(0) },
  { name: 'fork-idle', what: 'Python fork+waitpid 20 次，每次前睡 0.2 s（墙上时间不含睡眠）', cmd: forkLoop(0.2), sleepMs: 20 * 200 },
];
/** Agent-style short commands: each a fresh bash -c from the host, as an agent issues it. */
const SHORT = ['cat README.md', 'ls -la', "grep -n 'def ' app/utils.py", 'git status --short', 'wc -l data/big.txt', 'python3 -c "print(1)"'];

const only = opts.only ? new RegExp(opts.only) : null;
/** Puts the summary of `raw` under `host` in tests/compat/profile.json, next to the other host's. */
function writeSummary(host, raw) {
  const file = join(here, 'profile.json');
  const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  all[host] = summarize(raw);
  writeFileSync(file, JSON.stringify(all, null, 1) + '\n');
}
/** Writes what has been measured so far (after each section, so a failure late in the run keeps the rest). */
const save = () => {
  mkdirSync(dirname(opts.out), { recursive: true });
  let out = results;
  // With --only, what was measured replaces the same entries of an existing result; the rest stays.
  if (only && existsSync(opts.out)) {
    out = JSON.parse(readFileSync(opts.out, 'utf8'));
    for (const key of ['workloads', 'short']) {
      const id = (e) => e.name ?? e.cmd;
      const fresh = new Set(results[key].map(id));
      out[key] = [...(out[key] ?? []).filter((e) => !fresh.has(id(e))), ...results[key]];
    }
    for (const key of ['concurrency', 'threads']) if (results[key].length) out[key] = results[key];
    for (const [v, ws] of Object.entries(results.variants)) if (ws.length) out.variants[v] = ws;
  }
  writeFileSync(opts.out, JSON.stringify(out, null, 1));
  writeSummary('node', out);
};
const results = { generated: new Date().toISOString(), reps: REPS, workloads: [], short: [], concurrency: [], threads: [], variants: {} }; // wall clock: when the results were made
const VARIANT_WORKLOADS = /^(git-status|python-import|grep-node_modules|spawn-true|spawn-bash|getppid|fork-burst)$/;

// This machine first, before any box shares the event loop (their kernels and workers would delay
// the child processes' events): median of REPS runs after one to warm up.
const hostTimes = {};
async function hostTime(cmd, cwd, sleepMs = 0) {
  const h = [];
  for (let i = 0; i <= REPS; i++) {
    await runHost(RESET, { cwd: '/', env: env.host, timeoutMs: 60000 });
    h.push((await runHost(cmd, { cwd, env: env.host, timeoutMs: 120000 })).ms - sleepMs);
  }
  return +median(h.slice(1)).toFixed(1);
}
for (const w of WORKLOADS.filter((w) => !w.box && !w.list && (!only || only.test(w.name) || opts['host-only']))) hostTimes[w.name] = await hostTime(w.cmd, w.cwd ?? proj, w.sleepMs);
for (const cmd of SHORT) hostTimes[cmd] = await hostTime(cmd, proj);
if (opts['host-only']) {
  // Only refresh this machine's times in an existing result.
  const old = JSON.parse(readFileSync(opts.out, 'utf8'));
  for (const w of [...old.workloads, ...old.short]) if ((w.name ?? w.cmd) in hostTimes) w.hostMs = hostTimes[w.name ?? w.cmd];
  writeFileSync(opts.out, JSON.stringify(old, null, 1));
  writeSummary('node', old);
  console.log(`host times: ${opts.out}`);
  await server.close();
  process.exit(0);
}

const on = await bootBox({ stats: true });
const off = await bootBox({ stats: false });
// Two variations, statistics on: the kernel looks for work 0.5 ms before it sleeps (as in a browser,
// Platform.idleSpinMs), and 16 warm workers instead of 2 (KernelOptions.workerPool).
const variants = { spin: await bootBox({ platform: { idleSpinMs: 0.5 } }), pool16: await bootBox({ workerPool: 16 }) };
for (const b of [on, off, ...Object.values(variants)]) for (const d of haveApp ? ['repo', 'app'] : ['repo']) await b.load(join(PROF, d), `${PROF}/${d}`);

async function runList(box) {
  let total = 0;
  const snap = empty();
  for (const c of listCommands) {
    await box.exec(RESET, { cwd: '/', env: env.box, timeoutMs: 60000, shell: '/bin/sh' });
    await idle();
    box.kernel.stats?.reset();
    const r = await box.exec(c.cmd, { cwd: `${WORK}/${c.cwd ?? 'proj'}`, env: env.box, timeoutMs: (c.timeout ?? 20) * 1000 });
    total += r.ms;
    if (box.kernel.stats) merge(snap, box.kernel.stats.snapshot());
  }
  return { ms: total, snap };
}

async function once(box, w) {
  if (w.list) return runList(box);
  if (w.reset !== false) await box.exec(RESET, { cwd: '/', env: env.box, timeoutMs: 60000, shell: '/bin/sh' });
  await idle();
  box.kernel.stats?.reset();
  const r = await box.exec(w.cmd, { cwd: w.cwd ?? proj, env: env.box, timeoutMs: (w.timeout ?? 120) * 1000 });
  if (r.code !== 0) console.warn(`${w.name}: exit ${r.code}\n${r.stderr.slice(0, 500)}`);
  return { ms: r.ms - (w.sleepMs ?? 0), snap: box.kernel.stats?.snapshot(), out: r.stdout.trim() };
}

for (const w of WORKLOADS.filter((w) => !only || only.test(w.name))) {
  process.stdout.write(`${w.name} … `);
  // Warm up both boxes (modules compiled, caches filled), then measure.
  const repsOn = w.list ? 1 : REPS;
  if (!w.list) await Promise.all([once(on, w), once(off, w)]);
  const offMs = [];
  for (let i = 0; i < (w.list ? 1 : REPS); i++) offMs.push((await once(off, w)).ms);
  const snap = empty();
  const onMs = [];
  for (let i = 0; i < repsOn; i++) {
    const r = await once(on, w);
    onMs.push(r.ms);
    merge(snap, r.snap);
  }
  perRun(snap, repsOn);
  const wall = median(offMs);
  results.workloads.push({ name: w.name, what: w.what, wallMs: +wall.toFixed(1), wallStatsOnMs: +median(onMs).toFixed(1), hostMs: hostTimes[w.name] ?? null, ...digest(snap, wall) });
  console.log(`${wall.toFixed(0)} ms`);
  save();
}

// The variations, for the workloads that show what they change.
for (const [name, box] of Object.entries(variants)) {
  results.variants[name] = [];
  for (const w of WORKLOADS.filter((w) => VARIANT_WORKLOADS.test(w.name) && (!only || only.test(w.name)))) {
    await once(box, w);
    const snap = empty();
    const ms = [];
    for (let i = 0; i < REPS; i++) {
      const r = await once(box, w);
      ms.push(r.ms);
      merge(snap, r.snap);
    }
    perRun(snap, REPS);
    const wall = median(ms);
    const { top, ...d } = digest(snap, wall);
    results.variants[name].push({ name: w.name, wallStatsOnMs: +wall.toFixed(1), ...d });
    console.log(`${name}: ${w.name} ${wall.toFixed(0)} ms`);
  }
  save();
}

// Short commands as an agent sends them: one bash -c each, from the host.
if (!only || only.test('short')) {
  for (const cmd of SHORT) {
    const offMs = [];
    const snap = empty();
    for (let i = 0; i <= REPS; i++) {
      await off.exec(RESET, { cwd: '/', env: env.box, timeoutMs: 60000, shell: '/bin/sh' });
      await idle();
      const r = await off.exec(cmd, { cwd: proj, env: env.box, timeoutMs: 60000 });
      if (i > 0) offMs.push(r.ms);
      await on.exec(RESET, { cwd: '/', env: env.box, timeoutMs: 60000, shell: '/bin/sh' });
      await idle();
      on.kernel.stats.reset();
      await on.exec(cmd, { cwd: proj, env: env.box, timeoutMs: 60000 });
      if (i > 0) merge(snap, on.kernel.stats.snapshot());
    }
    perRun(snap, REPS);
    const wall = median(offMs);
    results.short.push({ cmd, wallMs: +wall.toFixed(1), hostMs: hostTimes[cmd], ...digest(snap, wall) });
    console.log(`short: ${cmd}: ${wall.toFixed(1)} ms`);
  }
  save();
}

// Several processes at once: how long calls wait for the kernel's thread.
if (!only || only.test('concurrency')) {
  const on0 = on;
  const cmd = `grep -r -c 'use strict' ${NPM_DIR}/node_modules/@npmcli > /dev/null`;
  // Base: the kernel sleeps as soon as it has nothing to do, so a call often waits for it to wake;
  // spin: it looks for work 0.5 ms first, so what is left of the queue time is other processes' calls.
  for (const [kernel, on] of [['base', on0], ['spin', variants.spin]]) for (const k of [1, 2, 4, 8]) {
    await Promise.all(Array.from({ length: k }, () => on.exec(cmd, { cwd: '/', env: env.box, timeoutMs: 120000 })));
    const t0 = performance.now();
    await Promise.all(Array.from({ length: k }, () => off.exec(cmd, { cwd: '/', env: env.box, timeoutMs: 120000 })));
    const wall = performance.now() - t0;
    on.kernel.stats.reset();
    const t1 = performance.now();
    await Promise.all(Array.from({ length: k }, () => on.exec(cmd, { cwd: '/', env: env.box, timeoutMs: 120000 })));
    const wallOn = performance.now() - t1;
    const d = digest(merge(empty(), on.kernel.stats.snapshot()), wall);
    results.concurrency.push({ kernel, processes: k, wallMs: +wall.toFixed(1), wallStatsOnMs: +wallOn.toFixed(1), calls: d.calls, queueUsPerCall: d.queueUsPerCall, transportUsPerCall: d.transportUsPerCall, kernelBusyShare: +(d.kernelSyncMs / wallOn).toFixed(3), queueHist: d.queueHist });
    console.log(`concurrency ${kernel} ${k}: ${wall.toFixed(0)} ms, queue ${d.queueUsPerCall} µs/call`);
  }
}

// Threads or processes reading many small files at once (tests/programs/filescan.c), and the
// cheapest calls one thread can make (bench.c): where each call's time goes.
if (!only || only.test('threads')) {
  const FILES = 2000;
  const boxes = { base: on, spin: variants.spin };
  for (const b of [off, on, variants.spin]) {
    for (const p of ['filescan', 'bench']) installFile(b.kernel, join(PROGRAMS, `${p}.wasm`), `/usr/local/bin/${p}`);
    await b.exec(`filescan setup ${FILES}`, { cwd: '/', env: env.box, timeoutMs: 120000 });
  }
  const wallOf = (out) => Number(out.match(/wall_us (\d+)/)?.[1] ?? NaN) / 1000;
  for (const [mode, t] of THREAD_LOADS) {
    const cmd = mode === 'bench' ? 'bench' : mode === 'forkexec' ? FORK_EXEC : mode === 'statscan' ? STAT_SCAN : `filescan ${mode} ${t} ${FILES}`;
    const parse = (r) => (mode === 'filescan' || mode === 'threads' || mode === 'procs' ? wallOf(r.stdout) : r.ms);
    const offMs = [];
    let benchOut = '';
    for (let i = 0; i <= REPS; i++) {
      const r = await off.exec(cmd, { cwd: '/', env: env.box, timeoutMs: 300000 });
      if (i > 0) offMs.push(parse(r));
      benchOut = r.stdout;
    }
    for (const [kernel, box] of Object.entries(boxes)) {
      const snap = empty();
      const ms = [];
      await box.exec(cmd, { cwd: '/', env: env.box, timeoutMs: 300000 });
      for (let i = 0; i < REPS; i++) {
        box.kernel.stats.reset();
        const r = await box.exec(cmd, { cwd: '/', env: env.box, timeoutMs: 300000 });
        ms.push(parse(r));
        merge(snap, box.kernel.stats.snapshot());
      }
      perRun(snap, REPS);
      const wallOn = median(ms);
      // Per call, for the calls that do the work: where the round trip went.
      const { perCall, calls, syncMs } = callParts(snap, WORK_CALLS[mode]);
      results.threads.push({
        mode,
        workers: t,
        kernel,
        wallMs: +median(offMs).toFixed(1),
        wallStatsOnMs: +wallOn.toFixed(1),
        ...(mode === 'bench' ? { benchOut: benchOut.trim().split('\n').slice(0, 2) } : {}),
        perCall,
        calls,
        kernelBusyShare: +(syncMs / wallOn).toFixed(3),
        queueHist: snap.queueHist,
        wakeHist: snap.wakeHist,
      });
      console.log(`${cmd} [${kernel}]: ${median(offMs).toFixed(1)} ms; per call rt ${perCall.rtUs} = queue ${perCall.queueUs} + kernel ${perCall.kernelUs} + wake ${perCall.wakeUs} µs`);
    }
  }
  save();
}

await server.close();
for (const b of [on, off, ...Object.values(variants)]) b.kernel.stop();
save();
console.log(`profile: ${opts.out}`);
process.exit(0);
