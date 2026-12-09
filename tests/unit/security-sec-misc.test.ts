// Regression tests for kernel security review fixes (K11 wasm, K18).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseWasm, prepareModule, WasmFormatError } from '../../src/wasm/module.ts';
import { EpollFile } from '../../src/kernel/epoll.ts';
import { Pipe, PipeEnd } from '../../src/kernel/pipe.ts';
import { EPOLLIN, EPOLLOUT, EPOLLET, EPOLLONESHOT, EPOLL_CTL_ADD, EPOLL_CTL_DEL, EPOLL_CTL_MOD, O_RDONLY, O_WRONLY, POLLIN } from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { pageScreens } from '../../src/api/display.ts';
import type { WorkerLink } from '../../src/api/link.ts';
import { OPS } from '../../src/gpu/commands.ts';
import { GlesContext } from '../../src/gpu/gles.ts';
import type { ToGpu } from '../../src/gpu/protocol.ts';
import { loseRing, RingReader, RingWriter } from '../../src/gpu/ring.ts';
import { GpuSession as WorkerGpuSession } from '../../src/gpu/session.ts';
import { Gpu } from '../../src/kernel/gpu.ts';
import type { Kernel } from '../../src/kernel/kernel.ts';
import { Mm } from '../../src/kernel/mm.ts';
import type { Process } from '../../src/kernel/task.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function leb(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
}

function sec(id: number, body: Uint8Array | number[]): Uint8Array {
  const payload = body instanceof Uint8Array ? body : Uint8Array.from(body);
  const head = Uint8Array.from([id, ...leb(payload.length)]);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head, 0);
  out.set(payload, head.length);
  return out;
}

function wasm(...sections: Uint8Array[]): Uint8Array {
  const header = Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  let total = header.length;
  for (const s of sections) total += s.length;
  const out = new Uint8Array(total);
  out.set(header, 0);
  let off = header.length;
  for (const s of sections) {
    out.set(s, off);
    off += s.length;
  }
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Builds a Wasm module with a memory, `g` mutable globals, and `e` function exports (like kernel-repro/proc-quad). */
function quadModule(g: number, e: number): Uint8Array {
  const types = sec(1, [1, 0x60, 0, 0]);
  const funcs = sec(3, [1, 0]);
  const mem = sec(5, [1, 0, 1]);
  const gBody = new Uint8Array(g * 5);
  for (let i = 0; i < g; i++) gBody.set([0x7f, 0x01, 0x41, 0x00, 0x0b], i * 5);
  const globals = sec(6, concatBytes(Uint8Array.from(leb(g)), gBody));
  const eBody = new Uint8Array(e * 4);
  for (let i = 0; i < e; i++) eBody.set([1, 0x78, 0x00, 0x00], i * 4);
  const exports = sec(7, concatBytes(Uint8Array.from(leb(e)), eBody));
  const code = sec(10, [1, 2, 0, 0x0b]);
  return wasm(types, funcs, mem, globals, exports, code);
}

describe('K11 (wasm): linear-time rewriting and V8 section limits', () => {
  it('rewrites a module with 40,000 mutable globals and 40,000 exports in linear time', () => {
    const mod = quadModule(40_000, 40_000);
    const t0 = performance.now();
    const prepared = prepareModule(mod);
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 500, `prepareModule took ${Math.round(elapsed)} ms (expected < 500 ms, quadratic bug)`);
    assert.equal(prepared.globalExports.length, 40_000);
    assert.equal(prepared.info.exports.length, 80_000);
  });

  it('rejects modules whose section counts exceed V8 limits before decoding or rewriting', () => {
    // Declared counts exceeding V8 limits with minimal bodies: must be rejected immediately.
    const cases: [string, Uint8Array][] = [
      ['types > 1,000,000', wasm(sec(1, leb(1_000_001)))],
      ['params > 1,000', wasm(sec(1, [1, 0x60, ...leb(1_001)]))],
      ['results > 1,000', wasm(sec(1, [1, 0x60, 0, ...leb(1_001)]))],
      ['imports > 100,000', wasm(sec(2, leb(100_001)))],
      ['functions > 1,000,000', wasm(sec(3, leb(1_000_001)))],
      ['tables > 100,000', wasm(sec(4, leb(100_001)))],
      ['globals > 1,000,000', wasm(sec(6, leb(1_000_001)))],
      ['exports > 100,000', wasm(sec(7, leb(100_001)))],
      ['elements > 100,000', wasm(sec(9, leb(100_001)))],
      ['code > 1,000,000', wasm(sec(10, leb(1_000_001)))],
      ['data segments > 100,000', wasm(sec(11, leb(100_001)))],
      ['data count > 100,000', wasm(sec(12, leb(100_001)))],
      ['tags > 1,000,000', wasm(sec(13, leb(1_000_001)))],
      ['duplicate export section', wasm(sec(7, [0]), sec(7, [0]))],
    ];
    for (const [label, bytes] of cases) {
      assert.throws(() => parseWasm(bytes), (err: unknown) => err instanceof WasmFormatError && /limit|duplicate/i.test(err.message), label);
    }

    // Rewritten module whose added mutable-global exports would push total exports past V8's 100,000 limit.
    const tooManyExports = quadModule(60_000, 50_000);
    assert.throws(
      () => prepareModule(tooManyExports),
      (err: unknown) => err instanceof WasmFormatError && /limit/i.test(err.message),
      'rewritten exports > 100,000',
    );
  });

  it('prepared WasmInfo matches re-parsing the rewritten bytes and handles existing programs', () => {
    // Module with one already-exported mutable global and one unexported mutable global.
    const types = sec(1, [1, 0x60, 0, 0]);
    const funcs = sec(3, [1, 0]);
    const tables = sec(4, [1, 0x70, 0, 1]);
    const mem = sec(5, [1, 0, 1]);
    const globals = sec(6, [
      2,
      0x7f, 0x01, 0x41, 0x00, 0x0b, // global 0: mutable i32 (already exported as "g0")
      0x7f, 0x01, 0x41, 0x01, 0x0b, // global 1: mutable i32 (not exported)
    ]);
    const exports = sec(7, [1, 2, 0x67, 0x30, 0x03, 0x00]); // export "g0" global 0
    const code = sec(10, [1, 2, 0, 0x0b]);
    const prepared = prepareModule(wasm(types, funcs, tables, mem, globals, exports, code));
    assert.deepEqual(prepared.globalExports.map((g) => [g.index, g.name]), [
      [0, 'g0'],
      [1, '__h5box_global_1'],
    ]);
    assert.deepEqual(prepared.info, parseWasm(prepared.bytes));

    // Check built-in test programs and userland binaries.
    for (const dir of [path.join(ROOT, 'tests/programs/bin'), path.join(ROOT, 'userland/bin')]) {
      for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.wasm'))) {
        const bytes = new Uint8Array(fs.readFileSync(path.join(dir, name)));
        const p = prepareModule(bytes);
        assert.deepEqual(p.info, parseWasm(p.bytes), name);
      }
    }
  });
});

describe('K11 (epoll): ready list and nesting path limits', () => {
  const newEp = (): EpollFile => {
    const ep = new EpollFile();
    ep.ref();
    return ep;
  };
  const newPipe = (): [PipeEnd, PipeEnd] => {
    const pipe = new Pipe();
    const r = new PipeEnd(pipe, O_RDONLY, () => {});
    const w = new PipeEnd(pipe, O_WRONLY, () => {});
    r.ref();
    w.ref();
    return [r, w];
  };

  it('does not stall on a 5-level width-100 nested epoll DAG during build or wait', () => {
    const W = 100;
    const lv: EpollFile[][] = [];
    for (let l = 0; l < 5; l++) {
      const count = l === 0 ? 1 : W;
      lv.push(Array.from({ length: count }, () => newEp()));
    }
    try {
      const tBuild = performance.now();
      for (let l = 3; l >= 0; l--) {
        for (let i = 0; i < lv[l].length; i++) {
          for (let j = 0; j < lv[l + 1].length; j++) {
            lv[l][i].ctl(EPOLL_CTL_ADD, j + 10, lv[l + 1][j], EPOLLIN, 0n);
          }
        }
      }
      const buildMs = performance.now() - tBuild;
      const tWait = performance.now();
      for (let k = 0; k < 5; k++) {
        assert.deepEqual(lv[0][0].collect(4), []);
        assert.equal(lv[0][0].poll(), 0);
      }
      const waitMs = performance.now() - tWait;
      assert.ok(buildMs < 500, `DAG build took ${Math.round(buildMs)} ms (expected < 500 ms)`);
      assert.ok(waitMs < 50, `5x collect+poll on empty DAG took ${Math.round(waitMs)} ms (expected < 50 ms)`);
    } finally {
      for (const row of lv) for (const ep of row) ep.unref();
    }
  });

  it('enforces Linux path limits [1000, 500, 100, 50, 10] on nested leaf files', () => {
    // 0-hop (flat): > 1000 direct epolls allowed, as on Linux.
    {
      const [r, w] = newPipe();
      const eps: EpollFile[] = [];
      try {
        for (let i = 0; i < 1050; i++) {
          const ep = newEp();
          ep.ctl(EPOLL_CTL_ADD, 1, r, EPOLLIN, 0n);
          eps.push(ep);
        }
      } finally {
        for (const ep of eps) ep.unref();
        r.unref();
        w.unref();
      }
    }

    // 1..4 epoll-in-epoll hops: limits 500, 100, 50, 10 (EINVAL on the next add).
    for (const [hops, limit] of [[1, 500], [2, 100], [3, 50], [4, 10]] as const) {
      const [r, w] = newPipe();
      const chain = Array.from({ length: hops }, () => newEp());
      const tops: EpollFile[] = [];
      try {
        chain[0].ctl(EPOLL_CTL_ADD, 1, r, EPOLLIN, 0n);
        for (let k = 1; k < hops; k++) chain[k].ctl(EPOLL_CTL_ADD, 1, chain[k - 1], EPOLLIN, 0n);
        for (let i = 0; i < limit; i++) {
          const top = newEp();
          top.ctl(EPOLL_CTL_ADD, 1, chain[hops - 1], EPOLLIN, 0n);
          tops.push(top);
        }
        const extra = newEp();
        tops.push(extra);
        assert.throws(
          () => extra.ctl(EPOLL_CTL_ADD, 1, chain[hops - 1], EPOLLIN, 0n),
          (err: unknown) => err instanceof KError && err.errno === E.INVAL,
          `${hops}-hop nested leaf should fail with EINVAL after ${limit}`,
        );
      } finally {
        for (const ep of tops) ep.unref();
        for (const ep of chain) ep.unref();
        r.unref();
        w.unref();
      }
    }

    // Adding a leaf AFTER building an empty wide DAG fails immediately with EINVAL.
    {
      const W = 20;
      const lv = Array.from({ length: 5 }, (_, l) => Array.from({ length: l === 0 ? 1 : W }, () => newEp()));
      const [r, w] = newPipe();
      try {
        for (let l = 3; l >= 0; l--) {
          for (let i = 0; i < lv[l].length; i++) {
            for (let j = 0; j < lv[l + 1].length; j++) {
              lv[l][i].ctl(EPOLL_CTL_ADD, j + 10, lv[l + 1][j], EPOLLIN, 0n);
            }
          }
        }
        assert.throws(
          () => lv[4][0].ctl(EPOLL_CTL_ADD, 1, r, EPOLLIN, 0n),
          (err: unknown) => err instanceof KError && err.errno === E.INVAL,
        );
      } finally {
        r.unref();
        w.unref();
        for (const row of lv) for (const ep of row) ep.unref();
      }
    }
  });

  it('preserves nested readiness, level/edge/oneshot, and round-robin fairness with the ready list', async () => {
    const inner = newEp();
    const outer = newEp();
    const [r1, w1] = newPipe();
    const [r2, w2] = newPipe();
    const [r3, w3] = newPipe();
    try {
      inner.ctl(EPOLL_CTL_ADD, 1, r1, EPOLLIN, 1n);
      inner.ctl(EPOLL_CTL_ADD, 2, r2, EPOLLIN | EPOLLET, 2n);
      inner.ctl(EPOLL_CTL_ADD, 3, r3, EPOLLIN | EPOLLONESHOT, 3n);
      outer.ctl(EPOLL_CTL_ADD, 10, inner, EPOLLIN, 10n);
      assert.deepEqual(outer.collect(8), []);
      assert.equal(outer.poll(), 0);

      // Write to all three pipes: outer becomes ready; inner reports all 3; round-robin with max=2 visits all.
      await w1.write(null, new Uint8Array([1]));
      await w2.write(null, new Uint8Array([2]));
      await w3.write(null, new Uint8Array([3]));
      assert.equal(outer.poll(), POLLIN);
      assert.deepEqual(outer.collect(8).map((e) => e.data), [10n]);

      // Drain r2 (ET) and r3 (ONESHOT) via inner.collect(2) twice: round-robin must not starve r3.
      const first = inner.collect(2);
      assert.deepEqual(first.map((e) => e.data), [1n, 2n]);
      const second = inner.collect(2);
      assert.deepEqual(second.map((e) => e.data), [3n, 1n]);

      // Now only r1 (level-triggered) remains ready; r2's edge was spent and r3 is disabled.
      assert.deepEqual(inner.collect(8).map((e) => e.data), [1n]);
      assert.equal(outer.poll(), POLLIN);

      // Draining r1 clears both inner and outer ready lists.
      await r1.read(null, 1);
      assert.deepEqual(outer.collect(8), []);
      assert.equal(outer.poll(), 0);
      assert.deepEqual(inner.collect(8), []);

      // A new write to r2 triggers an edge again; a new write to r3 stays disabled until EPOLL_CTL_MOD.
      await w2.write(null, new Uint8Array([4]));
      await w3.write(null, new Uint8Array([5]));
      assert.equal(outer.poll(), POLLIN);
      assert.deepEqual(inner.collect(8).map((e) => e.data), [2n]);
      assert.deepEqual(outer.collect(8), []);

      // Re-arming r3 with EPOLL_CTL_MOD makes it ready immediately (still has unread data).
      inner.ctl(EPOLL_CTL_MOD, 3, r3, EPOLLIN | EPOLLONESHOT, 33n);
      assert.equal(outer.poll(), POLLIN);
      assert.deepEqual(inner.collect(8).map((e) => e.data), [33n]);

      // EPOLL_CTL_DEL of a ready item clears readiness.
      inner.ctl(EPOLL_CTL_ADD, 4, w1, EPOLLOUT, 4n);
      assert.equal(outer.poll(), POLLIN);
      inner.ctl(EPOLL_CTL_DEL, 4, w1, 0, 0n);
      assert.equal(outer.poll(), 0);
    } finally {
      outer.unref();
      inner.unref();
      r1.unref(); w1.unref();
      r2.unref(); w2.unref();
      r3.unref(); w3.unref();
    }
  });

  it('maintains cycle, depth, and leaf-presence invariants across top-down builds and deletions', () => {
    // Top-down build of 5-level width-50 DAG stays fast and rejects depth 5 and cycles with ELOOP.
    const W = 50;
    const lv = Array.from({ length: 5 }, (_, l) => Array.from({ length: l === 0 ? 1 : W }, () => newEp()));
    const extra = newEp();
    const [r, w] = newPipe();
    try {
      const t0 = performance.now();
      for (let l = 0; l < 4; l++) {
        for (let i = 0; i < lv[l].length; i++) {
          for (let j = 0; j < lv[l + 1].length; j++) {
            lv[l][i].ctl(EPOLL_CTL_ADD, j + 10, lv[l + 1][j], EPOLLIN, 0n);
          }
        }
      }
      assert.ok(performance.now() - t0 < 500, 'top-down DAG build stalled');
      assert.throws(() => lv[4][0].ctl(EPOLL_CTL_ADD, 1, extra, EPOLLIN, 0n), (e: unknown) => e instanceof KError && e.errno === E.LOOP);
      assert.throws(() => extra.ctl(EPOLL_CTL_ADD, 1, lv[0][0], EPOLLIN, 0n), (e: unknown) => e instanceof KError && e.errno === E.LOOP);
      assert.throws(() => lv[1][0].ctl(EPOLL_CTL_ADD, 1, lv[0][0], EPOLLIN, 0n), (e: unknown) => e instanceof KError && e.errno === E.LOOP);
      assert.throws(() => lv[2][0].ctl(EPOLL_CTL_ADD, 1, lv[0][0], EPOLLIN, 0n), (e: unknown) => e instanceof KError && e.errno === E.LOOP);

      // Deleting the chain link lowers height so a formerly depth-5 edge succeeds.
      const c = Array.from({ length: 6 }, () => newEp());
      try {
        for (let i = 0; i < 4; i++) c[i].ctl(EPOLL_CTL_ADD, 1, c[i + 1], EPOLLIN, 0n);
        assert.throws(() => c[4].ctl(EPOLL_CTL_ADD, 1, c[5], EPOLLIN, 0n), (e: unknown) => e instanceof KError && e.errno === E.LOOP);
        c[0].ctl(EPOLL_CTL_DEL, 1, c[1], 0, 0n);
        c[4].ctl(EPOLL_CTL_ADD, 1, c[5], EPOLLIN, 0n);
        // Deleting a leaf clears hasAnyLeaf, allowing wide nesting again.
        c[5].ctl(EPOLL_CTL_ADD, 2, r, EPOLLIN, 0n);
        assert.throws(() => lv[4][0].ctl(EPOLL_CTL_ADD, 2, r, EPOLLIN, 0n), (e: unknown) => e instanceof KError && e.errno === E.INVAL);
        c[5].ctl(EPOLL_CTL_DEL, 2, r, 0, 0n);
        assert.equal(c[1].poll(), 0);
      } finally {
        for (const ep of c) ep.unref();
      }
    } finally {
      r.unref();
      w.unref();
      extra.unref();
      for (const row of lv) for (const ep of row) ep.unref();
    }
  });
});

describe('K18 (gpu): live worker limit, serve() time budget and lost-ring preemption, error cleanup', () => {
  it('counts closing GPU workers against the 8-worker limit until each reports closed', async () => {
    const workers: { port: MessagePort; heard: ToGpu[]; close(): void }[] = [];
    const kernel = { platform: { log: () => {}, nativeWaitAsync: () => true } } as unknown as Kernel;
    const gpu = new Gpu(kernel, (port) => {
      const w = {
        port,
        heard: [] as ToGpu[],
        close: () => port.postMessage({ type: 'closed' }),
      };
      workers.push(w);
      port.onmessage = (ev: MessageEvent<ToGpu>) => {
        w.heard.push(ev.data);
        if (ev.data.type === 'start') port.postMessage({ type: 'ready', renderer: 'mock' });
        // Deliberately do NOT auto-reply 'closed' on 'close' to simulate a busy worker.
      };
    });
    const proc = (pid: number) => {
      const memory = new WebAssembly.Memory({ initial: 2, maximum: 4, shared: true });
      return { pid, memory, mm: new Mm(memory, 0, 4 * 65536) } as unknown as Process & { mm: Mm };
    };
    try {
      const procs = Array.from({ length: 10 }, (_, i) => proc(100 + i));
      for (const p of procs.slice(0, 8)) await gpu.connect(p);
      assert.equal(workers.length, 8);

      // Releasing sessions without the workers reporting 'closed' must NOT free slots.
      for (const p of procs.slice(0, 8)) gpu.release(p);
      await assert.rejects(gpu.connect(procs[8]), (err: unknown) => err instanceof KError && err.errno === E.BUSY);
      assert.equal(workers.length, 8, 'must not spawn a 9th worker while released workers have not closed');

      // Once one worker actually reports 'closed', a new connection succeeds (and stays capped at 8 live).
      workers[0].close();
      await gpu.connect(procs[8]);
      assert.equal(workers.length, 9);
      await assert.rejects(gpu.connect(procs[9]), (err: unknown) => err instanceof KError && err.errno === E.BUSY);
      assert.equal(workers.length, 9);
    } finally {
      for (const w of workers) w.port.close();
    }
  });

  it('preempts GlesContext.serve() and GpuSession.serve() on deadline and immediately on STATE_LOST', () => {
    const buf = new SharedArrayBuffer(64 << 10);
    const u8 = new Uint8Array(buf);
    const mem = { bytes: (p: number, n: number) => (p >= 0 && n >= 0 && p + n <= u8.byteLength ? u8.subarray(p, p + n) : null) };
    const writer = new RingWriter(buf, 0, 16384);
    const reader = new RingReader(buf, 0);

    // 1. Deadline preemption: 200 glFlush commands with a clock that advances 1 ms per call; deadline = 5 ms.
    let now = 0;
    let flushed = 0;
    let loseAt = -1;
    const fakeGl = {
      getSupportedExtensions: () => [],
      getError: () => 0,
      flush: () => {
        flushed++;
        now += 1;
        if (flushed === loseAt) loseRing(buf, 0);
      },
      readPixels: () => {
        flushed++;
        now += 10;
      },
    } as unknown as WebGL2RenderingContext;

    const gles = new GlesContext(fakeGl, () => {}, () => now);
    for (let i = 0; i < 200; i++) writer.put(OPS.glFlush);
    const stop1 = gles.serve(reader, mem, 5);
    assert.equal(stop1, null);
    assert.equal(gles.waiting, true, 'should signal yield when deadline is reached');
    assert.ok(flushed > 0 && flushed < 200, `expected early preemption, ran ${flushed}/200 commands`);
    assert.ok(reader.pending() > 0, 'remaining commands should stay in the ring for the next turn');

    // 2. Non-plain command (glReadPixels) checks deadline right after a single slow command.
    const w2 = new RingWriter(buf, 32768, 4096);
    const r2 = new RingReader(buf, 32768);
    for (let i = 0; i < 20; i++) w2.put(OPS.glReadPixels, [0, 0, 1, 1, 0x1908, 0x1401, 60000, 4]);
    flushed = 0;
    now = 0;
    gles.serve(r2, mem, 5);
    assert.equal(flushed, 1, 'should preempt right after a single slow glReadPixels exceeds deadline');
    assert.equal(gles.waiting, true);

    // 3. STATE_LOST preemption: when the kernel marks the ring lost mid-batch, serve() stops promptly.
    const beforeLost = flushed;
    loseAt = flushed + 16;
    const stop3 = gles.serve(reader, mem, Infinity);
    assert.equal(stop3, null);
    assert.equal(gles.waiting, false, 'lost ring stops rather than yielding');
    assert.equal(flushed - beforeLost, 16, 'must stop immediately upon seeing STATE_LOST');
    assert.equal(reader.lost, true);

    // 4. GpuSession.serve() respects deadline on non-GL (control) commands too.
    const w3 = new RingWriter(buf, 40960, 4096);
    const r3 = new RingReader(buf, 40960);
    for (let i = 0; i < 50; i++) w3.put(OPS.h5Sync);
    let sessNow = 0;
    const sess = new WorkerGpuSession(
      {
        canvas: () => ({}) as OffscreenCanvas,
        captured: () => {},
        ringError: () => {},
        log: () => {},
        now: () => (sessNow += 2),
      },
      mem,
    );
    const ring = sess.addRing(r3)!;
    assert.equal(sess.serve(ring, 5), true);
    assert.ok(sess.yields > 0, 'session should yield once deadline expires');
    assert.ok(r3.commands > 0 && r3.commands < 50, `expected early yield on control ring, ran ${r3.commands}/50`);
  });

  it('keeps errored GPU workers registered in pageScreens so remove() terminates them', () => {
    const prevWorker = globalThis.Worker;
    const created: { onmessage: ((ev: { data: unknown }) => void) | null; onerror: ((ev: unknown) => void) | null; terminated: number; postMessage(): void; terminate(): void }[] = [];
    class FakeWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      terminated = 0;
      constructor() {
        created.push(this);
      }
      postMessage(): void {}
      terminate(): void {
        this.terminated++;
      }
    }
    (globalThis as unknown as { Worker: typeof FakeWorker }).Worker = FakeWorker;
    const ch1 = new MessageChannel();
    const ch2 = new MessageChannel();
    try {
      const link = { onGpu: null } as unknown as WorkerLink;
      const host = pageScreens(link, new URL('https://example.test/dist/'));
      assert.ok(link.onGpu);
      link.onGpu!(ch1.port1);
      link.onGpu!(ch2.port1);
      assert.equal(created.length, 2);

      // Worker 0 errors (still alive in browser until terminated); worker 1 closes cleanly.
      created[0].onerror?.({});
      created[1].onmessage?.({ data: 'closed' });

      host.remove();
      assert.equal(created[0].terminated, 1, 'errored GPU worker must still be terminated on remove()');
      assert.equal(created[1].terminated, 0, 'cleanly closed GPU worker should not be retained');
    } finally {
      (globalThis as unknown as { Worker: typeof Worker }).Worker = prevWorker;
      ch1.port1.close(); ch1.port2.close();
      ch2.port1.close(); ch2.port2.close();
    }
  });
});
