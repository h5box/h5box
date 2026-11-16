import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { MemoryPool } from '../../src/kernel/mempool.ts';
import { KError } from '../../src/shared/errno.ts';

const PAGE = 65536;
const pages = (m: WebAssembly.Memory): number => m.buffer.byteLength / PAGE;
const RealMemory = WebAssembly.Memory;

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
    const { memory: a, maxPages } = await pool.acquire(2, 64, false);
    assert.equal(maxPages, 64);
    new Uint8Array(a.buffer).fill(0xaa);
    pool.release(a, 64, true);
    const b = (await pool.acquire(4, 64, false)).memory;
    assert.equal(b, a);
    assert.equal(pages(b), 4);
    assert.ok(new Uint8Array(b.buffer).every((x) => x === 0));
    // Larger than asked is fine for a new image.
    pool.release(b, 64, true);
    const c = (await pool.acquire(1, 64, false)).memory;
    assert.equal(c, a);
    assert.equal(pages(c), 4);
    assert.deepEqual(pool.stats, { created: 1, reused: 2, pooled: 2, unsafe: 0, smaller: 0 });
  });

  it('matches the maximum, and the exact size for a fork', async () => {
    const pool = new MemoryPool();
    const small = (await pool.acquire(2, 64, false)).memory;
    const big = (await pool.acquire(6, 64, false)).memory;
    pool.release(small, 64, true);
    pool.release(big, 64, true);
    assert.notEqual((await pool.acquire(2, 128, false)).memory, small, 'another maximum');
    // Exact: the largest one that is not too large, grown to the size asked for.
    const forked = (await pool.acquire(5, 64, true)).memory;
    assert.equal(forked, small);
    assert.equal(pages(forked), 5);
    assert.notEqual((await pool.acquire(3, 64, true)).memory, big, 'too large for an exact match');
    assert.equal((await pool.acquire(1, 64, false)).memory, big);
  });

  it('never reuses a memory a thread may still run on', async () => {
    const pool = new MemoryPool();
    const a = (await pool.acquire(1, 64, false)).memory;
    pool.release(a, 64, false);
    assert.notEqual((await pool.acquire(1, 64, false)).memory, a);
    assert.equal(pool.stats.unsafe, 1);
  });

  it('stays bounded', async () => {
    const pool = new MemoryPool();
    const huge = (await pool.acquire(1100, 2048, false)).memory; // over 64 MiB
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => pool.acquire(1 + i, 2048, false)));
    for (const m of many) pool.release(m.memory, 2048, true);
    pool.release(huge, 2048, true);
    assert.equal(pool.stats.pooled, 12, 'the huge one is not kept at all');
    // At most 8 are kept; the largest went first.
    const reused: number[] = [];
    for (let i = 0; i < 8; i++) reused.push(pages((await pool.acquire(1, 2048, false)).memory));
    assert.deepEqual(reused, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(pool.stats.created, 13);
    await pool.acquire(1, 2048, false);
    assert.equal(pool.stats.created, 14);
  });

  it('falls back to a smaller maximum where the page has no room for the one asked for', async () => {
    const pool = new MemoryPool({ retryMs: 50 });
    // As WebKit does when the page is near its budget: refused above 4096 pages (256 MiB).
    failAllocations(0, 4096);
    const a = await pool.acquire(2, 32768, false);
    assert.equal(a.maxPages, 4096, 'halved until it fits');
    assert.equal(pool.stats.smaller, 1);
    // Back in the pool, it serves programs that ask for what it was made for, and says what it has.
    pool.release(a.memory, a.maxPages, true);
    assert.notEqual((await pool.acquire(1, 4096, false)).memory, a.memory, 'not made for this maximum');
    const b = await pool.acquire(3, 32768, false);
    assert.deepEqual([b.memory, b.maxPages], [a.memory, 4096]);
    // Never below what the image needs, nor below 64 MiB unless that is all it asked for.
    failAllocations(0, 512);
    await assert.rejects(pool.acquire(2, 32768, false), (err) => err instanceof KError && err.errno === 12);
    assert.equal((await pool.acquire(2, 512, false)).maxPages, 512);
    failAllocations(0, 2048);
    await assert.rejects(pool.acquire(4000, 32768, true), (err) => err instanceof KError && err.errno === 12);
  });

  it('retries for a while when the page is out of memories', async () => {
    const pool = new MemoryPool({ retryMs: 1000 });
    failAllocations(3);
    const m = (await pool.acquire(1, 64, false)).memory;
    assert.equal(pages(m), 1);

    // A memory released while waiting is picked up.
    failAllocations(Infinity);
    const waiting = pool.acquire(1, 64, false);
    setTimeout(() => pool.release(m, 64, true), 20);
    assert.equal((await waiting).memory, m);

    // Then it gives up, and lets go of pooled memories that did not fit.
    const quick = new MemoryPool({ retryMs: 50 });
    failAllocations(0);
    const other = (await quick.acquire(1, 128, false)).memory;
    quick.release(other, 128, true);
    failAllocations(Infinity);
    await assert.rejects(quick.acquire(1, 64, false), (err) => err instanceof KError && err.errno === 12);
    failAllocations(0);
    assert.notEqual((await quick.acquire(1, 128, false)).memory, other);
  });
});
