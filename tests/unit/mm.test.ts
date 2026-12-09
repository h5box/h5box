import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAP_ANONYMOUS, MAP_FIXED, MAP_PRIVATE, MREMAP_MAYMOVE, PAGE_SIZE, PROT_READ, PROT_WRITE } from '../../src/shared/abi.ts';
import { Mm } from '../../src/kernel/mm.ts';

const FLAGS = MAP_PRIVATE | MAP_ANONYMOUS;
const RW = PROT_READ | PROT_WRITE;

function makeMm(maxPages = 64): { mm: Mm; memory: WebAssembly.Memory } {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: maxPages, shared: true });
  return { mm: new Mm(memory, 2 * 65536, maxPages * 65536), memory };
}

describe('address space manager', () => {
  it('hands out page-aligned regions above the program image, growing memory', () => {
    const { mm, memory } = makeMm();
    const a = mm.mmap(0, 100, RW, FLAGS, null, 0);
    const b = mm.mmap(0, 3 * PAGE_SIZE, RW, FLAGS, null, 0);
    assert.equal(a, 2 * 65536);
    assert.equal(b, a + PAGE_SIZE);
    assert.ok(memory.buffer.byteLength >= b + 3 * PAGE_SIZE);
  });

  it('grows the memory ahead of need without handing out addresses (reserve), up to the maximum', () => {
    const { mm, memory } = makeMm();
    mm.reserve(16 * 65536);
    assert.equal(memory.buffer.byteLength, 18 * 65536);
    assert.equal(mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0), 2 * 65536, 'the first mapping is still the first address');
    const before = mm.grows;
    mm.mmap(0, 8 * 65536, RW, FLAGS, null, 0);
    assert.equal(mm.grows, before, 'mappings within the reserve do not grow it');
    mm.reserve(1 << 30);
    assert.equal(memory.buffer.byteLength, 64 * 65536);
    mm.reserve(65536); // at the maximum: nothing, no error
  });

  it('recycles freed regions and hands them back zeroed', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, 4 * PAGE_SIZE, RW, FLAGS, null, 0);
    mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0); // keeps `a` from being the tail
    mm.bytes.fill(0xaa, a, a + 4 * PAGE_SIZE);
    mm.munmap(a, 4 * PAGE_SIZE);
    const b = mm.mmap(0, 2 * PAGE_SIZE, RW, FLAGS, null, 0);
    assert.equal(b, a, 'first fit reuses the hole');
    assert.ok(mm.bytes.subarray(b, b + 2 * PAGE_SIZE).every((x) => x === 0));
    // The rest of the hole is still free and adjacent frees coalesce.
    mm.munmap(b, 2 * PAGE_SIZE);
    assert.equal(mm.mmap(0, 4 * PAGE_SIZE, RW, FLAGS, null, 0), a);
  });

  it('zeroes memory that was released from the tail and reused', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, 2 * PAGE_SIZE, RW, FLAGS, null, 0);
    mm.bytes.fill(0x55, a, a + 2 * PAGE_SIZE);
    mm.munmap(a, 2 * PAGE_SIZE);
    const b = mm.mmap(0, 2 * PAGE_SIZE, RW, FLAGS, null, 0);
    assert.equal(b, a);
    assert.ok(mm.bytes.subarray(b, b + 2 * PAGE_SIZE).every((x) => x === 0));
  });

  it('grows mappings in place when possible and moves them otherwise', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    mm.bytes[a] = 7;
    assert.equal(mm.mremap(a, PAGE_SIZE, 3 * PAGE_SIZE, 0), a, 'the last mapping extends in place');
    const pin = mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    assert.throws(() => mm.mremap(a, 3 * PAGE_SIZE, 8 * PAGE_SIZE, 0), /ENOMEM/);
    const moved = mm.mremap(a, 3 * PAGE_SIZE, 8 * PAGE_SIZE, MREMAP_MAYMOVE);
    assert.notEqual(moved, a);
    assert.equal(mm.bytes[moved], 7);
    assert.equal(mm.mremap(moved, 8 * PAGE_SIZE, PAGE_SIZE, 0), moved, 'shrinking never moves');
    assert.ok(pin > a);
  });

  it('mremap: an address not at a page is EINVAL, one not mapped EFAULT; shrinking unmaps the rest of the old length, as Linux', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    const b = mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    assert.throws(() => mm.mremap(a + 1, PAGE_SIZE, PAGE_SIZE, 0), /EINVAL/);
    assert.throws(() => mm.mremap(mm.base - PAGE_SIZE, PAGE_SIZE, 2 * PAGE_SIZE, MREMAP_MAYMOVE), /EFAULT/);
    mm.munmap(a, PAGE_SIZE);
    assert.throws(() => mm.mremap(a, PAGE_SIZE, PAGE_SIZE, 0), /EFAULT/, 'unmapped');
    assert.throws(() => mm.mremap(b + PAGE_SIZE, PAGE_SIZE, 2 * PAGE_SIZE, MREMAP_MAYMOVE), /EFAULT/, 'past the end');
    assert.equal(mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0), a);
    const d = mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    // Growing takes all of the old length as mapped: a, then b gone, are not.
    mm.munmap(b, PAGE_SIZE);
    assert.throws(() => mm.mremap(a, 2 * PAGE_SIZE, 3 * PAGE_SIZE, MREMAP_MAYMOVE), /EFAULT/);
    assert.equal(mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0), b);
    assert.equal(d, b + PAGE_SIZE);
    assert.equal(mm.mremap(b, 0x80000000, PAGE_SIZE, 0), b);
    assert.equal(mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0), d, 'what followed b went, as munmap would have it');
  });

  it('honours MAP_FIXED inside the managed area', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, 4 * PAGE_SIZE, RW, FLAGS, null, 0);
    mm.bytes.fill(1, a, a + 4 * PAGE_SIZE);
    assert.equal(mm.mmap(a + PAGE_SIZE, PAGE_SIZE, RW, FLAGS | MAP_FIXED, null, 0), a + PAGE_SIZE);
    assert.equal(mm.bytes[a], 1);
    assert.equal(mm.bytes[a + PAGE_SIZE], 0, 'a fixed mapping replaces what was there');
    assert.throws(() => mm.mmap(4096, PAGE_SIZE, RW, FLAGS | MAP_FIXED, null, 0), /ENOMEM/);
  });

  it('clears a mapping without access only when it is given access: mprotect, a mapping over it, mremap', () => {
    const { mm, memory } = makeMm();
    const a = mm.mmap(0, 8 * PAGE_SIZE, RW, FLAGS, null, 0);
    mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0); // keeps `a` from being the tail
    mm.bytes.fill(0xaa, a, a + 8 * PAGE_SIZE);
    mm.munmap(a, 8 * PAGE_SIZE);
    // A reservation (PROT_NONE) over what was used: nothing can read it, and it is left as it was.
    assert.equal(mm.mmap(0, 8 * PAGE_SIZE, 0, FLAGS, null, 0), a);
    assert.equal(mm.bytes[a], 0xaa);
    // Access given to part of it clears that part, and only that.
    mm.mprotect(a + PAGE_SIZE, 100, RW);
    assert.ok(mm.bytes.subarray(a + PAGE_SIZE, a + 2 * PAGE_SIZE).every((x) => x === 0));
    assert.equal(mm.bytes[a], 0xaa);
    assert.equal(mm.bytes[a + 2 * PAGE_SIZE], 0xaa);
    // Cleared once: what is written after it stays.
    mm.bytes[a + PAGE_SIZE] = 9;
    mm.mprotect(a, 2 * PAGE_SIZE, PROT_READ);
    assert.ok(mm.bytes.subarray(a, a + PAGE_SIZE).every((x) => x === 0));
    assert.equal(mm.bytes[a + PAGE_SIZE], 9);
    // Taking access away does nothing.
    mm.mprotect(a + 2 * PAGE_SIZE, PAGE_SIZE, 0);
    assert.equal(mm.bytes[a + 2 * PAGE_SIZE], 0xaa);
    // A mapping put over it with access is cleared as any new mapping.
    mm.mmap(a + 2 * PAGE_SIZE, PAGE_SIZE, RW, FLAGS | MAP_FIXED, null, 0);
    assert.ok(mm.bytes.subarray(a + 2 * PAGE_SIZE, a + 3 * PAGE_SIZE).every((x) => x === 0));
    // A forked child has what is uncleared in its copy as well.
    const child = new WebAssembly.Memory({ initial: memory.buffer.byteLength / 65536, maximum: 64, shared: true });
    new Uint8Array(child.buffer).set(mm.bytes);
    const forked = mm.clone(child, 64 * 65536);
    forked.mprotect(a + 3 * PAGE_SIZE, PAGE_SIZE, RW);
    assert.ok(forked.bytes.subarray(a + 3 * PAGE_SIZE, a + 4 * PAGE_SIZE).every((x) => x === 0));
    assert.equal(mm.bytes[a + 3 * PAGE_SIZE], 0xaa, 'the parent\'s is its own');
    // Moved or grown, the mapping has its contents: what was uncleared is cleared before it moves.
    const moved = mm.mremap(a + 3 * PAGE_SIZE, 5 * PAGE_SIZE, 40 * PAGE_SIZE, MREMAP_MAYMOVE);
    assert.ok(mm.bytes.subarray(moved, moved + 40 * PAGE_SIZE).every((x) => x === 0));
    // Unmapped, it is forgotten: a mapping with access there later is cleared as any.
    const c = mm.mmap(0, 4 * PAGE_SIZE, 0, FLAGS, null, 0);
    mm.munmap(c, 4 * PAGE_SIZE);
    assert.equal(mm.mmap(0, 4 * PAGE_SIZE, RW, FLAGS, null, 0), c);
    assert.ok(mm.bytes.subarray(c, c + 4 * PAGE_SIZE).every((x) => x === 0));
    assert.throws(() => mm.mprotect(a + 1, PAGE_SIZE, RW), /EINVAL/);
  });

  it('counts a mapping without access as written once it is given access; old bytes left in one are written and live', () => {
    const { mm, memory } = makeMm();
    const image = { addr: 0, len: 2 * 65536 };
    const covers = (ranges: { addr: number; len: number }[], addr: number, len: number): boolean =>
      ranges.some((r) => r.addr <= addr && r.addr + r.len >= addr + len);
    // Fresh and without access: zero, and nothing may write it, so neither wiped for the pool nor copied for a fork.
    const a = mm.mmap(0, 4 * 65536, 0, FLAGS, null, 0);
    assert.deepEqual(mm.writtenRanges(), [image]);
    assert.deepEqual(mm.liveRanges(), [image]);
    // Given access, a part may be written: wiped and copied from then on.
    mm.mprotect(a + 2 * 65536, 100, RW);
    const used = { addr: a + 2 * 65536, len: PAGE_SIZE };
    assert.deepEqual(mm.writtenRanges(), [image, used]);
    assert.deepEqual(mm.liveRanges(), [image, used]);
    // Written, then reserved over without access: the old bytes stay, written and live (the pool wipes them, a fork
    // copies them), and are cleared when access is given, in the parent and in a forked child alike.
    const b = mm.mmap(0, 65536, RW, FLAGS, null, 0);
    mm.bytes.fill(0x5a, b, b + 65536);
    assert.equal(mm.mmap(b, 65536, 0, FLAGS | MAP_FIXED, null, 0), b);
    assert.equal(mm.bytes[b], 0x5a);
    assert.ok(covers(mm.writtenRanges(), b, 65536) && covers(mm.liveRanges(), b, 65536));
    const memoryOfChild = new WebAssembly.Memory({ initial: memory.buffer.byteLength / 65536, maximum: 64, shared: true });
    const childBytes = new Uint8Array(memoryOfChild.buffer);
    childBytes.fill(0x77); // what an earlier owner left: Kernel.copyImage copies the live ranges and clears the rest
    let at = 0;
    for (const r of [...mm.liveRanges(), { addr: childBytes.length, len: 0 }]) {
      childBytes.fill(0, at, r.addr);
      childBytes.set(mm.bytes.subarray(r.addr, r.addr + r.len), r.addr);
      at = r.addr + r.len;
    }
    const child = mm.clone(memoryOfChild, 64 * 65536);
    assert.equal(childBytes[b], 0x5a);
    child.mprotect(b, 65536, RW);
    assert.ok(childBytes.subarray(b, b + 65536).every((x) => x === 0), 'the child clears it as it gives access');
    child.mprotect(a, 65536, RW);
    assert.ok(childBytes.subarray(a, a + 65536).every((x) => x === 0), 'what the parent had without access is zero');
    assert.ok(covers(child.writtenRanges(), a, 65536), 'and the child may write it now');
    assert.equal(mm.bytes[b], 0x5a, 'the parent\'s is its own');
    mm.mprotect(b, 65536, RW);
    assert.ok(mm.bytes.subarray(b, b + 65536).every((x) => x === 0));
  });

  it('fails with ENOMEM at the memory limit', () => {
    const { mm } = makeMm(4);
    mm.mmap(0, 65536, RW, FLAGS, null, 0);
    assert.throws(() => mm.mmap(0, 4 * 65536, RW, FLAGS, null, 0), /ENOMEM/);
  });

  it('fails with ENOMEM for 2 GiB or more, which a malloc() of that much asks for, and maps nothing', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    mm.munmap(mm.mmap(0, 2 * PAGE_SIZE, RW, FLAGS, null, 0), 2 * PAGE_SIZE);
    const mapped = mm.mappedBytes;
    // Lengths are unsigned: 2^31 and more were negative once rounded up to pages, and fitted in any free range.
    for (const len of [2 ** 31, 2 ** 31 + 21, 2 ** 32 - 1]) {
      assert.throws(() => mm.mmap(0, len, RW, FLAGS, null, 0), /ENOMEM/, `mmap ${len}`);
      assert.throws(() => mm.mremap(a, PAGE_SIZE, len, MREMAP_MAYMOVE), /ENOMEM/, `mremap ${len}`);
    }
    assert.equal(mm.mappedBytes, mapped);
  });

  it('copies its bookkeeping for a forked child', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, 2 * PAGE_SIZE, RW, FLAGS, null, 0);
    mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    mm.munmap(a, 2 * PAGE_SIZE);
    // The child's memory may have a smaller maximum (mempool.ts): its limit is its own.
    const childMemory = new WebAssembly.Memory({ initial: 4, maximum: 32, shared: true });
    const child = mm.clone(childMemory, 32 * 65536);
    assert.equal(child.mmap(0, 2 * PAGE_SIZE, RW, FLAGS, null, 0), a, 'the child sees the same free hole');
    assert.equal(mm.mmap(0, 2 * PAGE_SIZE, RW, FLAGS, null, 0), a, 'and the parent is unaffected');
    assert.equal(child.maxBytes, 32 * 65536);
    assert.throws(() => child.mmap(0, 40 * 65536, RW, FLAGS, null, 0), /ENOMEM/);
  });

  it('knows what the process may have written (writtenRanges), and what of it a fork copies (liveRanges)', () => {
    const { mm, memory } = makeMm();
    const image = { addr: 0, len: 2 * 65536 };
    assert.deepEqual(mm.writtenRanges(), [image], 'the image only: the rest was never handed out');
    // A reserve (Platform.threadReserveBytes) counts only once handed out.
    mm.reserve(16 * 65536);
    const a = mm.mmap(0, 3 * PAGE_SIZE, RW, FLAGS, null, 0);
    assert.deepEqual(mm.writtenRanges(), [{ addr: 0, len: a + 3 * PAGE_SIZE }]);
    // Far apart, two ranges; handed back, still written, but not copied for a fork.
    const b = mm.mmap(0, 8 * 65536, RW, FLAGS, null, 0);
    const c = mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    mm.munmap(b, 8 * 65536);
    assert.deepEqual(mm.writtenRanges(), [{ addr: 0, len: c + PAGE_SIZE }]);
    assert.deepEqual(mm.liveRanges(), [{ addr: 0, len: a + 3 * PAGE_SIZE }, { addr: c, len: PAGE_SIZE }]);
    // The child's memory holds the parent's live ranges, and nothing else of what it wrote.
    const child = mm.clone(new WebAssembly.Memory({ initial: memory.buffer.byteLength / 65536, maximum: 64, shared: true }), 64 * 65536);
    assert.deepEqual(child.writtenRanges(), mm.liveRanges());
    // Handed out again, the hole is cleared where the parent wrote it, and is the child's to write.
    new Uint8Array(memory.buffer).fill(0x5a, b, b + 65536);
    assert.equal(mm.mmap(0, 65536, RW, FLAGS, null, 0), b);
    assert.ok(new Uint8Array(memory.buffer, b, 65536).every((x) => x === 0));
    assert.equal(child.mmap(0, 65536, RW, FLAGS, null, 0), b);
    assert.deepEqual(child.writtenRanges(), [{ addr: 0, len: b + 65536 }, { addr: c, len: PAGE_SIZE }]);
  });

  it('counts what the program grows its memory by itself as written and live, as long as the memory is', () => {
    const { mm, memory } = makeMm();
    const a = mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    const own = memory.buffer.byteLength;
    memory.grow(2);
    const grown = { addr: own, len: 2 * 65536 };
    assert.deepEqual(mm.writtenRanges().at(-1), grown);
    assert.deepEqual(mm.liveRanges().at(-1), grown);
    // The kernel grows it further for a mapping: what it hands out past that is written too, and nothing between.
    const size = 4 * 65536;
    const b = mm.mmap(0, memory.buffer.byteLength - a + size, RW, FLAGS, null, 0);
    assert.ok(memory.buffer.byteLength > b, 'grown by the kernel');
    mm.munmap(b, memory.buffer.byteLength - a + size);
    assert.ok(mm.liveRanges().some((r) => r.addr <= grown.addr && r.addr + r.len >= grown.addr + grown.len), 'still live');
  });

  it('keeps few written ranges, bridging short gaps and then the shortest', () => {
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 1024, shared: true });
    const mm = new Mm(memory, 2 * 65536, 1024 * 65536);
    // 64 single pages with 2 pages between them: a 128 KiB gap, too long to bridge but for the count.
    const at: number[] = [];
    for (let i = 0; i < 64 * 3; i++) at.push(mm.mmap(0, 65536, RW, FLAGS, null, 0));
    for (let i = 0; i < at.length; i++) if (i % 3) mm.munmap(at[i], 65536);
    const live = mm.liveRanges();
    assert.ok(live.length <= 32, `${live.length} ranges`);
    for (let i = 0; i < at.length; i += 3) assert.ok(live.some((r) => r.addr <= at[i] && r.addr + r.len >= at[i] + 65536), `page ${i}`);
    // Mappings a page apart are one range.
    const { mm: near } = makeMm();
    const x = near.mmap(0, 65536, RW, FLAGS, null, 0);
    near.mmap(0, 65536, RW, FLAGS, null, 0);
    near.mmap(0, 65536, RW, FLAGS, null, 0);
    near.munmap(x + 65536, 65536);
    assert.deepEqual(near.liveRanges(), [{ addr: 0, len: x + 3 * 65536 }]);
  });

  it('holds a memory given larger than needed as a reserve, without growing it', () => {
    // A reused memory: as large as a reserve already, zero past what its previous owner wrote (mempool.ts).
    const memory = new WebAssembly.Memory({ initial: 32, maximum: 64, shared: true });
    const mm = new Mm(memory, 2 * 65536, 64 * 65536);
    assert.deepEqual(mm.writtenRanges(), [{ addr: 0, len: 2 * 65536 }], 'the image');
    mm.reserve(16 * 65536);
    assert.equal(memory.buffer.byteLength, 32 * 65536);
    const a = mm.mmap(0, 65536, RW, FLAGS, null, 0);
    assert.deepEqual(mm.writtenRanges(), [{ addr: 0, len: a + 65536 }]);
  });

  it('rejects unaligned msync addresses with EINVAL', () => {
    const { mm } = makeMm();
    const a = mm.mmap(0, PAGE_SIZE, RW, FLAGS, null, 0);
    mm.msync(a, PAGE_SIZE);
    mm.msync(a, 0);
    assert.throws(() => mm.msync(a + 1, 16), /EINVAL/);
    assert.throws(() => mm.msync(a + 1, 0), /EINVAL/);
  });
});
