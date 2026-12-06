// node:wasi in the box (src/nodejs/bindings/wasi.ts) against native Node:
// the WebAssembly programs of Node's own WASI tests (wasi-libc, preview1)
// run under the same driver script in both, with the same files, and must
// print the same and exit the same; one of them runs threads (shared memory,
// a worker per thread, Atomics.wait). Skips itself without
// demo/apps/node.jsexe or Node's source tarball (nothing is downloaded).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installTree, run } from '../../src/node/index.ts';
import { NODE_VERSION, sourceTree } from '../../tools/nodejs/build.mjs';
import { boot, hasNode, type TestKernel } from './helpers.ts';

const tarball = join(import.meta.dirname, '../../node_modules/.cache/h5box-nodejs', `node-v${NODE_VERSION}.tar.gz`);
const skip = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !existsSync(tarball) && 'needs the Node.js source tarball in node_modules/.cache/h5box-nodejs';

/**
 * Runs test/wasi/wasm/<name>.wasm with /sandbox and /tmp preopened: node
 * driver.cjs <wasm> <sandbox> <tmp> <threads> <args...>. With threads, each
 * thread the program spawns is a worker that instantiates the module on the
 * same shared memory (as Node's test/fixtures/wasi-preview-1.js does it).
 */
const DRIVER = String.raw`'use strict';
const { WASI } = require('node:wasi');
const fs = require('node:fs');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
process.removeAllListeners('warning');
const [wasmPath, sandbox, tmp, threads, ...args] = isMainThread ? process.argv.slice(2) : workerData.argv;
const wasi = new WASI({
  version: 'preview1',
  args,
  env: { NODE_PLATFORM: 'linux', GREETING: 'hello' },
  preopens: { '/sandbox': sandbox, '/tmp': tmp },
  returnOnExit: true,
});
const imports = wasi.getImportObject();
let wasmModule;
if (threads === 'threads') {
  let nextTid = 43;
  const workers = [];
  const spawn = (startArg) => {
    const tid = nextTid++;
    const result = new Int32Array(new SharedArrayBuffer(8));
    Atomics.store(result, 0, -1);
    const worker = new Worker(__filename, { workerData: { argv: [wasmPath, sandbox, tmp, threads, ...args], startArg, tid, module: wasmModule, memory: imports.env.memory, result } });
    workers.push(worker);
    worker.on('message', (m) => { if (m === 'loaded') worker.unref(); });
    Atomics.wait(result, 0, -1, 30000);
    return Atomics.load(result, 0) === 0 ? tid : -6;
  };
  imports.env = { memory: isMainThread ? new WebAssembly.Memory({ initial: 256, maximum: 32768, shared: true }) : workerData.memory };
  imports.wasi = {
    'thread-spawn': (startArg) => {
      if (isMainThread) return spawn(startArg);
      const id = new Int32Array(new SharedArrayBuffer(4));
      Atomics.store(id, 0, -1);
      parentPort.postMessage({ spawn: startArg, id });
      Atomics.wait(id, 0, -1);
      return Atomics.load(id, 0);
    },
  };
  const exit = imports.wasi_snapshot_preview1.proc_exit;
  imports.wasi_snapshot_preview1.proc_exit = function (code) {
    for (const w of workers) w.terminate();
    return exit.call(this, code);
  };
}
wasmModule = isMainThread ? new WebAssembly.Module(fs.readFileSync(wasmPath)) : workerData.module;
const instance = new WebAssembly.Instance(wasmModule, imports);
if (isMainThread) {
  process.exitCode = wasi.start(instance);
} else {
  // finalizeBindings() is new in Node 24; older ones take the memory from initialize().
  if (wasi.finalizeBindings) wasi.finalizeBindings(instance, { memory: imports.env.memory });
  else wasi.initialize({ exports: { memory: imports.env.memory } });
  parentPort.postMessage('loaded');
  Atomics.store(workerData.result, 0, 0);
  Atomics.notify(workerData.result, 0);
  instance.exports.wasi_thread_start(workerData.tid, workerData.startArg);
}
`;

/** The binding itself, from JavaScript: the import object, argument checks, errors. */
const API = String.raw`'use strict';
const { WASI } = require('node:wasi');
process.removeAllListeners('warning');
const out = {};
const wasi = new WASI({ version: 'preview1', args: ['a', 'bé'], env: { X: '1' }, returnOnExit: true });
const imp = wasi.wasiImport;
out.names = Object.keys(imp).sort();
out.bound = Object.keys(imp).every((k) => Object.hasOwn(imp, k) && typeof imp[k] === 'function');
try { imp.fd_write(1, 0, 0, 0); } catch (e) { out.notStarted = [e.name, e.code, e.message]; }
const memory = new WebAssembly.Memory({ initial: 1 });
if (wasi.finalizeBindings) wasi.finalizeBindings({ exports: { memory } }, { memory });
else wasi.initialize({ exports: { memory } });
const dv = new DataView(memory.buffer);
out.wrongCount = imp.fd_write(1, 0, 0);
out.wrongType = imp.clock_time_get(1, 0, 8);
out.sizes = [imp.args_sizes_get(0, 4), dv.getUint32(0, true), dv.getUint32(4, true)];
out.args = [imp.args_get(16, 64), Buffer.from(memory.buffer, 64, 7).toString('latin1')];
out.env = [imp.environ_sizes_get(0, 4), dv.getUint32(0, true), dv.getUint32(4, true)];
out.badFd = imp.fd_close(100);
out.overflow = imp.fd_fdstat_get(1, 65536);
out.prestatNotPreopen = imp.fd_prestat_get(1, 0);
out.stdout = [imp.fd_fdstat_get(1, 0), dv.getUint8(0), dv.getBigUint64(8, true) > 0n];
out.clocks = [imp.clock_res_get(0, 0), Number(dv.getBigUint64(0, true)), imp.clock_res_get(9, 0)];
new Uint8Array(memory.buffer).set(Buffer.from('written via fd_write\n'), 256);
dv.setUint32(32, 256, true);
dv.setUint32(36, 21, true);
out.write = [imp.fd_write(1, 32, 1, 40), dv.getUint32(40, true)];
out.random = imp.random_get(1024, 70000);
out.yield = imp.sched_yield();
out.raise = imp.proc_raise(99);
for (const [name, opts] of [['badPreopen', { preopens: { '/x': '/no/such/dir' } }], ['badVersion', { version: 'preview9' }]]) {
  try { new WASI({ version: 'preview1', ...opts }); } catch (e) { out[name] = [e.code, e.message.replace(/'.*'/, '…')]; }
}
const ret = new WASI({ version: 'preview1', returnOnExit: true });
const exitMemory = new WebAssembly.Memory({ initial: 1 });
out.procExit = ret.start({ exports: { memory: exitMemory, _start() { ret.wasiImport.proc_exit(7); } } });
console.log(JSON.stringify(out));
`;

describe('node:wasi in the box against native Node', { skip }, () => {
  let t: TestKernel;
  let wasm: string;
  let fixtures: string;
  let host: string;
  before(async () => {
    const tree = await sourceTree(tarball, 'wasi');
    wasm = join(tree, 'test/wasi/wasm');
    fixtures = join(tree, 'test/fixtures/wasi');
    host = mkdtempSync(join(tmpdir(), 'h5box-wasi-'));
    writeFileSync(join(host, 'driver.cjs'), DRIVER);
    writeFileSync(join(host, 'api.cjs'), API);
    t = boot({ kernel: { jsExecutables: true } });
    installTree(t.kernel, wasm, '/wasm');
    t.kernel.writeFile('/driver.cjs', DRIVER);
    t.kernel.writeFile('/api.cjs', API);
  });
  after(() => {
    t?.stop();
    if (host) rmSync(host, { recursive: true, force: true });
  });

  let runs = 0;
  /**
   * A fresh sandbox and /tmp for one run: Node's fixtures, or (`links`) the tree
   * test-wasi-symlinks.js makes, with a file outside the sandbox and a symlink loop.
   */
  const sandbox = (links: boolean): string => {
    const dir = join(host, `run${runs++}`);
    const box = join(dir, 'sandbox');
    if (links) {
      mkdirSync(join(box, 'subdir'), { recursive: true });
      writeFileSync(join(box, 'input.txt'), 'hello from input.txt');
      writeFileSync(join(box, 'subdir/input-in-subdir.txt'), 'hello from input in subdir.txt');
      writeFileSync(join(dir, 'outside.txt'), 'this should be inaccessible');
      symlinkSync('./input-in-subdir.txt', join(box, 'subdir/input_link.txt'));
      symlinkSync('../../outside.txt', join(box, 'subdir/outside.txt'));
      symlinkSync('loop2', join(box, 'subdir/loop1'));
      symlinkSync('loop1', join(box, 'subdir/loop2'));
    } else {
      cpSync(fixtures, box, { recursive: true });
    }
    mkdirSync(join(dir, 'tmp'));
    return dir;
  };

  /** Runs a program natively and in the box; both must print the same and exit the same. */
  const same = async (name: string, opts: { links?: boolean; threads?: boolean; args?: string[]; stdin?: string } = {}) => {
    const links = opts.links ?? false;
    const native = sandbox(links);
    const inBox = sandbox(links);
    installTree(t.kernel, inBox, inBox);
    const argv = (dir: string, wasmDir: string) => [join(wasmDir, `${name}.wasm`), join(dir, 'sandbox'), join(dir, 'tmp'), opts.threads ? 'threads' : '-', ...(opts.args ?? [])];
    const n = spawnSync(process.execPath, ['--no-warnings', join(host, 'driver.cjs'), ...argv(native, wasm)], { input: opts.stdin ?? '', encoding: 'utf8', timeout: 60000 });
    const b = await t.exec(['/usr/bin/node', '/driver.cjs', ...argv(inBox, '/wasm')], { stdin: opts.stdin ?? '' });
    assert.equal(n.status, b.code, `${name}: exit status (native stderr: ${n.stderr}; box stderr: ${b.stderr})`);
    assert.equal(b.stdout, n.stdout, `${name}: output (box stderr: ${b.stderr})`);
    return n;
  };

  it('runs the programs that read, write, list and stat files', async () => {
    for (const name of ['read_file', 'read_file_twice', 'freopen', 'write_file', 'stat', 'ftruncate', 'readdir', 'notdir', 'preopen_populates', 'fd_prestat_get_refresh']) {
      const n = await same(name);
      assert.equal(n.status, 0, `${name} must pass natively: ${n.stderr}`);
    }
    assert.equal((await same('read_file')).stdout, 'hello from input.txt\n');
  });

  it('keeps paths in the sandbox and follows symbolic links as uvwasi does', async () => {
    for (const name of ['cant_dotdot', 'create_symlink', 'follow_symlink', 'link', 'symlink_escape', 'symlink_loop']) {
      const n = await same(name, { links: true });
      assert.equal(n.status, 0, `${name} must pass natively: ${n.stderr}`);
    }
    assert.equal((await same('follow_symlink', { links: true })).stdout, 'hello from input in subdir.txt');
  });

  it('gives arguments, stdin, clocks, random bytes and exit codes', async () => {
    assert.equal((await same('main_args', { args: ['foo', '-bar', '--baz=value'] })).status, 0);
    assert.equal((await same('stdin', { stdin: 'hello world' })).stdout, 'hello world');
    for (const name of ['clock_getres', 'getentropy', 'getrusage', 'gettimeofday', 'sock']) assert.equal((await same(name)).status, 0, name);
    assert.equal((await same('exitcode')).status, 120);
  });

  it('polls stdio and sleeps (poll_oneoff)', async () => {
    const t0 = performance.now();
    assert.equal((await same('poll')).status, 0);
    // Natively and in the box, each run sleeps 1 s and waits 2 s for a timeout.
    assert.ok(performance.now() - t0 >= 6000);
  });

  it('runs a program with threads: one shared memory, a worker per thread', async () => {
    const n = await same('pthread', { threads: true });
    assert.equal(n.status, 0, n.stderr);
  });

  // The kernel runs the same programs itself (src/runtime/wasi.ts over the same src/shared/wasi.ts): started from
  // a shell, with the box's own /sandbox and /tmp, they print and exit as under node:wasi with those two preopened.
  it('runs the same programs straight from a shell, with the same output and status', async () => {
    const env = { NODE_PLATFORM: 'linux', GREETING: 'hello' };
    /** The box's /sandbox and /tmp as a run starts with them (`links`: test-wasi-symlinks.js's tree). */
    const fresh = async (links: boolean): Promise<void> => {
      await t.exec(['/bin/sh', '-c', 'rm -rf /sandbox /tmp /outside.txt; mkdir /tmp']);
      const dir = sandbox(links);
      installTree(t.kernel, join(dir, 'sandbox'), '/sandbox');
      if (links) t.kernel.writeFile('/outside.txt', 'this should be inaccessible');
    };
    const both = async (name: string, opts: { links?: boolean; args?: string[]; stdin?: string } = {}) => {
      const args = opts.args ?? [];
      await fresh(opts.links ?? false);
      // Node's driver gives the arguments as the whole argv; a shell gives the program's name first.
      const direct = args.length
        ? await run(t.kernel, { path: `/wasm/${name}.wasm`, argv: args, env, cwd: '/', timeoutMs: 20000 })
        : await t.exec(['/bin/sh', '-c', `/wasm/${name}.wasm`], { stdin: opts.stdin ?? '', env });
      await fresh(opts.links ?? false);
      const node = await t.exec(['/usr/bin/node', '/driver.cjs', `/wasm/${name}.wasm`, '/sandbox', '/tmp', '-', ...args], { stdin: opts.stdin ?? '' });
      assert.equal(direct.code, node.code, `${name}: exit status (direct stderr: ${direct.stderr}; node:wasi stderr: ${node.stderr})`);
      assert.equal(direct.stdout, node.stdout, `${name}: output`);
      return direct;
    };
    for (const name of ['read_file', 'read_file_twice', 'freopen', 'write_file', 'stat', 'ftruncate', 'notdir', 'preopen_populates', 'fd_prestat_get_refresh']) {
      assert.equal((await both(name)).code, 0, name);
    }
    for (const name of ['create_symlink', 'follow_symlink', 'link', 'symlink_loop']) assert.equal((await both(name, { links: true })).code, 0, name);
    assert.equal((await both('main_args', { args: ['foo', '-bar', '--baz=value'] })).code, 0);
    assert.equal((await both('stdin', { stdin: 'hello world' })).stdout, 'hello world');
    for (const name of ['clock_getres', 'getentropy', 'getrusage', 'gettimeofday', 'sock']) assert.equal((await both(name)).code, 0, name);
    assert.equal((await both('exitcode')).code, 120);
    assert.equal((await both('poll')).code, 0);
    // Where a program of the box is not a guest of uvwasi: a directory lists "." and ".." as on Linux, and nothing
    // keeps a path inside /sandbox (the whole box is the program's to see, as it is any program's).
    for (const [name, links, assertion] of [['readdir', false, 'cnt == 4'], ['cant_dotdot', true, 'file == NULL'], ['symlink_escape', true, 'file == NULL']] as const) {
      await fresh(links);
      const r = await t.exec(['/bin/sh', '-c', `/wasm/${name}.wasm`], { env });
      assert.deepEqual([r.code, r.stdout], [128 + 4, ''], name);
      assert.match(r.stderr, new RegExp(`Assertion failed: ${assertion.replace(/[=]/g, '\\$&')} `), name);
    }
  });

  it('checks arguments, starts and errors as the C++ binding does', async () => {
    const n = spawnSync(process.execPath, ['--no-warnings', join(host, 'api.cjs')], { encoding: 'utf8' });
    // Through a pipe, as spawnSync gives stdout to the native one (fd_fdstat_get reports its type).
    const b = await t.exec(['/bin/sh', '-c', '/usr/bin/node /api.cjs | cat']);
    assert.equal(b.code, 0, b.stderr);
    const last = (out: string) => JSON.parse(out.trim().split('\n').pop()!);
    const box = last(b.stdout);
    const native = last(n.stdout);
    // fd_write wrote its line first.
    assert.match(b.stdout, /^written via fd_write\n/);
    assert.deepEqual(box, native);
    assert.equal(box.names.length, 46);
    assert.deepEqual(box.notStarted, ['Error', 'ERR_WASI_NOT_STARTED', 'wasi.start() has not been called']);
    assert.deepEqual(box.badPreopen[0], 'UVWASI_ENOENT');
  });

  it('warns that WASI is experimental, except when it loads for a napi-rs WebAssembly binding', async () => {
    const pkg = '/warn/node_modules/@scope/thing-wasm32-wasi';
    t.kernel.mkdirp(pkg);
    // Loaded as rolldown's binding loads it: from the package's code on the main thread, from its worker script.
    t.kernel.writeFile(`${pkg}/thing.wasi.cjs`, "require('node:wasi');\nnew (require('node:worker_threads').Worker)(__dirname + '/wasi-worker.mjs');\n");
    t.kernel.writeFile(`${pkg}/wasi-worker.mjs`, "import { WASI } from 'node:wasi';\nprocess.emitWarning('the worker still warns');\n");
    t.kernel.writeFile('/warn/user.cjs', "require('node:wasi');\n");
    const quiet = await t.exec(['/usr/bin/node', `${pkg}/thing.wasi.cjs`]);
    assert.equal(quiet.code, 0, quiet.stderr);
    assert.doesNotMatch(quiet.stderr, /WASI is an experimental feature/);
    assert.match(quiet.stderr, /Warning: the worker still warns/);
    const user = await t.exec(['/usr/bin/node', '/warn/user.cjs']);
    assert.match(user.stderr, /ExperimentalWarning: WASI is an experimental feature and might change at any time/);
  });

  // wasi-threads run by the kernel: pthread_create() is thread-spawn, the thread a task of the process.
  it('runs the program with threads straight from a shell, as under node:wasi', async () => {
    await t.exec(['/bin/mkdir', '-p', '/sandbox', '/tmp']);
    const t0 = performance.now();
    const direct = await t.exec(['/bin/sh', '-c', '/wasm/pthread.wasm'], { env: { NODE_PLATFORM: 'linux', GREETING: 'hello' } });
    // The thread sleeps a second before it gives its result: pthread_join() waited for it.
    assert.ok(performance.now() - t0 >= 1000);
    const node = await t.exec(['/usr/bin/node', '/driver.cjs', '/wasm/pthread.wasm', '/sandbox', '/tmp', 'threads']);
    assert.deepEqual([direct.code, direct.stdout], [node.code, node.stdout], `direct stderr: ${direct.stderr}; node:wasi stderr: ${node.stderr}`);
    assert.equal(direct.code, 0);
  });
});
