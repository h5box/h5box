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
// WebKit counts the maximum of each shared memory against a budget of the
// page instead (2 GiB, the default of every program: 23 at a time). When it
// refuses one, a smaller maximum still fits: the program's own declared
// maximum is only an upper bound for the memory it imports.
//
// New memories may be made away from the kernel's thread (Platform.newMemory).

import { WASM_PAGE_SIZE } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import type { Platform } from './platform.ts';

/** At most this many memories wait for reuse... */
const POOL_COUNT = 8;
/** ...holding at most this many bytes in total. */
const POOL_BYTES = 128 << 20;
/** Larger memories are left to the garbage collector. */
const POOL_MAX_MEMORY_BYTES = 64 << 20;
/** How long an allocation keeps retrying while the page is out of memories. */
const RETRY_MS = 2000;
/** The smallest maximum to fall back to when a larger one is refused (64 MiB). */
const MIN_FALLBACK_MAX_PAGES = 1024;

/** A memory and the maximum it was made with, in pages (WebAssembly.Memory does not tell). */
export interface Pooled {
  memory: WebAssembly.Memory;
  maxPages: number;
}

/** A pooled memory goes to programs that ask for the maximum it was made for, whatever it got. */
interface Entry extends Pooled {
  asked: number;
}

export class MemoryPool {
  private readonly pool: Entry[] = [];
  /** The maximum asked for, of the memories made with a smaller one. */
  private readonly asked = new WeakMap<WebAssembly.Memory, number>();
  private bytes = 0;
  private readonly retryMs: number;
  private readonly newMemory: NonNullable<Platform['newMemory']>;
  /** Counters for tests and diagnostics: `smaller` counts memories made with less than the maximum asked for. */
  readonly stats = { created: 0, reused: 0, pooled: 0, unsafe: 0, smaller: 0 };

  constructor(opts: { retryMs?: number; newMemory?: Platform['newMemory'] } = {}) {
    this.retryMs = opts.retryMs ?? RETRY_MS;
    this.newMemory = opts.newMemory ?? newMemoryHere;
  }

  /**
   * Returns a shared memory whose contents are all zero, as a new one would
   * be, with the maximum it has. It has at least `pages` pages, or exactly
   * `pages` if `exact` (a fork child must match its parent), and the given
   * maximum unless the page has no room for that (see above).
   */
  async acquire(pages: number, maxPages: number, exact: boolean): Promise<Pooled> {
    const deadline = performance.now() + this.retryMs;
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      const got = this.take(pages, maxPages, exact) ?? (await this.create(pages, maxPages));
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
  private async create(pages: number, maxPages: number): Promise<Pooled | null> {
    const floor = Math.min(maxPages, Math.max(pages, MIN_FALLBACK_MAX_PAGES));
    for (let max = maxPages; ; max = Math.max(floor, max >> 1)) {
      const memory = await this.newMemory(pages, max);
      if (memory) {
        this.stats.created++;
        if (max < maxPages) {
          this.stats.smaller++;
          this.asked.set(memory, maxPages);
        }
        return { memory, maxPages: max };
      }
      if (max === floor) return null;
    }
  }

  /**
   * Takes back the memory of an image that has finished. `safe` says that
   * no thread can still run on it; otherwise it is left to the garbage
   * collector.
   */
  release(memory: WebAssembly.Memory, maxPages: number, safe: boolean): void {
    if (!safe) {
      this.stats.unsafe++;
      return;
    }
    const size = memory.buffer.byteLength;
    if (size > POOL_MAX_MEMORY_BYTES) return;
    this.pool.push({ memory, maxPages, asked: this.asked.get(memory) ?? maxPages });
    this.bytes += size;
    this.stats.pooled++;
    // Over budget: let the largest go first.
    while (this.pool.length > POOL_COUNT || this.bytes > POOL_BYTES) {
      let largest = 0;
      for (let i = 1; i < this.pool.length; i++) {
        if (this.pool[i].memory.buffer.byteLength > this.pool[largest].memory.buffer.byteLength) largest = i;
      }
      this.remove(largest);
    }
  }

  /** Lets go of every pooled memory. */
  clear(): void {
    this.pool.length = 0;
    this.bytes = 0;
  }

  private take(pages: number, maxPages: number, exact: boolean): Pooled | null {
    const want = pages * WASM_PAGE_SIZE;
    // Made for the maximum asked for, the largest maximum first (smaller
    // ones were all the page had room for); then, if exact, the largest that
    // is not too large (least to grow), otherwise the smallest (least to wipe).
    let pick = -1;
    let pickSize = 0;
    let pickMax = 0;
    for (let i = 0; i < this.pool.length; i++) {
      const entry = this.pool[i];
      const size = entry.memory.buffer.byteLength;
      if (entry.asked !== maxPages || entry.maxPages < pages || (exact && size > want)) continue;
      const better = entry.maxPages !== pickMax ? entry.maxPages > pickMax : exact ? size > pickSize : size < pickSize;
      if (pick < 0 || better) {
        pick = i;
        pickSize = size;
        pickMax = entry.maxPages;
      }
    }
    if (pick < 0) return null;
    const memory = this.remove(pick);
    // The previous owner may have touched every byte.
    new Uint8Array(memory.buffer).fill(0);
    if (pickSize < want) {
      try {
        memory.grow((want - pickSize) / WASM_PAGE_SIZE);
      } catch {
        return null;
      }
    }
    this.stats.reused++;
    return { memory, maxPages: pickMax };
  }

  private remove(index: number): WebAssembly.Memory {
    const [entry] = this.pool.splice(index, 1);
    this.bytes -= entry.memory.buffer.byteLength;
    return entry.memory;
  }
}

/** Platform.newMemory on the kernel's own thread, for hosts that do not say otherwise. */
export async function newMemoryHere(initial: number, maximum: number): Promise<WebAssembly.Memory | null> {
  try {
    return new WebAssembly.Memory({ initial, maximum, shared: true });
  } catch {
    return null;
  }
}
