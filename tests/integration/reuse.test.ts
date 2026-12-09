// Memory recycling: processes started one after another run in the memories
// of finished ones, and never see what those left behind.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CH_STATE, ST_IDLE, ST_REQUEST, ST_WAITING } from '../../src/shared/channel.ts';
import type { Process } from '../../src/kernel/task.ts';
import binaryen from 'binaryen';
import { run } from '../../src/node/index.ts';
import { mountStorage, unmountStorage } from '../../src/kernel/service.ts';
import { NO_REPLY } from '../../src/kernel/kernel.ts';
import { rootCred } from '../../src/kernel/task.ts';
import { K } from '../../src/shared/kcalls.ts';
import * as A from '../../src/shared/abi.ts';
import { audioPlanes, parseConfig } from '../../src/kernel/webcodecs.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot, PROGRAMS_DIR, type TestKernel } from './helpers.ts';
import type { Range } from '../../src/kernel/ranges.ts';
import { wasi } from './wasi-wat.ts';

/** `wasm` with one more data segment, active (4 bytes at 1000): instantiating it writes the memory (kernel.ts fork()). */
function withActiveData(wasm: Uint8Array): Uint8Array {
  const leb = (n: number): number[] => {
    const o: number[] = [];
    do {
      let x = n & 0x7f;
      n >>>= 7;
      if (n) x |= 0x80;
      o.push(x);
    } while (n);
    return o;
  };
  const u = (b: Uint8Array, pos: number): [number, number] => {
    let r = 0;
    let shift = 0;
    let x: number;
    do {
      x = b[pos++];
      r |= (x & 0x7f) << shift;
      shift += 7;
    } while (x & 0x80);
    return [r >>> 0, pos];
  };
  const parts: number[][] = [[...wasm.subarray(0, 8)]];
  for (let pos = 8; pos < wasm.length; ) {
    const id = wasm[pos];
    const [size, at] = u(wasm, pos + 1);
    let body = [...wasm.subarray(at, at + size)];
    pos = at + size;
    if (id === 12 || id === 11) {
      const [n, q] = u(wasm, at);
      body = [...leb(n + 1), ...wasm.subarray(q, at + size), ...(id === 11 ? [0x00, 0x41, ...leb(1000), 0x0b, 4, 0x41, 0x43, 0x54, 0x56] : [])];
    }
    parts.push([id, ...leb(body.length), ...body]);
  }
  return Uint8Array.from(parts.flat());
}

/** A program written in the text format, assembled (no Asyncify, no loop checks: it makes one call and exits). */
function wat(text: string): Uint8Array {
  const m = binaryen.parseText(text);
  m.setFeatures(binaryen.Features.Atomics | binaryen.Features.BulkMemory | binaryen.Features.MultiMemory);
  try {
    return m.emitBinary();
  } finally {
    m.dispose();
  }
}

const pagesOf = (out: string): number => Number(/pages=(\d+)/.exec(out)?.[1]);

/**
 * Runs `reuse fork` with the child's memory full of what an earlier owner left (0x77), as far as the pool says, and
 * checks, as the child exits, that its memory holds nothing outside what it may have written (its parent's part):
 * the rest was cleared, not copied. Resolves with the size of the child's memory.
 */
async function forkSeesNothingElse(t: TestKernel): Promise<number> {
  const pool = t.kernel.memoryPool;
  const { acquire, release } = pool;
  const children = new Set<WebAssembly.Memory>();
  let size = 0;
  let stray = -2;
  pool.acquire = async (pages, maxPages, copy, grows) => {
    const got = await acquire.call(pool, pages, maxPages, copy, grows);
    if (copy) {
      new Uint8Array(got.memory.buffer).fill(0x77);
      got.dirty = [{ addr: 0, len: got.memory.buffer.byteLength }];
      children.add(got.memory);
    }
    return got;
  };
  pool.release = (memory, ...rest) => {
    const written = rest[2];
    if (children.has(memory) && written) {
      const bytes = new Uint8Array(memory.buffer);
      let at = 0;
      stray = -1;
      for (const r of [...written, { addr: bytes.length, len: 0 }]) {
        const i = bytes.subarray(at, r.addr).findIndex((x) => x !== 0);
        if (i >= 0 && stray < 0) stray = at + i;
        at = r.addr + r.len;
      }
      size = bytes.length;
    }
    release.call(pool, memory, ...rest);
  };
  try {
    const r = await t.exec(['reuse', 'fork']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(stray, -1, 'the child\'s memory holds something outside what it may have written');
    return size;
  } finally {
    Object.assign(pool, { acquire, release });
  }
}

describe('memory reuse', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  const stats = (): { created: number; reused: number; pooled: number; unsafe: number; wipedOnTake: number } => ({
    ...t.kernel.memoryPool.stats,
  });

  /**
   * Starts `argv` on a terminal, waits for `marker` in its output, then
   * until its thread sits in channel state `state`.
   */
  async function startAndWait(argv: string[], state: number, marker = ''): Promise<Process> {
    const tty = t.kernel.createTty();
    let out = '';
    tty.onOutput = (d) => (out += new TextDecoder().decode(d));
    const proc = await t.kernel.spawn({ path: `/bin/${argv[0]}`, argv, env: [], tty });
    const hdr = t.kernel.tasks.get(proc.pid)!.server!.channel.hdr;
    for (let i = 0; !out.includes(marker) || Atomics.load(hdr, CH_STATE) !== state; i++) {
      assert.ok(i < 2000, `${argv.join(' ')} never got there`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return proc;
  }

  it('a new process never sees what an earlier one left in memory', async () => {
    const dirty = await t.exec(['reuse', 'dirty']);
    assert.equal(dirty.code, 0, dirty.stderr);
    const check = await t.exec(['reuse', 'check']);
    assert.equal(check.code, 0, check.stderr + check.stdout);
    // It ran in the memory the first one grew (a new one would be smaller).
    assert.equal(pagesOf(check.stdout), pagesOf(dirty.stdout));
    assert.ok(stats().reused >= 1);
  });

  it('whether its memory was wiped in the background, partly or not yet when it starts', async () => {
    // The next process starts right away (its memory is wiped then, the rest
    // of the way), or after the kernel had time to wipe it.
    let late = 0;
    for (const pause of [0, 0, 1, 3, 10, 50]) {
      const dirty = await t.exec(['reuse', 'dirty']);
      assert.equal(dirty.code, 0, dirty.stderr);
      if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
      const before = stats();
      const check = await t.exec(['reuse', 'check']);
      assert.equal(check.code, 0, `after ${pause} ms: ${check.stderr}${check.stdout}`);
      if (stats().wipedOnTake > before.wipedOnTake) late++;
    }
    assert.ok(late < 6, 'some were wiped before they were taken');
  });

  it('a forked child gets its parent\'s exact size and contents in a reused memory', async () => {
    // Two memories smaller than the parent will be when it forks.
    await Promise.all([t.exec(['reuse', 'dirty']), t.exec(['reuse', 'dirty'])]);
    const before = stats();
    const r = await t.exec(['reuse', 'fork']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^fork ok pages=\d+\n$/);
    assert.equal(stats().reused - before.reused, 2, 'parent and child both reused a memory');
  });

  it('a forked child gets only what its parent uses copied, and sees nothing else of what its memory held', async () => {
    const copied = t.kernel.memoryPool.stats.forkCopied;
    const size = await forkSeesNothingElse(t);
    const perFork = t.kernel.memoryPool.stats.forkCopied - copied;
    assert.ok(perFork > 0 && perFork < size, `copied ${perFork} of ${size} bytes`);
  });

  it('a forked child starts whatever its memory held (not wiped: the parent\'s image goes in first)', async () => {
    // Every word 1, as left by an earlier owner: where __wasm_init_memory, the start function, finds that, another
    // thread is initialising the memory, and an instance made before the image was copied in would wait for good.
    const pool = t.kernel.memoryPool;
    const acquire = pool.acquire;
    pool.acquire = async (pages, maxPages, copy) => {
      const got = await acquire.call(pool, pages, maxPages, copy);
      if (copy) {
        new Uint32Array(got.memory.buffer).fill(1);
        got.dirty = [{ addr: 0, len: got.memory.buffer.byteLength }];
      }
      return got;
    };
    try {
      const r = await t.exec(['reuse', 'fork']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /^fork ok pages=\d+\n$/);
    } finally {
      pool.acquire = acquire;
    }
  });

  it("a forked child whose image has active data runs nothing on what its memory held: wiped before it is instantiated (K21)", async () => {
    t.kernel.writeFile('/tmp/k21-reuse', withActiveData(new Uint8Array(readFileSync(join(PROGRAMS_DIR, 'reuse.wasm')))), 0o755);
    const pool = t.kernel.memoryPool;
    const acquire = pool.acquire;
    // What an earlier owner left: every word 1.
    pool.acquire = async (pages, maxPages, copy) => {
      const got = await acquire.call(pool, pages, maxPages, copy);
      if (copy) {
        new Uint32Array(got.memory.buffer).fill(1);
        got.dirty = [{ addr: 0, len: got.memory.buffer.byteLength }];
      }
      return got;
    };
    const k = t.kernel as unknown as { whenInstantiated: (task: { proc: Process }, cb: (ok: boolean) => void) => void };
    const whenInstantiated = k.whenInstantiated;
    const seen: number[] = [];
    // As the child is about to be told to instantiate (fork() waits for it): what of its memory is still the earlier owner's.
    k.whenInstantiated = function (task, cb) {
      if (task.proc.memory) seen.push(new Uint32Array(task.proc.memory.buffer).filter((w) => w === 1).length);
      return whenInstantiated.call(this, task, cb);
    };
    try {
      const r = await run(t.kernel, { path: '/tmp/k21-reuse', argv: ['reuse', 'fork'], timeoutMs: 10000 });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /^fork ok pages=\d+\n$/);
      assert.deepEqual(seen, [0]);
    } finally {
      pool.acquire = acquire;
      k.whenInstantiated = whenInstantiated;
    }
  });

  it('fork, exec, threads and shell scripts keep working over many reuses', async () => {
    const before = stats();
    const programs: [string[], RegExp][] = [
      [['procs'], /procs ok\n$/],
      [['threads'], /^threads ok counter=80000\n$/],
      [['jmp'], /jmp ok\n$/],
      [['reuse', 'check'], /^check ok/],
    ];
    for (let i = 0; i < 3; i++) {
      for (const [argv, marker] of programs) {
        const r = await t.exec(argv);
        assert.equal(r.code, 0, `${argv.join(' ')} (round ${i}): ${r.stderr}${r.stdout}`);
        assert.match(r.stdout, marker);
      }
    }
    const sh = await t.exec(['sh', '-c', Array.from({ length: 40 }, (_, i) => `echo ${i}`).join('; ')]);
    assert.equal(sh.code, 0, sh.stderr);
    assert.equal(sh.stderr, '');
    assert.equal(sh.stdout.split('\n').filter(Boolean).length, 40);
    const s = stats();
    assert.ok(s.reused - before.reused >= 100, `only ${s.reused - before.reused} reuses`);
    // New memories: as many as were alive at once (procs runs six processes
    // at a time), plus one for each memory dropped because a thread was
    // still in user code when its process exited (threads, now and then).
    const created = s.created - before.created;
    assert.ok(created <= 8 + s.unsafe - before.unsafe, `${created} new memories`);
  });

  it('a mapping its storage reads late is not made once the process is gone: its memory may serve another by then (K14)', async () => {
    // A Blob whose reads answer when the test says (a File on disk, a directory handle's file in a browser).
    let answer!: () => void;
    const later = new Promise<void>((resolve) => (answer = resolve));
    const bytes = new Uint8Array(65536).fill(0x41);
    const blob = { size: bytes.byteLength, slice: (a = 0, b = bytes.byteLength) => ({ size: b - a, arrayBuffer: () => later.then(() => bytes.slice(a, b).buffer) }) } as unknown as Blob;
    await mountStorage(t.kernel, '/tmp/k14', { type: 'blobs', files: [{ path: 'data.bin', blob }] });
    // A process waiting in the kernel (quiet: its memory goes back to the pool when it is killed).
    const proc = await startAndWait(['sleep', '100'], ST_WAITING);
    const task = t.kernel.tasks.get(proc.pid)!;
    const memory = proc.memory!;
    const { vfs, hostCtx } = t.kernel;
    const file = await vfs.open(hostCtx, rootCred(), vfs.root, '/tmp/k14/data.bin', A.O_RDONLY, 0, null);
    const fd = proc.fds.alloc(file);
    const addr = 0x100000;
    const mapped = t.kernel.handlers[K.mmap](task, addr, bytes.byteLength, A.PROT_READ, A.MAP_PRIVATE | A.MAP_FIXED, fd, 0);
    assert.ok(mapped instanceof Promise, 'the storage answers later');
    t.kernel.sendSignal(proc, A.SIG.KILL);
    await t.kernel.waitExit(proc);
    answer();
    assert.equal(await mapped, NO_REPLY);
    assert.ok(new Uint8Array(memory.buffer, addr, bytes.byteLength).every((b) => b !== 0x41), 'nothing of the file in the memory it had');
    await unmountStorage(t.kernel, '/tmp/k14');
  });

  it('names that would reach Object.prototype in a Worker are no imports: such a program is refused, a system call by such a name does not exist (K3)', async () => {
    const exit = '(import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))';
    const refused = {
      // Its memory as Object.prototype.leak in the Worker, there for the next process of the Worker to import as env.leak.
      pollute: `(module ${exit} (import "__proto__" "leak" (memory 1 32768 shared)) (func (export "_start") (drop (call $exit (i32.const 0)))))`,
      ctor: `(module ${exit} (import "env" "memory" (memory 1 32768 shared)) (import "constructor" "f" (func $f)) (func (export "_start") (call $f) (drop (call $exit (i32.const 0)))))`,
      proto: `(module ${exit} (import "env" "memory" (memory 1 32768 shared)) (import "wali" "prototype" (func $f)) (func (export "_start") (call $f) (drop (call $exit (i32.const 0)))))`,
      // Two memories: the runtime supplies one, the other would come from wherever a name reaches.
      two: `(module ${exit} (import "env" "memory" (memory 1 32768 shared)) (import "env" "leak" (memory 1 32768 shared)) (func (export "_start") (drop (call $exit (i32.const 0)))))`,
    };
    for (const [name, text] of Object.entries(refused)) {
      t.kernel.writeFile(`/tmp/k3-${name}`, wat(text), 0o755);
      await assert.rejects(run(t.kernel, { path: `/tmp/k3-${name}`, argv: [name], uid: 1000, gid: 1000, timeoutMs: 10000 }), { message: /^ENOEXEC/ }, name);
    }
    // A name Object.prototype has, imported from the runtime's own module: no such call (ENOSYS), as any unknown one.
    t.kernel.writeFile(
      '/tmp/k3-valueof',
      wat(`(module ${exit} (import "env" "memory" (memory 1 32768 shared)) (import "wali" "valueOf" (func $v (result i64))) (func (export "_start") (drop (call $exit (i32.wrap_i64 (i64.sub (i64.const 0) (call $v)))))))`),
      0o755,
    );
    const r = await run(t.kernel, { path: '/tmp/k3-valueof', argv: ['valueof'], uid: 1000, gid: 1000, timeoutMs: 10000 });
    assert.equal(r.status, 38 << 8, JSON.stringify(r));
  });

  it("the kernel's tables keyed by what the box names hold none of Object.prototype's members: mount -t, WebCodecs settings and sample formats (K3, X3)", async () => {
    for (const type of ['__proto__', 'constructor', 'toString']) {
      const bytes = [...new TextEncoder().encode(type)].map((b) => `\\${b.toString(16).padStart(2, '0')}`).join('');
      t.kernel.writeFile(
        '/tmp/k3-mount',
        wat(`(module
          (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
          (import "wali" "SYS_mount" (func $mount (param i32 i32 i32 i32 i32) (result i64)))
          (import "env" "memory" (memory 1 32768 shared))
          (data (i32.const 1024) "none\\00/tmp\\00${bytes}\\00")
          (func (export "_start") (drop (call $exit (i32.wrap_i64 (i64.sub (i64.const 0) (call $mount (i32.const 1024) (i32.const 1029) (i32.const 1034) (i32.const 0) (i32.const 0))))))))`),
        0o755,
      );
      const r = await run(t.kernel, { path: '/tmp/k3-mount', argv: ['mount'], timeoutMs: 10000 });
      assert.equal(r.status, 19 << 8, `mount -t ${type}: ENODEV, ${JSON.stringify(r)}`);
    }
    for (const text of ['codec=vp8 constructor=x', 'codec=vp8 __proto__=x', 'codec=vp8 toString=x']) assert.throws(() => parseConfig('video-decoder', text), { message: /^EINVAL/ }, text);
    for (const format of ['constructor', 'toString-planar', '__proto__']) assert.equal(audioPlanes(format, 2, 10), null, format);
  });

  it('a process killed in user code leaves its memory to the garbage collector', async () => {
    const before = stats();
    const proc = await startAndWait(['reuse', 'spin'], ST_IDLE, 'spinning');
    t.kernel.sendSignal(proc, 9);
    await t.kernel.waitExit(proc);
    assert.equal(stats().unsafe, before.unsafe + 1);
    assert.equal(stats().pooled, before.pooled);
    const check = await t.exec(['reuse', 'check']);
    assert.equal(check.code, 0, check.stderr);
  });

  it('a process killed while blocked (kernel call, futex, sleep) gives its memory back', async () => {
    for (const [argv, state] of [
      [['reuse', 'futex'], ST_WAITING],
      [['sleep', '60'], ST_WAITING],
      [['cat'], ST_REQUEST],
    ] as [string[], number][]) {
      const before = stats();
      const proc = await startAndWait(argv, state);
      // Enough to tell a miss apart: whether it still ran and where, how it ended, how large its memory was.
      const seen = { proc: proc.state, channel: t.kernel.tasks.get(proc.pid)?.server?.state(), bytes: proc.mm?.memory.buffer.byteLength };
      t.kernel.sendSignal(proc, 9);
      const status = await t.kernel.waitExit(proc);
      const why = `${argv.join(' ')}: ${JSON.stringify({ ...seen, status, before, after: stats() })}`;
      assert.equal(stats().pooled, before.pooled + 1, why);
      assert.equal(stats().unsafe, before.unsafe, why);
      const check = await t.exec(['reuse', 'check']);
      assert.equal(check.code, 0, check.stderr);
    }
  });
});

describe('memory reuse with a thread reserve (Platform.threadReserveBytes)', () => {
  const reserve = 128 << 20;
  type Entry = { memory: WebAssembly.Memory; written: number };
  /** Runs `threads`; resolves with its memory once pooled, or null if it went to the garbage collector. */
  async function threads(t: TestKernel): Promise<Entry | null> {
    const pool = t.kernel.memoryPool as unknown as { large: Entry[] };
    const unsafe = t.kernel.memoryPool.stats.unsafe;
    assert.match((await t.exec(['threads'])).stdout, /^threads ok/);
    // It comes back once the last thread has; not if one was still in user code then.
    for (let k = 0; k < 200 && t.kernel.memoryPool.stats.unsafe === unsafe; k++) {
      const big = pool.large.find((e) => e.memory.buffer.byteLength > reserve);
      if (big) return big;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return null;
  }

  it('keeps a reserved memory in the pool, wipes only what was used, and never grows it again', async () => {
    const t = boot({ kernel: { threadReserveBytes: reserve } });
    try {
      let kept = 0;
      for (let i = 0; i < 8; i++) {
        const big = await threads(t);
        if (!big) continue;
        kept++;
        assert.ok(big.written < 16 << 20, `${big.written} bytes to wipe`);
        assert.ok(big.memory.buffer.byteLength < reserve + (32 << 20), 'not grown by another reserve');
      }
      assert.ok(kept >= 4, `kept ${kept} of 8: ${JSON.stringify(t.kernel.memoryPool.stats)}`);
      // The next process gets it, and sees nothing of what the threads left.
      while (!(await threads(t)));
      const check = await t.exec(['reuse', 'check']);
      assert.equal(check.code, 0, check.stderr + check.stdout);
      assert.ok(pagesOf(check.stdout) * 65536 > reserve, check.stdout);
      // Back in the pool after it, though reuse has no reserve of its own: written only as far as it went.
      const pool = t.kernel.memoryPool as unknown as { large: Entry[] };
      let back: Entry | undefined;
      for (let k = 0; k < 200 && !back; k++) {
        back = pool.large.find((e) => e.memory.buffer.byteLength > reserve);
        if (!back) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(back && back.written < 16 << 20, `${back?.written} bytes to wipe`);
    } finally {
      t.stop();
    }
  });

  it('gives a WASI program the pages it declares, not it, and takes them back as written all over: it writes without the kernel', async () => {
    const t = boot({ kernel: { threadReserveBytes: reserve } });
    const pool = t.kernel.memoryPool;
    const release = pool.release;
    const back: { bytes: number; dirty?: Range[] }[] = [];
    pool.release = (memory, ...rest) => {
      back.push({ bytes: memory.buffer.byteLength, dirty: rest[2] });
      release.call(pool, memory, ...rest);
    };
    // Prints its memory's pages, and writes all of it from page 2 without growing it, as allocators do that take
    // what memory.size gives (AssemblyScript's TLSF, TinyGo, emscripten's sbrk).
    const fill = wasi(
      () => `(local $a i32)
      (call $num (memory.size))
      (local.set $a (i32.const ${2 * 65536}))
      (loop $fill
        (i64.store (local.get $a) (i64.const 0x5a5a5a5a5a5a5a5a))
        (local.set $a (i32.add (local.get $a) (i32.const 8)))
        (br_if $fill (i32.lt_u (local.get $a) (i32.shl (memory.size) (i32.const 16)))))`,
    );
    t.kernel.writeFile('/bin/fill.wasm', fill, 0o755);
    try {
      while (!(await threads(t)));
      back.length = 0;
      const r = await t.exec(['fill.wasm']);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, '3\n', 'the pages it declares');
      for (let k = 0; k < 200 && !back.length; k++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(back, [{ bytes: 3 * 65536, dirty: [{ addr: 0, len: 3 * 65536 }] }]);
      const check = await t.exec(['reuse', 'check']);
      assert.equal(check.code, 0, check.stderr + check.stdout);
    } finally {
      t.stop();
    }
  });

  it('gives it to the next program that may start threads, and the others other memories first', async () => {
    // threads imports the call that starts threads, and gets the reserve as it starts; reuse does not.
    const t = boot({ kernel: { threadReserveBytes: reserve } });
    const pool = t.kernel.memoryPool;
    const reserved = new Set<WebAssembly.Memory>();
    const release = pool.release;
    pool.release = (memory, ...rest) => {
      if (memory.buffer.byteLength > reserve) reserved.add(memory);
      release.call(pool, memory, ...rest);
    };
    try {
      // Small memories enough to stay for reuse though now and then threads, its own lost, grows one.
      await Promise.all(Array.from({ length: 6 }, () => t.exec(['reuse', 'check'])));
      const unsafe = pool.stats.unsafe;
      for (let i = 0; i < 6; i++) {
        await threads(t);
        const check = await t.exec(['reuse', 'check']);
        assert.equal(check.code, 0, check.stderr + check.stdout);
        assert.ok(pagesOf(check.stdout) * 65536 < reserve, `reuse got the reserved memory: ${check.stdout}`);
      }
      // One, made once, but for those left to the garbage collector (a thread still in user code as threads exited).
      assert.ok(reserved.size <= 1 + pool.stats.unsafe - unsafe, `${reserved.size} reserved memories: ${JSON.stringify(pool.stats)}`);
    } finally {
      t.stop();
    }
  });

  it('a fork in such a memory copies only what the parent uses, and the child sees nothing else', async () => {
    const t = boot({ kernel: { threadReserveBytes: reserve } });
    try {
      while (!(await threads(t)));
      // Only the reserved memory is pooled: the fork's parent runs in it.
      assert.ok((await forkSeesNothingElse(t)) > reserve, 'the parent ran in the reserved memory');
    } finally {
      t.stop();
    }
  });
});
