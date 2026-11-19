// Runs the dynamic-loading prototype in a box under Node (docs/dynamic-loading.md):
//
//   node prototypes/dynamic-loading/run.ts [out-dir] [--only <regexp>] [--bench]
//
// out-dir (default prototypes/dynamic-loading/out) holds what build.sh made.
// The programs and libraries are prepared here (prepare.mjs, Binaryen) into
// out-dir/prepared, installed into a fresh box whose process workers run
// worker.ts (the product's worker plus the loader), and run; each case checks
// the program's own "ok"/"FAIL" lines and what this script expects.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Kernel } from '../../src/kernel/kernel.ts';
import type { TransferringWorker, WorkerLimits } from '../../src/kernel/platform.ts';
import { run, type RunResult } from '../../src/node/index.ts';
import { createNodePlatform } from '../../src/node/platform.ts';
import { prepareWasm } from '../../tools/prepare-wasm.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const args = process.argv.slice(2);
const out = args[0] && !args[0].startsWith('--') ? args[0] : join(here, 'out');
const only = args.includes('--only') ? new RegExp(args[args.indexOf('--only') + 1]) : null;
const benchToo = args.includes('--bench');
const prepared = join(out, 'prepared');
mkdirSync(prepared, { recursive: true });

// --- preparing --------------------------------------------------------------------------

// @ts-expect-error: a JavaScript module without types
const prep = await import('./prepare.mjs');
const sizes: Record<string, [number, number]> = {};
function prepare(mode: string, input: string, output: string, extra: string[] = []): string {
  const dst = join(prepared, output);
  if (!existsSync(input)) return '';
  if (!existsSync(dst) || statSync(dst).mtimeMs < statSync(input).mtimeMs) {
    const t0 = Date.now();
    const bytes = new Uint8Array(readFileSync(input));
    let r: { bytes: Uint8Array };
    if (mode === 'program') r = prepareWasm(bytes, { optimize: true });
    else if (mode === 'main') {
      const m = prep.prepareMain(bytes, true);
      writeFileSync(`${dst}.unwind`, m.unwind.join('\n') + '\n');
      r = prepareWasm(m.bytes, { optimize: false });
    } else if (mode === 'side-async') {
      const list = extra[0] ? readFileSync(extra[0], 'utf8').split('\n').filter(Boolean) : null;
      r = prepareWasm(prep.prepareSideAsync(bytes, true, list).bytes, { optimize: false });
    } else if (mode === 'side-plain') r = prepareWasm(prep.prepareSidePlain(bytes, true).bytes, { optimize: false });
    else r = { bytes };
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, r.bytes);
    console.log(`prepared ${output} (${mode}) in ${Date.now() - t0} ms`);
  }
  sizes[output] = [statSync(input).size, statSync(dst).size];
  return dst;
}

const lib = (n: string): string => join(out, 'lib', n);
const mainPath = prepare('main', join(out, 'dltest.wasm'), 'dltest.wasm');
const unwindList = `${mainPath}.unwind`;
const LIBS = ['libbasic.so', 'libdep.so', 'libuse.so', 'libmaintls.so', 'libld.so', 'libld-rt.so', 'libcxx.so', 'libcxx-imports.so', 'libc++.so', 'libcxx-dyn.so'];
for (const n of LIBS) {
  prepare('side-plain', lib(n), `plain/${n}`);
  prepare('side-async', lib(n), `async/${n}`, [unwindList]);
}
prepare('side-async', lib('libsj-async.so'), 'sj/libsj-async.so', [unwindList]);
prepare('side-plain', lib('libsj-eh.so'), 'sj/libsj-eh.so');
prepare('side-plain', lib('libsqlbench.so'), 'bench/plain.so');
prepare('side-async', lib('libsqlbench.so'), 'bench/async-all.so');
prepare('side-async', lib('libsqlbench.so'), 'bench/async-listed.so', [unwindList]);
prepare('program', join(out, 'benchmain.wasm'), 'benchmain.wasm');
prepare('program', join(out, 'cxxexc.wasm'), 'cxxexc.wasm');
for (const n of ['libunres.so', 'libsig.so']) prepare('side-plain', lib(n), `plain/${n}`);
prepare('side-plain', join(out, 'rust', 'librsprobe.so'), 'rust/librsprobe.so');

// --- the box ----------------------------------------------------------------------------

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

const logs: string[] = [];
function boot(): Kernel {
  const base = createNodePlatform({ log: (level, message) => logs.push(`[${level}] ${message}`) });
  const kernel = new Kernel({
    platform: { ...base, createProcessWorker: (limits?: WorkerLimits) => new ProtoWorker({ maxOldGenerationSizeMb: 2048, ...limits }) },
  });
  kernel.start();
  const put = (host: string, path: string, mode = 0o755): void => kernel.writeFile(path, new Uint8Array(readFileSync(host)), mode);
  put(join(root, 'userland', 'bin', 'toolbox.wasm'), '/bin/toolbox');
  for (const a of JSON.parse(readFileSync(join(root, 'userland', 'applets.json'), 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${a}`);
  const walk = (dir: string, to: string): void => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p, `${to}/${n}`);
      else if (!n.endsWith('.unwind')) {
        kernel.mkdirp(to);
        put(p, `${to}/${n}`);
      }
    }
  };
  walk(prepared, '/opt/dl');
  // Files that must be refused.
  kernel.mkdirp('/tmp/bad');
  kernel.writeFile('/tmp/bad/text.so', new TextEncoder().encode('this is not a library\n'), 0o644);
  const basic = readFileSync(join(prepared, 'plain', 'libbasic.so'));
  kernel.writeFile('/tmp/bad/truncated.so', new Uint8Array(basic.subarray(0, 1000)), 0o644);
  kernel.writeFile('/tmp/bad/huge.so', hugeDylink(), 0o644);
  kernel.writeFile('/tmp/bad/garbled.so', garble(basic), 0o644);
  kernel.writeFile('/tmp/bad/unprepared-sj.so', new Uint8Array(readFileSync(lib('libsj-async.so'))), 0o644);
  return kernel;
}

/** A module whose dylink.0 asks for 2 GiB of memory. */
function hugeDylink(): Uint8Array {
  const sub = [1, 8, 0x80, 0x80, 0x80, 0x80, 0x08, 0, 0, 0];
  const name = [...new TextEncoder().encode('dylink.0')];
  const payload = [name.length, ...name, ...sub];
  return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, payload.length, ...payload]);
}

/** libbasic with bytes flipped in its code section. */
function garble(b: Buffer): Uint8Array {
  const c = new Uint8Array(b);
  for (let i = Math.floor(c.length * 0.6); i < c.length * 0.6 + 64; i += 3) c[i] ^= 0x5a;
  return c;
}

// --- cases ------------------------------------------------------------------------------

interface Case {
  name: string;
  argv: string[];
  expect: (r: RunResult) => string | null;
  limits?: { memoryBytes?: number };
  /** A file under prepared/ the case needs: without it (the toolchain could not build it) the case is skipped. */
  needs?: string;
}

const noFail = (r: RunResult): string | null =>
  /\bFAIL\b/.test(r.stdout) ? 'a check failed' : r.code !== 0 ? `exit status ${r.status}` : null;
const has = (re: RegExp) => (r: RunResult) => (re.test(r.stdout) ? null : `no ${re} in the output`);
const all =
  (...fs: ((r: RunResult) => string | null)[]) =>
  (r: RunResult): string | null => {
    for (const f of fs) {
      const e = f(r);
      if (e) return e;
    }
    return null;
  };

const D = '/opt/dl/dltest.wasm';
const cases: Case[] = [];
for (const v of ['plain', 'async']) {
  cases.push({ name: `basic (${v})`, argv: [D, 'basic', `/opt/dl/${v}`], expect: noFail });
  cases.push({ name: `needed (${v})`, argv: [D, 'needed', `/opt/dl/${v}`], expect: noFail });
  cases.push({ name: `threads (${v})`, argv: [D, 'threads', `/opt/dl/${v}`], expect: noFail });
  cases.push({ name: `fork (${v})`, argv: [D, 'fork', `/opt/dl/${v}`], expect: noFail });
  cases.push({ name: `exec (${v})`, argv: [D, 'exec', `/opt/dl/${v}`], expect: has(/exec after dlopen: ok/) });
  cases.push({ name: `maintls (${v})`, argv: [D, 'maintls', `/opt/dl/${v}`], expect: noFail, needs: `${v}/libmaintls.so` });
  cases.push({ name: `long double, compiler-rt from the program (${v})`, argv: [D, 'ld', `/opt/dl/${v}/libld.so`], expect: noFail });
  cases.push({ name: `long double, compiler-rt linked in (${v})`, argv: [D, 'ld', `/opt/dl/${v}/libld-rt.so`], expect: noFail });
  cases.push({ name: `C++ with libc++ linked in (${v})`, argv: [D, 'cxx', `/opt/dl/${v}/libcxx.so`], expect: noFail });
  cases.push({ name: `C++ needing libc++.so (${v})`, argv: [D, 'cxx', `/opt/dl/${v}/libcxx-dyn.so`], expect: noFail });
}
cases.push({ name: 'Rust cdylib as a side module', argv: [D, 'rust', '/opt/dl/rust/librsprobe.so'], expect: noFail });
cases.push({ name: 'C++ exceptions: throw and catch', argv: ['/opt/dl/cxxexc.wasm'], expect: all(noFail, has(/ok: 3 of 3/)) });
// What runs while execve unwinds the old image with a JavaScript exception: the
// destructors (cleanup handlers are catch_all), not catch (...) (it catches C++ exceptions only).
cases.push({
  name: 'C++ exceptions: execve with destructors on the stack',
  argv: ['/opt/dl/cxxexc.wasm', 'exec'],
  expect: has(/exec done/),
});
cases.push({
  name: 'forkcb: Asyncify library on the stack',
  argv: [D, 'forkcb', '/opt/dl/sj/libsj-async.so'],
  expect: all(has(/callback returned 7\b/), has(/fork from the library returned a pid/)),
});
cases.push({
  name: 'forkcb: library without Asyncify on the stack',
  argv: [D, 'forkcb', '/opt/dl/sj/libsj-eh.so'],
  expect: all(has(/callback returned -38\b/), has(/fork from the library returned Function not implemented/)),
});
cases.push({ name: 'sjlj (Asyncify)', argv: [D, 'sjlj', '/opt/dl/sj/libsj-async.so'], expect: noFail });
cases.push({ name: 'sjlj (WebAssembly exceptions)', argv: [D, 'sjlj', '/opt/dl/sj/libsj-eh.so'], expect: noFail });
cases.push({
  name: 'errors',
  argv: [
    D,
    'errors',
    '/nonexistent/lib.so',
    '/tmp/bad/text.so',
    '/opt/dl/dltest.wasm',
    '/tmp/bad/truncated.so',
    '/tmp/bad/huge.so',
    '/tmp/bad/garbled.so',
    '/tmp/bad/unprepared-sj.so',
    '/opt/dl/plain/libunres.so',
    '/opt/dl/plain/libsig.so',
    '/opt/dl/plain/libcxx-imports.so',
  ],
  expect: all(noFail, has(/still alive/)),
});
cases.push({ name: 'memory: VmSize and VmRSS around dlopen', argv: [D, 'vm', '/opt/dl/bench/plain.so'], expect: has(/after VmRSS/) });
if (benchToo) {
  for (const v of ['plain', 'async-all', 'async-listed']) {
    cases.push({ name: `bench ${v}`, argv: [D, 'bench', `/opt/dl/bench/${v}.so`, '20000', '5'], expect: noFail });
  }
  cases.push({ name: 'bench static', argv: ['/opt/dl/benchmain.wasm', '20000', '5'], expect: noFail });
}

let failed = 0;
for (const c of cases) {
  if (only && !only.test(c.name)) continue;
  const need = [c.argv[0].replace('/opt/dl/', ''), ...c.argv.filter((a) => a.endsWith('.so') && a.startsWith('/opt/dl/')).map((a) => a.replace('/opt/dl/', '')), ...(c.needs ? [c.needs] : [])];
  const missing = need.find((n) => !existsSync(join(prepared, n)));
  if (missing) {
    console.log(`SKIP ${c.name}: ${missing} not built`);
    continue;
  }
  const kernel = boot();
  logs.length = 0;
  const t0 = performance.now();
  const r = await run(kernel, {
    path: c.argv[0],
    argv: c.argv.map((a, i) => (i === 0 ? a.split('/').pop()! : a)),
    env: { PATH: '/bin', HOME: '/root' },
    timeoutMs: 120000,
    limits: c.limits,
  } as never);
  const ms = performance.now() - t0;
  kernel.stop();
  const problem = c.expect(r);
  if (problem) failed++;
  console.log(`${problem ? 'FAIL' : 'ok  '} ${c.name} (${ms.toFixed(0)} ms)${problem ? `: ${problem}` : ''}`);
  if (problem || process.env.VERBOSE) {
    console.log(r.stdout.replace(/^/gm, '    | '));
    if (r.stderr) console.log(r.stderr.replace(/^/gm, '    ! '));
    for (const l of logs) console.log(`    ${l}`);
  } else {
    for (const line of r.stdout.split('\n')) if (/^bench:|^forkcb:|dlerror|ok refused|^before|^after|^ld_mix|^cxx_words/.test(line)) console.log(`    ${line}`);
  }
}
// The library's data counts against the memory limit: with a limit just above what the program uses
// before dlopen(), dlopen() fails with a message and the program goes on.
if ((!only || only.test('memory limit')) && existsSync(join(prepared, 'bench', 'plain.so'))) {
  const probe = async (limits?: { memoryBytes: number }): Promise<RunResult> => {
    const k = boot();
    const r = await run(k, { path: D, argv: ['dltest', 'vm', '/opt/dl/bench/plain.so'], env: { PATH: '/bin' }, timeoutMs: 60000, limits } as never);
    k.stop();
    return r;
  };
  const before = Number(/before VmSize:\s+(\d+) kB/.exec((await probe()).stdout)?.[1] ?? 0);
  const limit = before * 1024 + (16 << 10);
  const r = await probe({ memoryBytes: limit });
  const ok = /no memory for its data/.test(r.stdout) && r.code === 1;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} memory limit of ${limit} bytes (VmSize before dlopen + 16 KiB): ${r.stdout.trim().split('\n').join(' | ')}`);
}
console.log('\nsizes (bytes, linked -> prepared):');
for (const [n, [a, b]] of Object.entries(sizes)) console.log(`  ${n.padEnd(28)} ${String(a).padStart(9)} -> ${String(b).padStart(9)}`);
console.log(failed ? `\n${failed} case(s) failed` : '\nall cases passed');
process.exit(failed ? 1 : 0);
