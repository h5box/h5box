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
// wiped (`dirty`: a reserve the kernel grew it by and never handed out is
// still zero). A fork child's memory is not wiped here: the kernel copies
// the parent's image over what the parent may have written, and clears what
// is left of the previous owner's (Pooled.dirty).
//
// WebKit counts the maximum of each shared memory against a budget of the
// page instead (2 GiB, the default of every program: 23 at a time). When it
// refuses one, a smaller maximum still fits: the program's own declared
// maximum is only an upper bound for the memory it imports.

import { WASM_PAGE_SIZE } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';

/** At most this many memories wait for reuse... */
const POOL_COUNT = 8;
/** ...with at most this many bytes written in total (what they hold of the host's memory). */
const POOL_BYTES = 128 << 20;
/** Memories written further are left to the garbage collector. */
export const POOL_MAX_MEMORY_BYTES = 64 << 20;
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
  /** For a copy: past its first `dirty` bytes the memory is all zero; the caller overwrites or clears those. */
  dirty?: number;
}

/**
 * A pooled memory goes to programs that ask for the maximum it was made for,
 * whatever it got. Only its first `dirty` bytes may be other than zero, and
 * of those the first `wiped` are zero. `kept`: an 'exact' image handed it back.
 */
interface Entry extends Pooled {
  asked: number;
  dirty: number;
  wiped: number;
  kept: boolean;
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
  /** The maximum asked for, of the memories made with a smaller one. */
  private readonly asked = new WeakMap<WebAssembly.Memory, number>();
  /** The bytes a memory had when handed out 'exact' (acquire): kept for reuse only as large, and for such an image first (take). */
  private readonly exact = new WeakMap<WebAssembly.Memory, number>();
  private bytes = 0;
  private readonly retryMs: number;
  private readonly onRefused: (() => void) | undefined;
  private readonly later: MemoryPoolOptions['later'];
  private wiping = false;
  /**
   * Counters for tests and diagnostics: `smaller` counts memories made with
   * less than the maximum asked for; `wipedOnTake`, the bytes wiped on the
   * way to a new process rather than before.
   */
  readonly stats = { created: 0, reused: 0, pooled: 0, unsafe: 0, smaller: 0, wipedOnTake: 0 };

  constructor(opts: MemoryPoolOptions = {}) {
    this.retryMs = opts.retryMs ?? RETRY_MS;
    this.onRefused = opts.onRefused;
    this.later = opts.later;
  }

  /**
   * Returns a shared memory with the maximum it has: the given one unless
   * the page has no room for that (see above). For a new image, it has at
   * least `pages` pages, all zero, as a new memory would be. For a copy of a
   * process (`copy`, a fork child) it has exactly `pages` pages, of which
   * the first `dirty` (Pooled.dirty) may hold what an earlier process left:
   * the caller overwrites or clears them before anything runs on it.
   * `fit` for a new image: 'large' if it may start threads, which get a
   * reserve (Mm.reserve), so the largest suits it; 'exact' for exactly
   * `pages` pages (a WASI program, Kernel.allocMemory: it could not use
   * pages it did not grow itself), kept for reuse once released only if no
   * larger then, and given to other images and copies only when nothing
   * else fits; other images take memories larger than the pool keeps when
   * written all over only when nothing else fits.
   */
  async acquire(pages: number, maxPages: number, copy: boolean, fit: 'small' | 'large' | 'exact' = 'small'): Promise<Pooled> {
    const deadline = performance.now() + this.retryMs;
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      const got = this.take(pages, maxPages, copy, fit) ?? this.create(pages, maxPages);
      if (got && fit === 'exact') this.exact.set(got.memory, got.memory.buffer.byteLength);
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
   * collector. Past `dirty` bytes it is all zero still (Mm.dirtyBytes).
   */
  release(memory: WebAssembly.Memory, maxPages: number, safe: boolean, dirty = memory.buffer.byteLength): void {
    if (!safe) {
      this.stats.unsafe++;
      return;
    }
    const handed = this.exact.get(memory);
    if (memory.buffer.byteLength > (handed ?? Infinity)) return;
    dirty = Math.min(dirty, memory.buffer.byteLength);
    if (dirty > POOL_MAX_MEMORY_BYTES) return;
    this.pool.push({ memory, maxPages, asked: this.asked.get(memory) ?? maxPages, dirty, wiped: 0, kept: handed !== undefined });
    this.bytes += dirty;
    this.stats.pooled++;
    // Over budget: let the largest go first.
    while (this.pool.length > POOL_COUNT || this.bytes > POOL_BYTES) {
      let largest = 0;
      for (let i = 1; i < this.pool.length; i++) if (this.pool[i].dirty > this.pool[largest].dirty) largest = i;
      this.remove(largest);
    }
    this.wipeLater();
  }

  /** Wipes a slice of a pooled memory on a later macrotask, and so on until all are wiped. */
  private wipeLater(): void {
    if (this.wiping || !this.later) return;
    this.wiping = true;
    this.later(() => {
      this.wiping = false;
      const entry = this.pool.find((e) => e.wiped < e.dirty);
      if (!entry) return;
      const end = Math.min(entry.dirty, entry.wiped + WIPE_SLICE);
      new Uint8Array(entry.memory.buffer, entry.wiped, end - entry.wiped).fill(0);
      entry.wiped = end;
      this.wipeLater();
    });
  }

  /** Lets go of every pooled memory. */
  clear(): void {
    this.pool.length = 0;
    this.bytes = 0;
  }

  private take(pages: number, maxPages: number, copy: boolean, fit: 'small' | 'large' | 'exact'): Pooled | null {
    const want = pages * WASM_PAGE_SIZE;
    // Made for the maximum asked for, the largest maximum first (smaller
    // ones were all the page had room for); unless for 'exact', one an
    // 'exact' image did not hand back first (grown, it is of no use to the
    // next such image). Then, for a copy, one not larger than asked (the whole
    // of it is copied over), wiped the least (those are for new images) and
    // the largest (least to grow). Otherwise, for an image that grows, a large
    // one first; for any other, any but a large one (and for 'exact' none
    // larger than asked); then the least left to wipe, and the largest or the
    // smallest.
    let pick = -1;
    let pickKey: number[] = [];
    for (let i = 0; i < this.pool.length; i++) {
      const { asked, maxPages: max, memory, dirty, wiped, kept: handed } = this.pool[i];
      const size = memory.buffer.byteLength;
      if (asked !== maxPages || max < pages || ((copy || fit === 'exact') && size > want)) continue;
      const large = size > POOL_MAX_MEMORY_BYTES ? 1 : 0;
      const kept = fit !== 'exact' && handed ? 1 : 0;
      const key = copy
        ? [-max, kept, wiped, -size]
        : fit === 'large'
          ? [-max, kept, -large, dirty - wiped, -size]
          : [-max, kept, large, dirty - wiped, size];
      if (pick < 0 || before(key, pickKey)) {
        pick = i;
        pickKey = key;
      }
    }
    if (pick < 0) return null;
    const { memory, maxPages: max, dirty, wiped, kept } = this.remove(pick);
    if (kept && fit !== 'exact') this.exact.delete(memory);
    const size = memory.buffer.byteLength;
    if (!copy && wiped < dirty) {
      // What the previous owner may have written and is not wiped yet.
      new Uint8Array(memory.buffer, wiped, dirty - wiped).fill(0);
      this.stats.wipedOnTake += dirty - wiped;
    }
    if (size < want) {
      try {
        memory.grow((want - size) / WASM_PAGE_SIZE);
      } catch {
        return null;
      }
    }
    this.stats.reused++;
    return copy ? { memory, maxPages: max, dirty } : { memory, maxPages: max };
  }

  private remove(index: number): Entry {
    const [entry] = this.pool.splice(index, 1);
    this.bytes -= entry.dirty;
    return entry;
  }
}

/** Whether key `a` sorts before `b`, element by element. */
function before(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}
