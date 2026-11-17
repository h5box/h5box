// Kernel-call statistics snapshots (src/kernel/kstats.ts StatsSnapshot) as
// profile.mjs and browser.mjs use them: adding and subtracting snapshots, per
// run averages, the figures of the report, and the summary that is committed
// (tests/compat/profile.json; the raw results stay in tests/compat/out/).

/** The loads of the threads section: filescan with 1–8 threads or processes, bench, 8 fork+exec in a row, ls -lR. */
export const THREAD_LOADS = [...[1, 2, 4, 8].map((t) => ['threads', t]), ...[1, 2, 4, 8].map((t) => ['procs', t]), ['bench', 1], ['forkexec', 8], ['statscan', 1]];
export const FORK_EXEC = 'for i in 1 2 3 4 5 6 7 8; do /bin/true; done';
/** An lstat for every file under /usr (BusyBox ls -lR: about 5200 fstatat). */
export const STAT_SCAN = 'ls -lR /usr > /dev/null';
/** The calls each load of THREAD_LOADS is about. */
export const WORK_CALLS = {
  threads: ['openat', 'fstat', 'fstat_fixed', 'read', 'close'],
  procs: ['openat', 'fstat', 'fstat_fixed', 'read', 'close'],
  bench: ['getids', 'write'],
  forkexec: ['fork', 'execve', 'wait4'],
  statscan: ['fstatat', 'fstatat_fixed', 'fstat', 'fstat_fixed', 'getdents'],
};

const COUNTERS = ['n', 'rt', 'rtN', 'wake', 'sync', 'wall', 'async', 'queue', 'queuedN'];

export const empty = () => ({ calls: {}, phases: {}, queueHist: null, wakeHist: null });

/** Adds snapshot `b` into `a`, times `sign` (-1 subtracts). */
export function merge(a, b, sign = 1) {
  for (const [name, c] of Object.entries(b.calls)) {
    const t = (a.calls[name] ??= { n: 0, rt: 0, rtN: 0, wake: 0, sync: 0, wall: 0, async: 0, queue: 0, queuedN: 0, errors: {} });
    for (const k of COUNTERS) t[k] += sign * (c[k] ?? 0);
    for (const [e, n] of Object.entries(c.errors ?? {})) t.errors[e] = (t.errors[e] ?? 0) + sign * n;
  }
  for (const [name, p] of Object.entries(b.phases)) {
    const t = (a.phases[name] ??= { n: 0, ms: 0 });
    t.n += sign * p.n;
    t.ms += sign * p.ms;
  }
  for (const h of ['queueHist', 'wakeHist']) {
    if (!b[h]) continue;
    a[h] = a[h] ? a[h].map(([ub, n], i) => [ub, n + sign * b[h][i][1]]) : b[h].map(([ub, n]) => [ub, sign * n]);
  }
  return a;
}

/** What happened between snapshots `before` and `after` (calls and phases with nothing in between dropped). */
export function diff(before, after) {
  const d = merge(merge(empty(), after), before, -1);
  for (const [k, c] of Object.entries(d.calls)) if (c.n <= 0 && c.rtN <= 0) delete d.calls[k];
  for (const [k, p] of Object.entries(d.phases)) if (p.n <= 0) delete d.phases[k];
  return d;
}

/** Divides the counters of `runs` runs merged into `s` by the runs. */
export function perRun(s, runs) {
  for (const c of Object.values(s.calls)) for (const k of COUNTERS) c[k] /= runs;
  for (const p of Object.values(s.phases)) {
    p.n /= runs;
    p.ms /= runs;
  }
  for (const h of ['queueHist', 'wakeHist']) if (s[h]) s[h] = s[h].map(([ub, n]) => [ub, n / runs]);
  return s;
}

export const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/**
 * Calls whose state is the calling process's own, which its worker could keep and answer
 * itself (the kernel reading a copy where it needs one): docs/compat.md, 判断.
 */
export const PROCESS_LOCAL = ['mmap', 'munmap', 'mremap', 'sigaction', 'sigprocmask', 'sigaltstack', 'getids', 'uname', 'umask', 'getcwd', 'prlimit', 'set_tid_address', 'prctl'];

/** What a snapshot says, in the units of the report (ms, µs per call). */
export function digest(s, wallMs) {
  const all = Object.values(s.calls);
  const sum = (k) => all.reduce((x, c) => x + (c[k] ?? 0), 0);
  // Round trips are timed for WALI threads only (not for JavaScript executables): set them
  // against the kernel time of the same calls.
  const timed = all.filter((c) => c.rtN > 0);
  const rt = timed.reduce((x, c) => x + c.rt, 0);
  const kernelOfTimed = timed.reduce((x, c) => x + (c.wall * c.rtN) / c.n, 0);
  const rtN = timed.reduce((x, c) => x + c.rtN, 0);
  const transport = rt - kernelOfTimed;
  const top = Object.entries(s.calls)
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 15)
    .map(([name, c]) => ({ name, n: c.n, kernelUs: +((c.wall / c.n) * 1000).toFixed(1), syncUs: +((c.sync / c.n) * 1000).toFixed(1), rtUs: c.rtN ? +((c.rt / c.rtN) * 1000).toFixed(1) : null, queueUs: c.queuedN ? +((c.queue / c.queuedN) * 1000).toFixed(1) : null }));
  const phase = (name) => s.phases[name] ?? { n: 0, ms: 0 };
  // What answering PROCESS_LOCAL in the process would save: their round trips less the kernel's own work.
  const local = PROCESS_LOCAL.map((k) => s.calls[k]).filter((c) => c && c.rtN > 0);
  const localSaving = local.reduce((x, c) => x + c.rt - (c.wall * c.rtN) / c.n, 0);
  const startWait = ['start.wait', 'fork.wait', 'exec.wait', 'thread.wait'].reduce((x, k) => x + phase(k).ms, 0);
  return {
    calls: sum('n'),
    timedCalls: rtN,
    kernelMs: +sum('wall').toFixed(1),
    kernelSyncMs: +sum('sync').toFixed(1),
    roundTripMs: +rt.toFixed(1),
    transportMs: +transport.toFixed(1),
    transportUsPerCall: rtN ? +((transport / rtN) * 1000).toFixed(2) : null,
    transportShare: wallMs ? +(transport / wallMs).toFixed(3) : null,
    queueMs: +sum('queue').toFixed(1),
    queueUsPerCall: sum('queuedN') ? +((sum('queue') / sum('queuedN')) * 1000).toFixed(2) : null,
    kernelBusyShare: wallMs ? +(sum('sync') / wallMs).toFixed(3) : null,
    processLocalCalls: local.reduce((x, c) => x + c.n, 0),
    processLocalSavingMs: +localSaving.toFixed(1),
    processLocalShare: wallMs ? +(localSaving / wallMs).toFixed(3) : null,
    processes: { start: phase('start.first').n, fork: phase('fork.first').n, exec: phase('exec.first').n, thread: phase('thread.first').n },
    /** Time new images waited for their worker to take the start message (mostly a worker still loading its script). */
    workerWaitMs: +startWait.toFixed(1),
    workerWaitShare: wallMs ? +(startWait / wallMs).toFixed(3) : null,
    phasesMs: Object.fromEntries(Object.entries(s.phases).sort().map(([k, p]) => [k, { n: p.n, avg: +(p.ms / p.n).toFixed(3) }])),
    queueHist: s.queueHist,
    wakeHist: s.wakeHist,
    top,
    byCall: Object.fromEntries(Object.entries(s.calls).map(([k, c]) => [k, { n: +c.n.toFixed(1), rtMs: +(c.rt ?? 0).toFixed(2), kernelMs: +c.wall.toFixed(2), queueMs: +c.queue.toFixed(2) }])),
  };
}

/** Per call (µs) for the calls `names`: whole round trip, queue, kernel, the way back; each and together. */
export function callParts(s, names) {
  const part = (c) => ({
    n: Math.round(c.n),
    rtUs: +((c.rt / c.rtN) * 1000).toFixed(2),
    queueUs: +((c.queue / c.queuedN) * 1000).toFixed(2),
    kernelUs: +((c.wall / c.n) * 1000).toFixed(2),
    syncUs: +((c.sync / c.n) * 1000).toFixed(2),
    wakeUs: +((c.wake / c.rtN) * 1000).toFixed(2),
  });
  const present = names.map((k) => s.calls[k]).filter(Boolean);
  const sum = present.reduce((a, c) => {
    for (const k of COUNTERS) a[k] += c[k];
    return a;
  }, Object.fromEntries(COUNTERS.map((k) => [k, 0])));
  return { perCall: part(sum), calls: Object.fromEntries(names.filter((k) => s.calls[k]).map((k) => [k, part(s.calls[k])])), syncMs: sum.sync };
}

/** The share of a histogram's calls at or below `us`. */
const shareBelow = (hist, us) => {
  if (!hist) return null;
  const total = hist.reduce((x, [, n]) => x + n, 0);
  return total ? +(hist.filter(([ub]) => ub !== null && ub <= us).reduce((x, [, n]) => x + n, 0) / total).toFixed(3) : null;
};

/** The figures of a raw result (profile.mjs or browser.mjs) that docs/compat.md cites. */
export function summarize(raw) {
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
  const phases = (w) => Object.fromEntries(Object.entries(w.phasesMs ?? {}).map(([k, p]) => [k, +p.avg.toFixed(2)]));
  const W = ['name', 'what', 'wallMs', 'wallStatsOnMs', 'hostMs', 'calls', 'transportUsPerCall', 'transportShare', 'queueUsPerCall', 'kernelBusyShare', 'processes', 'workerWaitShare', 'processLocalShare'];
  return {
    generated: raw.generated,
    host: raw.host ?? 'node',
    reps: raw.reps,
    workloads: (raw.workloads ?? []).map((w) => ({
      ...pick(w, W),
      phasesMs: phases(w),
      queueLe2us: shareBelow(w.queueHist, 2),
      ...(w.name === 'list' ? { top: w.top.map((t) => [t.name, Math.round(t.n), t.rtUs, t.kernelUs, t.queueUs]) } : {}),
    })),
    short: (raw.short ?? []).map((s) => ({ ...pick(s, ['cmd', 'wallMs', 'hostMs', 'calls', 'transportMs', 'transportShare']), phasesMs: phases(s) })),
    concurrency: (raw.concurrency ?? []).map((c) => pick(c, ['kernel', 'processes', 'wallMs', 'queueUsPerCall', 'transportUsPerCall', 'kernelBusyShare'])),
    variants: Object.fromEntries(Object.entries(raw.variants ?? {}).map(([v, ws]) => [v, ws.map((w) => ({ ...pick(w, ['name', 'wallStatsOnMs', 'transportUsPerCall', 'queueUsPerCall', 'workerWaitShare']), forkWaitMs: w.phasesMs?.['fork.wait'] ? +w.phasesMs['fork.wait'].avg.toFixed(2) : null }))])),
    threads: (raw.threads ?? []).map((t) => ({
      ...pick(t, ['mode', 'workers', 'kernel', 'wallMs', 'wallStatsOnMs', 'benchOut', 'perCall', 'kernelBusyShare']),
      queueLe2us: shareBelow(t.queueHist, 2),
      wakeLe2us: shareBelow(t.wakeHist, 2),
    })),
  };
}
