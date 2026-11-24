#!/usr/bin/env node
// npm run regress with every lane in a container of its own, all at once (docs/testing.md, the last section):
// prepares the tree once (the npm dependencies by the digest of package-lock.json, the fixtures and the Node.js
// source in a cache, the program package, node.jsexe by the digest of its inputs, the build, the plan), then runs
// each lane of the plan on cores of its own (docker run --cpuset-cpus), the results into one directory, and sums
// them up: the exit code is that of scripts/regress.ts summary (0 passed, 1 failed, 2 usage or environment, 130
// interrupted). It runs on the machine with Docker, before any npm ci: it imports nothing of the tree's.
//
//   npm run regress:docker -- full [options]                       everything; a tree without .git is fine
//   npm run regress:docker -- affected --changed <file> [options]  the changed paths, one a line
//   npm run regress:docker -- --plan-file <plan.json> [options]    a plan of npm run --silent regress -- --plan --json
//
// Options; each has an environment variable too (--cpus: H5BOX_REGRESS_CPUS, --node-image: H5BOX_REGRESS_NODE_IMAGE):
//   --cpus <list>              the cores to use, e.g. 0-15 (default: those this process may run on)
//   --cache <dir>              dependencies, fixtures, Node.js source, node.jsexe, last times (default ~/.cache/h5box-regress)
//   --apps <dir|.tgz>          the program package for demo/apps (default: the tree's demo/apps, when it has one)
//   --out <dir>                the result files (default <tree>/.regress/docker)
//   --user <uid:gid>           who runs in the containers (default: who runs this)
//   --node-image <image>       typecheck, unit and the preparing steps (default h5box-node:22)
//   --browser-image <image>    the browser lanes (default h5box-playwright:1.63-all: tests/e2e/Dockerfile)
//   --integration-image <image>  integration and the fixtures: it needs git (default: the node image)
//   --node-dir <dir>           a Node.js (<dir>/bin/node) to put first on PATH in every container
//   --lane <lane>[,<lane>]     only these lanes of the plan
//   --slot <lane>[+<lane>]=<n> instead of LAYOUT: these lanes, one after another, on n cores (repeat it for each slot)
//   --options <lane>=<options> instead of laneOptions: the regress options of that lane, e.g. 'integration=--jobs 6'
//   --timeout <s>              stop a lane's container after this long (default 3600)
//   --wait                     when another run holds the machine, wait for it instead of failing
//   --dry-run                  print the cores and the docker commands of the lanes; prepare and run nothing

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

/** A wrong command line or environment: exit code 2. */
class Usage extends Error {}

/** The lanes of scripts/regress-plan.ts (tests/unit/regress-docker.test.ts keeps the two lists the same). */
export const LANES = ['typecheck', 'unit', 'integration', 'e2e:chromium', 'e2e:firefox', 'e2e:webkit', 'e2e-noapps:chromium'] as const;
export type Lane = (typeof LANES)[number];

/**
 * Which lanes share cores (one after another on them) and how the cores are split, by `share` (measured on 16 threads
 * of 8 cores, docs/testing.md): 4 each for full; for the gate, without WebKit, integration and Firefox (the longest)
 * get 6 and Chromium 4. A browser page keeps about two threads busy; an integration file one and a half.
 */
export const LAYOUT: { lanes: Lane[]; share: number }[] = [
  { lanes: ['typecheck', 'unit', 'integration'], share: 4 },
  { lanes: ['e2e:chromium', 'e2e-noapps:chromium'], share: 3 },
  { lanes: ['e2e:firefox'], share: 5 },
  { lanes: ['e2e:webkit'], share: 4 },
];

/** The regress options of a lane on `n` cores (measured: docs/testing.md; more jobs or pages than that were slower or failed). */
export function laneOptions(lane: Lane, n: number): string[] {
  if (lane === 'integration') return ['--jobs', String(Math.max(1, Math.round((n * 2) / 3)))];
  // WebKit: a page holds its shared memory up to a quota (docs/architecture.md, gap 3): after the 600 processes of
  // 12-worker-reuse no process starts in that page (ENOMEM). So a page for each step file (more shards than files), a few at once.
  if (lane === 'e2e:webkit') return ['--shards', '99', '--pages', String(Math.max(1, Math.floor(n / 2)))];
  if (lane === 'e2e:chromium' || lane === 'e2e:firefox') return ['--shards', String(Math.max(1, Math.ceil(n / 2)))];
  return [];
}

/** Browser pages a lane's options open at once (each a browser of its own). */
export function pagesOf(options: string[]): number {
  const at = (flag: string) => (options.includes(flag) ? Number(options[options.indexOf(flag) + 1]) : undefined);
  return at('--pages') ?? at('--shards') ?? 1;
}

/** --slot <lane>[+<lane>...]=<cores>, each: a layout in place of LAYOUT, the cores as given (see slotsFor). */
export function parseSlots(specs: string[]): typeof LAYOUT {
  const layout = specs.map((spec) => {
    const m = /^([^=]+)=(\d+)$/.exec(spec);
    const lanes = (m?.[1].split('+') ?? []) as Lane[];
    if (!m || Number(m[2]) < 1 || lanes.some((l) => !LANES.includes(l))) throw new Usage(`--slot ${spec}: <lane>[+<lane>...]=<cores>, lanes of ${LANES.join(', ')}`);
    return { lanes, share: Number(m[2]) };
  });
  const lanes = layout.flatMap((s) => s.lanes);
  if (new Set(lanes).size !== lanes.length) throw new Usage(`--slot: a lane in two slots (${lanes.join(', ')})`);
  return layout;
}

/** --options <lane>=<options>, each: the regress options of those lanes in place of laneOptions. */
export function parseOptions(specs: string[]): Map<Lane, string[]> {
  return new Map(
    specs.map((spec) => {
      const at = spec.indexOf('=');
      const lane = spec.slice(0, at) as Lane;
      if (at < 0 || !LANES.includes(lane)) throw new Usage(`--options ${spec}: <lane>=<regress options>`);
      return [lane, spec.slice(at + 1).split(/\s+/).filter(Boolean)];
    }),
  );
}

export interface Slot {
  lanes: Lane[];
  cpus: number[];
}

/** The slots of `lanes`: LAYOUT's shares of all of `cores` (whole cores when they pair up), or a --slot layout's numbers of cores exactly. */
export function slotsFor(cores: number[], lanes: readonly Lane[], layout: typeof LAYOUT, exact: boolean, siblings: (core: number) => number[] = hostSiblings): Slot[] {
  const unplaced = lanes.filter((l) => !layout.some((s) => s.lanes.includes(l)));
  if (unplaced.length) throw new Usage(`--slot: no slot for ${unplaced.join(', ')}`);
  const wanted = layout.filter((s) => s.lanes.some((l) => lanes.includes(l))).reduce((t, s) => t + s.share, 0);
  if (exact && wanted > cores.length) throw new Usage(`--slot: ${wanted} cores, more than the ${cores.length} of --cpus`);
  if (exact) return allocate(cores.slice(0, wanted), lanes, layout);
  const paired = pairUp(cores, siblings);
  return paired ? allocate(paired, lanes, layout, 2) : allocate(cores, lanes, layout);
}

/**
 * Splits `cores` over the slots of `layout` that have lanes to run: each gets cores of its own (at least one),
 * in proportion to its share; with fewer cores than slots, the slots with the least shares run together.
 */
export function allocate(cores: number[], lanes: readonly Lane[], layout = LAYOUT, step: 1 | 2 = 1): Slot[] {
  const slots = layout.map((s) => ({ lanes: s.lanes.filter((l) => lanes.includes(l)), share: s.share })).filter((s) => s.lanes.length);
  if (!cores.length) throw new Usage('no cores to run on');
  // In twos (the two threads of a core, next to each other in `cores`: pairUp) when there are two for each slot.
  const unit = step === 2 && cores.length % 2 === 0 && cores.length >= 2 * slots.length ? 2 : 1;
  while (slots.length > cores.length) {
    slots.sort((a, b) => b.share - a.share);
    const last = slots.pop() as (typeof slots)[number];
    const into = slots[slots.length - 1];
    into.lanes.push(...last.lanes);
    into.share += last.share;
  }
  const total = slots.reduce((t, s) => t + s.share, 0);
  const exact = slots.map((s) => (s.share / total) * (cores.length / unit));
  const counts = exact.map((x) => Math.max(1, Math.floor(x)));
  let left = cores.length / unit - counts.reduce((a, b) => a + b, 0);
  const byRemainder = exact.map((x, i) => ({ r: x - Math.floor(x), i })).sort((a, b) => b.r - a.r);
  for (let k = 0; left > 0; k++, left--) counts[byRemainder[k % byRemainder.length].i]++;
  for (; left < 0; left++) counts[counts.indexOf(Math.max(...counts))]--;
  let at = 0;
  return slots.map((s, i) => ({ lanes: s.lanes, cpus: cores.slice(at, (at += counts[i] * unit)).sort((a, b) => a - b) }));
}

/**
 * `cores` with the two threads of each core next to each other (`siblings` gives a core's threads, as the
 * kernel's thread_siblings_list), or null when some core of the list has no sibling in it (no SMT, or a list that
 * splits a core): two lanes on the two threads of one core slow each other down.
 */
export function pairUp(cores: number[], siblings: (core: number) => number[]): number[] | null {
  const out: number[] = [];
  for (const c of cores) {
    if (out.includes(c)) continue;
    const pair = siblings(c);
    if (pair.length !== 2 || !pair.every((x) => cores.includes(x))) return null;
    out.push(...[...pair].sort((a, b) => a - b));
  }
  return out;
}

/** This machine's threads of `core` (Linux), else just it. */
function hostSiblings(core: number): number[] {
  try {
    return parseCpus(fs.readFileSync(`/sys/devices/system/cpu/cpu${core}/topology/thread_siblings_list`, 'utf8').trim());
  } catch {
    return [core];
  }
}

/** "0-5,8,10-11" → [0, 1, 2, 3, 4, 5, 8, 10, 11]. */
export function parseCpus(list: string): number[] {
  const cores = new Set<number>();
  for (const part of list.split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m || Number(m[2] ?? m[1]) < Number(m[1])) throw new Usage(`--cpus ${list}: not a list of cores like 0-7,12`);
    for (let c = Number(m[1]); c <= Number(m[2] ?? m[1]); c++) cores.add(c);
  }
  return [...cores].sort((a, b) => a - b);
}

/** [0, 1, 2, 5] → "0-2,5" (docker's --cpuset-cpus). */
export function cpuList(cores: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < cores.length; ) {
    let j = i;
    while (j + 1 < cores.length && cores[j + 1] === cores[j] + 1) j++;
    parts.push(j > i ? `${cores[i]}-${cores[j]}` : `${cores[i]}`);
    i = j + 1;
  }
  return parts.join(',');
}

export interface Container {
  name: string;
  image: string;
  cpus: number[];
  user: string;
  /** [on the host, in the container, read only]. */
  mounts: [string, string, boolean?][];
  cmd: string[];
  env?: Record<string, string>;
  /** /dev/shm for a browser. */
  shm?: string;
  /** /tmp (HOME, and where a browser keeps its profile) is in memory, not on the container's disk. */
  tmpfs?: boolean;
  /** A directory with bin/node, mounted and put first on PATH. */
  nodeDir?: string;
}

/** The working directory of every container: the tree. */
export const WORK = '/work';
const NODE_IN = '/opt/h5box-node';

/** The arguments of `docker run` for `c`. */
export function dockerArgs(c: Container): string[] {
  const mounts = c.nodeDir ? [...c.mounts, [c.nodeDir, NODE_IN, true] as Container['mounts'][number]] : c.mounts;
  for (const [from, to] of mounts) if (/[:,]/.test(from + to)) throw new Usage(`a path with ':' or ',' cannot be mounted: ${from}`);
  const cmd = c.nodeDir ? ['sh', '-c', `PATH=${NODE_IN}/bin:$PATH exec "$@"`, 'sh', ...c.cmd] : c.cmd;
  return [
    'run',
    '--rm',
    '--name',
    c.name,
    '--cpuset-cpus',
    cpuList(c.cpus),
    '--user',
    c.user,
    '-e',
    'HOME=/tmp',
    ...Object.entries(c.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    ...(c.shm ? ['--shm-size', c.shm] : []),
    ...(c.tmpfs ? ['--tmpfs', '/tmp:rw,exec,nosuid,nodev,mode=1777'] : []),
    ...mounts.flatMap(([from, to, ro]) => ['-v', `${from}:${to}${ro ? ':ro' : ''}`]),
    '-w',
    WORK,
    c.image,
    ...cmd,
  ];
}

/** A short digest of named parts: a cache key. */
export function digest(parts: [string, string | Buffer][]): string {
  const h = createHash('sha256');
  for (const [name, data] of parts) h.update(`${name}\0${Buffer.byteLength(data)}\0`).update(data);
  return h.digest('hex').slice(0, 16);
}

/** What npm ci reads: the root's package.json and lockfile, and the package.json of each workspace and file: package. */
export function depsInputs(lock: { packages: Record<string, unknown> }): string[] {
  const local = Object.keys(lock.packages).filter((k) => k && !k.split('/').includes('node_modules'));
  return ['package-lock.json', 'package.json', ...local.map((k) => `${k}/package.json`)].sort();
}

/**
 * What node.jsexe is made of in the tree: tools/nodejs/build.mjs bundles src/nodejs/main.ts, which reaches into
 * src/shared and src/runtime (all of src/, to be safe), and the npm packages; besides, the native library from
 * demo/apps and the image's Node.js (process.binding('constants')) go into the key.
 */
export const NODE_INPUTS = ['src', 'tools/nodejs', 'package-lock.json'];

/** The files under `paths` of `tree` (relative, sorted), with their contents: for digest(). */
export function filesUnder(tree: string, paths: string[]): [string, Buffer][] {
  const out: [string, Buffer][] = [];
  const walk = (rel: string) => {
    const st = fs.lstatSync(path.join(tree, rel), { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) for (const e of fs.readdirSync(path.join(tree, rel)).sort()) walk(path.posix.join(rel, e));
    else if (st.isFile()) out.push([rel, fs.readFileSync(path.join(tree, rel))]);
  };
  for (const p of paths) walk(p);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// --- the run ---

const root = path.resolve(import.meta.dirname, '..');
const typedIn = process.env.INIT_CWD ?? process.cwd();
const given = (p: string) => path.resolve(typedIn, p);
const laneFile = (lane: string, ext: string) => `${lane.replace(':', '.')}.${ext}`;
const now = () => performance.now();
const secs = (t0: number) => Math.round((now() - t0) / 1000);
/** The program package's files that tools/nodejs/build.mjs makes: never taken from the package. */
const NODE_OUTPUTS = ['node.jsexe', 'npm.tar.gz'];
/** Marks a directory this command owns: it may empty it. */
const MARK = '.regress-docker';


interface Run {
  tree: string;
  out: string;
  cache: string;
  user: string;
  images: { node: string; browser: string; integration: string };
  /** The node image's id: npm ci and node.jsexe depend on its Node.js. */
  nodeImageId: string;
  nodeDir?: string;
  prefix: string;
  log: fs.WriteStream;
  /** Containers started and not yet gone, by name. */
  running: Set<string>;
  stopping: boolean;
  /** Seconds of each preparing step. */
  steps: Record<string, number>;
  /** Mounts of the prepared tree, for every container that runs in it. */
  mounts: Container['mounts'];
}

function docker(args: string[]): { code: number | null; out: string } {
  const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.error) throw new Usage(`docker: ${r.error.message}`);
  return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
}

/** Runs a container to its end, its output into `to` (a file) or the run's log; resolves to its exit code. */
function container(run: Run, c: Container, to?: string, timeout?: number): Promise<{ code: number | null; stopped: boolean }> {
  const out = to ? fs.openSync(to, 'w') : 'pipe';
  run.running.add(c.name);
  const child = spawn('docker', dockerArgs(c), { stdio: ['ignore', out, out] });
  if (!to) {
    child.stdout?.on('data', (d) => run.log.write(d));
    child.stderr?.on('data', (d) => run.log.write(d));
  }
  let stopped = false;
  const timer = timeout ? setTimeout(() => ((stopped = true), stop(c.name)), timeout * 1000) : undefined;
  return new Promise((resolve) =>
    child.on('close', (code) => {
      clearTimeout(timer);
      run.running.delete(c.name);
      if (typeof out === 'number') fs.closeSync(out);
      resolve({ code, stopped });
    }),
  );
}

function stop(name: string): void {
  spawnSync('docker', ['stop', '-t', '10', name], { stdio: 'ignore' });
}

/** A step of preparing, in the node image unless said otherwise; throws when it fails. */
async function step(run: Run, what: string, c: Omit<Container, 'name' | 'user' | 'image' | 'cpus' | 'nodeDir'> & { image?: string }, cpus: number[]): Promise<void> {
  const t0 = now();
  run.log.write(`\n--- ${what}\n`);
  const r = await container(run, { image: run.images.node, ...c, name: `${run.prefix}-${what.replace(/[^a-z0-9]+/gi, '-')}`, user: run.user, cpus, nodeDir: run.nodeDir });
  if (run.stopping) throw new Error('interrupted');
  if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): see ${path.join(run.out, 'prepare.log')}`);
  run.steps[what] = secs(t0);
  console.log(`prepare: ${what} ${run.steps[what]} s`);
}

/** Moves a finished cache entry into place (a concurrent finisher of the same key wins as well). */
function settle(tmp: string, final: string): void {
  try {
    fs.renameSync(tmp, final);
  } catch (err) {
    if (!fs.existsSync(final)) throw err;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Keeps the `keep` entries of `dir` used last (by mtime); `.tmp` leftovers of interrupted runs go too. */
function prune(dir: string, keep: number): void {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir).map((e) => ({ e, t: fs.statSync(path.join(dir, e)).mtimeMs }));
  const stale = entries.filter((x) => x.e.endsWith('.tmp'));
  const kept = entries.filter((x) => !x.e.endsWith('.tmp')).sort((a, b) => b.t - a.t);
  for (const x of [...stale, ...kept.slice(keep)]) fs.rmSync(path.join(dir, x.e), { recursive: true, force: true });
}

const touch = (p: string) => fs.utimesSync(p, new Date(), new Date()); // wall clock: a file's time

/** Copies a directory's files by hard links where it can (the same file system), else by copying. */
function linkFiles(from: string, to: string, skip: string[]): void {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip.includes(e.name)) continue;
    const [a, b] = [path.join(from, e.name), path.join(to, e.name)];
    if (e.isDirectory()) linkFiles(a, b, []);
    else {
      try {
        fs.linkSync(a, b);
      } catch {
        fs.copyFileSync(a, b);
      }
    }
  }
}

/** The npm dependencies of the tree: npm ci once per digest of what it reads, kept in the cache. */
async function dependencies(run: Run, cpus: number[]): Promise<string> {
  const lock = JSON.parse(fs.readFileSync(path.join(run.tree, 'package-lock.json'), 'utf8'));
  const inputs = depsInputs(lock);
  const key = digest([...inputs.map((f): [string, Buffer] => [f, fs.readFileSync(path.join(run.tree, f))]), ['image', run.nodeImageId]]);
  const dir = path.join(run.cache, 'deps', key);
  if (!fs.existsSync(path.join(dir, 'node_modules', '.cache'))) {
    const tmp = `${dir}.tmp`;
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of inputs) {
      fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      fs.copyFileSync(path.join(run.tree, f), path.join(tmp, f));
    }
    await step(run, `npm ci ${key}`, { mounts: [[tmp, WORK]], cmd: ['npm', 'ci', '--no-audit', '--no-fund'] }, cpus);
    // The mount point of the caches (made here, not by docker as root); its presence marks a finished install.
    fs.mkdirSync(path.join(tmp, 'node_modules', '.cache'));
    settle(tmp, dir);
  } else console.log(`prepare: npm dependencies ${key} from the cache`);
  touch(dir);
  prune(path.join(run.cache, 'deps'), 2);
  return path.join(dir, 'node_modules');
}

/** The program package: a directory as it is, a .tgz unpacked once into the cache. */
function appsSource(run: Run, apps: string | undefined): string | null {
  if (!apps) return fs.existsSync(path.join(run.tree, 'demo/apps')) && fs.readdirSync(path.join(run.tree, 'demo/apps')).length ? path.join(run.tree, 'demo/apps') : null;
  if (fs.statSync(apps).isDirectory()) return apps;
  const key = digest([['tgz', fs.readFileSync(apps)]]);
  const dir = path.join(run.cache, 'apps', key);
  if (!fs.existsSync(dir)) {
    const tmp = `${dir}.tmp`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    const r = spawnSync('tar', ['-xzf', apps, '-C', tmp], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`tar -xzf ${apps}: ${r.stderr}`);
    settle(tmp, dir);
  }
  touch(dir);
  prune(path.join(run.cache, 'apps'), 2);
  return dir;
}

/** demo/apps for the run: the package's programs with node.jsexe and npm.tar.gz built from the tree (once per digest). */
async function programs(run: Run, source: string, cpus: number[]): Promise<string> {
  const native = path.join(source, 'node-native.wasmlib');
  const appsKey = digest(filesUnder(source, fs.readdirSync(source).filter((f) => !NODE_OUTPUTS.includes(f))));
  const nodeKey = digest([...filesUnder(run.tree, NODE_INPUTS), ['native', fs.existsSync(native) ? fs.readFileSync(native) : ''], ['image', run.nodeImageId]]);
  const dir = path.join(run.cache, 'programs', `${appsKey}-${nodeKey}`);
  if (!fs.existsSync(dir)) {
    const tmp = `${dir}.tmp`;
    fs.rmSync(tmp, { recursive: true, force: true });
    linkFiles(source, tmp, NODE_OUTPUTS);
    // The compiled builtins are kept per Node.js release, not per build script: compiled anew with it.
    const builtins = 'rm -f node_modules/.cache/h5box-nodejs/node-v*/.builtins*.json';
    await step(run, `node.jsexe ${nodeKey}`, { mounts: [...run.mounts.filter(([, to]) => to !== `${WORK}/demo/apps`), [tmp, `${WORK}/demo/apps`]], cmd: ['sh', '-c', `${builtins} && node tools/nodejs/build.mjs`] }, cpus);
    settle(tmp, dir);
  } else console.log(`prepare: node.jsexe ${nodeKey} from the cache`);
  touch(dir);
  prune(path.join(run.cache, 'programs'), 2);
  return dir;
}

/** Waits for, or refuses, another run on this machine: a lock in the cache, and containers of the same prefix. */
function lock(cache: string, prefix: string, wait: boolean): () => void {
  const file = path.join(cache, 'run.lock');
  for (;;) {
    let holder = '';
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
      const others = docker(['ps', '--format', '{{.Names}}', '--filter', `name=^/${prefix}-`]).out;
      if (!others) return () => fs.rmSync(file, { force: true });
      fs.rmSync(file, { force: true });
      holder = `containers ${others.split('\n').join(', ')}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (!alive) {
        fs.rmSync(file, { force: true });
        continue;
      }
      holder = `process ${pid} (${file})`;
    }
    if (!wait) throw new Usage(`another run holds this machine: ${holder} (--wait to queue)`);
    console.log(`waiting for another run: ${holder}`);
    spawnSync('sleep', ['15']);
  }
}

function allowedCores(): number[] {
  try {
    const m = /^Cpus_allowed_list:\s*(.+)$/m.exec(fs.readFileSync('/proc/self/status', 'utf8'));
    if (m) return parseCpus(m[1]);
  } catch {}
  return [...Array(os.availableParallelism()).keys()];
}

async function main(): Promise<number> {
  const env = (name: string) => process.env[`H5BOX_REGRESS_${name.toUpperCase().replace(/-/g, '_')}`];
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'plan-file': { type: 'string' },
      changed: { type: 'string' },
      cpus: { type: 'string', default: env('cpus') },
      cache: { type: 'string', default: env('cache') ?? path.join(os.homedir(), '.cache/h5box-regress') },
      apps: { type: 'string', default: env('apps') },
      out: { type: 'string', default: env('out') },
      user: { type: 'string', default: env('user') ?? `${process.getuid?.()}:${process.getgid?.()}` },
      'node-image': { type: 'string', default: env('node-image') ?? 'h5box-node:22' },
      'browser-image': { type: 'string', default: env('browser-image') ?? 'h5box-playwright:1.63-all' },
      'integration-image': { type: 'string', default: env('integration-image') },
      'node-dir': { type: 'string', default: env('node-dir') },
      lane: { type: 'string', multiple: true },
      slot: { type: 'string', multiple: true },
      options: { type: 'string', multiple: true },
      timeout: { type: 'string', default: env('timeout') ?? '3600' },
      wait: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
  });
  const [tier, ...extra] = positionals;
  if (extra.length || (tier !== undefined && tier !== 'full' && tier !== 'affected')) throw new Usage(`unknown arguments ${positionals.join(' ')}: full, or affected --changed <file>`);
  if (!o['plan-file'] && tier !== 'full' && !(tier === 'affected' && o.changed)) throw new Usage('which plan: full, affected --changed <file>, or --plan-file <plan.json>');
  const cores = o.cpus ? parseCpus(o.cpus) : allowedCores();
  const only = o.lane?.flatMap((l) => l.split(',')) ?? null;
  for (const l of only ?? []) if (!LANES.includes(l as Lane)) throw new Usage(`--lane ${l}: one of ${LANES.join(', ')}`);
  const out = o.out ? given(o.out) : path.join(root, '.regress/docker');
  const cache = given(o.cache as string);
  const images = { node: o['node-image'] as string, browser: o['browser-image'] as string, integration: o['integration-image'] ?? (o['node-image'] as string) };
  const nodeDir = o['node-dir'] ? given(o['node-dir']) : undefined;
  const prefix = 'h5box-regress';
  const layout = o.slot ? parseSlots(o.slot) : LAYOUT;
  const options = parseOptions(o.options ?? []);

  if (o['dry-run']) {
    const lanes = only ?? (o['plan-file'] ? (JSON.parse(fs.readFileSync(given(o['plan-file']), 'utf8')).lanes as { lane: Lane }[]).map((l) => l.lane) : [...LANES]);
    for (const s of slotsFor(cores, lanes as Lane[], layout, !!o.slot)) {
      for (const lane of s.lanes) {
        const { c } = laneContainer(lane, s.cpus, { prefix, user: o.user as string, images, nodeDir, mounts: [[root, WORK], [out, '/res']] }, options.get(lane));
        console.log(`docker ${dockerArgs(c).map((a) => (/[\s$"]/.test(a) ? `'${a}'` : a)).join(' ')}`);
      }
    }
    return 0;
  }

  for (const image of new Set(Object.values(images))) if (docker(['image', 'inspect', image]).code !== 0) throw new Usage(`no image ${image} (docker build: tests/e2e/Dockerfile)`);
  if (fs.existsSync(out) && fs.readdirSync(out).length && !fs.existsSync(path.join(out, MARK))) throw new Usage(`${out} is not empty and not a result directory of regress:docker`);
  fs.mkdirSync(cache, { recursive: true });
  const release = lock(cache, prefix, !!o.wait);
  const run: Run = {
    tree: root,
    out,
    cache,
    user: o.user as string,
    images,
    nodeImageId: docker(['image', 'inspect', '-f', '{{.Id}}', images.node]).out,
    nodeDir,
    prefix: `${prefix}-${process.pid}`,
    log: null as unknown as fs.WriteStream,
    running: new Set(),
    stopping: false,
    steps: {},
    mounts: [],
  };
  const onSignal = (sig: NodeJS.Signals) => {
    if (run.stopping) return;
    run.stopping = true;
    console.error(`regress:docker: ${sig}: stopping ${[...run.running].join(', ') || 'nothing'}`);
    const names = [...run.running];
    for (const name of names) stop(name);
    // docker run --rm removes a stopped container a moment later: the lock goes once they are gone (30 s at most).
    for (let i = 0; i < 30 && names.some((n) => docker(['ps', '-a', '-q', '--filter', `name=^/${n}$`]).out); i++) spawnSync('sleep', ['1']);
    release();
    process.exit(130);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, onSignal);
  try {
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, MARK), '');
    run.log = fs.createWriteStream(path.join(out, 'prepare.log'));
    const t0 = now();
    const report: Record<string, unknown> = { cores: cpuList(cores), images, prepare: run.steps, lanes: [] };
    // Mount points of the tree that docker would otherwise make as root.
    for (const d of ['node_modules', 'demo/apps']) fs.mkdirSync(path.join(root, d), { recursive: true });
    if (fs.lstatSync(path.join(root, 'node_modules')).isSymbolicLink()) throw new Usage(`${path.join(root, 'node_modules')} is a link: the dependencies are mounted there`);
    const caches = path.join(cache, 'node-cache');
    const times = path.join(cache, 'times');
    for (const d of [caches, times]) fs.mkdirSync(d, { recursive: true });

    const deps = await dependencies(run, cores);
    run.mounts = [[root, WORK], [deps, `${WORK}/node_modules`, true], [caches, `${WORK}/node_modules/.cache`], [out, '/res'], [times, '/times', true]];
    await step(run, 'fixtures', { image: images.integration, mounts: run.mounts, cmd: ['sh', '-c', 'git --version && node tools/nodejs/fetch-fixtures.mjs'] }, cores);
    const source = appsSource(run, o.apps ? given(o.apps) : undefined);
    if (source) {
      const apps = await programs(run, source, cores);
      run.mounts.push([apps, `${WORK}/demo/apps`, true]);
    } else console.log('prepare: no program package (--apps): the tests that need its programs skip');
    await step(run, 'build', { mounts: run.mounts, cmd: ['node', 'scripts/build.mjs'] }, cores);
    if (o['plan-file']) fs.copyFileSync(given(o['plan-file']), path.join(out, 'plan.json'));
    else {
      if (o.changed) fs.copyFileSync(given(o.changed), path.join(out, 'changed.txt'));
      const args = [tier as string, '--plan', '--json', ...(o.changed ? ['--changed', '/res/changed.txt'] : [])];
      await step(run, 'plan', { mounts: run.mounts, cmd: ['sh', '-c', 'node scripts/regress.ts "$@" > /res/plan.json', 'sh', ...args] }, cores);
    }
    const plan = JSON.parse(fs.readFileSync(path.join(out, 'plan.json'), 'utf8')) as { lanes: { lane: Lane }[] };
    const lanes = plan.lanes.map((l) => l.lane).filter((l) => !only || only.includes(l));
    if (only) fs.writeFileSync(path.join(out, 'plan.json'), JSON.stringify({ ...plan, lanes: plan.lanes.filter((l) => lanes.includes(l.lane)) }, null, 1));
    report.prepareSeconds = secs(t0);

    const slots = slotsFor(cores, lanes, layout, !!o.slot);
    report.slots = slots.map((s) => ({ lanes: s.lanes, cpus: cpuList(s.cpus) }));
    const t1 = now();
    await Promise.all(
      slots.map(async (s) => {
        for (const lane of s.lanes) {
          if (run.stopping) return;
          const { c, options: opts } = laneContainer(lane, s.cpus, run, options.get(lane));
          console.log(`[${lane}] cores ${cpuList(s.cpus)}${opts.length ? ` (${opts.join(' ')})` : ''}`);
          const t = now();
          const r = await container(run, c, path.join(out, laneFile(lane, 'out')), Number(o.timeout));
          const seconds = secs(t);
          (report.lanes as unknown[]).push({ lane, cpus: cpuList(s.cpus), options: opts, seconds, exit: r.code, stopped: r.stopped });
          console.log(`[${lane}] exit ${r.code}${r.stopped ? `, stopped after ${o.timeout} s` : ''}, ${seconds} s`);
        }
      }),
    );
    report.lanesSeconds = secs(t1);
    // The times of this run order and shard the next.
    for (const lane of lanes) {
      const f = path.join(out, laneFile(lane, 'json'));
      if (fs.existsSync(f)) fs.copyFileSync(f, path.join(times, path.basename(f)));
    }
    const summary = await container(
      run,
      { name: `${run.prefix}-summary`, image: images.node, cpus: cores.slice(0, 1), user: run.user, nodeDir, mounts: run.mounts, cmd: ['node', 'scripts/regress.ts', 'summary', '/res'] },
      path.join(out, 'summary.txt'),
    );
    process.stdout.write(fs.readFileSync(path.join(out, 'summary.txt'), 'utf8'));
    report.seconds = secs(t0);
    report.exit = summary.code;
    fs.writeFileSync(path.join(out, 'docker.json'), `${JSON.stringify(report, null, 1)}\n`);
    console.log(`regress:docker: prepared in ${report.prepareSeconds} s, lanes in ${report.lanesSeconds} s, ${report.seconds} s in all`);
    return summary.code === 0 ? 0 : summary.code === 1 ? 1 : 2;
  } finally {
    run.log?.end();
    release();
  }
}

/**
 * The container of a lane: its image, its cores, its regress options. A browser's /dev/shm grows with its pages, and
 * its /tmp is in memory: Firefox flushes each file a page stores (OPFS, a directory handle) to the disk, so the host's
 * disk would set the time of every step that writes files (docs/testing.md).
 */
export function laneContainer(lane: Lane, cpus: number[], run: Pick<Run, 'prefix' | 'user' | 'images' | 'nodeDir' | 'mounts'>, given?: string[]): { c: Container; options: string[] } {
  const browser = lane.startsWith('e2e');
  const options = given ?? laneOptions(lane, cpus.length);
  const c: Container = {
    name: `${run.prefix}-${lane.replace(':', '-')}`,
    image: browser ? run.images.browser : lane === 'integration' ? run.images.integration : run.images.node,
    cpus,
    user: run.user,
    nodeDir: run.nodeDir,
    mounts: run.mounts,
    shm: browser ? `${pagesOf(options) + 1}g` : undefined,
    tmpfs: browser,
    cmd: ['node', 'scripts/regress.ts', '--plan-file', '/res/plan.json', '--lane', lane, '--no-build', '--out', '/res', '--times', '/times', ...options],
  };
  return { c, options };
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error(`regress:docker: ${(err as Error).message}`);
    process.exitCode = err instanceof Usage ? 2 : 1;
  }
}
