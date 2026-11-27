#!/usr/bin/env node
// Where the time of starting processes goes, on the Node host (docs/process-start.md): workloads
// that start one process after another (a shell loop, a pipeline, git, Python's fork) and the
// phases of each start (KernelOptions.stats): waiting for a worker, instantiating, copying the
// parent's memory, up to the image's first system call. Two boxes run each workload: one with
// statistics (phases) and one without (the wall time as it is). Also counts the workers made, and
// times new process workers until they can take a message (new-worker).
//
// Usage: node tests/compat/procstart.mjs [--only <regex>] [--reps N] [--out <file>] [--pool N]
// Needs demo/apps (bash, BusyBox, git, Python).

import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { RESET, ROOT, WORK, bootBox, environment, prepareFixture } from './lib.mjs';

const { values: opts } = parseArgs({
  options: {
    only: { type: 'string' },
    reps: { type: 'string', default: '3' },
    out: { type: 'string' },
    pool: { type: 'string' },
  },
});
const REPS = Number(opts.reps);
const THINK_MS = 250;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

/** A repository of 400 files in 20 directories with 5 commits. */
function makeRepo(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'd@example.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'd@example.com', GIT_AUTHOR_DATE: '1705312800 +0000', GIT_COMMITTER_DATE: '1705312800 +0000' };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env });
  git('init', '-q', '-b', 'main');
  for (let c = 0; c < 5; c++) {
    for (let d = 0; d < 20; d++) {
      mkdirSync(join(dir, `pkg${d}`), { recursive: true });
      for (let f = 0; f < 20; f++) if (c === 0 || (d + f) % 5 === c) writeFileSync(join(dir, `pkg${d}`, `m${f}.js`), `export const v = ${d * 31 + f + c};\n`);
    }
    git('add', '-A');
    git('commit', '-q', '-m', `change ${c}`);
  }
  writeFileSync(join(dir, 'pkg3', 'm1.js'), '// edited\n');
}

const forkLoop = (gap) => `python3 -c 'import os, time\nfor i in range(20):\n    time.sleep(${gap})\n    pid = os.fork()\n    if pid == 0: os._exit(0)\n    os.waitpid(pid, 0)'`;
const PIPE5 = 'cat README.md | tr a-z A-Z | sort | uniq -c | wc -l';
const REPO = `${ROOT}/procstart-repo`;
const THREADS20 = "const { Worker } = require('worker_threads'); for (let i = 0; i < 20; i++) new Worker('0', { eval: true });";
const THREADS10 = "const { Worker } = require('worker_threads'); let n = 0; const next = () => { if (n++ < 10) new Worker('0', { eval: true }).on('exit', next); }; next();";
const BROADCAST50 = "const { Worker, BroadcastChannel } = require('worker_threads'); const bc = new BroadcastChannel('bye'); let got = 0;" +
  " bc.onmessage = () => { if (++got === 50) bc.close(); };" +
  " for (let i = 0; i < 50; i++) new Worker(\"const bc = new (require('worker_threads').BroadcastChannel)('bye'); bc.postMessage(1); bc.close();\", { eval: true });";

/** `cmd` runs in bash -c from the host; `host` instead starts processes from the host itself. */
const WORKLOADS = [
  { name: 'host-true-burst', what: '宿主连着起 /bin/true 50 次', host: { n: 50, gap: 0 } },
  { name: 'host-true-idle', what: '宿主起 /bin/true 10 次，每次前空闲 250 ms（墙上时间不含空闲）', host: { n: 10, gap: THINK_MS } },
  { name: 'true-200', what: 'bash 里 /bin/true 200 次', cmd: 'for i in $(seq 200); do /bin/true; done' },
  { name: 'pipe5', what: '一个五段管道（空闲之后）', cmd: PIPE5 },
  { name: 'pipe5-x20', what: '五段管道连着 20 次', cmd: `for i in $(seq 20); do ${PIPE5} > /dev/null; done` },
  { name: 'git-status-30', what: 'git status --short 30 次（400 个文件的仓库）', cmd: 'for i in $(seq 30); do git status --short > /dev/null; done', cwd: REPO },
  { name: 'fork-burst', what: 'Python 连着 fork+waitpid 20 次', cmd: forkLoop(0) },
  { name: 'fork-idle', what: 'Python fork+waitpid 20 次，每次前睡 0.2 s（墙上时间不含睡眠）', cmd: forkLoop(0.2), sleepMs: 20 * 200 },
  { name: 'node-10', what: 'Node.js 程序 `node -e 0` 连着 10 次（每个要一个新 Worker）', cmd: 'for i in $(seq 10); do node -e 0; done' },
  { name: 'node-threads-20', what: '一个 Node.js 程序起 20 个线程（worker_threads）并等它们结束', cmd: `node -e ${JSON.stringify(THREADS20)}` },
  { name: 'node-threads-10', what: '一个 Node.js 程序依次起 10 个线程，一个结束再起下一个', cmd: `node -e ${JSON.stringify(THREADS10)}` },
  { name: 'node-broadcast-50', what: '50 个线程各发一条 BroadcastChannel 消息（testing.md 偶发清单的那一例）', cmd: `node -e ${JSON.stringify(BROADCAST50)}` },
];

prepareFixture();
makeRepo(REPO);
const env = environment('box', 'http://127.0.0.1:9');
const boxOpts = opts.pool ? { workerPool: Number(opts.pool) } : {};
const on = await bootBox({ ...boxOpts, stats: true });
const off = await bootBox({ ...boxOpts, stats: false });
for (const b of [on, off]) {
  await b.load(REPO, REPO);
  await b.exec(RESET, { cwd: '/', env, timeoutMs: 60000, shell: '/bin/sh' });
}

/** Counts the workers a box makes. */
function countWorkers(box) {
  const platform = box.kernel.platform;
  const create = platform.createProcessWorker;
  box.made = 0;
  platform.createProcessWorker = (...a) => {
    box.made++;
    return create(...a);
  };
}
countWorkers(on);
countWorkers(off);

const { createNodePlatform, run } = await import('../../src/node/index.ts');
async function once(box, w) {
  await sleep(THINK_MS);
  box.kernel.stats?.reset();
  const made = box.made;
  if (w.host) {
    let ms = 0;
    for (let i = 0; i < w.host.n; i++) {
      if (w.host.gap) await sleep(w.host.gap);
      const t0 = performance.now();
      const r = await run(box.kernel, { path: '/bin/true', argv: ['true'], env, timeoutMs: 30000 });
      ms += performance.now() - t0;
      if (r.code !== 0) throw new Error(`${w.name}: exit ${r.code}`);
    }
    return { ms, snap: box.kernel.stats?.snapshot(), made: box.made - made };
  }
  const r = await box.exec(w.cmd, { cwd: w.cwd ?? `${WORK}/proj`, env, timeoutMs: 300000 });
  if (r.code !== 0) throw new Error(`${w.name}: exit ${r.code}\n${r.stderr.slice(0, 500)}`);
  return { ms: r.ms - (w.sleepMs ?? 0), snap: box.kernel.stats?.snapshot(), made: box.made - made };
}

/** Phases per start (avg ms) and the kernel's fork/execve per call, from snapshots of `runs` runs. */
function phases(snaps) {
  const sum = {};
  for (const s of snaps) for (const [k, p] of Object.entries(s.phases)) (sum[k] ??= { n: 0, ms: 0 }), (sum[k].n += p.n), (sum[k].ms += p.ms);
  const calls = {};
  for (const s of snaps) for (const k of ['fork', 'execve', 'exit_group', 'wait4']) if (s.calls[k]) (calls[k] ??= { n: 0, wall: 0 }), (calls[k].n += s.calls[k].n), (calls[k].wall += s.calls[k].wall);
  return {
    phases: Object.fromEntries(Object.entries(sum).sort().map(([k, p]) => [k, { n: p.n / snaps.length, avg: +(p.ms / p.n).toFixed(2) }])),
    kernel: Object.fromEntries(Object.entries(calls).map(([k, c]) => [k, { n: c.n / snaps.length, avg: +(c.wall / c.n).toFixed(2) }])),
  };
}

const results = { generated: new Date().toISOString(), reps: REPS, pool: opts.pool ?? null, workloads: [] }; // wall clock: when the results were made
const only = opts.only ? new RegExp(opts.only) : null;
for (const w of WORKLOADS.filter((w) => !only || only.test(w.name))) {
  await Promise.all([once(on, w), once(off, w)]);
  const wall = [];
  const made = [];
  for (let i = 0; i < REPS; i++) {
    const r = await once(off, w);
    wall.push(r.ms);
    made.push(r.made);
  }
  const snaps = [];
  for (let i = 0; i < REPS; i++) snaps.push((await once(on, w)).snap);
  const row = { name: w.name, what: w.what, wallMs: +median(wall).toFixed(1), workersMade: median(made), ...phases(snaps) };
  results.workloads.push(row);
  const p = row.phases;
  const show = (k) => (p[k] ? `${k} ${p[k].avg}` : '');
  console.log(`${w.name}: ${row.wallMs} ms, ${row.workersMade} workers made; ${['start.wait', 'fork.wait', 'exec.wait', 'thread.wait', 'start.instantiate', 'fork.instantiate', 'exec.instantiate', 'fork.copy', 'start.first', 'fork.first', 'exec.first'].map(show).filter(Boolean).join(', ')}; kernel ${JSON.stringify(row.kernel)}`);
}
/**
 * New process workers of the Node platform until their first message (they say they are ready): ten one at a time,
 * 50 ms apart, as procstart-bench.mjs does in Chromium, then ten at once. CPU: all of this process's threads, per worker.
 */
async function newWorkers() {
  const platform = createNodePlatform({ log: () => {} });
  const time = async (n) => {
    const c0 = process.cpuUsage();
    const t0 = performance.now();
    const workers = Array.from({ length: n }, () => platform.createProcessWorker());
    await Promise.all(workers.map((w) => new Promise((resolve, reject) => ((w.onmessage = resolve), (w.onerror = reject)))));
    const wallMs = performance.now() - t0;
    const c = process.cpuUsage(c0);
    for (const w of workers) w.terminate();
    return { wallMs, cpuMs: (c.user + c.system) / 1000 / n };
  };
  await time(1);
  const one = [];
  for (let i = 0; i < 10; i++) {
    await sleep(50);
    one.push(await time(1));
  }
  await sleep(THINK_MS);
  const ten = await time(10);
  const r = (x) => +x.toFixed(1);
  return { wallMs: r(median(one.map((t) => t.wallMs))), cpuMs: r(median(one.map((t) => t.cpuMs))), tenWallMs: r(ten.wallMs), tenCpuMs: r(ten.cpuMs) };
}
if (!only || only.test('new-worker')) {
  const w = (results.newWorker = await newWorkers());
  console.log(`new-worker: one at a time ${w.wallMs} ms, CPU ${w.cpuMs} ms; ten at once ${w.tenWallMs} ms, CPU ${w.tenCpuMs} ms each`);
}
if (opts.out) {
  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, JSON.stringify(results, null, 1));
}
for (const b of [on, off]) b.kernel.stop();
process.exit(0);
