// The core (src/arm64/core: Rust compiled to WebAssembly, src/arm64/core.wasm) as this side sees it: one
// instance per thread, on the process's memory, running the guest whose state is in the thread's block.
//
// The core executes every instruction there is here: it interprets, translates hot code into WebAssembly modules
// and runs what has been translated (docs/arm64-jit.md). It stops for what only this side can do: a system call,
// a signal to raise, and code worth translating, for engine.ts to compile what the core then translates.

import {
  BLOCK_BYTES,
  BLOCK_CORE_STACK_TOP,
  BLOCK_DECODE_CACHE,
  BLOCK_HEAT,
  BLOCK_REGIONS,
  CODE_CHANGES,
  PAIR_LOCK,
  CODE_EPOCH,
  CODE_RING,
  CPU_BYTES,
  CPU_EXCL_ADDR,
  CPU_EXCL_VAL,
  CPU_EXCL_VAL2,
  CPU_FAULT,
  CPU_FPCR,
  CPU_FPSR,
  CPU_HOT,
  CPU_ICOUNT,
  CPU_NZCV,
  CPU_PC,
  CPU_SEEN,
  CPU_TPIDR,
  CPU_TRANSLATED,
  CPU_V,
  EXIT_FAULT,
  EXIT_HOT,
  EXIT_SYNC,
  type Cpu,
} from './cpu.ts';

export interface Core {
  /** Runs from the pc in the block for about `budget` instructions; `flags` 1: interpret only, and stop after a branch taken. */
  core_run(block: number, budget: number, flags: number): number;
  /** The row of the decode table (decode.ts) an instruction belongs to, or -1: for tests. */
  core_decode(insn: number): number;
  core_abi(index: number): number;
  /**
   * Translates the region at `pc` and those its exits lead to into a module, in `bytes` of memory at `arena`; returns
   * the module's length, or 0. `limit`: instructions in a region at most (0: the core's own); `flags`: TRANSLATE_*.
   * At `arena` it leaves, as 32-bit numbers: the module's offset from `arena`; the number of regions; where the
   * instructions the module was made from are, from `arena`, and how many words they take (cache.ts: a record's
   * source); then for each region its address and the two addresses its code lies between (both 0: nothing is
   * translated there).
   */
  core_translate(block: number, pc: number, arena: number, bytes: number, limit: number, flags: number): number;
  /**
   * Enters a region: its address and its function's slot in the table (0: nothing is translated there; SLOT_PENDING).
   * 1: entered; 2: the address keeps what it had (a region, or that there is none); 0: the table of regions is full.
   */
  core_register(block: number, pc: number, slot: number): number;
  /** Code in [addr, addr + len) is about to be read for the sake of translated code: changes to it from now on are entered for every thread. */
  core_mark(addr: number, len: number): void;
  /** How many more regions the table of regions takes. */
  core_room(block: number): number;
  /** Forgets every region of the thread. */
  core_flush(block: number): void;
  /** Takes the region at `pc` out of the thread's table: the address is without one again. */
  core_unregister(block: number, pc: number): void;
  /**
   * Code in [addr, addr + len) may have changed. Where a thread of the process has translated code, the change is
   * entered for all of them (cpu.ts CODE_*), and each one's core_run() stops with EXIT_SYNC until it has taken note.
   */
  core_invalidate(addr: number, len: number): void;
  __stack_pointer: WebAssembly.Global;
  /** Where the functions of translated regions go. */
  __indirect_function_table: WebAssembly.Table;
}

/**
 * core_register()'s slot for an address whose region is in a module this thread does not have yet (the image's
 * cache has it): arrived at often enough, the core stops there as at a hot address, sooner than at one.
 */
export const SLOT_PENDING = -1;

/**
 * core_translate()'s flags: the engine has tail calls; only the region asked for; every call is followed into the
 * procedure called if that is small, whether or not the thread has arrived there before; none is.
 */
export const TRANSLATE_TAIL_CALLS = 1;
export const TRANSLATE_SINGLE = 2;
export const TRANSLATE_FOLLOW_ALL = 4;
export const TRANSLATE_FOLLOW_NONE = 8;
/** The engine's relaxed multiply-add (relaxed SIMD) rounds once: FMADD and the like are translated with it. */
export const TRANSLATE_FMA = 16;

/** Runs the guest for about `budget` instructions; returns why it stopped (EXIT_* of cpu.ts). */
export type Interpret = (budget: number) => number;

/**
 * The layout the core must have been built with, in core_abi()'s order from 1 (0 is the number of rows of its decode
 * table, which is its own affair): then an upper bound, the block's parts, and the least the translator's arena may be.
 */
const ABI = [CPU_PC, CPU_NZCV, CPU_TPIDR, CPU_FPCR, CPU_FPSR, CPU_EXCL_ADDR, CPU_EXCL_VAL, CPU_EXCL_VAL2, CPU_FAULT, CPU_V, CPU_ICOUNT, CPU_TRANSLATED, CPU_HOT];
const ABI_BLOCK = [BLOCK_CORE_STACK_TOP, BLOCK_DECODE_CACHE, BLOCK_REGIONS, BLOCK_HEAT, BLOCK_BYTES];
const ABI_CODE = [CPU_SEEN, CODE_EPOCH, CODE_RING, CODE_CHANGES, PAIR_LOCK];
/** The memory the translator works in (core_translate()'s arena). */
export const ARENA_BYTES = 0x100000;

/**
 * An instance of the core for the thread whose block is at `block` in `memory`. Throws if the module was built
 * for another layout than this code has (a core.wasm older than the sources).
 */
export function instantiateCore(module: WebAssembly.Module, memory: WebAssembly.Memory, block: number): Core {
  // What the core asks besides the memory: the clock behind the guest's counter (CNTVCT_EL0), in nanoseconds.
  const now = (): number => performance.now() * 1e6;
  const core = new WebAssembly.Instance(module, { env: { memory, now } }).exports as unknown as Core;
  const differs = (): never => {
    throw new Error('arm64: core.wasm was built for another layout than this runtime (rebuild it: tools/arm64/build-core.mjs)');
  };
  let at = 1;
  for (const want of ABI) if (core.core_abi(at++) !== want) differs();
  if (core.core_abi(at++) > CPU_BYTES) differs();
  for (const want of ABI_BLOCK) if (core.core_abi(at++) !== want) differs();
  if (core.core_abi(at++) > ARENA_BYTES) differs();
  for (const want of ABI_CODE) if (core.core_abi(at++) !== want) differs();
  core.__stack_pointer.value = block + BLOCK_CORE_STACK_TOP;
  return core;
}

/**
 * Runs the guest with the core, for the CPU whose state is in the block at `block`. `hot`: called with an address the
 * core found worth translating (it has to give the address a region, or say there is none: the core asks until then).
 * `sync`: called when code of the process changed (it has to set cpu.seen: the core asks until then).
 */
export function coreInterpreter(core: Core, cpu: Cpu, block: number, hot?: (pc: number) => void, sync?: () => void): Interpret {
  return (budget) => {
    let left = budget;
    for (;;) {
      cpu.enter();
      const before = cpu.coreCount;
      let why: number;
      try {
        why = core.core_run(block, left, 0);
      } catch (err) {
        // A trap in the core itself (never the guest's doing: its accesses are checked): its stack is left as it was.
        core.__stack_pointer.value = block + BLOCK_CORE_STACK_TOP;
        throw err;
      }
      cpu.leave();
      const done = (cpu.coreCount - before) >>> 0;
      cpu.count += done;
      left -= done;
      if (why === EXIT_FAULT) cpu.faultAddress = cpu.coreFault;
      if (why === EXIT_HOT && hot) {
        hot(cpu.pc);
        continue;
      }
      if (why === EXIT_SYNC && sync) {
        sync();
        continue;
      }
      return why;
    }
  };
}
