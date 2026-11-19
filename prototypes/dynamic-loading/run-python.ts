// Python with dynamic loading in a box under Node (question 7, 8; docs/dynamic-loading.md):
//
//   node prototypes/dynamic-loading/run-python.ts <dir> [--only <regexp>] [--bench]
//
// <dir> holds what the workstation built (build-python-dl.sh, build-python.sh,
// build-ext.sh, build-numpy.sh): out-py-dl/, out-py-static/, out-ext/,
// out-numpy/, and out-py-regex-in/ for question 12 if it was built. The
// interpreters must be prepared already (python3.prepared.wasm, and the dl
// one's .unwind list); the extension modules are prepared here, without
// Asyncify (plain/) and with it (async/).

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Kernel } from '../../src/kernel/kernel.ts';
import type { TransferringWorker, WorkerLimits } from '../../src/kernel/platform.ts';
import { mountImage, run, type RunResult } from '../../src/node/index.ts';
import { createNodePlatform } from '../../src/node/platform.ts';
import { buildImage } from '../../tools/mkimage.mjs';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';
import { prepareWasm } from '../../tools/prepare-wasm.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dir = args[0];
const only = args.includes('--only') ? new RegExp(args[args.indexOf('--only') + 1]) : null;
const benchToo = args.includes('--bench');
// @ts-expect-error: a JavaScript module without types
const prep = await import('./prepare.mjs');

// --- preparing the extension modules ------------------------------------------------------

const staged = join(dir, 'staged');
const unwind = readFileSync(join(dir, 'out-py-dl', 'python3.prepared.wasm.unwind'), 'utf8').split('\n').filter(Boolean);
function stage(srcRoot: string, mode: 'plain' | 'async'): void {
  const walk = (d: string): void => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const dst = join(staged, mode, relative(srcRoot, p));
      if (statSync(p).isDirectory()) walk(p);
      else {
        mkdirSync(dirname(dst), { recursive: true });
        if (existsSync(dst) && statSync(dst).mtimeMs >= statSync(p).mtimeMs) continue;
        if (n.endsWith('.so')) {
          const bytes = new Uint8Array(readFileSync(p));
          const t0 = Date.now();
          const r = mode === 'plain' ? prep.prepareSidePlain(bytes, true) : prep.prepareSideAsync(bytes, true, unwind);
          writeFileSync(dst, prepareWasm(r.bytes, { optimize: false }).bytes);
          console.log(`prepared ${mode}/${relative(srcRoot, p)}: ${bytes.length} -> ${statSync(dst).size} bytes, ${Date.now() - t0} ms`);
        } else copyFileSync(p, dst);
      }
    }
  };
  walk(srcRoot);
}
const sites: string[] = [join(dir, 'out-ext', 'site-packages')];
const numpySite = join(dir, 'out-numpy', 'numpy-root', 'usr', 'lib', 'python3.14', 'site-packages');
if (existsSync(numpySite)) sites.push(numpySite);
for (const s of sites) {
  stage(s, 'plain');
  stage(s, 'async');
}

// --- the box ---------------------------------------------------------------------------------

const WORKER_URL = new URL('./worker.ts', import.meta.url);
class ProtoWorker implements TransferringWorker {
  onmessage: ((data: unknown) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  private readonly worker: Worker;
  constructor(limits: WorkerLimits) {
    this.worker = new Worker(WORKER_URL, { stdout: false, stderr: false, resourceLimits: limits });
    this.worker.on('message', (d) => this.onmessage?.(d));
    this.worker.on('error', (e) => this.onerror?.(e));
  }
  postMessage(message: unknown, transfer: Transferable[] = []): void {
    this.worker.postMessage(message, transfer as never);
  }
  terminate(): void {
    void this.worker.terminate();
  }
}

// The root filesystem: the demo's, with the dl python as /usr/bin/python3.
const apps = join(dir, 'apps');
mkdirSync(apps, { recursive: true });
copyFileSync(join(dir, 'out-py-dl', 'python3.prepared.wasm'), join(apps, 'python3.wasm'));
copyFileSync(join(dir, 'out-py-dl', 'python3-lib.tar.gz'), join(apps, 'python3-lib.tar.gz'));
const extra: { path: string; source: string; mode: number }[] = [];
const addTree = (host: string, guest: string): void => {
  for (const n of readdirSync(host)) {
    const p = join(host, n);
    if (statSync(p).isDirectory()) addTree(p, `${guest}/${n}`);
    else extra.push({ path: `${guest}/${n}`, source: p, mode: 0o644 });
  }
};
addTree(join(staged, 'plain'), '/opt/py/plain');
addTree(join(staged, 'async'), '/opt/py/async');
const staticPy = join(dir, 'out-py-static', 'python3.prepared.wasm');
if (existsSync(staticPy)) extra.push({ path: '/opt/static/python3', source: staticPy, mode: 0o755 });
// Question 12: the dl interpreter again with regex built in (H5DL_SETUP_LOCAL), when there is one.
const regexInPy = join(dir, 'out-py-regex-in', 'python3.prepared.wasm');
const REGEX_IN = '/opt/regex-in/python3';
if (existsSync(regexInPy)) extra.push({ path: REGEX_IN, source: regexInPy, mode: 0o755 });
const image = (await buildImage({ entries: [...(await rootfsEntries({ appsDir: apps })), ...extra] })).image;

const logs: string[] = [];
async function boot(): Promise<Kernel> {
  const base = createNodePlatform({ log: (level, message) => logs.push(`[${level}] ${message}`) });
  const kernel = new Kernel({
    platform: { ...base, createProcessWorker: (limits?: WorkerLimits) => new ProtoWorker({ maxOldGenerationSizeMb: 2048, ...limits }) },
  });
  kernel.start();
  await mountImage(kernel, image);
  return kernel;
}

// --- cases ------------------------------------------------------------------------------------

const PY = '/usr/bin/python3';
const env = (site: string): Record<string, string> => ({ PATH: '/usr/bin:/bin', HOME: '/root', PYTHONPATH: `/opt/py/${site}` });
interface Case {
  name: string;
  code: string;
  site?: 'plain' | 'async';
  py?: string;
  expect: RegExp[];
}
const cases: Case[] = [
  {
    name: 'interpreter: dlopen, EXT_SUFFIX, platform',
    code: 'import sys, sysconfig, _imp; print(sysconfig.get_config_var("EXT_SUFFIX"), sysconfig.get_platform(), _imp.extension_suffixes())',
    expect: [/\.so/],
  },
  {
    name: 'xxlimited (CPython example module)',
    code: 'import xxlimited; print("xxlimited", xxlimited.foo(2, 3), xxlimited.__file__); o = xxlimited.Xxo(); print(o.demo(o))',
    expect: [/xxlimited 5 /],
  },
  {
    name: 'regex',
    code: 'import regex; print(regex.findall(r"\\p{Lu}\\w+", "Hello Wörld ÉTÉ und Ärger"), regex.__file__); print(regex.sub(r"(?<w>\\w+)", r"<\\g<w>>", "a bc"))',
    expect: [/\['Hello', 'Wörld', 'ÉTÉ', 'Ärger'\]/, /<a> <bc>/],
  },
  {
    name: 'markupsafe with its C speedups',
    code: 'import markupsafe, markupsafe._speedups as s; print(markupsafe.escape("<a href=\\"x\\">&</a>"), s.__file__)',
    expect: [/&lt;a href=&#34;x&#34;&gt;&amp;&lt;\/a&gt;/, /_speedups/],
  },
  {
    name: 'import in a thread, use in another',
    code: [
      'import threading',
      'box = {}',
      't = threading.Thread(target=lambda: box.update(m=__import__("regex")))',
      't.start(); t.join()',
      'print("main thread:", box["m"].match(r"\\d+", "123abc").group())',
      'r = []',
      'ts = [threading.Thread(target=lambda i=i: r.append(box["m"].fullmatch(r"x+", "x" * i) is not None)) for i in range(1, 5)]',
      '[t.start() for t in ts]; [t.join() for t in ts]',
      'print("later threads:", sorted(r))',
    ].join('\n'),
    expect: [/main thread: 123/, /later threads: \[True, True, True, True\]/],
  },
  {
    name: 'fork with an extension loaded; subprocess',
    code: [
      'import os, regex, subprocess',
      'pat = regex.compile(r"(\\w)\\1")',
      'pid = os.fork()',
      'if pid == 0:',
      '    print("child:", pat.findall("aabbcd"), flush=True); os._exit(0)',
      'os.waitpid(pid, 0)',
      'print("parent:", pat.findall("xxyz"))',
      'print(subprocess.run(["/bin/echo", "subprocess ok"], capture_output=True, text=True).stdout.strip())',
    ].join('\n'),
    expect: [/child: \['a', 'b'\]/, /parent: \['x'\]/, /subprocess ok/],
  },
  {
    name: 'numpy',
    code: [
      'import numpy as np',
      'print("numpy", np.__version__, np.__file__)',
      'a = np.arange(12, dtype=np.float64).reshape(3, 4)',
      'print(a.sum(), a.mean(axis=0).tolist(), (a @ a.T).trace(), np.sort(np.array([3, 1, 2])).tolist())',
      'print(np.linspace(0, 1, 5).tolist(), np.random.default_rng(1).integers(0, 100, 5).tolist())',
      'print(np.linalg.inv(np.array([[2.0, 0], [0, 4.0]])).tolist(), np.fft.fft(np.ones(4)).real.tolist())',
    ].join('\n'),
    expect: [
      /numpy 2\./,
      /66\.0 \[4\.0, 5\.0, 6\.0, 7\.0\] 506\.0 \[1, 2, 3\]/,
      /\[0\.0, 0\.25, 0\.5, 0\.75, 1\.0\]/,
      /\[\[0\.5, 0\.0\], \[0\.0, 0\.25\]\] \[4\.0, 0\.0, 0\.0, 0\.0\]/,
    ],
  },
  {
    name: 'regex built into the interpreter',
    py: REGEX_IN,
    code: 'import sys, _regex; sys.modules["regex._regex"] = _regex; import regex; print(_regex); print(regex.findall(r"\\p{Lu}\\w+", "Hello Wörld ÉTÉ und Ärger"))',
    expect: [/built-in/, /\['Hello', 'Wörld', 'ÉTÉ', 'Ärger'\]/],
  },
];
for (const c of [...cases]) if (c.site !== 'async' && !c.py) cases.push({ ...c, name: `${c.name} [Asyncify]`, site: 'async' });
// --code <python>: run just that (for poking at a failure), in the plain site.
if (args.includes('--code')) cases.splice(0, cases.length, { name: 'code', code: args[args.indexOf('--code') + 1], expect: [] });

const BENCH = `
import time, json, re, sys
def fib(n): return n if n < 2 else fib(n-1) + fib(n-2)
def t(name, f, *a):
    best = 1e9
    for _ in range(3):
        t0 = time.perf_counter(); f(*a); best = min(best, time.perf_counter() - t0)
    print(f"bench {name}: {best*1000:.1f} ms")
t("fib(25)", fib, 25)
data = {"k%d" % i: [i, str(i), {"x": i / 3}] for i in range(20000)}
t("json", lambda: json.loads(json.dumps(data)))
text = "lorem ipsum dolor sit amet 12345 " * 20000
t("re", lambda: len(re.findall(r"\\b\\w+\\b", text)))
t("sort 200k", lambda: sorted(range(200000, 0, -1)))
if sys.argv[1:] == ["builtin"]:
    import _regex; sys.modules["regex._regex"] = _regex
if len(sys.argv) > 1:
    import regex
    t("regex module", lambda: len(regex.findall(r"\\b\\w+\\b", text)))
`;

let failed = 0;
const check = (name: string, r: RunResult, expect: RegExp[], ms: number): void => {
  const out = r.stdout + r.stderr;
  const missing = expect.filter((e) => !e.test(out));
  const bad = missing.length > 0 || r.code !== 0;
  if (bad) failed++;
  console.log(`${bad ? 'FAIL' : 'ok  '} ${name} (${ms.toFixed(0)} ms)${missing.length ? `: missing ${missing.join(', ')}` : ''}`);
  if (bad || process.env.VERBOSE) {
    console.log(out.replace(/^/gm, '    | '));
    for (const l of logs) console.log(`    ${l}`);
  } else console.log(r.stdout.trim().replace(/^/gm, '    '));
};
for (const c of cases) {
  if (only && !only.test(c.name)) continue;
  if (c.name.startsWith('numpy') && !existsSync(numpySite)) {
    console.log(`SKIP ${c.name}: numpy was not built`);
    continue;
  }
  if (c.py === REGEX_IN && !existsSync(regexInPy)) {
    console.log(`SKIP ${c.name}: no interpreter with regex built in`);
    continue;
  }
  const kernel = await boot();
  logs.length = 0;
  const t0 = performance.now();
  const r = await run(kernel, { path: c.py ?? PY, argv: ['python3', '-c', c.code], env: env(c.site ?? 'plain'), timeoutMs: 180000 });
  check(c.name, r, c.expect, performance.now() - t0);
  kernel.stop();
}

if (benchToo) {
  // Three rounds, the configurations taking turns; the best of each.
  const kernel = await boot();
  kernel.writeFile('/tmp/bench.py', new TextEncoder().encode(BENCH), 0o644);
  const configs = [
    ['static python', '/opt/static/python3', 'plain', []],
    ['dl python', PY, 'plain', ['regex']],
    ['dl python, Asyncify extensions', PY, 'async', ['regex']],
    ['dl python, regex built in', REGEX_IN, 'plain', ['builtin']],
  ].filter(([, py]) => existsSync(py === REGEX_IN ? regexInPy : staticPy) || py === PY) as [string, string, string, string[]][];
  const best = new Map<string, number>();
  const note = (k: string, v: number): void => {
    best.set(k, Math.min(best.get(k) ?? Infinity, v));
  };
  for (let round = 0; round < 3; round++) {
    for (const [label, py, site, extra] of configs) {
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        await run(kernel, { path: py, argv: ['python3', '-c', 'pass'], env: env(site), timeoutMs: 60000 });
        if (round > 0 || i > 0) note(`${label}: python3 -c pass`, performance.now() - t0);
      }
      const r = await run(kernel, { path: py, argv: ['python3', '/tmp/bench.py', ...extra], env: env(site), timeoutMs: 600000 });
      for (const m of r.stdout.matchAll(/^bench (.+): ([\d.]+) ms$/gm)) note(`${label}: ${m[1]}`, Number(m[2]));
      if (r.code !== 0) console.log(`${label}: bench failed\n${r.stdout}${r.stderr}`);
    }
  }
  for (const [k, v] of best) console.log(`bench ${k}: ${v.toFixed(1)} ms`);
  kernel.stop();
}
console.log(failed ? `\n${failed} case(s) failed` : '\nall cases passed');
process.exit(failed ? 1 : 0);
