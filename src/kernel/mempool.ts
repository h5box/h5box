// Linear memories for program images, recycled from exited processes.
//
// A page can hold only about 120 WebAssembly memories at a time whatever
// their size (each shared wasm32 memory reserves gigabytes of address
// space), and the memory of an exited process is freed only when the garbage
// collector gets to it. Starting processes one after another would run out
// of memories long before running out of RAM. So the kernel hands the memory
// of a finished image back here, and the next spawn, execve or fork gets it
// wiped instead of allocating a new one.
//
// The kernel decides when a memory is finished with: no thread of its
// previous owner may ever run on it again (see SyscallServer.kill()).
//
// Wiping a memory costs about as much as the rest of starting a process
// (a few MiB at a few GB/s), so it happens while the kernel has nothing else
// to do, a slice at a time (`later`); a memory taken before it is done is
// wiped the rest of the way then. Only what its owner may have written is
// wiped (`dirty`, Mm.writtenRanges: what was never handed out is still zero).
// A fork child's memory is not wiped here: the kernel copies what the parent
// uses over it, and clears what is left of the previous owner's (Pooled.dirty);
// it gets the one with the least of that left.
//
// WebKit counts the maximum of each shared memory against a budget of the
// page instead (2 GiB, the default of every program: 23 at a time). When it
// refuses one, a smaller maximum still fits: the program's own declared
// maximum is only an upper bound for the memory it imports.

import { WASM_PAGE_SIZE } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import { subtract, totalBytes, type Range } from './ranges.ts';

/** At most this many memories wait for reuse... */
const POOL_COUNT = 8;
/** ...with at most this many linear bytes in total (bounded below WorkerPool's pinnedBytes). */
const POOL_BYTES = 128 << 20;
/** Threshold above which a memory uses the bounded large-memory slots rather than the regular pool. */
export const POOL_MAX_MEMORY_BYTES = 64 << 20;
/**
 * Large memories (linear size past POOL_MAX_MEMORY_BYTES) kept at most: 2 covers sequential fork/exec
 * and a 2-way concurrent fork/pipeline without leaking a new WebAssembly.Memory on every fork.
 */
const LARGE_POOL_COUNT = 2;
/**
 * Total linear bytes kept in the large-memory slots (1 GiB): bounds idle retention while still
 * keeping two <=512 MiB memories (e.g. WebKit thread reserves) or one <=1 GiB memory (e.g. a glibc
 * multi-threaded process that reaches 576–768 MiB before forking).
 */
const LARGE_POOL_BYTES = 1024 << 20;
/** How long an allocation keeps retrying while the page is out of memories. */
const RETRY_MS = 2000;
/** The smallest maximum to fall back to when a larger one is refused (64 MiB). */
const MIN_FALLBACK_MAX_PAGES = 1024;
/** Bytes wiped per macrotask: about a tenth of a millisecond, which a system call may wait for. */
const WIPE_SLICE = 256 << 10;

/**
 * `pages` rounded down to one of four steps between two powers of two (by less than a quarter of it): the maximum
 * of a memory held to what is left (Kernel.allocMemory), which the next image held to about as much asks for again.
 */
export function stepDown(pages: number): number {
  const quarter = (1 << (31 - Math.clz32(pages))) >> 2;
  return quarter ? pages - (pages % quarter) : pages;
}

/** A memory and the maximum it was made with, in pages (WebAssembly.Memory does not tell). */
export interface Pooled {
  memory: WebAssembly.Memory;
  maxPages: number;
  /** For a copy: outside these ranges the memory is all zero; the caller overwrites or clears them. */
  dirty?: Range[];
  /** Handed out 'exact' (acquire): the bytes it had then, to give back with it (release). */
  exact?: number;
}

/**
 * A pooled memory goes to programs that ask for the maximum it was made for,
 * whatever it got. Only `left` may be other than zero: what its owner may have
 * written (`written` bytes of it) and is not wiped yet. `kept`: an 'exact'
 * image handed it back.
 */
interface Entry {
  memory: WebAssembly.Memory;
  maxPages: number;
  asked: number;
  size: number;
  written: number;
  left: Range[];
  kept: boolean;
  seq: number;
}

export interface MemoryPoolOptions {
  retryMs?: number;
  /** The host refused to make a memory (the page has no room for it): whatever keeps old ones alive may let go. */
  onRefused?: () => void;
  /** Runs `fn` on a later macrotask, when the host gets to it: released memories are wiped there. Without it, when taken. */
  later?: (fn: () => void) => void;
}

export class MemoryPool {
  private readonly pool: Entry[] = [];
  private readonly large: Entry[] = [];
  /** The maximum asked for, of the memories made with a smaller one. */
  private readonly asked = new WeakMap<WebAssembly.Memory, number>();
  private bytes = 0;
  private poolSize = 0;
  private largeBytes = 0;
  private seq = 0;
  private readonly retryMs: number;
  private readonly onRefused: (() => void) | undefined;
  private readonly later: MemoryPoolOptions['later'];
  private wiping = false;
  /**
   * Counters for tests and diagnostics: `smaller` counts memories made with
   * less than the maximum asked for; `wipedOnTake`, the bytes wiped on the
   * way to a new process rather than before; `forkCopied` and `forkCleared`,
   * the bytes the kernel copied into fork children and cleared in them
   * (Kernel.copyImage).
   */
  readonly stats = { created: 0, reused: 0, pooled: 0, unsafe: 0, smaller: 0, wipedOnTake: 0, forkCopied: 0, forkCleared: 0 };

  constructor(opts: MemoryPoolOptions = {}) {
    this.retryMs = opts.retryMs ?? RETRY_MS;
    this.onRefused = opts.onRefused;
    this.later = opts.later;
  }

  /**
   * Returns a shared memory with the maximum it has: the given one unless
   * the page has no room for that (see above). For a new image, it has at
   * least `pages` pages, all zero, as a new memory would be. For a copy of a
   * process (`copy`: the ranges the caller copies over it, for a fork child)
   * it has exactly `pages` pages, of which Pooled.dirty may hold what an
   * earlier process left: the caller overwrites or clears that before anything
   * runs on it. It gets the one with the least of that outside `copy`.
   * `fit` for a new image: 'large' if it may start threads, which get a
   * reserve (Mm.reserve), so the largest suits it; 'exact' for exactly
   * `pages` pages (a WASI program, Kernel.allocMemory: it could not use
   * pages it did not grow itself), with Pooled.exact; other images take
   * memories larger than the pool keeps when written all over only when
   * nothing else fits.
   */
  async acquire(pages: number, maxPages: number, copy: Range[] | null, fit: 'small' | 'large' | 'exact' = 'small'): Promise<Pooled> {
    const deadline = performance.now() + this.retryMs;
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      const got = this.take(pages, maxPages, copy, fit) ?? this.create(pages, maxPages);
      if (got && fit === 'exact') got.exact = pages * WASM_PAGE_SIZE;
      if (got) return got;
      // Out of memories for now: the garbage collector frees those of
      // exited processes sooner or later, and exits may refill the pool.
      // Pooled memories that do not fit count against the limit too.
      this.clear();
      if (performance.now() >= deadline) throw new KError(E.NOMEM, 'cannot allocate memory for a new process');
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  /** A new memory with the maximum asked for, or the largest smaller one the page has room for. */
  private create(pages: number, maxPages: number): Pooled | null {
    const floor = Math.min(maxPages, Math.max(pages, MIN_FALLBACK_MAX_PAGES));
    for (let max = maxPages; ; max = Math.max(floor, max >> 1)) {
      try {
        const memory = new WebAssembly.Memory({ initial: pages, maximum: max, shared: true });
        this.stats.created++;
        if (max < maxPages) {
          this.stats.smaller++;
          this.asked.set(memory, maxPages);
        }
        return { memory, maxPages: max };
      } catch {
        if (max === maxPages) this.onRefused?.();
        if (max === floor) return null;
      }
    }
  }

  /**
   * Takes back the memory of an image that has finished. `safe` says that
   * no thread can still run on it; otherwise it is left to the garbage
   * collector. Outside `dirty` it is all zero still (Mm.writtenRanges; by
   * default all of it may have been written).
   * `exact`: its Pooled.exact; it is kept only if no larger now (grown, it
   * is of no use to the next such image), and given to such an image first.
   */
  release(memory: WebAssembly.Memory, maxPages: number, safe: boolean, dirty?: Range[], exact?: number): void {
    if (!safe) {
      this.stats.unsafe++;
      return;
    }
    const size = memory.buffer.byteLength;
    if (exact !== undefined && size > exact) return;
    const left = subtract(dirty ?? [{ addr: 0, len: size }], [{ addr: size, len: Infinity }]);
    const written = totalBytes(left);
    if (size > POOL_MAX_MEMORY_BYTES) {
      if (size > LARGE_POOL_BYTES) return;
      this.large.push({ memory, maxPages, asked: this.asked.get(memory) ?? maxPages, size, written, left, kept: exact !== undefined, seq: ++this.seq });
      this.largeBytes += size;
      this.stats.pooled++;
      // Over budget: drop the oldest first so the memory that just exited stays for the next fork/exec.
      while (this.large.length > LARGE_POOL_COUNT || this.largeBytes > LARGE_POOL_BYTES) this.remove(this.large, 0);
      this.wipeLater();
      return;
    }
    this.pool.push({ memory, maxPages, asked: this.asked.get(memory) ?? maxPages, size, written, left, kept: exact !== undefined, seq: ++this.seq });
    this.bytes += written;
    this.poolSize += size;
    this.stats.pooled++;
    // Over budget: let the largest go first.
    while (this.pool.length > POOL_COUNT || this.poolSize > POOL_BYTES) {
      let largest = 0;
      for (let i = 1; i < this.pool.length; i++) if (this.pool[i].size > this.pool[largest].size) largest = i;
      this.remove(this.pool, largest);
    }
    this.wipeLater();
  }

  /** Wipes a slice of a pooled memory on a later macrotask, and so on until all are wiped. */
  private wipeLater(): void {
    if (this.wiping || !this.later) return;
    this.wiping = true;
    this.later(() => {
      this.wiping = false;
      const entry = this.pool.find((e) => e.left.length > 0) ?? this.large.find((e) => e.left.length > 0);
      if (!entry) return;
      const bytes = new Uint8Array(entry.memory.buffer);
      for (let budget = WIPE_SLICE; budget > 0 && entry.left.length > 0; ) {
        const r = entry.left[0];
        const n = Math.min(r.len, budget);
        bytes.fill(0, r.addr, r.addr + n);
        budget -= n;
        if (n === r.len) entry.left.shift();
        else entry.left[0] = { addr: r.addr + n, len: r.len - n };
      }
      this.wipeLater();
    });
  }

  /** Lets go of every pooled memory. */
  clear(): void {
    this.pool.length = 0;
    this.bytes = 0;
    this.poolSize = 0;
    this.dropLarge();
  }

  /** Lets go of the bounded large-memory slots (when the box goes quiet or the host refuses a new memory). */
  dropLarge(): void {
    this.large.length = 0;
    this.largeBytes = 0;
  }

  /** Appends memories currently kept in the large-memory slots to `out` (for WorkerPool.inUse accounting). */
  addLargeMemories(out: WebAssembly.Memory[]): void {
    for (let i = 0; i < this.large.length; i++) out.push(this.large[i].memory);
  }

  /** Memories currently kept in the large-memory slots. */
  largeMemories(): WebAssembly.Memory[] {
    return this.large.map((e) => e.memory);
  }

  private take(pages: number, maxPages: number, copy: Range[] | null, fit: 'small' | 'large' | 'exact'): Pooled | null {
    const want = pages * WASM_PAGE_SIZE;
    // Made for the maximum asked for, the largest maximum first (smaller
    // ones were all the page had room for); unless for 'exact', one an
    // 'exact' image did not hand back first (grown, it is of no use to the
    // next such image). Then, for a copy, one not larger than asked (the copy
    // decides its size), preferring an already-large memory when asked for one
    // (avoiding inflating a small memory), with the least left to clear besides
    // what the copy overwrites, of those the least wiped (the others are for
    // new images), the largest (least to grow), and the most recently exited.
    // Otherwise, for an image that grows or already wants a large memory, a
    // large one first; for any other, any but a large one (and for 'exact'
    // none larger than asked); then the least left to wipe, the largest or
    // the smallest, and the most recently exited.
    let pickList: Entry[] = this.pool;
    let pick = -1;
    let pickKey: number[] = [];
    const passes = this.large.length > 0 ? 2 : 1;
    for (let pass = 0; pass < passes; pass++) {
      const list = pass === 0 ? this.pool : this.large;
      for (let i = 0; i < list.length; i++) {
        const { asked, maxPages: max, memory, written, left, kept: handed, seq } = list[i];
        const size = memory.buffer.byteLength;
        if (asked !== maxPages || max < pages || ((copy || fit === 'exact') && size > want)) continue;
        const large = size > POOL_MAX_MEMORY_BYTES ? 1 : 0;
        const kept = fit !== 'exact' && handed ? 1 : 0;
        const unwiped = totalBytes(left);
        const key = copy
          ? [-max, kept, -large, totalBytes(subtract(left, copy)), written - unwiped, -size, -seq]
          : fit === 'large' || want > POOL_MAX_MEMORY_BYTES
            ? [-max, kept, -large, unwiped, -size, -seq]
            : [-max, kept, large, unwiped, size, -seq];
        if (pick < 0 || before(key, pickKey)) {
          pickList = list;
          pick = i;
          pickKey = key;
        }
      }
    }
    if (pick < 0) return null;
    const { memory, maxPages: max, left } = this.remove(pickList, pick);
    const size = memory.buffer.byteLength;
    if (!copy && left.length > 0) {
      // What the previous owner may have written and is not wiped yet.
      const bytes = new Uint8Array(memory.buffer);
      for (const r of left) bytes.fill(0, r.addr, r.addr + r.len);
      this.stats.wipedOnTake += totalBytes(left);
    }
    if (size < want) {
      try {
        memory.grow((want - size) / WASM_PAGE_SIZE);
      } catch {
        return null;
      }
    }
    this.stats.reused++;
    return copy ? { memory, maxPages: max, dirty: left } : { memory, maxPages: max };
  }

  private remove(list: Entry[], index: number): Entry {
    const [entry] = list.splice(index, 1);
    if (list === this.large) this.largeBytes -= entry.size;
    else {
      this.bytes -= entry.written;
      this.poolSize -= entry.size;
    }
    return entry;
  }
}

/** Whether key `a` sorts before `b`, element by element. */
function before(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}
