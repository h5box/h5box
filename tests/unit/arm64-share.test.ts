// What the threads and processes that run one image share of its translations (src/arm64/cache.ts, engine.ts): a
// module is translated once and entered in the image's cache with the instructions it was made from; whoever has
// those instructions at those addresses takes it from there, and nobody else does.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import { CACHE_BYTES, CACHE_CLAIMS, CACHE_CLAIM_SLOTS, CACHE_GROW_BYTES, CACHE_INITIAL_BYTES, CACHE_TOP, RECORD_HEAD, RECORD_OWNER, cacheRecords, createCache } from '../../src/arm64/cache.ts';
import { ARENA_BYTES, instantiateCore } from '../../src/arm64/core.ts';
import { BLOCK_BYTES, Cpu, EXIT_BUDGET, EXIT_SVC } from '../../src/arm64/cpu.ts';
import { createEngine, type Engine } from '../../src/arm64/engine.ts';
import { boot, digest, interpreter, type Booted } from './arm64-machine.ts';

const CORE = new WebAssembly.Module(readFileSync(new URL('../../src/arm64/core.wasm', import.meta.url)));

const toExit = (engine: Engine): number => {
  let why = EXIT_BUDGET;
  while (why === EXIT_BUDGET) why = engine.run(1 << 20);
  return why;
};
/** The addresses the records of a cache were asked for (a record's first region), in the order they were entered. */
const asked = (cache: SharedArrayBuffer): number[] => cacheRecords(cache).map((at) => new Int32Array(cache)[(at >> 2) + RECORD_HEAD]);

for (const name of ['compute', 'flow', 'float']) {
  describe(`arm64 engine: ${name} is translated once for every process that runs it`, () => {
    const reference = boot(name);
    interpreter(instantiateCore(CORE, reference.memory, reference.block), reference.cpu, reference.block)(100_000_000);
    const cache = createCache(reference.image.text[0], reference.image.text[1]);
    /** A process of its own (its memory), with the image's cache; `arenas` counts how often it asks for a translator's memory. */
    const process = (options: object = {}): { m: Booted; engine: Engine; arenas: number[] } => {
      const m = boot(name);
      const arenas: number[] = [];
      const arena = (): number => arenas.push(1) && m.arena;
      return { m, arenas, engine: createEngine(m.cpu, { memory: m.memory, state: m.block, core: instantiateCore(CORE, m.memory, m.block), jit: true, arena, cache, ...options }) };
    };
    let records = 0;
    /** The modules of the records, as the first process told of them (what the kernel keeps: loader.ts keepArm64Module). */
    const modules = new Map<number, WebAssembly.Module>();

    it('the first process translates, and enters what it translates, and tells of each module it entered', () => {
      const { m, engine } = process({ compiled: (record: number, module: WebAssembly.Module) => modules.set(record, module) });
      assert.equal(toExit(engine), EXIT_SVC);
      assert.equal(digest(m), digest(reference));
      assert.ok(engine.stats.regions > 2, `${engine.stats.regions} regions`);
      assert.equal(engine.stats.adopted, 0);
      records = cacheRecords(cache).length;
      assert.ok(records > 0);
      assert.equal(new Set(asked(cache)).size, records, 'no address was translated twice');
      assert.deepEqual([...modules.keys()], cacheRecords(cache).map((at) => at >> 2));
    });

    it('the second takes all of it from there: nothing is translated, and no translator\'s memory asked for', () => {
      const { m, engine, arenas } = process();
      assert.equal(toExit(engine), EXIT_SVC);
      assert.equal(digest(m), digest(reference));
      assert.ok(engine.stats.regions > 2, `${engine.stats.regions} regions`);
      assert.equal(engine.stats.adopted, engine.stats.regions);
      assert.equal(engine.stats.compiled, records, 'each module compiled once');
      assert.equal(arenas.length, 0);
      assert.equal(cacheRecords(cache).length, records);
      assert.ok(engine.stats.translated > m.cpu.count * 0.5, `${engine.stats.translated} of ${m.cpu.count} instructions translated`);
    });

    it('one given the modules compiles none: it instantiates those', () => {
      const told: number[] = [];
      const { m, engine } = process({ modules: new Map(modules), compiled: (record: number) => told.push(record) });
      assert.equal(toExit(engine), EXIT_SVC);
      assert.equal(digest(m), digest(reference));
      assert.equal(engine.stats.adopted, engine.stats.regions);
      assert.equal(engine.stats.compiled, 0);
      assert.deepEqual(told, []);
    });

    it('so does one that stops every few instructions, and one that would translate at the first arrival', () => {
      for (const [threshold, slice] of [
        [400, 997],
        [1, 1 << 20],
      ]) {
        const { m, engine } = process({ threshold });
        let why = EXIT_BUDGET;
        while (why === EXIT_BUDGET) why = engine.run(slice);
        assert.equal(why, EXIT_SVC);
        assert.equal(digest(m), digest(reference));
        // The second translates what it comes to first itself, and takes what the cache already has.
        assert.ok(engine.stats.adopted > 0, `${engine.stats.adopted} regions taken`);
      }
    });

    it('a forked child (the same memory and block, a new instance of the core) goes on with what the cache has', () => {
      const { m, engine } = process();
      assert.equal(engine.run(200_000), EXIT_BUDGET);
      const child = createEngine(m.cpu, { memory: m.memory, state: m.block, core: instantiateCore(CORE, m.memory, m.block), jit: true, arena: () => m.arena, cache });
      assert.equal(toExit(child), EXIT_SVC);
      assert.equal(digest(m), digest(reference));
      assert.equal(child.stats.adopted, child.stats.regions);
    });
  });
}

describe('arm64 engine: a translation is used only where the code is what it was made from', () => {
  // loop: bl f; add x1, x1, x0; subs x2, x2, #1; b.ne loop; svc #0, and f: mov x0, #n; ret
  const PC = 0x900000;
  const F = PC + 0x100;
  const LOOP = [0x94000040, 0x8b000021, 0xf1000442, 0x54ffffa1, 0xd4000001];
  const f = (n: number): number[] => [0xd2800000 | (n << 5), 0xd65f03c0];
  const BLOCKS = 0x100000;
  const ARENAS = 0x400000;
  const TURNS = 3000n;

  /** A memory with the loop in it and room for four threads' blocks and arenas: a process. */
  class Proc {
    readonly memory = new WebAssembly.Memory({ initial: 0x910000 >> 16, maximum: 0x910000 >> 16, shared: true });
    readonly dv = new DataView(this.memory.buffer);
    readonly cpus: Cpu[] = [];
    readonly arenas = [0, 0, 0, 0];
    constructor(n: number) {
      this.put(PC, LOOP);
      this.put(F, f(n));
    }
    put(at: number, words: number[]): void {
      words.forEach((w, i) => this.dv.setUint32(at + 4 * i, w, true));
    }
    state(k: number): number {
      return BLOCKS + k * 2 * BLOCK_BYTES;
    }
    /** Thread `k`, at the loop's start with `TURNS` to go. */
    cpu(k: number): Cpu {
      const cpu = (this.cpus[k] ??= new Cpu(() => this.memory.buffer, this.state(k)));
      for (let i = 0; i < 32; i++) cpu.x[i] = 0n;
      cpu.x[2] = TURNS;
      cpu.nzcv = 0;
      cpu.exclAddress = -1;
      cpu.pc = PC;
      return cpu;
    }
    engine(k: number, cache: SharedArrayBuffer | undefined, options: object = {}): Engine {
      const arena = (): number => {
        this.arenas[k]++;
        return ARENAS + k * ARENA_BYTES;
      };
      return createEngine(this.cpu(k), { memory: this.memory, state: this.state(k), core: instantiateCore(CORE, this.memory, this.state(k)), jit: true, arena, threshold: 1, cache, ...options });
    }
  }
  const image = (): SharedArrayBuffer => createCache(PC, PC + 0x1000);

  it('another thread of the process takes what the first translated', () => {
    const p = new Proc(1);
    const cache = image();
    const a = p.engine(0, cache);
    assert.equal(a.run(1 << 24), EXIT_SVC);
    assert.equal(p.cpus[0].x[1], TURNS);
    assert.equal(a.stats.adopted, 0);
    const records = cacheRecords(cache).length;
    assert.ok(records > 0);
    const b = p.engine(1, cache);
    assert.equal(b.run(1 << 24), EXIT_SVC);
    assert.equal(p.cpus[1].x[1], TURNS);
    assert.ok(b.stats.regions > 0);
    assert.equal(b.stats.adopted, b.stats.regions);
    assert.ok(b.stats.translated > Number(TURNS) * 5, `${b.stats.translated} instructions translated`);
    assert.equal(p.arenas[1], 0);
    assert.equal(cacheRecords(cache).length, records);
  });

  it('a new process takes what the cache has at an address\'s first arrivals, not once one of its own is hot', () => {
    const cache = image();
    assert.equal(new Proc(1).engine(0, cache).run(1 << 24), EXIT_SVC);
    // A hundred turns: no address of the loop arrives the thousand times (HOT) that would have it translated.
    const p = new Proc(1);
    const b = p.engine(0, cache, { threshold: undefined });
    p.cpus[0].x[2] = 100n;
    assert.equal(b.run(1 << 24), EXIT_SVC);
    assert.equal(p.cpus[0].x[1], 100n);
    assert.ok(b.stats.adopted > 0, `${b.stats.adopted} regions taken`);
    assert.equal(b.stats.adopted, b.stats.regions);
  });

  it('a process whose code differs there translates its own, which the next like it takes; a third version is kept to itself', () => {
    const cache = image();
    const run = (n: number): Engine => {
      const p = new Proc(n);
      const engine = p.engine(0, cache);
      assert.equal(engine.run(1 << 24), EXIT_SVC);
      assert.equal(p.cpus[0].x[1], TURNS * BigInt(n), `f returns ${n}`);
      return engine;
    };
    const first = run(1);
    const records = cacheRecords(cache).length;
    assert.equal(first.stats.adopted, 0);
    // The loop is the same and is taken; f is not, and what the cache has of it is not used.
    const second = run(2);
    assert.ok(second.stats.adopted > 0, 'the loop');
    assert.ok(second.stats.adopted < second.stats.regions, 'f');
    const more = cacheRecords(cache).length;
    assert.ok(more > records, 'the other f is entered too');
    for (const n of [2, 1]) {
      const again = run(n);
      assert.equal(again.stats.adopted, again.stats.regions, `f returns ${n}: all of it from the cache`);
    }
    assert.equal(cacheRecords(cache).length, more);
    const third = run(3);
    assert.ok(third.stats.adopted < third.stats.regions);
    assert.equal(cacheRecords(cache).length, more, 'two versions of an address are entered, no more');
  });

  it('a module taken from the cache goes when its code changes, like one translated here', () => {
    const cache = image();
    assert.equal(new Proc(1).engine(0, cache).run(1 << 24), EXIT_SVC);
    // Another process: nothing in it has translated anything, all it runs is from the cache.
    const p = new Proc(1);
    const b = p.engine(1, cache);
    assert.equal(b.run(600), EXIT_BUDGET);
    assert.equal(b.stats.adopted, b.stats.regions);
    assert.equal(p.arenas[1], 0);
    const [turns, sum] = [p.cpus[1].x[2], p.cpus[1].x[1]];
    // f returns 5 from now on.
    p.put(F, f(5));
    b.invalidate(F, 8);
    assert.equal(b.run(1 << 24), EXIT_SVC);
    // The call under way when the run stopped may have been in f already.
    const rest = p.cpus[1].x[1] - sum;
    assert.ok(rest === turns * 5n || rest === turns * 5n - 4n, `${rest} added in ${turns} turns`);
    assert.ok(b.stats.adopted < b.stats.regions, 'f was translated here');
  });

  it('code outside the image is each thread\'s own', () => {
    const p = new Proc(1);
    const cache = createCache(PC + 0x200, PC + 0x1000);
    const a = p.engine(0, cache);
    assert.equal(a.run(1 << 24), EXIT_SVC);
    assert.ok(a.stats.regions > 0);
    assert.equal(cacheRecords(cache).length, 0);
    // A region with code on both sides of the image's bounds is not entered either (the one where f returns to
    // reaches from the loop's start to its end).
    const half = createCache(PC + 4, PC + 12);
    assert.equal(p.engine(1, half).run(1 << 24), EXIT_SVC);
    assert.equal(cacheRecords(half).length, 0);
  });

  it('a full cache takes no more, and everything runs as before', () => {
    const cache = image();
    const words = new Int32Array(cache);
    words[CACHE_TOP] = cache.maxByteLength - 64;
    for (const k of [0, 1]) {
      const p = new Proc(1);
      const engine = p.engine(k, cache);
      assert.equal(engine.run(1 << 24), EXIT_SVC);
      assert.equal(p.cpus[k].x[1], TURNS);
      assert.equal(engine.stats.adopted, 0);
    }
    assert.equal(cacheRecords(cache).length, 0);
    assert.equal(words[CACHE_TOP], cache.maxByteLength - 64);
    assert.equal(cache.byteLength, CACHE_INITIAL_BYTES, 'not grown for what it could not take');
  });

  it('a process that has had another thread enters its records under its tag: its threads take them, other processes and the kernel do not', () => {
    // Another thread of it may have written to its memory while the translator worked there (cache.ts).
    const cache = image();
    const owners = (): number[] => cacheRecords(cache).map((at) => new Int32Array(cache)[(at >> 2) + RECORD_OWNER]);
    const told: number[] = [];
    const p = new Proc(1);
    const a = p.engine(0, cache, { tag: 7, threaded: () => true, compiled: (r: number) => told.push(r) });
    assert.equal(a.run(1 << 24), EXIT_SVC);
    assert.ok(owners().length > 0);
    assert.deepEqual(new Set(owners()), new Set([7]));
    assert.equal(told.length, 0, 'the kernel keeps none of them');
    const b = p.engine(1, cache, { tag: 7, threaded: () => true });
    assert.equal(b.run(1 << 24), EXIT_SVC);
    assert.equal(b.stats.adopted, b.stats.regions);
    assert.equal(p.arenas[1], 0);
    // Another process, of one thread, translates its own, which are everyone's: a third takes those.
    const records = owners().length;
    const q = new Proc(1);
    const c = q.engine(0, cache, { tag: 9, compiled: (r: number) => told.push(r) });
    assert.equal(c.run(1 << 24), EXIT_SVC);
    assert.equal(q.cpus[0].x[1], TURNS);
    assert.equal(c.stats.adopted, 0);
    assert.deepEqual(owners().slice(records), Array(owners().length - records).fill(0));
    assert.equal(told.length, owners().length - records);
    const d = new Proc(1).engine(0, cache, { tag: 11, threaded: () => true });
    assert.equal(d.run(1 << 24), EXIT_SVC);
    assert.equal(d.stats.adopted, d.stats.regions);
    // One that started a thread after it translated: what it translated before is everyone's, what after its own.
    let threaded = false;
    const cache2 = image();
    const r = new Proc(1);
    r.engine(0, cache2, { tag: 5, threaded: () => threaded }).run(1 << 24);
    threaded = true;
    r.put(PC + 0x200, LOOP.map((w, i) => (i === 0 ? 0x94000000 | (((F - (PC + 0x200)) >> 2) & 0x3ffffff) : w)));
    const e = r.engine(1, cache2, { tag: 5, threaded: () => threaded, threshold: 1 });
    r.cpus[1].pc = PC + 0x200;
    assert.equal(e.run(1 << 24), EXIT_SVC);
    const both = cacheRecords(cache2).map((at) => new Int32Array(cache2)[(at >> 2) + RECORD_OWNER]);
    assert.ok(both.includes(0) && both.includes(5), both.join(' '));
  });

  it('records of a process that has had another thread take at most half of the cache', () => {
    for (const [threaded, entered] of [
      [true, false],
      [false, true],
    ] as const) {
      const cache = image();
      new Int32Array(cache)[CACHE_TOP] = cache.maxByteLength / 2 - 64;
      const p = new Proc(1);
      assert.equal(p.engine(0, cache, { tag: 3, threaded: () => threaded }).run(1 << 24), EXIT_SVC);
      assert.equal(p.cpus[0].x[1], TURNS);
      assert.equal(cacheRecords(cache).length > 0, entered);
    }
  });

  it('a cache starts small and grows as records come, by steps, as far as CACHE_BYTES', () => {
    const cache = image();
    assert.ok(cache.growable);
    assert.equal(cache.byteLength, CACHE_INITIAL_BYTES);
    assert.equal(cache.maxByteLength, CACHE_BYTES);
    const words = new Int32Array(cache);
    // The next record lies past what the buffer has: whoever enters it grows the buffer to hold it.
    words[CACHE_TOP] = cache.byteLength - 16;
    const p = new Proc(1);
    assert.equal(p.engine(0, cache).run(1 << 24), EXIT_SVC);
    assert.ok(cacheRecords(cache).length > 0);
    assert.equal(cache.byteLength, Math.ceil(words[CACHE_TOP] / CACHE_GROW_BYTES) * CACHE_GROW_BYTES, 'to whole steps');
    assert.ok(cache.byteLength > CACHE_INITIAL_BYTES);
    assert.ok(words[CACHE_TOP] <= cache.byteLength);
    // Another process takes them from there.
    const q = new Proc(1);
    const engine = q.engine(1, cache);
    assert.equal(engine.run(1 << 24), EXIT_SVC);
    assert.equal(q.cpus[1].x[1], TURNS);
    assert.equal(engine.stats.adopted, engine.stats.regions);
  });

  it('an address claimed by a worker that was ended is translated after a moment, and the claim taken back', () => {
    const cache = image();
    const words = new Int32Array(cache);
    const claim = CACHE_CLAIMS + ((PC >>> 2) & (CACHE_CLAIM_SLOTS - 1));
    words[claim] = PC;
    const p = new Proc(1);
    const engine = p.engine(0, cache);
    const before = performance.now();
    assert.equal(engine.run(1 << 24), EXIT_SVC);
    assert.ok(performance.now() - before >= 50, 'it waited for the claim');
    assert.equal(p.cpus[0].x[1], TURNS);
    assert.equal(words[claim], 0);
    assert.ok(asked(cache).includes(PC));
  });

  it('four threads that come to the same code together translate it once between them', async () => {
    // Without a cache a thread translates three modules of this code: the loop's start, f, and where f returns to.
    const alone = new Proc(1);
    const single = alone.engine(0, undefined);
    assert.equal(single.run(1 << 24), EXIT_SVC);
    const modules = single.stats.regions;

    for (let round = 0; round < 5; round++) {
      const p = new Proc(1);
      const cache = image();
      // Every other round the records lie past what the buffer has: the threads grow it, and take from one another
      // what lies in what another grew.
      if (round % 2 === 1) new Int32Array(cache)[CACHE_TOP] = cache.byteLength - 16;
      const GATE = 0x8f0000;
      const workers = [0, 1, 2, 3].map((k) => {
        p.cpu(k).x[2] = 200000n;
        return new Worker(new URL('./arm64-thread.ts', import.meta.url), {
          workerData: { memory: p.memory, module: CORE, state: p.state(k), arena: ARENAS + k * ARENA_BYTES, pc: PC, signal: GATE + 8 + 4 * k, warm: 1 << 28, budget: 1 << 28, cache, gate: GATE },
        });
      });
      try {
        const done = workers.map(
          (worker) =>
            new Promise<{ runs: number[]; x1: bigint; regions: number; adopted: number }>((resolve, reject) => {
              worker.once('message', resolve);
              worker.once('error', reject);
              setTimeout(() => reject(new Error('a thread never came to the svc')), 60000).unref();
            }),
        );
        await Promise.all(workers.map((worker) => new Promise((resolve) => worker.once('online', resolve))));
        const gate = new Int32Array(p.memory.buffer, GATE, 1);
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        const results = await Promise.all(done);
        for (const r of results) {
          assert.deepEqual(r.runs, [EXIT_SVC]);
          assert.equal(r.x1, 200000n);
          assert.equal(r.regions, modules);
        }
        // Each address was translated by the thread that came to it first, and by no other.
        assert.equal(results.reduce((n, r) => n + r.regions - r.adopted, 0), modules, `round ${round}: regions translated by the four`);
        assert.equal(new Set(asked(cache)).size, cacheRecords(cache).length);
        assert.equal(cacheRecords(cache).length, modules);
      } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
      }
    }
  });
});

describe('arm64 engine: what the translator left in the arena is checked before it becomes a record', () => {
  // The arena is the process's memory: one of its threads can write the header between the translation and the copy.
  for (const [what, word, value] of [
    ['regions', 1, -1],
    ['regions past the most', 1, 17],
    ['instruction words', 3, 1 << 30],
  ] as const) {
    it(`forged ${what}: the thread interprets, and nothing goes to the image's cache`, () => {
      const reference = boot('compute');
      interpreter(instantiateCore(CORE, reference.memory, reference.block), reference.cpu, reference.block)(100_000_000);
      const m = boot('compute');
      const cache = createCache(m.image.text[0], m.image.text[1]);
      const real = instantiateCore(CORE, m.memory, m.block);
      const core = {
        ...real,
        core_translate: (...args: Parameters<typeof real.core_translate>): number => {
          const length = real.core_translate(...args);
          if (length > 0) new Int32Array(m.memory.buffer, m.arena, 4)[word] = value;
          return length;
        },
      };
      const engine = createEngine(m.cpu, { memory: m.memory, state: m.block, core, jit: true, arena: () => m.arena, threshold: 1, cache });
      assert.equal(toExit(engine), EXIT_SVC);
      assert.equal(digest(m), digest(reference));
      assert.equal(engine.stats.regions, 0);
      assert.deepEqual(cacheRecords(cache), []);
    });
  }
});
