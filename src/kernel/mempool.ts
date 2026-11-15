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

import { WASM_PAGE_SIZE } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';

/** At most this many memories wait for reuse... */
const POOL_COUNT = 8;
/** ...holding at most this many bytes in total. */
const POOL_BYTES = 128 << 20;
/** Larger memories are left to the garbage collector. */
const POOL_MAX_MEMORY_BYTES = 64 << 20;
/** How long an allocation keeps retrying while the page is out of memories. */
const RETRY_MS = 2000;

interface Pooled {
  memory: WebAssembly.Memory;
  maxPages: number;
}

export class MemoryPool {
  private readonly pool: Pooled[] = [];
  private bytes = 0;
  private readonly retryMs: number;
  /** Counters for tests and diagnostics. */
  readonly stats = { created: 0, reused: 0, pooled: 0, unsafe: 0 };

  constructor(opts: { retryMs?: number } = {}) {
    this.retryMs = opts.retryMs ?? RETRY_MS;
  }

  /**
   * Returns a shared memory with the given maximum whose contents are all
   * zero, as a new one would be. It has at least `pages` pages, or exactly
   * `pages` if `exact` (a fork child must match its parent).
   */
  async acquire(pages: number, maxPages: number, exact: boolean): Promise<WebAssembly.Memory> {
    const deadline = performance.now() + this.retryMs;
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      const reused = this.take(pages, maxPages, exact);
      if (reused) return reused;
      try {
        const memory = new WebAssembly.Memory({ initial: pages, maximum: maxPages, shared: true });
        this.stats.created++;
        return memory;
      } catch {
        // Out of memories for now: the garbage collector frees those of
        // exited processes sooner or later, and exits may refill the pool.
        // Pooled memories that do not fit count against the limit too.
        this.clear();
      }
      if (performance.now() >= deadline) throw new KError(E.NOMEM, 'cannot allocate memory for a new process');
      await new Promise((resolve) => setTimeout(resolve, delay));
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
    this.pool.push({ memory, maxPages });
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

  private take(pages: number, maxPages: number, exact: boolean): WebAssembly.Memory | null {
    const want = pages * WASM_PAGE_SIZE;
    // Exact: the largest that is not too large (least to grow). Otherwise
    // the smallest (least to wipe).
    let pick = -1;
    let pickSize = 0;
    for (let i = 0; i < this.pool.length; i++) {
      const entry = this.pool[i];
      const size = entry.memory.buffer.byteLength;
      if (entry.maxPages !== maxPages || (exact && size > want)) continue;
      if (pick < 0 || (exact ? size > pickSize : size < pickSize)) {
        pick = i;
        pickSize = size;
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
    return memory;
  }

  private remove(index: number): WebAssembly.Memory {
    const [entry] = this.pool.splice(index, 1);
    this.bytes -= entry.memory.buffer.byteLength;
    return entry.memory;
  }
}
