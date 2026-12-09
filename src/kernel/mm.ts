// Per-process address space management.
//
// A WebAssembly process has a single linear memory that can only grow. The
// region above the program's initial image is managed here as an mmap area:
// anonymous and file-backed mappings are carved out of it, and freed ranges
// are recycled. The kernel owns the (shared) memory object, so it grows the
// memory and fills mappings itself. A recycled memory may start out larger
// than the image (and zero-filled); it grows only when a mapping needs more.
//
// No memory is shared between processes: every process has its own linear
// memory. A MAP_SHARED mapping is the process's own copy (a forked child
// gets a copy of its parent's); for a writable file mapping, msync(),
// munmap() and exit write back the bytes that changed since the mapping
// last wrote back, so processes that change different parts of one file
// all leave their changes in it. Named semaphores, which musl keeps in such
// a mapping, are the kernel's (sys/psem.ts). On a mount whose changes need a
// grant the process has not got (fs/inode.ts SuperBlock.ungranted), msync()
// fails with EROFS and munmap() and exit drop what changed.
//
// So a process that maps a file shared while another live process has it
// mapped shared, either of them writable, would not see the other's writes
// (SQLite's WAL index in a -shm file: commits silently lost). mmap() refuses
// that with ENODEV; read-only next to read-only is fine. A forked child's
// inherited mappings cannot be refused and stay as they are. Files in
// /dev/shm are exempt: musl keeps named semaphores there (sem_open), whose
// count is the kernel's; shm_open, the other use, fails with ENOSYS.
//
// What the process may have written is kept as ranges (`written`): its image, what was ever handed out with access
// (unmapping leaves the bytes there), what was made accessible later and what the program grew the memory by itself.
// A fork copies of it only what is still in use (liveRanges): the child clears the rest before it hands it out, and
// what was never handed out is not its own on Linux either (a fault there). The memory pool wipes only these ranges
// before another process gets the memory (mempool.ts). What a stray pointer wrote past them (no fault here, as there
// is none for any address of a linear memory) is neither copied nor wiped: a later process that reads where nothing
// was handed out to it may see it.
//
// A mapping without access (PROT_NONE) is not cleared when it is handed out: nothing may read it before it is made
// accessible (mprotect, a mapping put over it), which clears it then. Programs that reserve address space this way
// (Go's heap, its address hints that are all refused here, a thread stack's guard) do not pay for clearing it. What
// of it may hold old bytes (in `written`) is kept as `uncleared`; the rest is zero and is not written until it is
// made accessible, so it joins `written` only then. A fork copies the uncleared bytes with the rest in use (the
// child clears them as the parent would); the pool wipes them with the rest of `written`.

import { MAP_ANONYMOUS, MAP_FIXED, MAP_SHARED, MREMAP_MAYMOVE, PAGE_SIZE, PROT_WRITE, WASM_PAGE_SIZE } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import { pathToString, type File } from './fs/file.ts';
import type { Inode, SuperBlock } from './fs/inode.ts';
import { addRange, bridge, cutRange, subtract, within, type Range } from './ranges.ts';

interface SharedMapping extends Range {
  file: File;
  offset: number;
  writable: boolean;
  /** The mapped bytes as this mapping last left them in the file: only what differs is written back. */
  synced: Uint8Array;
}

/** `n` rounded up to whole pages: lengths are unsigned and can be 2 GiB or more, beyond what bitwise operators keep. */
const pageUp = (n: number): number => Math.ceil(n / PAGE_SIZE) * PAGE_SIZE;

/** Written ranges at most this far apart are one (ranges.ts bridge): copying or wiping a gap costs less than a split. */
const WRITTEN_GAP = 64 << 10;
/** At most this many written ranges: the smallest gaps are filled past it. */
const WRITTEN_MOST = 32;

/** The address spaces (processes) with shared mappings of each file. */
const sharers = new Map<Inode, Set<Mm>>();

/** A live shared mapping of a file: `len` bytes from `offset` of the file, at `addr` in `memory`. */
export interface SharedView {
  mm: Mm;
  memory: WebAssembly.Memory;
  addr: number;
  len: number;
  offset: number;
  writable: boolean;
}

export class Mm {
  readonly memory: WebAssembly.Memory;
  /** Start of the mmap area (the program's initial memory size). */
  readonly base: number;
  /** End of the area handed out so far. */
  private end: number;
  readonly maxBytes: number;
  /**
   * Cleared when a thread was stopped while it may have been running user
   * code: the memory must then not be reused once the image is gone.
   */
  reusable = true;
  /** Pooled.exact of the memory, for MemoryPool.release; set by the kernel. */
  exact: number | undefined = undefined;
  /** Users of the memory outside the process's threads (the display's painter reading buffers in it, a copy the browser makes into it): see hold(). */
  private holds = 0;
  /** How many times the memory has grown, and how many of those every thread of the process has seen (sigpoll.ts). */
  grows = 0;
  grownSeen = 0;
  /** While the threads are being made to see a grow: when they have (sigpoll.ts growthSeen). */
  growthFence: Promise<void> | null = null;
  /** Highest address ever handed out (usedBytes). */
  private highWater: number;
  /** The size of the memory as the kernel last saw it: larger, and the program grew it itself. */
  private known: number;
  /** What the process may have written (see the top of the file), sorted, bridged over short gaps; zero past it. */
  private written: Range[];
  /** What the program grew the memory by itself: in use as long as the memory is. */
  private grown: Range[] = [];
  /**
   * Called before the memory in use (usedBytes) grows to the given bytes: it may
   * refuse with ENOMEM (limits.ts).
   */
  limit: ((bytes: number) => void) | null = null;
  /** Whether the process may change files of a filesystem now (a grant it may lack: SuperBlock.ungranted); set by the kernel. */
  mayChange: ((sb: SuperBlock) => boolean) | null = null;
  /** Free ranges inside [base, end), sorted by address and coalesced. */
  private free: Range[] = [];
  /** Ranges handed out without access whose old contents are still there (see the top of the file), sorted. */
  private uncleared: Range[] = [];
  private shared: SharedMapping[] = [];

  constructor(memory: WebAssembly.Memory, base: number, maxBytes: number) {
    this.memory = memory;
    this.base = pageUp(base);
    this.end = this.base;
    this.highWater = this.base;
    this.maxBytes = maxBytes;
    this.known = memory.buffer.byteLength;
    this.written = this.base > 0 ? [{ addr: 0, len: this.base }] : [];
  }

  /** What the process may have written (see the top of the file): the memory pool wipes this before another process gets the memory. */
  writtenRanges(): Range[] {
    this.noteOwnGrowth(this.memory.buffer.byteLength);
    return this.written.map((r) => ({ ...r }));
  }

  /**
   * What of the memory a forked child gets copied (see the top of the file): the image, what is mapped and what
   * the program grew the memory by itself; not what was unmapped, nor what was never handed out.
   */
  liveRanges(): Range[] {
    this.noteOwnGrowth(this.memory.buffer.byteLength);
    let live = subtract(within(this.written, 0, this.end), this.free);
    for (const g of this.grown) live = addRange(live, g.addr, g.len);
    return bridge(live, WRITTEN_GAP, WRITTEN_MOST);
  }

  /** `len` bytes from `addr` may now be written. */
  private mayWrite(addr: number, len: number): void {
    this.written = bridge(addRange(this.written, addr, len), WRITTEN_GAP, WRITTEN_MOST);
  }

  /** The memory is `size` bytes: past what the kernel last saw, the program grew it itself, and may write all of that. */
  private noteOwnGrowth(size: number): void {
    if (size <= this.known) return;
    this.mayWrite(this.known, size - this.known);
    this.grown = addRange(this.grown, this.known, size - this.known);
    this.known = size;
  }

  /** New mappings must read as zero: clear what of them may have been written before. */
  private zeroIfDirty(addr: number, len: number): void {
    const mem = this.bytes;
    for (const r of within(this.written, addr, len)) mem.fill(0, r.addr, r.addr + r.len);
    this.mayWrite(addr, len);
    if (addr + len > this.highWater) this.highWater = addr + len;
  }

  get bytes(): Uint8Array {
    return new Uint8Array(this.memory.buffer);
  }

  /**
   * Bytes of the memory the process holds: its image and every page it was
   * ever given. A linear memory never shrinks, so what is unmapped stays held
   * (and is handed out again first).
   */
  get usedBytes(): number {
    return this.highWater;
  }

  /** The memory in use is about to reach `top` (limit). */
  private mayGrowTo(top: number): void {
    if (top > this.highWater && this.limit) this.limit(top);
  }

  get mappedBytes(): number {
    let free = 0;
    for (const r of this.free) free += r.len;
    return this.end - this.base - free;
  }

  private ensureBacked(end: number): void {
    const have = this.memory.buffer.byteLength;
    if (end <= have) return;
    if (end > this.maxBytes) throw new KError(E.NOMEM);
    // Grow by at least 1 MiB and an eighth of the memory, to keep the number
    // of grow operations small: each makes the process's other threads stop
    // by (sigpoll.ts growthSeen).
    const wantPages = Math.ceil((end - have) / WASM_PAGE_SIZE);
    const morePages = Math.max(wantPages, 16, Math.floor(have / WASM_PAGE_SIZE / 8));
    this.noteOwnGrowth(have);
    const extra = Math.min(morePages, Math.floor((this.maxBytes - have) / WASM_PAGE_SIZE));
    try {
      this.memory.grow(Math.max(extra, wantPages));
    } catch {
      try {
        this.memory.grow(wantPages);
      } catch {
        throw new KError(E.NOMEM);
      }
    }
    this.grows++;
    this.known = this.memory.buffer.byteLength;
  }

  /**
   * Grows the memory now so that `bytes` past the mappings are backed, ahead
   * of the mappings that will need it, without handing out any address
   * (Kernel.threadReserveBytes): as far as the maximum allows, not at all if
   * the host refuses, nor if the memory is that large already (one reused
   * from a process that had a reserve, mempool.ts). Nothing of it counts as
   * written until it is handed out (writtenRanges).
   */
  reserve(bytes: number): void {
    try {
      this.ensureBacked(Math.min(this.maxBytes, this.end + bytes));
    } catch {
      // Then the mappings grow it as they need, as without a reserve.
    }
  }

  private takeFree(len: number): number | null {
    for (let i = 0; i < this.free.length; i++) {
      const r = this.free[i];
      if (r.len >= len) {
        const addr = r.addr;
        if (r.len === len) this.free.splice(i, 1);
        else {
          r.addr += len;
          r.len -= len;
        }
        return addr;
      }
    }
    return null;
  }

  private addFree(addr: number, len: number): void {
    if (len <= 0) return;
    const free = this.free;
    let i = 0;
    while (i < free.length && free[i].addr < addr) i++;
    free.splice(i, 0, { addr, len });
    // Coalesce with neighbours.
    if (i + 1 < free.length && free[i].addr + free[i].len >= free[i + 1].addr) {
      const endAddr = Math.max(free[i].addr + free[i].len, free[i + 1].addr + free[i + 1].len);
      free[i].len = endAddr - free[i].addr;
      free.splice(i + 1, 1);
    }
    if (i > 0 && free[i - 1].addr + free[i - 1].len >= free[i].addr) {
      const endAddr = Math.max(free[i - 1].addr + free[i - 1].len, free[i].addr + free[i].len);
      free[i - 1].len = endAddr - free[i - 1].addr;
      free.splice(i, 1);
      i--;
    }
    // Give trailing free space back to the unallocated tail.
    const last = free[free.length - 1];
    if (last && last.addr + last.len >= this.end) {
      this.end = last.addr;
      free.pop();
    }
  }

  /** Removes [addr, addr+len) from the free list (for MAP_FIXED). */
  private carve(addr: number, len: number): void {
    this.free = cutRange(this.free, addr, len);
  }

  /** [at, at+size) is handed out without access: what of it may hold old bytes stays until it is made accessible. */
  private leaveUncleared(at: number, size: number): void {
    let next = cutRange(this.uncleared, at, size);
    for (const r of within(this.written, at, size)) next = addRange(next, r.addr, r.len);
    this.uncleared = next;
    if (at + size > this.highWater) this.highWater = at + size;
  }

  /** [addr, addr+len) becomes accessible: what of it was left uncleared is cleared now, and it may be written. */
  private makeAccessible(addr: number, len: number): void {
    const mem = this.bytes;
    for (const r of within(this.uncleared, addr, len)) mem.fill(0, r.addr, r.addr + r.len);
    this.uncleared = cutRange(this.uncleared, addr, len);
    const from = Math.max(addr, this.base);
    const to = Math.min(addr + len, this.end);
    if (to > from) this.mayWrite(from, to - from);
  }

  /** mprotect: access given to what had none clears what it held (see the top of the file). */
  mprotect(addr: number, len: number, prot: number): void {
    if (addr % PAGE_SIZE !== 0) throw new KError(E.INVAL);
    if (prot !== 0 && len > 0) this.makeAccessible(addr, pageUp(len));
  }

  /**
   * Maps `len` bytes and returns the address. File contents, if any, are
   * copied in (writable shared mappings are written back, see above).
   */
  mmap(addr: number, len: number, prot: number, flags: number, file: File | null, offset: number): number {
    if (len <= 0) throw new KError(E.INVAL);
    const writable = (prot & PROT_WRITE) !== 0;
    const inode = file && flags & MAP_SHARED && !(flags & MAP_ANONYMOUS) ? file.inode : null;
    if (inode && !pathToString(file!.path ?? []).startsWith('/dev/shm/')) {
      for (const mm of sharers.get(inode) ?? []) {
        if (mm !== this && (writable || mm.shared.some((m) => m.writable && m.file.inode === inode))) throw new KError(E.NODEV);
      }
    }
    const size = pageUp(len);
    let at: number;
    if (flags & MAP_FIXED) {
      if (addr % PAGE_SIZE !== 0) throw new KError(E.INVAL);
      if (addr < this.base) throw new KError(E.NOMEM);
      this.mayGrowTo(addr + size);
      at = addr;
      if (at + size > this.end) {
        if (at > this.end) this.addFreeRaw(this.end, at - this.end);
        this.ensureBacked(at + size);
        this.end = at + size;
      }
      this.unmapShared(at, size);
      this.carve(at, size);
    } else {
      if (!this.free.some((r) => r.len >= size)) this.mayGrowTo(this.end + size);
      const fromFree = this.takeFree(size);
      if (fromFree !== null) {
        at = fromFree;
      } else {
        at = this.end;
        this.ensureBacked(at + size);
        this.end = at + size;
      }
    }
    const fromFile = file !== null && !(flags & MAP_ANONYMOUS);
    if (prot === 0 && !fromFile) this.leaveUncleared(at, size);
    else {
      this.zeroIfDirty(at, size);
      this.uncleared = cutRange(this.uncleared, at, size);
    }
    const mem = this.bytes;
    if (fromFile) {
      let done = 0;
      while (done < len) {
        const chunk = file.pread(Math.min(len - done, 1 << 20), offset + done);
        if (chunk.byteLength === 0) break;
        mem.set(chunk, at + done);
        done += chunk.byteLength;
      }
      if (flags & MAP_SHARED) {
        const w = writable && file.writable;
        this.shared.push({ addr: at, len, file: file.ref(), offset, writable: w, synced: w ? mem.slice(at, at + len) : new Uint8Array(0) });
        this.noteSharer(file);
      }
    }
    return at;
  }

  /** Keeps `sharers` up to date for `file` after this address space mapped or unmapped some of it. */
  private noteSharer(file: File): void {
    const inode = file.inode;
    if (!inode) return;
    let set = sharers.get(inode);
    if (this.shared.some((m) => m.file.inode === inode)) {
      if (!set) sharers.set(inode, (set = new Set()));
      set.add(this);
    } else if (set?.delete(this) && set.size === 0) {
      sharers.delete(inode);
    }
  }

  private addFreeRaw(addr: number, len: number): void {
    // Used when a fixed mapping leaves a hole below it; `end` moves afterwards.
    let i = 0;
    while (i < this.free.length && this.free[i].addr < addr) i++;
    this.free.splice(i, 0, { addr, len });
  }

  /**
   * Writes the runs of bytes in [from, to) that changed since the mapping last wrote back; false (and writes
   * nothing) where the process may not change the file now (mayChange).
   */
  private writeBack(m: SharedMapping, from: number, to: number): boolean {
    if (!m.writable || m.addr + m.len <= from || m.addr >= to) return true;
    const sb = m.file.inode?.sb;
    if (sb && this.mayChange && !this.mayChange(sb)) return false;
    const end = Math.min(m.addr + m.len, to);
    const mem = this.bytes;
    const synced = m.synced;
    for (let i = Math.max(m.addr, from); i < end; ) {
      while (i < end && mem[i] === synced[i - m.addr]) i++;
      const run = i;
      while (i < end && mem[i] !== synced[i - m.addr]) i++;
      if (i === run) break;
      const bytes = mem.subarray(run, i);
      try {
        m.file.pwrite(bytes, m.offset + (run - m.addr));
      } catch {
        // The file may have been closed for writing or removed; nothing to do.
      }
      synced.set(bytes, run - m.addr);
    }
    return true;
  }

  private unmapShared(addr: number, len: number): void {
    const end = addr + len;
    const keep: SharedMapping[] = [];
    const gone: File[] = [];
    for (const m of this.shared) {
      if (m.addr + m.len <= addr || m.addr >= end) {
        keep.push(m);
        continue;
      }
      this.writeBack(m, addr, end);
      // Partial unmaps keep the remaining pieces of the mapping alive.
      if (m.addr < addr) {
        keep.push({ ...m, len: addr - m.addr, file: m.file.ref(), synced: m.synced.subarray(0, addr - m.addr) });
      }
      if (m.addr + m.len > end) {
        const cut = end - m.addr;
        keep.push({ ...m, addr: end, len: m.len - cut, file: m.file.ref(), offset: m.offset + cut, synced: m.synced.subarray(cut) });
      }
      gone.push(m.file);
    }
    this.shared = keep;
    for (const file of gone) {
      this.noteSharer(file);
      file.unref();
    }
  }

  msync(addr: number, len: number): void {
    if (addr % PAGE_SIZE !== 0) throw new KError(E.INVAL);
    if (len === 0) return;
    let refused = false;
    for (const m of this.shared) if (!this.writeBack(m, addr, addr + len)) refused = true;
    if (refused) throw new KError(E.ROFS);
  }

  /** Writes back what changed in the mappings of files of `sb`: a grant to change them ends (limits.ts revoke). */
  writeBackTo(sb: SuperBlock): void {
    for (const m of this.shared) if (m.file.inode?.sb === sb) this.writeBack(m, m.addr, m.addr + m.len);
  }

  /**
   * The shared mappings of `inode` that live processes hold, from the bookkeeping of the check in mmap(): where a
   * process keeps its copy of the file's bytes (a writable one is newer than the file until it writes back).
   */
  static *sharedOf(inode: Inode): Generator<SharedView> {
    for (const mm of sharers.get(inode) ?? []) {
      for (const m of mm.shared) if (m.file.inode === inode) yield { mm, memory: mm.memory, addr: m.addr, len: m.len, offset: m.offset, writable: m.writable };
    }
  }

  /**
   * For a user of the memory outside the process's threads: the memory is not given to another process (MemoryPool)
   * until the function returned is called (once is enough). One that never says so keeps it out for good.
   */
  hold(): () => void {
    this.holds++;
    let held = true;
    return () => {
      if (held) this.holds--;
      held = false;
    };
  }

  /** Someone holds the memory (hold()). */
  get held(): boolean {
    return this.holds > 0;
  }

  /** The file and the offset in it that a shared file mapping maps at `addr` (named semaphores). */
  sharedFileAt(addr: number): { file: File; offset: number } | null {
    const m = this.shared.find((s) => addr >= s.addr && addr < s.addr + s.len);
    return m ? { file: m.file, offset: m.offset + (addr - m.addr) } : null;
  }

  munmap(addr: number, len: number): void {
    if (addr % PAGE_SIZE !== 0 || len <= 0) throw new KError(E.INVAL);
    const size = pageUp(len);
    if (addr < this.base || addr + size > this.end) {
      // Unmapping something we never handed out is a no-op, like Linux.
      if (addr + size <= this.base || addr >= this.end) return;
    }
    const start = Math.max(addr, this.base);
    const end = Math.min(addr + size, this.end);
    this.unmapShared(start, end - start);
    this.uncleared = cutRange(this.uncleared, start, end - start);
    this.carve(start, end - start);
    this.addFree(start, end - start);
  }

  mremap(oldAddr: number, oldLen: number, newLen: number, flags: number): number {
    const oldSize = pageUp(oldLen);
    const newSize = pageUp(newLen);
    if (newSize === 0 || oldAddr % PAGE_SIZE !== 0) throw new KError(E.INVAL);
    // As Linux: the first page has to be mapped; shrinking then unmaps the rest of the old length whatever is there.
    if (!this.isMapped(oldAddr, PAGE_SIZE)) throw new KError(E.FAULT);
    if (newSize <= oldSize) {
      if (newSize < oldSize) this.munmap(oldAddr + newSize, oldSize - newSize);
      return oldAddr;
    }
    // Growing: all of the old length is to be one mapping.
    if (!this.isMapped(oldAddr, oldSize)) throw new KError(E.FAULT);
    // Its contents move or grow: one without access is given them now, and counts as accessible from here on.
    this.makeAccessible(oldAddr, oldSize);
    const grow = newSize - oldSize;
    const tail = oldAddr + oldSize;
    // Extend in place when the mapping is the last one or is followed by free space.
    if (tail === this.end) {
      this.mayGrowTo(tail + grow);
      this.ensureBacked(tail + grow);
      this.end = tail + grow;
      this.zeroIfDirty(tail, grow);
      return oldAddr;
    }
    const next = this.free.find((r) => r.addr === tail);
    if (next && next.len >= grow) {
      this.carve(tail, grow);
      this.zeroIfDirty(tail, grow);
      return oldAddr;
    }
    if (!(flags & MREMAP_MAYMOVE)) throw new KError(E.NOMEM);
    const at = this.mmap(0, newSize, PROT_WRITE, MAP_ANONYMOUS, null, 0);
    const mem = this.bytes;
    mem.copyWithin(at, oldAddr, oldAddr + oldSize);
    this.munmap(oldAddr, oldSize);
    return at;
  }

  /** Whether all of [addr, addr+len) is handed out. */
  private isMapped(addr: number, len: number): boolean {
    const end = addr + len;
    return addr >= this.base && end <= this.end && !this.free.some((r) => r.addr < end && r.addr + r.len > addr);
  }

  /**
   * Copies the bookkeeping for a forked child that owns `memory`, which may have a smaller maximum (mempool.ts). The
   * child's memory is to be the parent's live ranges and zero elsewhere (Kernel.copyImage): what the child may have
   * written is those (its writtenRanges until it runs).
   */
  clone(memory: WebAssembly.Memory, maxBytes: number): Mm {
    const live = this.liveRanges();
    const mm = new Mm(memory, this.base, maxBytes);
    mm.end = this.end;
    mm.highWater = this.highWater;
    mm.known = this.known;
    mm.written = live;
    mm.grown = this.grown.map((r) => ({ ...r }));
    mm.free = this.free.map((r) => ({ ...r }));
    mm.uncleared = this.uncleared.map((r) => ({ ...r }));
    mm.shared = this.shared.map((m) => ({ ...m, file: m.file.ref(), synced: m.synced.slice() }));
    for (const m of mm.shared) mm.noteSharer(m.file);
    return mm;
  }

  /** Writes back shared mappings and drops file references. */
  release(): void {
    const shared = this.shared;
    this.shared = [];
    for (const m of shared) {
      this.writeBack(m, m.addr, m.addr + m.len);
      this.noteSharer(m.file);
      m.file.unref();
    }
  }
}
