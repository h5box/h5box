import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAP_ANONYMOUS, MAP_FIXED, MAP_PRIVATE, MREMAP_MAYMOVE, PAGE_SIZE } from '../../src/shared/abi.ts';
import { Mm } from '../../src/kernel/mm.ts';

const FLAGS = MAP_PRIVATE | MAP_ANONYMOUS;

function makeMm(maxPages = 64): { mm: Mm; memory: WebAssembly.Memory } {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: maxPages, shared: true });
  return { mm: new Mm(memory, 2 * 65536, maxPages * 65536), memory };
}

describe('address space manager', () => {
  it('hands out page-aligned regions above the program image, growing memory', () => {
    const { mm, memory } = makeMm();
    const a = mm.mmap(0, 100, 0, FLAGS, null, 0);
    const b = mm.mmap(0, 3 * PAGE_SIZE, 0, FLAGS, null, 0);
    assert.equal(a, 2 * 65536);
    assert.equal(b, a + PAGE_SIZE);
    assert.ok(memory.buffer.byteLength >= b + 3 * PAGE_SIZE);
  });

  it('grows the memory ahead of need without handing out addresses (reserve), up to the maximum', () => {
    const { mm, memory } = makeMm();
    mm.reserve(16 * 65536);
    assert.equal(memory.buffer.byteLength, 18 * 65536);
    assert.equal(mm.mmap(0, PAGE_SIZE, 0, FLAGS, null, 0), 2 * 65536, 'the first mapping is still the first address');
    const before = mm.grows;
    mm.mmap(0, 8 * 65536, 0, FLAGS, null, 0);
    assert.equal(mm.grows, before, 'mappings within the reserve do not grow it');
    mm.reserve(1 << 30);
    assert.equal(memory.buffer.byteLength, 64 * 65536);
    mm.reserve(65536); // at the maximum: nothing, no error
  });

  it('recycles freed regions and hands them back zeroed', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, 4 * PAGE_SIZE, 0, FLAGS, null, 0);
    mm.mmap(0, PAGE_SIZE, 0, FLAGS, null, 0); // keeps `a` from being the tail
    mm.bytes.fill(0xaa, a, a + 4 * PAGE_SIZE);
    mm.munmap(a, 4 * PAGE_SIZE);
    const b = mm.mmap(0, 2 * PAGE_SIZE, 0, FLAGS, null, 0);
    assert.equal(b, a, 'first fit reuses the hole');
    assert.ok(mm.bytes.subarray(b, b + 2 * PAGE_SIZE).every((x) => x === 0));
    // The rest of the hole is still free and adjacent frees coalesce.
    mm.munmap(b, 2 * PAGE_SIZE);
    assert.equal(mm.mmap(0, 4 * PAGE_SIZE, 0, FLAGS, null, 0), a);
  });

  it('zeroes memory that was released from the tail and reused', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, 2 * PAGE_SIZE, 0, FLAGS, null, 0);
    mm.bytes.fill(0x55, a, a + 2 * PAGE_SIZE);
    mm.munmap(a, 2 * PAGE_SIZE);
    const b = mm.mmap(0, 2 * PAGE_SIZE, 0, FLAGS, null, 0);
    assert.equal(b, a);
    assert.ok(mm.bytes.subarray(b, b + 2 * PAGE_SIZE).every((x) => x === 0));
  });

  it('grows mappings in place when possible and moves them otherwise', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, PAGE_SIZE, 0, FLAGS, null, 0);
    mm.bytes[a] = 7;
    assert.equal(mm.mremap(a, PAGE_SIZE, 3 * PAGE_SIZE, 0), a, 'the last mapping extends in place');
    const pin = mm.mmap(0, PAGE_SIZE, 0, FLAGS, null, 0);
    assert.throws(() => mm.mremap(a, 3 * PAGE_SIZE, 8 * PAGE_SIZE, 0), /ENOMEM/);
    const moved = mm.mremap(a, 3 * PAGE_SIZE, 8 * PAGE_SIZE, MREMAP_MAYMOVE);
    assert.notEqual(moved, a);
    assert.equal(mm.bytes[moved], 7);
    assert.equal(mm.mremap(moved, 8 * PAGE_SIZE, PAGE_SIZE, 0), moved, 'shrinking never moves');
    assert.ok(pin > a);
  });

  it('honours MAP_FIXED inside the managed area', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, 4 * PAGE_SIZE, 0, FLAGS, null, 0);
    mm.bytes.fill(1, a, a + 4 * PAGE_SIZE);
    assert.equal(mm.mmap(a + PAGE_SIZE, PAGE_SIZE, 0, FLAGS | MAP_FIXED, null, 0), a + PAGE_SIZE);
    assert.equal(mm.bytes[a], 1);
    assert.equal(mm.bytes[a + PAGE_SIZE], 0, 'a fixed mapping replaces what was there');
    assert.throws(() => mm.mmap(4096, PAGE_SIZE, 0, FLAGS | MAP_FIXED, null, 0), /ENOMEM/);
  });

  it('fails with ENOMEM at the memory limit', () => {
    const { mm } = makeMm(4);
    mm.mmap(0, 65536, 0, FLAGS, null, 0);
    assert.throws(() => mm.mmap(0, 4 * 65536, 0, FLAGS, null, 0), /ENOMEM/);
  });

  it('copies its bookkeeping for a forked child', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, 2 * PAGE_SIZE, 0, FLAGS, null, 0);
    mm.mmap(0, PAGE_SIZE, 0, FLAGS, null, 0);
    mm.munmap(a, 2 * PAGE_SIZE);
    // The child's memory may have a smaller maximum (mempool.ts): its limit is its own.
    const childMemory = new WebAssembly.Memory({ initial: 4, maximum: 32, shared: true });
    const child = mm.clone(childMemory, 32 * 65536);
    assert.equal(child.mmap(0, 2 * PAGE_SIZE, 0, FLAGS, null, 0), a, 'the child sees the same free hole');
    assert.equal(mm.mmap(0, 2 * PAGE_SIZE, 0, FLAGS, null, 0), a, 'and the parent is unaffected');
    assert.equal(child.maxBytes, 32 * 65536);
    assert.throws(() => child.mmap(0, 40 * 65536, 0, FLAGS, null, 0), /ENOMEM/);
  });

  it('knows how far the process may have written (dirtyBytes)', () => {
    const { mm, memory } = makeMm();
    const a = mm.mmap(0, 3 * PAGE_SIZE, 0, FLAGS, null, 0);
    assert.equal(mm.dirtyBytes, memory.buffer.byteLength, 'all of it: a stray pointer reaches every byte');
    // A reserve (Platform.threadReserveBytes) counts only once handed out.
    mm.reserve(16 * 65536);
    assert.ok(memory.buffer.byteLength >= a + 3 * PAGE_SIZE + 16 * 65536);
    assert.equal(mm.dirtyBytes, a + 3 * PAGE_SIZE);
    const b = mm.mmap(0, 8 * 65536, 0, FLAGS, null, 0);
    assert.equal(mm.dirtyBytes, b + 8 * 65536);
    mm.munmap(b, 8 * 65536);
    assert.equal(mm.dirtyBytes, b + 8 * 65536, 'and no less once handed back');
    const child = mm.clone(new WebAssembly.Memory({ initial: memory.buffer.byteLength / 65536, maximum: 64, shared: true }), 64 * 65536);
    assert.equal(child.dirtyBytes, b + 8 * 65536, 'the same for a forked child');
    // The program growing its memory itself may write all of it.
    memory.grow(1);
    assert.equal(mm.dirtyBytes, memory.buffer.byteLength);
    const own = memory.buffer.byteLength;
    const size = own - b + 65536;
    const c = mm.mmap(0, size, 0, FLAGS, null, 0);
    assert.ok(memory.buffer.byteLength > c + size, 'the kernel grew it further, past what it handed out');
    assert.equal(mm.dirtyBytes, Math.max(own, c + size), 'up to where the program grew it, and what is handed out');
  });

  it('holds a memory given larger than needed as a reserve, without growing it', () => {
    // A reused memory: as large as a reserve already.
    const memory = new WebAssembly.Memory({ initial: 32, maximum: 64, shared: true });
    const mm = new Mm(memory, 2 * 65536, 64 * 65536);
    assert.equal(mm.dirtyBytes, 32 * 65536);
    mm.reserve(16 * 65536);
    assert.equal(memory.buffer.byteLength, 32 * 65536);
    assert.equal(mm.dirtyBytes, 2 * 65536, 'the image');
    const a = mm.mmap(0, 65536, 0, FLAGS, null, 0);
    assert.equal(mm.dirtyBytes, a + 65536);
  });

  it('rejects unaligned msync addresses with EINVAL', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, PAGE_SIZE, 0, FLAGS, null, 0);
    mm.msync(a, PAGE_SIZE);
    mm.msync(a, 0);
    assert.throws(() => mm.msync(a + 1, 16), /EINVAL/);
    assert.throws(() => mm.msync(a + 1, 0), /EINVAL/);
  });
});
