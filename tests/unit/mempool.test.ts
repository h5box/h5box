import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { MemoryPool } from '../../src/kernel/mempool.ts';
import { KError } from '../../src/shared/errno.ts';

const PAGE = 65536;
const pages = (m: WebAssembly.Memory): number => m.buffer.byteLength / PAGE;
const RealMemory = WebAssembly.Memory;

/** Makes `new WebAssembly.Memory` fail `count` times (Infinity: always). */
function failAllocations(count: number): void {
  let left = count;
  (WebAssembly as { Memory: unknown }).Memory = function (desc: WebAssembly.MemoryDescriptor) {
    if (left-- > 0) throw new RangeError('out of memories');
    return new RealMemory(desc);
  };
}

describe('memory pool', () => {
  afterEach(() => {
    (WebAssembly as { Memory: unknown }).Memory = RealMemory;
  });

  it('reuses released memories, wiped and grown as needed', async () => {
    const pool = new MemoryPool();
    const a = await pool.acquire(2, 64, false);
    new Uint8Array(a.buffer).fill(0xaa);
    pool.release(a, 64, true);
    const b = await pool.acquire(4, 64, false);
    assert.equal(b, a);
    assert.equal(pages(b), 4);
    assert.ok(new Uint8Array(b.buffer).every((x) => x === 0));
    // Larger than asked is fine for a new image.
    pool.release(b, 64, true);
    const c = await pool.acquire(1, 64, false);
    assert.equal(c, a);
    assert.equal(pages(c), 4);
    assert.deepEqual(pool.stats, { created: 1, reused: 2, pooled: 2, unsafe: 0 });
  });

  it('matches the maximum, and the exact size for a fork', async () => {
    const pool = new MemoryPool();
    const small = await pool.acquire(2, 64, false);
    const big = await pool.acquire(6, 64, false);
    pool.release(small, 64, true);
    pool.release(big, 64, true);
    assert.notEqual(await pool.acquire(2, 128, false), small, 'another maximum');
    // Exact: the largest one that is not too large, grown to the size asked for.
    const forked = await pool.acquire(5, 64, true);
    assert.equal(forked, small);
    assert.equal(pages(forked), 5);
    assert.notEqual(await pool.acquire(3, 64, true), big, 'too large for an exact match');
    assert.equal(await pool.acquire(1, 64, false), big);
  });

  it('never reuses a memory a thread may still run on', async () => {
    const pool = new MemoryPool();
    const a = await pool.acquire(1, 64, false);
    pool.release(a, 64, false);
    assert.notEqual(await pool.acquire(1, 64, false), a);
    assert.equal(pool.stats.unsafe, 1);
  });

  it('stays bounded', async () => {
    const pool = new MemoryPool();
    const huge = await pool.acquire(1100, 2048, false); // over 64 MiB
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => pool.acquire(1 + i, 2048, false)));
    for (const m of many) pool.release(m, 2048, true);
    pool.release(huge, 2048, true);
    assert.equal(pool.stats.pooled, 12, 'the huge one is not kept at all');
    // At most 8 are kept; the largest went first.
    const reused: number[] = [];
    for (let i = 0; i < 8; i++) reused.push(pages(await pool.acquire(1, 2048, false)));
    assert.deepEqual(reused, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(pool.stats.created, 13);
    await pool.acquire(1, 2048, false);
    assert.equal(pool.stats.created, 14);
  });

  it('retries for a while when the page is out of memories', async () => {
    const pool = new MemoryPool({ retryMs: 1000 });
    failAllocations(3);
    const m = await pool.acquire(1, 64, false);
    assert.equal(pages(m), 1);

    // A memory released while waiting is picked up.
    failAllocations(Infinity);
    const waiting = pool.acquire(1, 64, false);
    setTimeout(() => pool.release(m, 64, true), 20);
    assert.equal(await waiting, m);

    // Then it gives up, and lets go of pooled memories that did not fit.
    const quick = new MemoryPool({ retryMs: 50 });
    failAllocations(0);
    const other = await quick.acquire(1, 128, false);
    quick.release(other, 128, true);
    failAllocations(Infinity);
    await assert.rejects(quick.acquire(1, 64, false), (err) => err instanceof KError && err.errno === 12);
    failAllocations(0);
    assert.notEqual(await quick.acquire(1, 128, false), other);
  });
});
