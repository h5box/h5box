// What the threads and processes that run one AArch64 executable share of its translations (docs/arm64-jit.md,
// 翻译·共用): a buffer the kernel's loader makes with the image, which every worker that runs the image gets.
//
// It starts small and grows as records are entered, up to CACHE_BYTES (a host that cannot grow a SharedArrayBuffer
// gets CACHE_FIXED_BYTES from the start).
//
// It holds records. A record is a module of translated regions together with the instructions it was made from,
// so that whoever has those instructions at those addresses can use the module, and nobody else does. Records are
// only added, and nothing here is ever locked: a worker may be ended at any point of what it does to the buffer,
// and what the others see stays whole.
//
// That a module is the translation of its instructions is taken on trust, from where it was made: the translator
// works in the process's memory (its arena, its thread's block), where any thread of the process may write. So a
// record is for everyone (its owner 0) only if the process that made it had one thread then: nothing else wrote to
// its memory while the translator ran (processes share no memory here, and the kernel writes a process's memory
// only in that thread's own system calls). A process that has had another thread enters its records under a tag
// of its own (engine.ts EngineOptions.tag), which only its threads take; they take at most half the cache.
//
// The buffer, in 32-bit words:
//
//   CACHE_TEXT      the addresses the image's executable segments lie between: only code there, and in the files
//                   a process maps for execution (cpu.ts CODE_FILES), is entered
//   CACHE_TOP       bytes of the buffer in use; a record's room is taken by moving this up
//   CACHE_ID        which cache this is, among those the realm that made it made: a worker that gives the kernel a
//                   module it compiled of a record says which cache the record is of (engine.ts, loader.ts)
//   CACHE_CLAIMS    addresses being translated right now, so that others wait for the record instead of
//                   translating the same (engine.ts; a claim nobody takes back is waited for only a moment)
//   CACHE_LOG       where the records are, in the order they were entered; 0: none yet. A record is entered here
//                   when all of it is written
//
// and a record:
//
//   the number of regions, the words its source takes, the bytes of its module, its owner (0, or a process's tag)
//   for each region: its address, and the two addresses its code lies between (both 0: no region there)
//   the source: runs of an address, a count, and so many instructions
//   the module

/**
 * The most a cache takes. Python's took 8 MiB, what it was first, within six short scripts (its libraries' code is
 * in it); the kernel keeps every record's module compiled (loader.ts keepArm64Module), and WebKit counts the
 * maximum of a shared buffer against the page's budget.
 */
export const CACHE_BYTES = 32 << 20;
/** What a cache starts with, what it grows by, and what it is where it cannot grow. */
export const CACHE_INITIAL_BYTES = 256 << 10;
export const CACHE_GROW_BYTES = 1 << 20;
const CACHE_FIXED_BYTES = 8 << 20;
export const CACHE_TEXT = 0;
export const CACHE_TOP = 2;
export const CACHE_ID = 3;
export const CACHE_CLAIMS = 16;
export const CACHE_CLAIM_SLOTS = 64;
export const CACHE_LOG = 80;
export const CACHE_RECORDS = 8112;
/** A record's words before its regions, and for each region; where its owner is. */
export const RECORD_HEAD = 4;
export const RECORD_REGION = 3;
export const RECORD_OWNER = 3;

let made = 0;

/** The cache of an image whose executable segments lie in [lo, hi). */
export function createCache(lo: number, hi: number): SharedArrayBuffer {
  let buffer = new SharedArrayBuffer(CACHE_INITIAL_BYTES, { maxByteLength: CACHE_BYTES });
  if (!buffer.growable) buffer = new SharedArrayBuffer(CACHE_FIXED_BYTES);
  const words = new Int32Array(buffer);
  words[CACHE_TEXT] = lo;
  words[CACHE_TEXT + 1] = hi;
  words[CACHE_ID] = ++made;
  words[CACHE_TOP] = 4 * (CACHE_LOG + CACHE_RECORDS);
  return buffer;
}

/** The records entered so far, as their offsets (for tests and figures). */
export function cacheRecords(buffer: SharedArrayBuffer): number[] {
  const words = new Int32Array(buffer);
  const records: number[] = [];
  for (let i = 0; i < CACHE_RECORDS && Atomics.load(words, CACHE_LOG + i) !== 0; i++) records.push(words[CACHE_LOG + i]);
  return records;
}
