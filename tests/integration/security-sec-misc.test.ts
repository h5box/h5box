// Regression tests for kernel security review fixes (K13, K11).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import binaryen from 'binaryen';
import { RLIMIT_CPU, SIG } from '../../src/shared/abi.ts';
import { bootH5Box, run, type LimitEvent } from '../../src/node/index.ts';
import { prepareWasm } from '../../tools/prepare-wasm.mjs';

function wat(text: string): Uint8Array {
  const m = binaryen.parseText(text);
  m.setFeatures(binaryen.Features.Atomics | binaryen.Features.BulkMemory | binaryen.Features.MutableGlobals);
  try {
    if (!m.validate()) throw new Error('invalid WAT module');
    return m.emitBinary();
  } finally {
    m.dispose();
  }
}

/** Main thread spins forever inside the module's Wasm start function. */
const START_SPIN_MAIN = wat(`(module
  (memory 1 1)
  (func $spin (loop $l (br $l)))
  (start $spin)
  (func (export "_start")))`);

/** Main thread sleeps in the kernel while two spawned threads spin inside the Wasm start function. */
const START_SPIN_THREADS = wat(`(module
  (import "wasi" "thread-spawn" (func $spawn (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
  (import "env" "memory" (memory 1 1 shared))
  (func $start
    (if (i32.atomic.load (i32.const 0))
      (then (loop $l (br $l)))))
  (start $start)
  (func (export "wasi_thread_start") (param i32 i32))
  (func (export "_start")
    (i32.atomic.store (i32.const 0) (i32.const 1))
    (drop (call $spawn (i32.const 0)))
    (drop (call $spawn (i32.const 0)))
    ;; subscription at 64: userdata=0 (8B), tag=0 clock (1B + 7B pad), clock_id=1 monotonic (4B + 4B pad), timeout=10e9 ns (8B)
    (i32.store8 (i32.const 72) (i32.const 0))
    (i32.store (i32.const 80) (i32.const 1))
    (i64.store (i32.const 88) (i64.const 10000000000))
    (drop (call $poll (i32.const 64) (i32.const 128) (i32.const 1) (i32.const 192)))))`);

/** Parent sleeps in fork() while the forked child spins inside the Wasm start function. */
const START_SPIN_FORK = prepareWasm(
  wat(`(module
    (import "wali" "SYS_fork" (func $fork (result i64)))
    (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
    (memory (export "memory") 1 64)
    (func $start
      (if (i32.load (i32.const 0))
        (then (loop $l (br $l)))))
    (start $start)
    (func (export "_start")
      (i32.store (i32.const 0) (i32.const 1))
      (drop (call $fork))
      (drop (call $exit (i32.const 0)))))`),
).bytes;

describe('K13: CPU spent in a Wasm start function is charged', () => {
  it('enforces command cpuMs limit when the main thread spins in start', async () => {
    const { box, kernel } = bootH5Box();
    try {
      kernel.writeFile('/tmp/spin-main', START_SPIN_MAIN, 0o755);
      const t0 = performance.now();
      const r = await box.exec(['/tmp/spin-main'], { limits: { cpuMs: 250 }, timeoutMs: 3000 });
      const elapsed = performance.now() - t0;
      assert.equal(r.timedOut, false, `timed out after ${Math.round(elapsed)} ms: ${JSON.stringify(r)}`);
      assert.equal(r.signal, 'SIGKILL', `got ${JSON.stringify(r)} after ${Math.round(elapsed)} ms`);
      assert.ok(r.limitsHit.some((h) => h.kind === 'cpu'), JSON.stringify(r.limitsHit));
      assert.ok(elapsed < 2000, `expected kill well before timeout, took ${Math.round(elapsed)} ms`);
    } finally {
      await box.shutdown();
    }
  });

  it('enforces command cpuMs and RLIMIT_CPU when spawned threads spin in start', async () => {
    const { box, kernel } = bootH5Box();
    const events: LimitEvent[] = [];
    box.onLimit((e) => events.push(e));
    try {
      kernel.writeFile('/tmp/spin-threads', START_SPIN_THREADS, 0o755);
      const t0 = performance.now();
      const r1 = await box.exec(['/tmp/spin-threads'], { limits: { cpuMs: 300 }, timeoutMs: 3000 });
      const dt1 = performance.now() - t0;
      assert.equal(r1.timedOut, false, `cpuMs timed out after ${Math.round(dt1)} ms`);
      assert.equal(r1.signal, 'SIGKILL');
      assert.ok(r1.limitsHit.some((h) => h.kind === 'cpu'), JSON.stringify(r1.limitsHit));
      assert.ok(events.some((e) => e.kind === 'cpu'));
      assert.ok(dt1 < 2000, `expected cpuMs kill well before timeout, took ${Math.round(dt1)} ms`);

      const t1 = performance.now();
      const r2 = await run(kernel, {
        path: '/tmp/spin-threads',
        rlimits: { [RLIMIT_CPU]: { cur: 1n, max: 2n } },
        timeoutMs: 4000,
      });
      const dt2 = performance.now() - t1;
      assert.equal(r2.signal, SIG.XCPU, `expected SIGXCPU, got signal ${r2.signal} after ${Math.round(dt2)} ms`);
      assert.ok(dt2 < 3000, `expected RLIMIT_CPU kill well before timeout, took ${Math.round(dt2)} ms`);
    } finally {
      await box.shutdown();
    }
  });

  it('enforces command cpuMs limit when a forked child spins in start', async () => {
    const { box, kernel } = bootH5Box();
    try {
      kernel.writeFile('/tmp/spin-fork', START_SPIN_FORK, 0o755);
      const t0 = performance.now();
      const r = await box.exec(['/tmp/spin-fork'], { limits: { cpuMs: 250 }, timeoutMs: 3000 });
      const elapsed = performance.now() - t0;
      assert.equal(r.timedOut, false, `timed out after ${Math.round(elapsed)} ms: ${JSON.stringify(r)}`);
      assert.equal(r.signal, 'SIGKILL', `got ${JSON.stringify(r)} after ${Math.round(elapsed)} ms`);
      assert.ok(r.limitsHit.some((h) => h.kind === 'cpu'), JSON.stringify(r.limitsHit));
      assert.ok(elapsed < 2000, `expected kill well before timeout, took ${Math.round(elapsed)} ms`);
    } finally {
      await box.shutdown();
    }
  });
});
