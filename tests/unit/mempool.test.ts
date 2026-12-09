import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { MemoryPool, stepDown } from '../../src/kernel/mempool.ts';
import { KError } from '../../src/shared/errno.ts';
import type { Range } from '../../src/kernel/ranges.ts';

const PAGE = 65536;
const pages = (m: WebAssembly.Memory): number => m.buffer.byteLength / PAGE;
const RealMemory = WebAssembly.Memory;
/** The first `n` pages, as one range. */
const upTo = (n: number): Range[] => [{ addr: 0, len: n * PAGE }];

/** Makes `new WebAssembly.Memory` fail `count` times (Infinity: always), or whenever the maximum is above `over`. */
function failAllocations(count: number, over = Infinity): void {
  let left = count;
  (WebAssembly as { Memory: unknown }).Memory = function (desc: WebAssembly.MemoryDescriptor) {
    if (left-- > 0 || (desc.maximum ?? 0) > over) throw new RangeError('out of memories');
    return new RealMemory(desc);
  };
}

describe('memory pool', () => {
  afterEach(() => {
    (WebAssembly as { Memory: unknown }).Memory = RealMemory;
  });

  it('reuses released memories, wiped and grown as needed', async () => {
    const pool = new MemoryPool();
    const { memory: a, maxPages } = await pool.acquire(2, 64, null);
    assert.equal(maxPages, 64);
    new Uint8Array(a.buffer).fill(0xaa);
    pool.release(a, 64, true);
    const b = (await pool.acquire(4, 64, null)).memory;
    assert.equal(b, a);
    assert.equal(pages(b), 4);
    assert.ok(new Uint8Array(b.buffer).every((x) => x === 0));
    // Larger than asked is fine for a new image.
    pool.release(b, 64, true);
    const c = (await pool.acquire(1, 64, null)).memory;
    assert.equal(c, a);
    assert.equal(pages(c), 4);
    assert.deepEqual(pool.stats, { created: 1, reused: 2, pooled: 2, unsafe: 0, smaller: 0, wipedOnTake: 6 * PAGE, forkCopied: 0, forkCleared: 0 });
  });

  it('wipes released memories a slice at a time in between, and the rest when one is taken', async () => {
    const queue: (() => void)[] = [];
    const run = (n: number): void => {
      for (let i = 0; i < n && queue.length; i++) queue.shift()!();
    };
    const pool = new MemoryPool({ later: (fn) => queue.push(fn) });
    const a = (await pool.acquire(64, 1024, null)).memory; // 4 MiB: 16 slices
    const b = (await pool.acquire(2, 1024, null)).memory;
    new Uint8Array(a.buffer).fill(0xaa);
    new Uint8Array(b.buffer).fill(0xbb);
    pool.release(b, 1024, true);
    pool.release(a, 1024, true);
    assert.equal(queue.length, 1, 'one slice at a time');
    run(100);
    assert.ok(new Uint8Array(b.buffer).every((x) => x === 0), 'wiped while pooled');
    assert.ok(new Uint8Array(a.buffer).every((x) => x === 0));
    assert.equal((await pool.acquire(2, 1024, null)).memory, b);
    assert.equal((await pool.acquire(64, 1024, null)).memory, a);
    assert.equal(pool.stats.wipedOnTake, 0, 'nothing left to wipe when taken');
    // Taken partly wiped: the one with the least left to wipe, the rest of it wiped now.
    new Uint8Array(a.buffer).fill(0xaa);
    new Uint8Array(b.buffer).fill(0xbb);
    pool.release(a, 1024, true);
    run(3);
    pool.release(b, 1024, true);
    assert.equal((await pool.acquire(2, 1024, null)).memory, b);
    assert.equal(pool.stats.wipedOnTake, 2 * PAGE);
    assert.equal((await pool.acquire(2, 1024, null)).memory, a);
    assert.equal(pool.stats.wipedOnTake, 2 * PAGE + (4 << 20) - 3 * (256 << 10));
    assert.ok(new Uint8Array(a.buffer).every((x) => x === 0));
    run(100);
  });

  it('does not wipe a memory for a fork child, and says how far the parent\'s copy must overwrite or clear it', async () => {
    const queue: (() => void)[] = [];
    const pool = new MemoryPool({ later: (fn) => queue.push(fn) });
    const clean = (await pool.acquire(2, 64, null)).memory;
    const dirty = (await pool.acquire(2, 64, null)).memory;
    new Uint8Array(dirty.buffer).fill(0xaa);
    pool.release(clean, 64, true);
    while (queue.length) queue.shift()!();
    pool.release(dirty, 64, true);
    // The one not wiped yet, exactly the size asked for: never larger, and what it grew by is new.
    const got = await pool.acquire(3, 64, upTo(3));
    const child = got.memory;
    assert.equal(child, dirty);
    assert.equal(pages(child), 3);
    assert.deepEqual(got.dirty, upTo(2));
    assert.ok(new Uint8Array(child.buffer, 0, 2 * PAGE).every((x) => x === 0xaa), 'left for the copy');
    assert.ok(new Uint8Array(child.buffer, 2 * PAGE).every((x) => x === 0));
    // The wiped one stays for a new image, which takes it without wiping anything.
    assert.equal((await pool.acquire(1, 64, null)).memory, clean);
    assert.equal(pool.stats.wipedOnTake, 0);
  });

  it('wipes only the ranges its owner may have written, in between or when taken', async () => {
    const queue: (() => void)[] = [];
    const pool = new MemoryPool({ later: (fn) => queue.push(fn) });
    const a = (await pool.acquire(64, 1024, null)).memory;
    const view = new Uint8Array(a.buffer);
    // Written in two places; what lies between them was never handed out, and is left alone (a sentinel here).
    view.fill(0xaa, 0, PAGE);
    view.fill(0x55, PAGE, 40 * PAGE);
    view.fill(0xbb, 40 * PAGE, 41 * PAGE);
    pool.release(a, 1024, true, [{ addr: 0, len: PAGE }, { addr: 40 * PAGE, len: PAGE }]);
    while (queue.length) queue.shift()!();
    assert.ok(view.subarray(0, PAGE).every((x) => x === 0));
    assert.ok(view.subarray(40 * PAGE, 41 * PAGE).every((x) => x === 0));
    assert.ok(view.subarray(PAGE, 40 * PAGE).every((x) => x === 0x55), 'not written as far as the pool knows');
    view.fill(0, PAGE, 40 * PAGE);
    // Taken before it was wiped: the rest of those ranges, and nothing else, then.
    assert.equal((await pool.acquire(1, 1024, null)).memory, a);
    view.fill(0xcc, 3 * PAGE, 5 * PAGE);
    pool.release(a, 1024, true, [{ addr: 3 * PAGE, len: 2 * PAGE }]);
    queue.length = 0;
    assert.equal((await pool.acquire(1, 1024, null)).memory, a);
    assert.equal(pool.stats.wipedOnTake, 2 * PAGE);
    assert.ok(view.every((x) => x === 0));
  });

  it('gives a fork child the memory with the least to clear besides what the parent copies over it', async () => {
    const queue: (() => void)[] = [];
    const pool = new MemoryPool({ later: (fn) => queue.push(fn) });
    const low = (await pool.acquire(8, 64, null)).memory;
    const high = (await pool.acquire(8, 64, null)).memory;
    new Uint8Array(low.buffer).fill(0xaa, 0, 2 * PAGE);
    new Uint8Array(high.buffer).fill(0xbb, 6 * PAGE, 8 * PAGE);
    pool.release(low, 64, true, upTo(2));
    pool.release(high, 64, true, [{ addr: 6 * PAGE, len: 2 * PAGE }]);
    // The parent uses its first three pages: all of what is left in `low` is copied over.
    const got = await pool.acquire(8, 64, upTo(3));
    assert.equal(got.memory, low);
    assert.deepEqual(got.dirty, upTo(2));
    assert.equal((await pool.acquire(8, 64, [{ addr: 5 * PAGE, len: 3 * PAGE }])).memory, high);
  });

  it('matches the maximum, and the exact size for a fork', async () => {
    const pool = new MemoryPool();
    const small = (await pool.acquire(2, 64, null)).memory;
    const big = (await pool.acquire(6, 64, null)).memory;
    pool.release(small, 64, true);
    pool.release(big, 64, true);
    assert.notEqual((await pool.acquire(2, 128, null)).memory, small, 'another maximum');
    // Exact: the largest one that is not too large, grown to the size asked for.
    const forked = (await pool.acquire(5, 64, upTo(5))).memory;
    assert.equal(forked, small);
    assert.equal(pages(forked), 5);
    assert.notEqual((await pool.acquire(3, 64, upTo(3))).memory, big, 'too large for an exact match');
    assert.equal((await pool.acquire(1, 64, null)).memory, big);
  });

  it('never reuses a memory a thread may still run on', async () => {
    const pool = new MemoryPool();
    const a = (await pool.acquire(1, 64, null)).memory;
    pool.release(a, 64, false);
    assert.notEqual((await pool.acquire(1, 64, null)).memory, a);
    assert.equal(pool.stats.unsafe, 1);
  });

  it('stays bounded', async () => {
    const pool = new MemoryPool();
    // Over 1 GiB (LARGE_POOL_BYTES): too large even for the large-memory slots.
    const giant = (await pool.acquire(16385, 32768, null)).memory;
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => pool.acquire(1 + i, 2048, null)));
    for (const m of many) pool.release(m.memory, 2048, true);
    pool.release(giant, 32768, true);
    assert.equal(pool.stats.pooled, 12, 'over LARGE_POOL_BYTES is not kept at all');
    // At most 8 regular memories are kept; the largest went first.
    const reused: number[] = [];
    for (let i = 0; i < 8; i++) reused.push(pages((await pool.acquire(1, 2048, null)).memory));
    assert.deepEqual(reused, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(pool.stats.created, 13);
    await pool.acquire(1, 2048, null);
    assert.equal(pool.stats.created, 14);
  });

  it('reuses large (>64 MiB) memories across repeated forks and execs while staying bounded', async () => {
    const queue: (() => void)[] = [];
    const pool = new MemoryPool({ later: (fn) => queue.push(fn) });
    const bigPages = 1152; // 72 MiB (> POOL_MAX_MEMORY_BYTES)
    const live = upTo(bigPages);

    // Repeated fork of a 72 MiB process: prefers the large memory over growing a small pooled one, creating none.
    const sm = (await pool.acquire(4, 4096, null)).memory;
    const lg = (await pool.acquire(bigPages, 4096, null)).memory;
    pool.release(sm, 4096, true);
    pool.release(lg, 4096, true, live);
    const createdBefore = pool.stats.created;
    for (let i = 0; i < 40; i++) {
      const got = await pool.acquire(bigPages, 4096, live);
      assert.equal(got.memory, lg, `fork ${i} reuses the large memory instead of growing the small one`);
      pool.release(got.memory, 4096, true, live);
    }
    assert.equal(pool.stats.created, createdBefore, 'no new memories created across 40 large forks');
    assert.equal(pool.stats.reused, 40);
    // Small exec still takes the small memory without wiping the large one.
    assert.equal((await pool.acquire(2, 4096, null)).memory, sm);
    // Sequential large exec reuses the large memory already pooled and wipes its written ranges.
    new Uint8Array(lg.buffer).fill(0xaa, 0, 2 * PAGE);
    const execGot = await pool.acquire(4, 4096, null);
    assert.equal(execGot.memory, lg);
    assert.ok(new Uint8Array(lg.buffer, 0, 2 * PAGE).every((x) => x === 0), 'wiped before exec');
    // Bounded large slots: at most 2 kept, oldest evicted first so the just-exited memories stay.
    const a = (await pool.acquire(bigPages, 4096, null)).memory;
    const b = (await pool.acquire(bigPages, 4096, null)).memory;
    const c = (await pool.acquire(bigPages, 4096, null)).memory;
    pool.release(a, 4096, true, live);
    pool.release(b, 4096, true, live);
    pool.release(c, 4096, true, live);
    assert.equal((await pool.acquire(bigPages, 4096, live)).memory, c, 'most recently exited large memory first');
    assert.equal((await pool.acquire(bigPages, 4096, live)).memory, b, 'second most recent kept');
    assert.notEqual((await pool.acquire(bigPages, 4096, live)).memory, a, 'oldest large memory was evicted');
    // Total large-pool bytes capped at 1 GiB: releasing two 600 MiB memories keeps only the newest.
    const p3 = new MemoryPool();
    const big600Pages = 9600; // 600 MiB
    const reg = (await p3.acquire(2, 32768, null)).memory;
    const m1 = (await p3.acquire(big600Pages, 32768, null)).memory;
    const m2 = (await p3.acquire(big600Pages, 32768, null)).memory;
    p3.release(reg, 32768, true);
    p3.release(m1, 32768, true, upTo(big600Pages));
    p3.release(m2, 32768, true, upTo(big600Pages));
    assert.deepEqual([...p3.largeMemories()], [m2], '600 + 600 MiB > 1 GiB: oldest evicted, newest kept');
    // dropLarge() drops large slots without touching the regular pool.
    p3.dropLarge();
    assert.deepEqual([...p3.largeMemories()], []);
    assert.equal((await p3.acquire(2, 32768, null)).memory, reg);
  });

  it('keeps a large memory written only so far, and wipes only that much', async () => {
    const queue: (() => void)[] = [];
    const pool = new MemoryPool({ later: (fn) => queue.push(fn) });
    // A thread reserve grown ahead (Platform.threadReserveBytes): 80 MiB, 1 MiB of it written.
    const big = (await pool.acquire(1280, 4096, null)).memory;
    const view = new Uint8Array(big.buffer);
    view.fill(0xaa, 0, 1 << 20);
    pool.release(big, 4096, true, upTo(16));
    assert.equal(pool.stats.pooled, 1, 'kept although larger than any written all over');
    while (queue.length) queue.shift()!();
    assert.ok(view.every((x) => x === 0));
    assert.equal((await pool.acquire(1, 4096, null)).memory, big);
    view.fill(0xbb, 0, 2 << 20);
    pool.release(big, 4096, true, upTo(32));
    queue.length = 0; // not wiped in between: all of what was written, when taken
    assert.equal((await pool.acquire(1, 4096, null)).memory, big);
    assert.equal(pool.stats.wipedOnTake, 2 << 20);
    assert.ok(view.every((x) => x === 0));
    // Written all over (80 MiB): goes into the bounded large-memory slots rather than the regular pool.
    pool.release(big, 4096, true);
    assert.equal(pool.stats.pooled, 3);
    assert.deepEqual([...pool.largeMemories()], [big]);
  });

  it('routes and bounds sparsely-written memories by linear size so PROT_NONE reservations stay out of the regular pool', async () => {
    const pool = new MemoryPool();
    // 80 MiB linear memory with only 1 MiB written (>64 MiB linear): uses the large-memory slots, not the regular pool.
    const sparse80 = (await pool.acquire(1280, 32768, null)).memory;
    pool.release(sparse80, 32768, true, upTo(16));
    assert.deepEqual([...pool.largeMemories()], [sparse80], '80 MiB linear / 1 MiB written goes to large slots');
    pool.dropLarge();
    assert.deepEqual([...pool.largeMemories()], [], 'dropLarge() drops sparsely-written large memory');
    assert.notEqual((await pool.acquire(1, 32768, null)).memory, sparse80, 'not left behind in the regular pool');

    // >1 GiB linear memory with <=64 MiB written (e.g. Go PROT_NONE heap): rejected from both pools.
    const sparseGiant = (await pool.acquire(16385, 32768, null)).memory;
    const pooledBefore = pool.stats.pooled;
    pool.release(sparseGiant, 32768, true, upTo(800)); // 50 MiB written, >1 GiB linear
    assert.equal(pool.stats.pooled, pooledBefore, '>1 GiB linear memory is not pooled even with <=64 MiB written');
    assert.deepEqual([...pool.largeMemories()], []);
    assert.notEqual((await pool.acquire(1, 32768, null)).memory, sparseGiant);

    // Sub-64 MiB sparsely-written memories stay bounded by total linear size (<=128 MiB POOL_BYTES).
    const p2 = new MemoryPool();
    const m40 = await Promise.all(Array.from({ length: 5 }, () => p2.acquire(640, 4096, null))); // 5 x 40 MiB = 200 MiB
    for (const m of m40) p2.release(m.memory, 4096, true, upTo(16)); // 1 MiB written each
    let kept = 0;
    const set = new Set(m40.map((m) => m.memory));
    for (let i = 0; i < 5; i++) if (set.has((await p2.acquire(1, 4096, null)).memory)) kept++;
    assert.equal(kept, 3, '5 x 40 MiB linear bounded to 3 (120 MiB <= 128 MiB)');
  });

  it('gives a large memory to an image that will grow it far, and the others any other first', async () => {
    const pool = new MemoryPool();
    const small = (await pool.acquire(2, 4096, null)).memory;
    // Larger than the pool keeps written all over (64 MiB): only one with a reserve gives it back.
    const large = (await pool.acquire(1100, 4096, null)).memory;
    pool.release(small, 4096, true);
    pool.release(large, 4096, true, upTo(1));
    assert.equal((await pool.acquire(1, 4096, null)).memory, small, 'though less of the large one is left to wipe');
    pool.release(small, 4096, true);
    assert.equal((await pool.acquire(1, 4096, null, 'large')).memory, large);
    pool.release(large, 4096, true, upTo(1));
    // With nothing else left, any image takes it.
    assert.equal((await pool.acquire(1, 4096, null)).memory, small);
    assert.equal((await pool.acquire(1, 4096, null)).memory, large);
  });

  it('gives an image held to a limit (a WASI program) exactly the pages asked for, and keeps them only as large', async () => {
    const pool = new MemoryPool();
    const big = (await pool.acquire(8, 64, null)).memory;
    pool.release(big, 64, true);
    // An exact memory goes back with what it was handed out with (Pooled.exact), as the kernel gives it back.
    let got = await pool.acquire(3, 64, null, 'exact');
    const back = (): void => pool.release(got.memory, 64, true, undefined, got.exact);
    const held = got.memory;
    assert.notEqual(held, big, 'larger than asked for');
    assert.equal(pages(held), 3);
    back();
    got = await pool.acquire(3, 64, null, 'exact');
    assert.equal(got.memory, held, 'kept, as large as it was handed out');
    held.grow(16);
    back();
    assert.equal(pool.stats.pooled, 2, 'not kept once grown past that');
    // A smaller one is grown to the size asked for, and kept as large as that.
    got = await pool.acquire(2, 64, null, 'exact');
    const small = got.memory;
    back();
    got = await pool.acquire(5, 64, null, 'exact');
    assert.equal(got.memory, small);
    assert.equal(pages(small), 5);
    back();
    assert.equal(pool.stats.pooled, 4);
    // Any other image takes either, the one no exact image handed back first.
    assert.equal((await pool.acquire(1, 64, null)).memory, big);
    assert.equal((await pool.acquire(1, 64, null)).memory, small);
  });

  it('gives a memory an exact image handed back to another image or a fork only when nothing else fits', async () => {
    // Either would grow it, past any use to the next exact one: a WASI program after a WALI one, or a shell's fork.
    const queue: (() => void)[] = [];
    const pool = new MemoryPool({ later: (fn) => queue.push(fn) });
    const other = (await pool.acquire(5, 64, null)).memory;
    let got = await pool.acquire(3, 64, null, 'exact');
    const back = (): void => pool.release(got.memory, 64, true, undefined, got.exact);
    const held = got.memory;
    pool.release(other, 64, true);
    back();
    while (queue.length) queue.shift()!();
    assert.equal((await pool.acquire(4, 64, null)).memory, other, 'though larger, and as wiped');
    pool.release(other, 64, true);
    while (queue.length) queue.shift()!();
    got = await pool.acquire(3, 64, null, 'exact');
    assert.equal(got.memory, held);
    back();
    assert.equal((await pool.acquire(5, 64, upTo(5))).memory, other, 'a fork child, though wiped more');
    got = await pool.acquire(3, 64, null, 'exact');
    assert.equal(got.memory, held);
    back();
    assert.equal((await pool.acquire(4, 64, null)).memory, held, 'nothing else left');
    assert.equal(pool.stats.created, 2);
  });

  it('steps a maximum down to one of four steps between powers of two, never above it nor a quarter below', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 7, 8, 9, 1023, 1024, 1279, 1280, 16000, 16383].map(stepDown), [1, 2, 3, 4, 5, 7, 8, 8, 896, 1024, 1024, 1280, 14336, 14336]);
    const steps = new Set<number>();
    for (let n = 1; n <= 65536; n++) {
      const s = stepDown(n);
      assert.ok(s <= n && s > n * 0.75 && Number.isInteger(s), `${n}: ${s}`);
      steps.add(s);
    }
    assert.ok(steps.size < 70, `${steps.size} steps`);
  });

  it('falls back to a smaller maximum where the page has no room for the one asked for', async () => {
    let refused = 0;
    const pool = new MemoryPool({ retryMs: 50, onRefused: () => refused++ });
    // As WebKit does when the page is near its budget: refused above 4096 pages (256 MiB).
    failAllocations(0, 4096);
    const a = await pool.acquire(2, 32768, null);
    assert.equal(a.maxPages, 4096, 'halved until it fits');
    assert.equal(pool.stats.smaller, 1);
    assert.equal(refused, 1, 'told, so that what keeps old memories alive may let go');
    // Back in the pool, it serves programs that ask for what it was made for, and says what it has.
    pool.release(a.memory, a.maxPages, true);
    assert.notEqual((await pool.acquire(1, 4096, null)).memory, a.memory, 'not made for this maximum');
    const b = await pool.acquire(3, 32768, null);
    assert.deepEqual([b.memory, b.maxPages], [a.memory, 4096]);
    // Never below what the image needs, nor below 64 MiB unless that is all it asked for.
    failAllocations(0, 512);
    await assert.rejects(pool.acquire(2, 32768, null), (err) => err instanceof KError && err.errno === 12);
    assert.equal((await pool.acquire(2, 512, null)).maxPages, 512);
    failAllocations(0, 2048);
    await assert.rejects(pool.acquire(4000, 32768, upTo(4000)), (err) => err instanceof KError && err.errno === 12);
  });

  it('retries for a while when the page is out of memories', async () => {
    const pool = new MemoryPool({ retryMs: 1000 });
    failAllocations(3);
    const m = (await pool.acquire(1, 64, null)).memory;
    assert.equal(pages(m), 1);

    // A memory released while waiting is picked up.
    failAllocations(Infinity);
    const waiting = pool.acquire(1, 64, null);
    setTimeout(() => pool.release(m, 64, true), 20);
    assert.equal((await waiting).memory, m);

    // Then it gives up, and lets go of pooled memories that did not fit.
    const quick = new MemoryPool({ retryMs: 50 });
    failAllocations(0);
    const other = (await quick.acquire(1, 128, null)).memory;
    quick.release(other, 128, true);
    failAllocations(Infinity);
    await assert.rejects(quick.acquire(1, 64, null), (err) => err instanceof KError && err.errno === 12);
    failAllocations(0);
    assert.notEqual((await quick.acquire(1, 128, null)).memory, other);
  });
});
