// What runs the guest's instructions for the runtime (docs/arm64-jit.md, 翻译).
//
// Everything happens in WebAssembly, in the core (core.ts): it interprets, counts where the guest's branches
// arrive, and runs the regions that have been translated, going from one to the next without coming back here.
// This file does what only JavaScript can: when the core stops at an address that is hot, it has the core
// translate the region there into a module, compiles and instantiates it on the process's memory, and tells
// the core the slots of the module's functions in its table.
//
// A module is translated once for all who run the image: it is entered, with the instructions it was made from,
// in the image's cache (cache.ts), and the other threads of the process, a forked child, the next process that
// runs the same file take it from there, after comparing those instructions with what their own memory has.
// And compiled once: the thread that compiles a record's module gives it to the kernel, which sends the image's
// modules with each process and thread it starts; instantiating is each thread's.
//
// And it drops what was translated from code that has changed. The code is the process's: whichever thread
// changes it (IC IVAU, munmap and the like) has the core enter the change where every thread sees it (cpu.ts
// CODE_*; the core's jit.rs), and each thread's core stops for its engine to drop the modules made from that
// code, before it runs anything translated again.

import { CACHE_CLAIMS, CACHE_CLAIM_SLOTS, CACHE_GROW_BYTES, CACHE_LOG, CACHE_RECORDS, CACHE_TEXT, CACHE_TOP, RECORD_HEAD, RECORD_OWNER, RECORD_REGION } from './cache.ts';
import { ARENA_BYTES, SLOT_PENDING, TRANSLATE_FMA, TRANSLATE_FOLLOW_ALL, TRANSLATE_FOLLOW_NONE, TRANSLATE_SINGLE, TRANSLATE_TAIL_CALLS, coreInterpreter, type Core } from './core.ts';
import { CODE_CHANGES, CODE_EPOCH, CODE_FILE_SLOTS, CODE_FILES, CODE_RING, type Cpu } from './cpu.ts';

export interface Engine {
  /** Runs from cpu.pc for about `budget` instructions; returns why it stopped (EXIT_* of cpu.ts) with cpu.pc at the next instruction. */
  run(budget: number): number;
  /** Code in [addr, addr + len) may have changed: no thread of the process may run again what was translated from it. */
  invalidate(addr: number, len: number): void;
  /** The process mapped a file at [addr, addr + len) to execute it: what is translated there goes into the image's cache too. */
  mapped(addr: number, len: number): void;
  /**
   * For tests and figures: the regions the thread has, how many of them it took from the image's cache (another
   * thread or process translated them), the modules it compiled, and the instructions translated code ran.
   */
  readonly stats: { regions: number; adopted: number; compiled: number; translated: number };
}

export interface EngineOptions {
  /** The memory the guest runs in, and the address of the thread's block in it. */
  memory: WebAssembly.Memory;
  state: number;
  /** The thread's instance of the core (core.ts). */
  core: Core;
  /** Translate the code arrived at often to WebAssembly; needs `arena`. Without it everything is interpreted. */
  jit?: boolean;
  /** Gives the address of ARENA_BYTES (core.ts) of the memory for the translator to work in, when it is first needed; below 1 if there is none. */
  arena?: () => number;
  /** The image's cache of translations (cache.ts), which the threads and processes that run the image share; without it the thread's translations are its own. */
  cache?: SharedArrayBuffer;
  /** The modules of the cache's records compiled so far, by where the records start (words): taken as they are. The thread adds those it compiles. */
  modules?: Map<number, WebAssembly.Module>;
  /** Told of each module of a record of the cache that the thread compiled, for the threads and processes after it to have. */
  compiled?: (record: number, module: WebAssembly.Module) => void;
  /**
   * The process's tag (cache.ts), and whether it has had another thread: its records are then entered under the tag,
   * which only its threads take. Without them: 0, and one thread.
   */
  tag?: number;
  threaded?: () => boolean;
  /** Arrivals at an address before it is translated. */
  threshold?: number;
  /** For tests: instructions in a region at most, and whether a module holds only the region asked for. */
  limit?: number;
  single?: boolean;
  /** For tests: follow every call into a small procedure, whether or not the thread has arrived there before ('all'); follow none. */
  calls?: 'all' | 'none';
}

/**
 * Arrivals at an address before the region there is translated. Low enough that a loop is translated within a
 * few thousand instructions, high enough that code run a few hundred times is not: translating, compiling and
 * first running a module costs what interpreting some hundred thousand instructions does, and in a process that
 * runs for a fraction of a second (the first run of python3: 400 → 1000 takes 20–25% less time) that is most of
 * what translating saves. What only reaches this in many runs (it is not counted across processes) stays
 * interpreted: a run of the same program from the fifth on takes some 20–25% longer than with 400 (docs/arm64-jit.md,
 * 什么时候翻译).
 */
export const HOT = 1000;

/** Whether the engine has tail calls (`return_call`), by which a region goes on to the next: (func return_call 0). */
const TAIL_CALLS = WebAssembly.validate(
  new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02, 0x01, 0x00, 0x0a, 0x06, 0x01, 0x04, 0x00, 0x12, 0x00, 0x0b]),
);

/**
 * Whether the relaxed multiply-add of relaxed SIMD rounds once here, as a fused multiply-add does, for doubles and
 * for singles: (1 + 2^-27)(1 - 2^-27) - 1 is -2^-54 then, and 0 with the product rounded first (1 + 2^-13 and
 * 1 - 2^-13 for singles). The specification lets an engine do either; those that have FMA instructions use them.
 */
function fusedMadd(): boolean {
  const splats = (from: number, op: number): number[] => [0, 1, 2].flatMap((i) => [0x20, from + i, 0xfd, op]);
  // (f64, f64, f64, f32, f32, f32) -> i32: both are not zero.
  const body = [
    0x00, ...splats(0, 0x14), 0xfd, 0x87, 0x02, 0xfd, 0x21, 0x00, 0x44, 0, 0, 0, 0, 0, 0, 0, 0, 0x62,
    ...splats(3, 0x13), 0xfd, 0x85, 0x02, 0xfd, 0x1f, 0x00, 0x43, 0, 0, 0, 0, 0x5c, 0x71, 0x0b,
  ];
  const bytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x01, 0x60, 0x06, 0x7c, 0x7c, 0x7c, 0x7d, 0x7d, 0x7d, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00, 0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00, 0x0a, body.length + 2, 0x01, body.length, ...body,
  ]);
  try {
    const f = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.f as (...v: number[]) => number;
    return f(1 + 2 ** -27, 1 - 2 ** -27, -1, 1 + 2 ** -13, 1 - 2 ** -13, -1) === 1;
  } catch {
    return false;
  }
}
const FMA = fusedMadd();

/**
 * How long a thread waits for another that is translating the address it has come to (a translation takes well
 * under a millisecond): whoever claimed the address may have been ended before giving it back.
 */
const CLAIM_MS = 100;

/** A module of translated regions in this thread. */
interface Translated {
  /** Its functions' slots in the table of functions: `count` from `base`. */
  base: number;
  count: number;
  /** The addresses the thread's table of regions has from it. */
  entries: number[];
  /** For each of its regions, the first and the last address of the code it was made from. */
  code: number[];
}

export function createEngine(cpu: Cpu, options: EngineOptions): Engine {
  const { memory, state, core } = options;

  const table = core.__indirect_function_table;
  const flags =
    (TAIL_CALLS ? TRANSLATE_TAIL_CALLS : 0) |
    (FMA ? TRANSLATE_FMA : 0) |
    (options.single ? TRANSLATE_SINGLE : 0) |
    (options.calls === 'all' ? TRANSLATE_FOLLOW_ALL : options.calls === 'none' ? TRANSLATE_FOLLOW_NONE : 0);
  const cache = options.jit && options.cache ? new Int32Array(options.cache) : null;
  /** The modules of the cache's records this thread has: given, or compiled here. */
  const moduleOf = options.modules ?? new Map<number, WebAssembly.Module>();
  const modules: Translated[] = [];
  /** Addresses the core was told have nothing to translate. */
  const none: number[] = [];
  /** What the image's cache has, by the address of a region: the records (where they start, in words) with one for it; and how much of its log has been read. */
  const known = new Map<number, number[]>();
  let read = 0;
  const tag = options.tag ?? 0;
  const threaded = options.threaded ?? ((): boolean => false);
  /** Whether a record entered by `owner` is one this thread may take (cache.ts): everyone's, or the process's own. */
  const trusted = (owner: number): boolean => owner === 0 || owner === tag;
  /**
   * The table of functions from `floor` up is the regions': up to `top` it is in use, but for the runs of slots
   * that modules dropped gave back (`free`, by their length). When everything is forgotten it is used from `floor` again.
   */
  const floor = table.length;
  let top = floor;
  const free: number[][] = [];
  let regions = 0;
  let adopted = 0;
  let compiles = 0;
  let arena = 0;

  const forget = (): void => {
    // The table of regions first: nothing then leads to the functions that go.
    core.core_flush(state);
    for (let i = floor; i < top; i++) table.set(i, null);
    top = floor;
    modules.length = 0;
    none.length = 0;
    free.length = 0;
    // What the cache has is still there to be taken.
    for (const pc of known.keys()) core.core_register(state, pc, SLOT_PENDING);
  };
  /** Drops what was translated from code between `first` and `last`. */
  const drop = (first: number, last: number): void => {
    for (let i = modules.length - 1; i >= 0; i--) {
      const m = modules[i];
      if (!m.code.some((lo, k) => k % 2 === 0 && lo <= last && m.code[k + 1] >= first)) continue;
      // The module goes whole: its regions go from one to another without asking the table of regions.
      for (const pc of m.entries) core.core_unregister(state, pc);
      for (let slot = m.base; slot < m.base + m.count; slot++) table.set(slot, null);
      (free[m.count] ??= []).push(m.base);
      modules.splice(i, 1);
    }
    for (let i = none.length - 1; i >= 0; i--) {
      if (none[i] < first || none[i] > last) continue;
      core.core_unregister(state, none[i]);
      none.splice(i, 1);
    }
  };
  /** Takes note of the changes of the process's code since this thread last did. */
  const sync = (): void => {
    const shared = new Uint32Array(memory.buffer, CODE_EPOCH, 2 + 2 * CODE_CHANGES);
    const ring = (CODE_RING - CODE_EPOCH) >> 2;
    const epoch = Atomics.load(shared, 0);
    // Change n is entered at n % CODE_CHANGES before the count says n + 1: while the count is cpu.seen + CODE_CHANGES,
    // change cpu.seen's place may be being written over. That far behind, all of the ring is suspect.
    const behind = (): number => (Atomics.load(shared, 0) - cpu.seen) >>> 0;
    if (behind() >= CODE_CHANGES) forget();
    else {
      for (let n = cpu.seen; n !== epoch; n = (n + 1) >>> 0) drop(shared[ring + 2 * (n % CODE_CHANGES)], shared[ring + 2 * (n % CODE_CHANGES) + 1]);
      // More changes came meanwhile: what was read above may be of them.
      if (behind() >= CODE_CHANGES) forget();
    }
    cpu.seen = epoch;
  };
  const register = (pc: number, slot: number): number => {
    const entered = core.core_register(state, pc, slot);
    if (entered === 0) throw new Error('arm64: the table of regions is full');
    return entered;
  };

  /**
   * Whether the code at `a` is of a file the process runs: the image's (the program's, and its interpreter's), or one
   * it mapped for execution (cpu.ts CODE_FILES: ld.so's libraries, which are put at the same addresses each time
   * the program runs). What is translated there is for the image's cache; code the program makes itself is not.
   */
  const filed = (a: number): boolean => {
    if (a >= cache![CACHE_TEXT] && a < cache![CACHE_TEXT + 1]) return true;
    const files = new Uint32Array(memory.buffer, CODE_FILES, 1 + 2 * CODE_FILE_SLOTS);
    for (let i = 0, n = Math.min(Atomics.load(files, 0), CODE_FILE_SLOTS); i < n; i++) if (a >= files[1 + 2 * i] && a < files[2 + 2 * i]) return true;
    return false;
  };

  /** Reads what the cache's log has got since it was last read: the addresses of those regions are pending here. */
  const scan = (): void => {
    if (!cache) return;
    for (let at: number; read < CACHE_RECORDS && (at = Atomics.load(cache, CACHE_LOG + read)) !== 0; read++) {
      if (!trusted(cache[(at >> 2) + RECORD_OWNER])) continue;
      for (let i = 0, e = (at >> 2) + RECORD_HEAD; i < cache[at >> 2]; i++, e += RECORD_REGION) {
        if (cache[e + 1] === cache[e + 2]) continue;
        const records = known.get(cache[e]);
        if (records) records.push(at >> 2);
        else known.set(cache[e], [at >> 2]);
        core.core_register(state, cache[e], SLOT_PENDING);
      }
    }
  };
  /** Whether the instructions the record at word `r` of the cache was made from are what this process has at their addresses. */
  const matches = (r: number): boolean => {
    const count = cache![r];
    // As when the thread translates: the process is told that this code is in use before it is read, so that a
    // change after the comparison is one this thread hears of.
    for (let i = 0, e = r + RECORD_HEAD; i < count; i++, e += RECORD_REGION) core.core_mark(cache![e + 1], cache![e + 2] - cache![e + 1]);
    const code = new Int32Array(memory.buffer);
    let at = r + RECORD_HEAD + RECORD_REGION * count;
    for (const end = at + cache![r + 1]; at < end; ) {
      const first = cache![at] >>> 2;
      const n = cache![at + 1];
      if (first + n > code.length) return false;
      at += 2;
      for (let k = 0; k < n; k++) if (code[first + k] !== cache![at + k]) return false;
      at += n;
    }
    return true;
  };
  /** The module of the record at word `r` of `w` (cache.ts), compiled; the cache's are compiled once. */
  const compile = (w: Int32Array, r: number): WebAssembly.Module => {
    let module = w === cache ? moduleOf.get(r) : undefined;
    if (module) return module;
    // A copy: a module is compiled from bytes of its own, not from memory that others write.
    module = new WebAssembly.Module(new Uint8Array(w.buffer, 4 * (r + RECORD_HEAD + RECORD_REGION * w[r] + w[r + 1]), w[r + 2]).slice());
    compiles++;
    if (w === cache) keep(r, module);
    return module;
  };
  const keep = (r: number, module: WebAssembly.Module): void => {
    moduleOf.set(r, module);
    // The kernel keeps those that are everyone's (loader.ts keepArm64Module).
    if (cache![r + RECORD_OWNER] === 0) options.compiled?.(r, module);
  };
  /** Makes the module of the record at word `r` of `w` (cache.ts) this thread's: compiled, its functions in the table, its regions entered. */
  const adopt = (w: Int32Array, r: number): WebAssembly.Module => {
    const count = w[r];
    // What is entered now is entered together: with too little room for all of it, everything else goes first
    // (a module of which the table has only some regions would be translated again for the others).
    if (core.core_room(state) < count) forget();
    const module = compile(w, r);
    let base = free[count]?.pop();
    if (base === undefined) {
      base = top;
      if (base + count > table.length) table.grow(base + count - table.length);
      top += count;
    }
    const m: Translated = { base, count, entries: [], code: [] };
    modules.push(m);
    // Its regions' functions go into the table as it is instantiated.
    new WebAssembly.Instance(module, { env: { memory, table, base } });
    for (let i = 0, e = r + RECORD_HEAD; i < count; i++, e += RECORD_REGION) {
      if (w[e + 1] === w[e + 2]) continue;
      // An address that has a region of another module keeps it; this one is then reached from inside the module only.
      if (register(w[e], base + i) === 1) m.entries.push(w[e]);
      m.code.push(w[e + 1], w[e + 2] - 1);
      regions++;
    }
    return module;
  };
  /** Gives `pc` its region from the image's cache, if a record there was made from the code this process has. */
  const take = (pc: number): boolean => {
    scan();
    for (const r of known.get(pc) ?? []) {
      if (!matches(r)) continue;
      const before = regions;
      adopt(cache!, r);
      adopted += regions - before;
      return true;
    }
    return false;
  };
  /**
   * Enters a record in the image's cache, if it has room: its bytes first, then its place in the log. Returns where it
   * starts (words), or -1. The room is taken first, then the buffer grown to hold it, if no other thread has.
   */
  const publish = (record: Int32Array): number => {
    const buffer = options.cache!;
    const end = (at: number): number => at + 4 * record.length;
    // A process's own records leave half of the cache to everyone's.
    const room = record[RECORD_OWNER] === 0 ? buffer.maxByteLength : buffer.maxByteLength / 2;
    let at: number;
    do {
      at = Atomics.load(cache!, CACHE_TOP);
      if (end(at) > room) return -1;
    } while (Atomics.compareExchange(cache!, CACHE_TOP, at, end(at)) !== at);
    if (end(at) > buffer.byteLength) {
      try {
        buffer.grow(Math.min(buffer.maxByteLength, Math.ceil(end(at) / CACHE_GROW_BYTES) * CACHE_GROW_BYTES));
      } catch {
        // Another thread grew it past that meanwhile, or the host has not the memory: the room taken is lost then.
      }
      if (end(at) > buffer.byteLength) return -1;
    }
    cache!.set(record, at >> 2);
    for (let i = read; i < CACHE_RECORDS; i++) if (Atomics.compareExchange(cache!, CACHE_LOG + i, 0, at) === 0) return at >> 2;
    return -1;
  };

  /** Gives the address `pc` a region, or tells the core that it has none. */
  const translate = (pc: number): void => {
    // Code of the image is translated by one of those who run it: who comes to the same address meanwhile waits
    // for the record, and translates only if none comes.
    const shared = cache !== null && filed(pc);
    const claim = CACHE_CLAIMS + ((pc >>> 2) & (CACHE_CLAIM_SLOTS - 1));
    let mine = shared && Atomics.compareExchange(cache, claim, 0, pc) === 0;
    try {
      if (shared) {
        // A claim that outlasts the wait is nobody's any more: this thread's, then.
        if (!mine && Atomics.load(cache, claim) === pc) mine = Atomics.wait(cache, claim, pc, CLAIM_MS) === 'timed-out';
        // Whoever had the claim before entered the record before giving the claim back: after this thread last looked.
        if (take(pc)) return;
      }
      if (arena === 0) arena = options.arena!();
      const length = arena > 0 ? core.core_translate(state, pc, arena, ARENA_BYTES, options.limit ?? 0, flags) : 0;
      if (length === 0) {
        if (core.core_room(state) < 1) forget();
        none.push(pc);
        register(pc, 0);
        return;
      }
      // The record of this translation (cache.ts), put together from what the core left in the arena.
      const told = new Int32Array(memory.buffer, arena, 4 + RECORD_REGION * 16);
      const [offset, count, source, words] = told;
      // The arena is the process's memory: another of its threads may have written what the core left there. Out of
      // bounds, the record would be written over its own head (its owner), so the thread interprets from here on.
      if (!(count >= 0 && count <= 16 && words >= 0 && source >= 0 && offset >= 0 && source + 4 * words <= ARENA_BYTES && offset + length <= ARENA_BYTES)) {
        throw new RangeError('arm64: the arena was written over during a translation');
      }
      const record = new Int32Array(RECORD_HEAD + RECORD_REGION * count + words + ((length + 3) >> 2));
      record.set([count, words, length, threaded() ? tag : 0]);
      record.set(told.subarray(4, 4 + RECORD_REGION * count), RECORD_HEAD);
      record.set(new Int32Array(memory.buffer, arena + source, words), RECORD_HEAD + RECORD_REGION * count);
      new Uint8Array(record.buffer).set(new Uint8Array(memory.buffer, arena + offset, length), 4 * (RECORD_HEAD + RECORD_REGION * count + words));
      const module = adopt(record, 0);
      let inside = shared;
      for (let i = 0, e = RECORD_HEAD; i < count; i++, e += RECORD_REGION) {
        if (record[e + 1] === record[e + 2]) {
          none.push(record[e]);
          register(record[e], 0);
        } else if (shared && !(filed(record[e + 1]) && filed(record[e + 2] - 1))) inside = false;
      }
      // Not a third record for an address: its code keeps changing (the others are of what it was before).
      if (inside && (known.get(pc)?.length ?? 0) < 2) {
        const r = publish(record);
        if (r >= 0) keep(r, module);
      }
    } finally {
      if (mine) {
        Atomics.store(cache!, claim, 0);
        Atomics.notify(cache!, claim);
      }
    }
  };

  // The block is new, or the copy a forked child has of its parent's: what it says of regions is not this instance's.
  core.core_flush(state);
  cpu.seen = Atomics.load(new Uint32Array(memory.buffer, CODE_EPOCH, 1), 0);
  cpu.hot = options.jit && options.arena ? (options.threshold ?? HOT) : 0;
  if (cpu.hot) scan();
  const run = coreInterpreter(
    core,
    cpu,
    state,
    (pc) => {
      try {
        if (!take(pc)) translate(pc);
      } catch (err) {
        // Out of memory for a module, or a module the engine refuses: this thread interprets from here on.
        cpu.hot = 0;
        forget();
        if (!(err instanceof WebAssembly.CompileError) && !(err instanceof RangeError)) throw err;
      }
    },
    sync,
  );

  return {
    run,
    invalidate(addr, len) {
      core.core_invalidate(addr, len);
      if (cpu.seen !== Atomics.load(new Uint32Array(memory.buffer, CODE_EPOCH, 1), 0)) sync();
    },
    mapped(addr, len) {
      if (!cache) return;
      // The count, then the place: whoever reads the count before the place is written finds [0, 0) there.
      const files = new Uint32Array(memory.buffer, CODE_FILES, 1 + 2 * CODE_FILE_SLOTS);
      const i = Atomics.add(files, 0, 1);
      if (i < CODE_FILE_SLOTS) files.set([addr, addr + len], 1 + 2 * i);
    },
    get stats() {
      return { regions, adopted, compiled: compiles, translated: cpu.coreTranslated };
    },
  };
}
