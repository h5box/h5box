#!/usr/bin/env node
// Runs the benchmark matrix and writes results/<stamp>.json (every sample) and results/<stamp>.md
// (medians). One invocation per (runtime, part, repetition); each prints its own timings, so the
// host-side wall time of an invocation is only used for start-up cost.
//
//   node bench/run.mjs [--reps 3] [--runtimes native,wasmtime,...] [--parts kernels,tools,kernel,python]
//
// Runtimes and what they need (paths come from the environment, defaults match prepare.sh):
//   native     the C kernels as x86_64 ELF, suite.sh with the host's own tools and CPython from the cache
//   wasmtime   kernels.wasm on $WASMTIME                       (kernels only)
//   node-wasi  kernels.wasm on Node 24's node:wasi, $NODE24     (kernels only)
//   h5box      this checkout: kernels.wasm as a WASI program, suite.sh in the default image's bash
//   arm64      the ARM64 JIT checkout $H5BOX_JIT: aarch64 ELF kernels and Debian's aarch64 programs
//   sandbox-b   sandbox-b (Linux in Wasm + aarch64 emulator): the same aarch64 ELF and Debian programs
// Build first: bench/build.sh, bench/prepare.sh, `npm run build` here and in $H5BOX_JIT.
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BENCH = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.dirname(BENCH);
const CACHE = process.env.BENCH_CACHE || path.join(BENCH, '.cache');
const NODE24 = process.env.NODE24 || 'node';
const H5BOX_NODE = process.env.H5BOX_NODE || process.execPath;
const WASMTIME = process.env.WASMTIME || 'wasmtime';
const H5BOX_JIT = process.env.H5BOX_JIT || '';
const A64 = path.join(CACHE, 'a64root');
const UNK = path.join(CACHE, 'unk');
const PY_NATIVE = process.env.PY_NATIVE || path.join(CACHE, 'pys/cpython-3.14.10-linux-x86_64-gnu/bin/python3');
const TMP = path.join(BENCH, 'results/tmp');

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean)
  .map((a) => { const [k, ...v] = a.trim().split(/\s+/); return [k, v]; }));
const REPS = +(args.reps?.[0] ?? 3);
const RUNTIMES = (args.runtimes?.[0] ?? 'native,wasmtime,node-wasi,h5box,arm64,sandbox-b').split(',');
const PARTS = (args.parts?.[0] ?? 'kernels,tools,kernel,python').split(',');

// The C kernels compute the same numbers everywhere; a different checksum means a wrong result.
const KERNEL_SUMS = {
  nbody: 'fffffffff5ecdd12', fannkuch: '00000000011dec26', sha256: '4803d846773e0422', trees: '0000000000e0aaaf',
  mandel: '547b2e33b853943a', qsort: '85620409ca132ed4', words: 'cdcf41bcc3e895ca', memops: 'ef4d2a33058dcd4a',
};

const env = { ...process.env };
delete env.NODE_OPTIONS; // a large --max-old-space-size here changes h5box's own memory choices
const h5box = (dir, extra, prog) => [H5BOX_NODE, [path.join(dir, 'bin/h5box.mjs'), '--rootfs', path.join(dir, 'demo/rootfs.h5img'),
  ...extra, '--mount', `${BENCH}:/bench`, ...prog], { cwd: dir }];
const a64mounts = ['--arm64', '--copy', `${A64}/lib:/lib`, '--copy', `${A64}/usr:/usr`, '--mount', `${A64}/a64:/a64`];
const suite = (profile, py, part) => ['/bench/suite.sh', profile, part === 'python' ? py : '-', part];

// Each runtime turns a part into one command: [file, args, options] or a function that runs it.
const RUN = {
  native: (part) => part === 'kernels' ? [`${BENCH}/out/kernels.x86_64-linux-musl`, ['all']]
    : ['bash', [`${BENCH}/suite.sh`, 'native', part === 'python' ? PY_NATIVE : '-', part]],
  wasmtime: (part) => part === 'kernels' && [WASMTIME, ['run', `${BENCH}/out/kernels.wasm`, 'all']],
  'node-wasi': (part) => part === 'kernels' && [NODE24, [`${BENCH}/tools/node-wasi.mjs`, `${BENCH}/out/kernels.wasm`, 'all']],
  h5box: (part) => part === 'kernels' ? h5box(ROOT, [], ['/bench/out/kernels.wasm', 'all'])
    : h5box(ROOT, [], ['/usr/bin/bash', ...suite('h5box', '/usr/bin/python3', part)]),
  arm64: (part) => H5BOX_JIT && (part === 'kernels'
    ? h5box(H5BOX_JIT, ['--arm64'], ['/bench/out/kernels.aarch64-linux-musl', 'all'])
    : h5box(H5BOX_JIT, a64mounts, ['/a64/gnu/bash', ...suite('arm64', '/a64/py/bin/python3', part)])),
  sandbox-b: (part) => () => sandbox-b(part),
};

// sandbox-b takes its command as typed console input and writes no exit status, so the command
// sends its output to a file in a shared directory and powers the machine off.
function sandbox-b(part) {
  const out = path.join(TMP, `unk-${part}.txt`);
  fs.rmSync(out, { force: true });
  const kernels = part === 'kernels';
  const cmd = kernels ? '/bench/out/kernels.aarch64-linux-musl all' : `bash ${suite('sandbox-b', '/a64/py/bin/python3', part).join(' ')}`;
  const r = spawnSync('npx', ['sandbox-b', '--no-net', '--distro', kernels ? 'alpine' : 'debian', '--timeout', '900',
    '--mount', `${BENCH}:/bench`, ...(kernels ? [] : ['--mount', `${A64}/a64:/a64`]),
    '--input', `{6}${cmd} >/bench/results/tmp/unk-${part}.txt 2>&1; poweroff\n`],
  { cwd: UNK, env: { ...env, PATH: `${path.dirname(NODE24)}:${env.PATH}` }, encoding: 'utf8', maxBuffer: 1 << 28 });
  return { status: fs.existsSync(out) ? 0 : r.status, stdout: fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '', stderr: r.stderr };
}

function invoke(rt, part) {
  const c = RUN[rt](part);
  if (!c) return null;
  const t0 = performance.now();
  const r = typeof c === 'function' ? c()
    : spawnSync(c[0], c[1], { env, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 1800e3, ...c[2] });
  return { wall: performance.now() - t0, status: r.status, out: (r.stdout || '').replace(/\r/g, ''), err: r.stderr || '' };
}

// Kernel lines are "name checksum ms"; suite and Python lines are "name ms check".
function parse(part, text) {
  const rows = [], info = {};
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f[0]?.startsWith('info-')) info[f[0].slice(5)] = f.slice(1).join(' ');
    else if (part === 'kernels' && f.length === 3 && KERNEL_SUMS[f[0]]) rows.push({ name: f[0], ms: +f[2], check: f[1] });
    else if (part !== 'kernels' && f.length >= 2 && /^[\d.]+$/.test(f[1])) rows.push({ name: f[0], ms: +f[1], check: f[2] ?? '' });
  }
  return { rows, info };
}

function versions() {
  const v = (f, a) => { try { return execFileSync(f, a, { encoding: 'utf8', env }).trim().split('\n')[0]; } catch { return null; } };
  const git = (d) => d && v('git', ['-C', d, 'log', '-1', '--format=%h %cs']);
  let sandbox-b = null;
  try { sandbox-b = JSON.parse(fs.readFileSync(path.join(UNK, 'node_modules/sandbox-b/package.json'))).version; } catch {}
  return {
    date: new Date().toISOString(), cpu: os.cpus()[0]?.model, cores: os.cpus().length,
    memGB: +(os.totalmem() / 2 ** 30).toFixed(1), kernel: `${os.type()} ${os.release()} ${os.arch()}`,
    h5boxNode: v(H5BOX_NODE, ['--version']), node24: v(NODE24, ['--version']), wasmtime: v(WASMTIME, ['--version']),
    sandbox-b, h5box: git(ROOT), h5boxJit: git(H5BOX_JIT), pythonNative: v(PY_NATIVE, ['--version']),
    browser: 'none (headless server; browser runs not measured)',
  };
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

fs.mkdirSync(TMP, { recursive: true });
// --from results/<stamp>.json rewrites the summary of an earlier run without running anything.
const from = args.from && JSON.parse(fs.readFileSync(args.from[0], 'utf8'));
const meta = from ? from.meta : versions();
const samples = from ? from.samples : []; // { runtime, part, rep, name, ms, check }
const problems = [];
const infos = from ? from.infos : {};
for (let rep = 1; !from && rep <= REPS; rep++) {
  for (const part of PARTS) {
    for (const rt of RUNTIMES) {
      const r = invoke(rt, part);
      if (!r) continue;
      const { rows, info } = parse(part, r.out);
      Object.assign((infos[rt] ??= {}), info);
      const sum = rows.reduce((s, x) => s + x.ms, 0);
      process.stderr.write(`rep ${rep} ${rt} ${part}: ${rows.length} rows, ${(r.wall / 1000).toFixed(1)} s\n`);
      if (!rows.length || r.status) problems.push(`${rt} ${part} rep ${rep}: status ${r.status}, ${r.err.slice(-300)}${r.out.slice(-300)}`);
      for (const x of rows) samples.push({ runtime: rt, part, rep, ...x });
      samples.push({ runtime: rt, part, rep, name: `${part}-wall`, ms: r.wall, check: '' });
      samples.push({ runtime: rt, part, rep, name: `${part}-overhead`, ms: r.wall - sum, check: '' });
    }
  }
}

// A check that differs from the reference runtime's (native first) is flagged, as are kernel sums.
const checks = {};
for (const s of samples) {
  if (!s.check) continue;
  if (s.part === 'kernels' && s.check !== KERNEL_SUMS[s.name]) problems.push(`${s.runtime} ${s.name}: checksum ${s.check}`);
  const k = `${s.part} ${s.name}`, ref = (checks[k] ??= s.check);
  if (s.check !== ref) problems.push(`${s.runtime} ${k}: check ${s.check} differs from ${ref}`);
}

const stamp = meta.date.slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
fs.mkdirSync(path.join(BENCH, 'results'), { recursive: true });
if (!from) fs.writeFileSync(path.join(BENCH, `results/${stamp}.json`), JSON.stringify({ meta, infos, problems, samples }, null, 1));

const rts = RUNTIMES.filter((rt) => samples.some((s) => s.runtime === rt));
let md = `# Benchmark ${meta.date}\n\n\`\`\`\n${JSON.stringify({ ...meta, infos }, null, 1)}\n\`\`\`\n\n`;
md += `Median of ${Math.max(...samples.map((s) => s.rep))} runs in ms; x = ratio to native where there is a native number; ±% = spread of the runs when over 10%.\n`;
for (const part of PARTS) {
  const names = [...new Set(samples.filter((s) => s.part === part).map((s) => s.name))]
    .sort((a, b) => /-(wall|overhead)$/.test(a) - /-(wall|overhead)$/.test(b));
  if (!names.length) continue;
  md += `\n## ${part}\n\n| | ${rts.join(' | ')} |\n|---|${rts.map(() => '--:').join('|')}|\n`;
  for (const n of names) {
    const cell = (rt) => {
      const v = samples.filter((s) => s.runtime === rt && s.part === part && s.name === n).map((s) => s.ms);
      if (!v.length) return '';
      const m = median(v), spread = (Math.max(...v) - Math.min(...v)) / m;
      const nat = samples.filter((s) => s.runtime === 'native' && s.part === part && s.name === n).map((s) => s.ms);
      const x = rt !== 'native' && nat.length && median(nat) > 5 ? ` (${(m / median(nat)).toFixed(1)}x)` : '';
      return `${m.toFixed(0)}${x}${spread > 0.1 ? ` ±${(spread * 50).toFixed(0)}%` : ''}`;
    };
    md += `| ${n} | ${rts.map(cell).join(' | ')} |\n`;
  }
}
if (problems.length) md += `\n## Problems\n\n${problems.map((p) => `- ${p.replace(/\n/g, ' ')}`).join('\n')}\n`;
fs.writeFileSync(path.join(BENCH, `results/${stamp}.md`), md);
console.log(`results/${stamp}.md`, problems.length ? `(${problems.length} problems)` : '');
