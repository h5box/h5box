#!/usr/bin/env node
// Runs Node.js's own tests (test/parallel of the release the runtime is built
// from, and test/wasi) with the experimental runtime in a box, and reports
// pass rates per area. This is evidence for how far the runtime is, not a suite that must
// pass: see docs/architecture.md, "Node.js（原型）".
//
// Usage: node tools/nodejs/run-node-tests.mjs [--areas fs,path,...] [--all] [--exclude a,b,...]
//          [--mjs | --no-mjs] [--jobs 2] [--timeout 30] [--memory 1024] [--filter <regexp>]
//          [--json <out.json>] [--verbose]
//
// Needs demo/apps/node.jsexe (node tools/nodejs/build.mjs); the tests come
// from the same source tarball.

import fs from 'node:fs';
import path from 'node:path';
import { installTree } from '../../src/node/index.ts';
import { boot, bootRootfs, hasApp, hasNode } from '../../tests/integration/helpers.ts';
import { NODE_VERSION, sourceTree } from './build.mjs';

const AREAS = [
  'fs', 'path', 'events', 'stream', 'buffer', 'util', 'url', 'timers', 'net', 'http', 'child-process', 'module',
  'worker', 'zlib', 'readline', 'dns', 'vm', 'cluster', 'wasi', 'sqlite',
];
/** Areas whose .mjs tests run by default under --areas (pass --mjs or --all for every area, --no-mjs to skip all). */
const MJS_AREAS = new Set(['sqlite', 'fs', 'readline']);
/** Multi-word area prefixes recognized when grouping tests under --all (longest first). */
const MULTI_WORD_AREAS = [
  'async-local-storage', 'diagnostics-channel', 'child-process', 'compile-cache', 'string-decoder',
  'async-hooks', 'event-emitter', 'node-output', 'shadow-realm', 'trace-events',
  'async-wrap', 'parse-args', 'perf-hooks', 'source-map', 'watch-mode',
  'heap-prof', 'js-stream', 'next-tick', 'web-locks',
];
/** Areas whose tests are a directory of their own (all of test/<area>) rather than test/parallel/test-<area>-*. */
const DIRECTORY_AREAS = new Set(['wasi']);
const BOX_ROOT = '/node';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const runAll = args.includes('--all');
const noMjs = args.includes('--no-mjs');
const allMjs = !noMjs && (runAll || args.includes('--mjs'));
const areas = runAll ? [] : opt('--areas', AREAS.join(',')).split(',').filter(Boolean);
const exclude = opt('--exclude', '').split(',').filter(Boolean);
const jobs = Number(opt('--jobs', '2'));
/** Heap limit of each node process (and worker thread) in MiB: a test that runs away is killed, not this machine. */
const memoryLimitMb = Number(opt('--memory', '1024'));
/** Tests per box: a fresh box now and then gives back what the tests left in memory. */
const PER_BOX = 60;
/**
 * Tests that make files or strings of gigabytes when os.totalmem() says
 * there is room (the box reports 4 GiB): the memory file system holds them in
 * this process. Not run.
 */
const TOO_BIG = new Set([
  'test-fs-readfile.js',
  'test-fs-promises-file-handle-readFile.js',
  'test-buffer-tostring-4gb.js',
  'test-buffer-tostring-rangeerror.js',
  'test-fs-readfilesync-utf8-sizes.js',
]);
const timeoutMs = Number(opt('--timeout', '30')) * 1000;
const filter = opt('--filter') ? new RegExp(opt('--filter')) : null;
const verbose = args.includes('--verbose');

if (!hasNode()) {
  console.error('needs demo/apps/node.jsexe: node tools/nodejs/build.mjs');
  process.exit(2);
}
const tree = await sourceTree(opt('--tarball'), 'tests');

const wantsMjs = (area) => !noMjs && (allMjs || MJS_AREAS.has(area));

/** Longest-prefix match of a test/parallel filename against a list of area names. */
function matchArea(file, list) {
  const sorted = [...list].filter((a) => !DIRECTORY_AREAS.has(a)).sort((a, b) => b.length - a.length);
  return sorted.find((a) => file === `test-${a}.js` || file === `test-${a}.mjs` || file.startsWith(`test-${a}-`)) ?? null;
}

/** Infers an area name for a test/parallel filename when running with --all. */
function inferArea(file) {
  const multi = matchArea(file, MULTI_WORD_AREAS);
  if (multi) return multi;
  return file.replace(/^test-/, '').replace(/\.m?js$/, '').split('-')[0];
}

/** The area a test of test/parallel belongs to, or null when not selected. */
function areaOf(file) {
  if (exclude.length > 0 && matchArea(file, exclude)) return null;
  if (runAll) return inferArea(file);
  return matchArea(file, areas);
}

const dirAreas = (runAll ? [...DIRECTORY_AREAS] : areas.filter((a) => DIRECTORY_AREAS.has(a))).filter((a) => !exclude.includes(a));

/** Tests as paths under test/: test/parallel's of the chosen areas, then every test of the chosen directory areas. */
const selected = [
  ...fs
    .readdirSync(path.join(tree, 'test/parallel'))
    .filter((f) => {
      if (!/^test-.*\.m?js$/.test(f)) return false;
      const area = areaOf(f);
      if (!area) return false;
      return f.endsWith('.js') || wantsMjs(area);
    })
    .map((f) => `parallel/${f}`),
  ...dirAreas.flatMap((a) =>
    fs
      .readdirSync(path.join(tree, 'test', a))
      .filter((f) => /^test-.*\.js$/.test(f) || (wantsMjs(a) && /^test-.*\.mjs$/.test(f)))
      .map((f) => `${a}/${f}`),
  ),
].filter((f) => !filter || filter.test(f));
const tests = selected.filter((f) => !TOO_BIG.has(path.basename(f))).sort();
/** The area of a test (a path under test/). */
const testArea = (test) => (test.startsWith('parallel/') ? areaOf(path.basename(test)) : test.split('/')[0]);

/** The flags a test asks for in a `// Flags:` comment, as test/common reads them. */
function flagsOf(file) {
  const head = fs.readFileSync(path.join(tree, 'test', file), 'utf8').slice(0, 1500);
  const m = /\/\/ Flags:\s+(--.*)/.exec(head);
  return m ? m[1].trim().split(/\s+/) : [];
}

/** A box with the tests in it. Node's tests expect a POSIX system: BusyBox's when demo/apps has it. */
async function testBox() {
  const kernel = { workerPool: jobs, jsExecutables: true, memoryLimitMb };
  const t = hasApp('busybox') ? await bootRootfs({ kernel }) : boot({ kernel });
  // test-sqlite.js loads test/sqlite's helpers.
  const extra = tests.some((f) => f.startsWith('parallel/test-sqlite')) ? ['test/sqlite'] : [];
  const usedDirAreas = [...DIRECTORY_AREAS].filter((a) => tests.some((f) => f.startsWith(`${a}/`)));
  for (const dir of ['test/common', 'test/fixtures', 'test/parallel', ...extra, ...usedDirAreas.map((a) => `test/${a}`)]) {
    installTree(t.kernel, path.join(tree, dir), `${BOX_ROOT}/${dir}`);
  }
  for (let i = 0; i < jobs; i++) t.kernel.mkdirp(`/tmp/node-test-${i}`);
  return t;
}

const results = [];
const started = Date.now();
let next = 0;
let end = 0;
let t;
async function worker(slot) {
  while (next < end) {
    const file = tests[next++];
    const t0 = Date.now();
    const r = await runTest(t.kernel, {
      path: '/usr/bin/node',
      argv: ['node', ...flagsOf(file), `test/${file}`],
      env: {
        HOME: '/root',
        PATH: '/usr/bin:/bin',
        NODE_TEST_DIR: `/tmp/node-test-${slot}`,
        TEST_THREAD_ID: String(slot),
        NODE_SKIP_FLAG_CHECK: '1',
      },
      cwd: BOX_ROOT,
      timeoutMs,
    });
    const skipped = /^1\.\.0 # Skipped/m.test(r.stdout);
    const status = skipped ? 'skip' : r.code === 0 ? 'pass' : 'fail';
    const reason = status === 'fail' ? failureReason(r, Date.now() - t0) : '';
    results.push({ file, area: testArea(file), status, reason, ms: Date.now() - t0 });
    if (verbose || status === 'fail') console.log(`${status.padEnd(4)} ${file} ${reason}${verbose ? ` (${Date.now() - t0} ms, rss ${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MiB)` : ''}`);
    if (process.env.SHOW_STDERR && status === 'fail') console.log(r.stderr.trim() ? r.stderr : r.stdout);
  }
}

/** Most of a test's output that is kept: a test stuck in a loop that prints must not fill this process. */
const OUTPUT_LIMIT = 256 * 1024;

/** Runs one test to completion or to its timeout, keeping the start of its output. */
async function runTest(kernel, opts) {
  const decoder = new TextDecoder();
  const out = { stdout: '', stderr: '' };
  const sink = (key) => (data) => {
    if (out[key].length < OUTPUT_LIMIT) out[key] += decoder.decode(data);
  };
  const proc = await kernel.spawn({ ...opts, stdout: sink('stdout'), stderr: sink('stderr') });
  const timer = setTimeout(() => kernel.sendSignal(proc, 9), opts.timeoutMs);
  const status = await kernel.waitExit(proc);
  clearTimeout(timer);
  const signal = status & 0x7f;
  return { ...out, code: signal === 0 ? (status >> 8) & 0xff : null, signal: signal === 0 ? null : signal };
}

/** The line that best says why a test failed. */
function failureReason(r, ms) {
  if (r.signal === 9 && ms >= timeoutMs) return 'timeout';
  const err = r.stderr.split('\n');
  const matchErr = /^\s*(?:\w*(?:Error|Exception)\b.*:|Error \[|AssertionError|not supported by this runtime|.*is not a function|Cannot read prop)/;
  const isNoise = (l) => /^\s*(?:\(node:\d+\) |(?:\(Use `node ))/.test(l);
  const out = r.stdout.split('\n');
  const line =
    err.find((l) => !isNoise(l) && matchErr.test(l)) ??
    err.find((l) => l.trim() !== '' && !isNoise(l)) ??
    out.find((l) => /^\s*(?:not ok \d+|error:)/.test(l)) ??
    out.find((l) => !/^\s*[✔ℹ▶]/.test(l) && matchErr.test(l)) ??
    err.find((l) => l.trim() !== '') ??
    `exit ${r.code ?? `signal ${r.signal}`}`;
  return line.trim().slice(0, 160);
}

while (next < tests.length) {
  t = await testBox();
  end = Math.min(tests.length, next + PER_BOX);
  await Promise.all(Array.from({ length: jobs }, (_, i) => worker(i)));
  t.stop();
}

const summary = {};
for (const r of results) {
  const s = (summary[r.area] ??= { pass: 0, fail: 0, skip: 0, reasons: new Map() });
  s[r.status]++;
  if (r.status === 'fail') {
    const key = r.reason.replace(/\d+/g, 'N').replace(/'[^']*'/g, "'…'").slice(0, 90);
    s.reasons.set(key, (s.reasons.get(key) ?? 0) + 1);
  }
}
const reportAreas = runAll ? Object.keys(summary).sort((a, b) => (summary[b].pass + summary[b].fail + summary[b].skip) - (summary[a].pass + summary[a].fail + summary[a].skip) || a.localeCompare(b)) : areas;
console.log(`\nNode.js v${NODE_VERSION} tests in a box: ${results.length} tests (and ${selected.length - tests.length} too big to try) in ${((Date.now() - started) / 1000).toFixed(0)} s`);
console.log('area                  pass  fail  skip  pass rate (of run, excluding skips)');
let total = { pass: 0, fail: 0, skip: 0 };
for (const area of reportAreas) {
  const s = summary[area];
  if (!s) continue;
  total = { pass: total.pass + s.pass, fail: total.fail + s.fail, skip: total.skip + s.skip };
  const rate = s.pass + s.fail ? ((100 * s.pass) / (s.pass + s.fail)).toFixed(0) : '-';
  console.log(`${area.padEnd(21)} ${String(s.pass).padStart(4)}  ${String(s.fail).padStart(4)}  ${String(s.skip).padStart(4)}  ${rate}%`);
}
const totalRate = total.pass + total.fail ? ((100 * total.pass) / (total.pass + total.fail)).toFixed(0) : '-';
console.log(`${'total'.padEnd(21)} ${String(total.pass).padStart(4)}  ${String(total.fail).padStart(4)}  ${String(total.skip).padStart(4)}  ${totalRate}%`);
for (const area of reportAreas) {
  const s = summary[area];
  if (!s || s.reasons.size === 0) continue;
  const top = [...s.reasons].sort((a, b) => b[1] - a[1]).slice(0, 6);
  console.log(`\n${area}: most common failures`);
  for (const [reason, n] of top) console.log(`  ${String(n).padStart(3)}  ${reason}`);
}
const out = opt('--json');
if (out) fs.writeFileSync(out, JSON.stringify(results, null, 1));
