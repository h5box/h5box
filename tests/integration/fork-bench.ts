#!/usr/bin/env node
// What fork costs where the kernel copies a process's memory (docs/process-start.md, "内存池的清零"), on the Node host:
//
//   node tests/integration/fork-bench.ts [--reps N] [--only <regex>]
//
//  * sub60: BusyBox sh runs `( : )` 60 times: fork, exit and wait, no exec;
//  * hello60: BusyBox sh runs a small program 60 times: fork and exec;
//  * py20: python3 forks 20 children that exit at once (os.fork, os._exit, os.waitpid).
//
// Needs demo/apps (BusyBox, python3; the root filesystem image is built from it). Each workload runs once to warm
// up, then reps times (10) in turns with the others: the median and the spread of those. With the pool's counters:
// bytes copied into fork children and cleared in them per fork (fork.copied, fork.cleared), wiped on taking a
// memory for a new image per run (wipedOnTake).

import { parseArgs } from 'node:util';
import { bootRootfs, hasApp } from './helpers.ts';

const { values: opts } = parseArgs({ options: { reps: { type: 'string' }, only: { type: 'string' } } });
const reps = Number(opts.reps ?? 10);
const only = new RegExp(opts.only ?? '');
if (!hasApp('busybox') || !hasApp('python3')) throw new Error('needs demo/apps with busybox and python3');

const loop = (body: string): string => `i=0; while [ $i -lt 60 ]; do ${body}; i=$((i+1)); done`;
const workloads: { name: string; argv: string[]; forks: number }[] = [
  { name: 'sub60', argv: ['/bin/sh', '-c', loop('( : )')], forks: 60 },
  { name: 'hello60', argv: ['/bin/sh', '-c', loop('/bin/busybox true')], forks: 60 },
  {
    name: 'py20',
    argv: ['/usr/bin/python3', '-S', '-c', 'import os\nfor _ in range(20):\n    p = os.fork()\n    if p == 0: os._exit(0)\n    os.waitpid(p, 0)'],
    forks: 20,
  },
].filter((w) => only.test(w.name));

const t = await bootRootfs();
const pool = t.kernel.memoryPool;
const counters = (): Record<string, number> => ({ ...pool.stats }) as unknown as Record<string, number>;
const runs = new Map<string, { ms: number[]; copied: number[]; cleared: number[]; wiped: number[] }>();
try {
  for (let round = 0; round <= reps; round++) {
    for (const w of workloads) {
      const before = counters();
      const start = performance.now();
      const r = await t.exec(w.argv, { timeoutMs: 120_000 });
      const ms = performance.now() - start;
      if (r.code !== 0) throw new Error(`${w.name}: exit ${r.code}: ${r.stderr}`);
      if (round === 0) continue;
      const after = counters();
      const d = (k: string): number => (after[k] ?? 0) - (before[k] ?? 0);
      const e = runs.get(w.name) ?? { ms: [], copied: [], cleared: [], wiped: [] };
      e.ms.push(ms);
      e.copied.push(d('forkCopied') / w.forks);
      e.cleared.push(d('forkCleared') / w.forks);
      e.wiped.push(d('wipedOnTake'));
      runs.set(w.name, e);
    }
  }
} finally {
  t.stop();
}

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const MiB = (n: number): string => (n / 2 ** 20).toFixed(2);
console.log(`| workload | ms (median of ${reps}) | min–max | MiB copied / fork | MiB cleared / fork | MiB wiped on take / run |`);
console.log('|---|--:|--:|--:|--:|--:|');
for (const [name, e] of runs) {
  console.log(
    `| ${name} | ${median(e.ms).toFixed(1)} | ${Math.min(...e.ms).toFixed(0)}–${Math.max(...e.ms).toFixed(0)} | ${MiB(median(e.copied))} | ${MiB(median(e.cleared))} | ${MiB(median(e.wiped))} |`,
  );
}
