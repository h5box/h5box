// The state of one guest thread's AArch64 CPU (EL0), as the runtime sees it.
//
// The state lives in the process's linear memory, in a block the runtime maps for each thread. What runs the
// guest reads and writes it there: the core (src/arm64/core, WebAssembly; its cpu.rs has the same layout) and the
// regions it translates. This side reads and writes it between runs (system calls, signals, the start of a
// program or thread) through the typed arrays and accessors below. Only pc and the flags are kept in fields of
// its own: enter() writes them to the block before the core runs, leave() reads them back.

/** Offsets in the thread's block (little-endian): the CPU state at its start. */
export const CPU_X = 0x000; // X0..X30, then SP: 32 × 8
export const CPU_PC = 0x100;
export const CPU_NZCV = 0x108; // u32: N, Z, C, V in bits 31..28, as in PSTATE and the NZCV register
export const CPU_TPIDR = 0x110;
export const CPU_FPCR = 0x118;
export const CPU_FPSR = 0x11c;
/** The exclusive monitor: the address LDXR marked (all ones: none) and the one or two values read there. */
export const CPU_EXCL_ADDR = 0x120;
export const CPU_EXCL_VAL = 0x128;
export const CPU_EXCL_VAL2 = 0x130;
/** The address of the access that faulted, as the core leaves it. */
export const CPU_FAULT = 0x138;
export const CPU_V = 0x140; // V0..V31: 32 × 16
/** Instructions the core completed, ever (u64), and those of them that translated code ran. */
export const CPU_ICOUNT = 0x340;
export const CPU_TRANSLATED = 0x350;
/** Arrivals at an address before the core asks for it to be translated (u32); 0: it only interprets. */
export const CPU_HOT = 0x358;
/** The changes of the process's code this thread has taken note of (u32; CODE_EPOCH when it last did). */
export const CPU_SEEN = 0x360;
export const CPU_BYTES = 0x400;

/**
 * What the threads of a process share about its code, at fixed addresses below LOW and above the core's constants
 * (the core's cpu.rs has the same, and jit.rs says how it is used): how many times code was said to have changed
 * (u32, atomic), a lock held while a change is entered, and the last CODE_CHANGES changes as pairs of the first
 * and the last address changed; change number n is at n % CODE_CHANGES.
 */
export const CODE_EPOCH = 0x8000;
export const CODE_LOCK = 0x8004;
export const CODE_RING = 0x8008;
export const CODE_CHANGES = 64;
/** Held (1) while a pair of 64-bit words is compared and stored (the core's interp.rs pair_exchange()). */
export const PAIR_LOCK = 0x8208;
/**
 * Where the process mapped files for execution (ld.so's libraries): how many were (u32, atomic), then for each of the
 * first CODE_FILE_SLOTS the [from, to) of its addresses. Code there goes into the image's cache of translations as
 * the image's own code does (engine.ts). Only the runtime has it; nothing is taken off when the file goes, since
 * what the cache has is compared with the memory before anyone uses it.
 */
export const CODE_FILES = 0x8400;
export const CODE_FILE_SLOTS = 127;

/**
 * The rest of the block: the core's stack (below this offset), its decode cache, and what translated code runs by:
 * the table of regions and the count of arrivals. The runtime's parts are in runtime.ts.
 */
export const BLOCK_CORE_STACK_TOP = 0x20000;
export const BLOCK_DECODE_CACHE = 0x20000;
export const BLOCK_REGIONS = 0x30000;
export const BLOCK_HEAT = 0x40000;
export const BLOCK_BYTES = 0x50000;

/**
 * The lowest address a program has anything at (elf.ts STACK_BASE, and Linux's mmap_min_addr): below it are the
 * core's own constants, and an access there is a fault, as one through a null pointer is.
 */
export const LOW = 0x10000;

/** Why a run of the engine returned (the core's cpu.rs has the same numbers). */
export const EXIT_BUDGET = 0;
export const EXIT_SVC = 1;
/** An instruction the core does not have (SIGILL). */
export const EXIT_UNDEFINED = 2;
/** BRK (SIGTRAP). */
export const EXIT_BREAK = 3;
/** An access outside the memory (SIGSEGV); `faultAddress` says where. */
export const EXIT_FAULT = 4;
/** For engine.ts only: pc is at an address worth translating (it does, and the run goes on). */
export const EXIT_HOT = 6;
/** For engine.ts only: code of the process changed, and it drops what this thread translated from it. */
export const EXIT_SYNC = 7;

/** Thrown by Cpu.check() for an address outside the memory (a system call's argument, a signal frame). */
export class GuestFault {
  readonly address: number;
  constructor(address: number) {
    this.address = address;
  }
}

export class Cpu {
  /** X0..X30 and, at index 31, SP. */
  readonly x: BigUint64Array;
  readonly xs: BigInt64Array;
  /** The same as 32-bit halves: w[2 * i] is the low word of X[i]. */
  readonly w: Uint32Array;
  /** V0..V31 as bytes, and as a view for scalars: register i is at 16 * i. */
  readonly vb: Uint8Array;
  readonly vd: DataView;
  private readonly state: DataView;

  pc = 0;
  /** N, Z, C, V in bits 3..0. */
  nzcv = 0;
  /** Where the access was that the last run faulted on. */
  faultAddress = 0;
  /** Instructions executed (for accounting and tests). */
  count = 0;

  /** The guest memory. */
  dv!: DataView;
  u8!: Uint8Array;
  limit = 0;
  private buffer: ArrayBufferLike | null = null;
  private readonly source: () => ArrayBufferLike;

  /** `source` gives the memory's current buffer (it changes when the memory grows); the state block is at `at` in it. */
  constructor(source: () => ArrayBufferLike, at: number) {
    this.source = source;
    const buf = source();
    this.x = new BigUint64Array(buf, at + CPU_X, 32);
    this.xs = new BigInt64Array(buf, at + CPU_X, 32);
    this.w = new Uint32Array(buf, at + CPU_X, 64);
    this.vb = new Uint8Array(buf, at + CPU_V, 512);
    this.vd = new DataView(buf, at + CPU_V, 512);
    this.state = new DataView(buf, at, CPU_BYTES);
    this.refresh();
  }

  /** Takes the memory's buffer again if it has grown. */
  refresh(): void {
    const buf = this.source();
    if (buf !== this.buffer) {
      this.buffer = buf;
      this.dv = new DataView(buf);
      this.u8 = new Uint8Array(buf);
      this.limit = buf.byteLength;
    }
  }

  /** Writes pc and the flags to the block: before the core runs, or anything else reads the state there. */
  enter(): void {
    const s = this.state;
    s.setUint32(CPU_PC, this.pc, true);
    s.setUint32(CPU_PC + 4, 0, true);
    s.setUint32(CPU_NZCV, this.nzcv << 28, true);
  }

  /** Reads pc and the flags back from the block. An address outside 32 bits becomes one that faults when it is fetched. */
  leave(): void {
    const s = this.state;
    this.nzcv = s.getUint32(CPU_NZCV, true) >>> 28;
    this.pc = s.getUint32(CPU_PC + 4, true) === 0 ? s.getUint32(CPU_PC, true) : 0xfffffffc;
  }

  // The system registers and the exclusive monitor are read and written where they are, in the block.

  get tpidr(): bigint {
    return this.state.getBigUint64(CPU_TPIDR, true);
  }
  set tpidr(v: bigint) {
    this.state.setBigUint64(CPU_TPIDR, v, true);
  }
  get fpcr(): number {
    return this.state.getUint32(CPU_FPCR, true);
  }
  set fpcr(v: number) {
    this.state.setUint32(CPU_FPCR, v, true);
  }
  get fpsr(): number {
    return this.state.getUint32(CPU_FPSR, true);
  }
  set fpsr(v: number) {
    this.state.setUint32(CPU_FPSR, v, true);
  }
  /** What an exclusive load marked (the address, and above 32 bits the form of the access), or -1: nothing. */
  get exclAddress(): number {
    const high = this.state.getUint32(CPU_EXCL_ADDR + 4, true);
    return high === 0xffffffff ? -1 : high * 0x100000000 + this.state.getUint32(CPU_EXCL_ADDR, true);
  }
  set exclAddress(v: number) {
    this.state.setUint32(CPU_EXCL_ADDR, v < 0 ? 0xffffffff : v >>> 0, true);
    this.state.setUint32(CPU_EXCL_ADDR + 4, v < 0 ? 0xffffffff : Math.floor(v / 0x100000000), true);
  }
  /** The low half of the count of instructions the core completed. */
  get coreCount(): number {
    return this.state.getUint32(CPU_ICOUNT, true);
  }
  /** The low half of the count of instructions translated code completed. */
  get coreTranslated(): number {
    return this.state.getUint32(CPU_TRANSLATED, true);
  }
  /** Arrivals at an address before the core asks for its translation; 0 has it interpret everything. */
  get hot(): number {
    return this.state.getUint32(CPU_HOT, true);
  }
  set hot(v: number) {
    this.state.setUint32(CPU_HOT, v, true);
  }
  /** The changes of the process's code that this thread has taken note of. */
  get seen(): number {
    return this.state.getUint32(CPU_SEEN, true);
  }
  set seen(v: number) {
    this.state.setUint32(CPU_SEEN, v, true);
  }
  /** Where the access was that the core's run faulted on. */
  get coreFault(): number {
    return this.state.getUint32(CPU_FAULT + 4, true) === 0 ? this.state.getUint32(CPU_FAULT, true) : 0xfffffffc;
  }

  /** `a`, if [a, a + size) is inside the guest's memory (looking again in case it has grown); a fault otherwise. */
  check(a: number, size: number): number {
    if (a >= LOW && a + size <= this.limit) return a;
    this.refresh();
    if (a >= LOW && a + size <= this.limit) return a;
    throw new GuestFault(a);
  }
}
