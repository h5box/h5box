// Reading an AArch64 Linux executable (ELF64, little-endian): what the kernel's loader needs to size the
// process's memory and what the runtime needs to put the program in it. No allocation of addresses here
// beyond the load bias: the guest's address space is the process's linear memory (docs/arm64-jit.md).

import { encodeOsBytes, utf8Decode } from '../shared/codec.ts';

export const EM_AARCH64 = 183;
const ET_EXEC = 2;
const ET_DYN = 3;
const PT_LOAD = 1;
const PT_INTERP = 3;
const PT_PHDR = 6;
const PT_GNU_STACK = 0x6474e551;

const PAGE = 4096;
/** The lowest address a program has anything at (cpu.ts LOW): an access below it faults, as one through a null pointer does. */
export const STACK_BASE = 0x10000;
/**
 * The main thread's stack, from STACK_BASE up, under the program: one that overflows comes below it and faults
 * (SIGSEGV), as on Linux it comes to the guard gap. Linux lets it grow to 8 MiB (RLIMIT_STACK); here all of it
 * counts as written, cleared when the memory goes to another process and copied by fork: 8 MiB made a fork a
 * quarter slower. A program linked higher than this leaves room under it that is counted the same anyway: the
 * stack takes it, up to STACK_MAX_BYTES (mainStack()).
 */
export const STACK_BYTES = 2 << 20;
export const STACK_MAX_BYTES = 8 << 20;

/**
 * The main thread's stack of a program whose lowest address is `start`: from STACK_BASE, `bytes` long (0: there is no
 * room for it under the program). Past it, one after another, the areas of `sizes` the runtime keeps of the thread
 * (its block, the translator's room), where the room under the program holds them too: their addresses (`at`), or none.
 */
export function mainStack(start: number, sizes: number[]): { bytes: number; at: number[] } {
  const room = start - STACK_BASE;
  const own = sizes.reduce((a, b) => a + b, 0);
  if (room < STACK_BYTES) return { bytes: 0, at: [] };
  if (room < STACK_BYTES + own) return { bytes: STACK_BYTES, at: [] };
  const bytes = Math.min(STACK_MAX_BYTES, Math.floor((room - own) / 0x10000) * 0x10000);
  let next = STACK_BASE + bytes;
  return { bytes, at: sizes.map((size) => (next += size) - size) };
}
/** Where a position-independent executable is put: past the main thread's stack. */
export const PIE_BASE = STACK_BASE + STACK_BYTES;
/** The guest's addresses end here: the largest linear memory the kernel makes (32768 pages). */
export const ADDRESS_LIMIT = 0x80000000;

export interface ElfSegment {
  vaddr: number;
  offset: number;
  filesz: number;
  memsz: number;
  /** PF_X 1, PF_W 2, PF_R 4. */
  flags: number;
}

export interface ElfImage {
  /** Added to every address of the file (0 for an executable linked at fixed addresses). */
  bias: number;
  entry: number;
  segments: ElfSegment[];
  /** Address of the program headers in memory, for AT_PHDR (0 if no segment holds them). */
  phdr: number;
  phentsize: number;
  phnum: number;
  /** Lowest and one past the highest address of the segments, to page boundaries. */
  start: number;
  end: number;
  /** The addresses its executable segments lie between: its code, as the file has it. */
  text: [number, number];
  /** The requested program interpreter (a dynamically linked program), or null. */
  interp: string | null;
  /** The stack size the program asks for (PT_GNU_STACK's p_memsz), or 0. */
  stackSize: number;
  /** Linked at fixed addresses (ET_EXEC), not placed at `base` (ET_DYN). */
  fixed: boolean;
}

/**
 * What the strings of a new program's arguments and environment may take, with a pointer each, as Linux counts them
 * (ARG_MAX: a quarter of RLIMIT_STACK; here of the smallest stack a program gets, which they go on), and one
 * string at most (MAX_ARG_STRLEN). More is E2BIG, before the old program is gone.
 */
export const ARG_MAX = STACK_BYTES / 4;
const MAX_ARG_STRLEN = 32 * 4096;

export function argsFit(argv: string[], env: string[]): boolean {
  let total = 0;
  for (const s of [argv, env].flat()) {
    const n = encodeOsBytes(s).length + 1;
    if (n > MAX_ARG_STRLEN) return false;
    total += n + 8;
  }
  return total <= ARG_MAX;
}

/** Whether a file starting with `head` is an AArch64 ELF executable (64-bit, little-endian). */
export function isArm64Elf(head: Uint8Array): boolean {
  return (
    head.length >= 20 &&
    head[0] === 0x7f &&
    head[1] === 0x45 &&
    head[2] === 0x4c &&
    head[3] === 0x46 &&
    head[4] === 2 &&
    head[5] === 1 &&
    (head[18] | (head[19] << 8)) === EM_AARCH64
  );
}

/**
 * Reads the executable; throws an Error that says what is wrong with it. A position-independent file is put at `base`
 * (the main program at PIE_BASE; its program interpreter, ld.so, right past the main program: loader.ts arm64Pair).
 */
export function parseElf(bytes: Uint8Array, base = PIE_BASE): ElfImage {
  if (!isArm64Elf(bytes) || bytes.length < 64) throw new Error('not an AArch64 ELF executable');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u64 = (at: number): number => {
    const v = dv.getBigUint64(at, true);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('a value in the ELF headers is out of range');
    return Number(v);
  };
  const type = dv.getUint16(16, true);
  if (type !== ET_EXEC && type !== ET_DYN) throw new Error('not an executable (ET_EXEC or ET_DYN)');
  const entry = u64(24);
  const phoff = u64(32);
  const phentsize = dv.getUint16(54, true);
  const phnum = dv.getUint16(56, true);
  if (phentsize < 56 || phnum === 0 || phoff + phentsize * phnum > bytes.length) throw new Error('bad program headers');

  const segments: ElfSegment[] = [];
  let interp: string | null = null;
  let phdr = 0;
  let stackSize = 0;
  for (let i = 0; i < phnum; i++) {
    const at = phoff + i * phentsize;
    const ptype = dv.getUint32(at, true);
    const flags = dv.getUint32(at + 4, true);
    const offset = u64(at + 8);
    const vaddr = u64(at + 16);
    const filesz = u64(at + 32);
    const memsz = u64(at + 40);
    if (ptype === PT_LOAD) {
      if (filesz > memsz || offset + filesz > bytes.length) throw new Error('a segment reaches outside the file');
      segments.push({ vaddr, offset, filesz, memsz, flags });
    } else if (ptype === PT_INTERP) {
      if (offset + filesz > bytes.length) throw new Error('bad PT_INTERP');
      interp = utf8Decode(bytes.subarray(offset, offset + filesz)).replace(/\0.*$/, '');
    } else if (ptype === PT_PHDR) phdr = vaddr;
    else if (ptype === PT_GNU_STACK) stackSize = memsz;
  }
  if (segments.length === 0) throw new Error('no loadable segment');
  // Without PT_PHDR: the headers are where the segment that holds their file offset puts them.
  if (!phdr) {
    const holder = segments.find((s) => phoff >= s.offset && phoff + phentsize * phnum <= s.offset + s.filesz);
    if (holder) phdr = holder.vaddr + (phoff - holder.offset);
  }
  let lo = Infinity;
  let hi = 0;
  let textLo = Infinity;
  let textHi = 0;
  for (const s of segments) {
    if (s.vaddr < lo) lo = s.vaddr;
    if (s.vaddr + s.memsz > hi) hi = s.vaddr + s.memsz;
    if (s.flags & 1) {
      if (s.vaddr < textLo) textLo = s.vaddr;
      if (s.vaddr + s.memsz > textHi) textHi = s.vaddr + s.memsz;
    }
  }
  const bias = type === ET_DYN ? base - (lo - (lo % PAGE)) : 0;
  const start = bias + lo - (lo % PAGE);
  const end = Math.ceil((bias + hi) / PAGE) * PAGE;
  // A fixed-address executable below 64 KiB (the runtime's: cpu.ts LOW), or beyond what a linear memory can hold,
  // cannot be placed.
  if (start < STACK_BASE) throw new Error(`a segment below ${STACK_BASE >>> 10} KiB, where the runtime keeps its own`);
  if (end > ADDRESS_LIMIT - (64 << 20)) throw new Error(`linked above the ${ADDRESS_LIMIT >>> 20} MiB the address space has (link it lower, or as a position-independent executable)`);
  if (entry + bias < start || entry + bias >= end) throw new Error('the entry point is outside the segments');
  const text: [number, number] = textLo <= textHi ? [bias + textLo, bias + textHi] : [0, 0];
  return { bias, entry: entry + bias, segments, phdr: phdr ? phdr + bias : 0, phentsize, phnum, start, end, text, interp, stackSize, fixed: type === ET_EXEC };
}

/** Copies the segments into the memory `u8`, which is zero where they go (a fresh image's memory). */
export function loadSegments(u8: Uint8Array, bytes: Uint8Array, image: ElfImage): void {
  for (const s of image.segments) u8.set(bytes.subarray(s.offset, s.offset + s.filesz), image.bias + s.vaddr);
}
