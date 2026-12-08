// What the AArch64 unit tests share: a memory with a CPU in it, the state before each vector of
// arm64-vectors.json (as tests/programs/arm64/gen-vectors.py makes it), the comparison with what the judge left,
// and the core as an interpreter only, which is what translated code is compared with.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { ARENA_BYTES, type Core } from '../../src/arm64/core.ts';
import { BLOCK_BYTES, Cpu, EXIT_BUDGET, EXIT_FAULT } from '../../src/arm64/cpu.ts';
import { loadSegments, parseElf, type ElfImage } from '../../src/arm64/elf.ts';

const M64 = (1n << 64n) - 1n;
export const CODE = 0x400000;
export const CODE_SIZE = 0x10000;
export const PC = 0x408000;
export const DATA = 0x100000;
export const DATA_SIZE = 0x40000;
export const DATA_MID = 0x120000;
/** The thread's block (BLOCK_BYTES of cpu.ts): above the first 64 KiB, where the core's constants are. */
export const STATE = 0x20000;
/** Where the translator works (ARENA_BYTES of core.ts). */
export const ARENA = 0x200000;
const EDGE = [0n, 1n, M64, 1n << 63n, (1n << 63n) - 1n, 0xffffffffn, 0x80000000n, 0x7fffffffn];
const NICE = [0.0, 1.0, -1.0, 0.5, 1.5, -2.5, 3.0, 100.0, 1e10, -1e-5, 123456.789, 2.5, 7.0, 0.1, 1e30, -65536.0, 4294967296.0, 9.3e18, 0.4999999, -0.75];
const SPECIAL64 = [0n, 1n << 63n, 0x7ff0000000000000n, 0xfff0000000000000n, 0x7ff8000000000000n, 0xfff8000000000123n, 0x7ffc000000000456n,
  0x7ff0000000000001n, 0xfff4000000000abcn, 0x7ff4000000000789n, 1n, 0x800fffffffffffffn, 0x0010000000000000n, 0x7fefffffffffffffn,
  0x3ff0000000000001n, 0x4330000000000001n, 0x43e0000000000000n, 0xc3e0000000000000n];
const SPECIAL32 = [0n, 1n << 31n, 0x7f800000n, 0xff800000n, 0x7fc00000n, 0xffc00123n, 0x7fe00456n, 0x7f800001n, 0xffa00abcn, 0x7f900789n, 1n,
  0x807fffffn, 0x00800000n, 0x7f7fffffn, 0x477fe000n, 0x477ff000n, 0x38800000n, 0x33800000n, 0x4f000000n, 0xcf000000n, 0x3eaaaaabn];
/** The bits of FPSR the core keeps as the architecture does: QC. */
const FPSR_KEPT = 1 << 27;

function splitMix(seed: number): () => bigint {
  let s = BigInt(seed);
  return () => {
    s = (s + 0x9e3779b97f4a7c15n) & M64;
    let z = s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M64;
    return z ^ (z >> 31n);
  };
}

const fillData = new Uint8Array(DATA_SIZE);
for (let i = 0; i < DATA_SIZE; i++) fillData[i] = (i * 131 + (i >> 8) * 7 + 5) & 0xff;

export type Vector = [name: string, insn: string, seed: number, kind: number, pc: number | null, nzcv?: number, changed?: Record<string, string>, crc?: number];

export const VECTORS = JSON.parse(readFileSync(new URL('./arm64-vectors.json', import.meta.url), 'utf8')) as { judge: string; vectors: Vector[] };

/** The vectors by the row of the decode table they were made from. */
export function vectorsByName(): Map<string, Vector[]> {
  const byName = new Map<string, Vector[]>();
  for (const v of VECTORS.vectors) byName.set(v[0], [...(byName.get(v[0]) ?? []), v]);
  return byName;
}

/** A shared memory as a process has, with the code and data areas of the vectors and a CPU's state block. */
/**
 * Rules the vectors rarely get to: [what, the instruction, V registers before (the others zero), V0 after, FPSR.QC
 * after], as the judge gave them. The first signalling NaN of the operands made quiet, else the first quiet one; an
 * operation that is invalid gives the default NaN, also beside a quiet NaN added to infinity times zero; FNMUL
 * negates, and FMLS and FRECPS negate their first operand before anything else, a NaN too. SQDMLAL saturates twice
 * the product before it adds, and SQRDMULH saturates only the least number times itself (both show only where the
 * operands are that), and only the elements an instruction has count for QC.
 */
export const RARE: [string, number, Record<number, bigint>, bigint, boolean?][] = [
  ['fadd d0, d1, d2: a quiet NaN, then a signalling one', 0x1e622820, { 1: 0x7ff8000000000123n, 2: 0x7ff4000000000abcn }, 0x7ffc000000000abcn],
  ['fnmul d0, d1, d2: of a NaN', 0x1e628820, { 1: 0x7ff8000000000123n, 2: 0x3ff0000000000000n }, 0xfff8000000000123n],
  ['fnmul d0, d1, d2: infinity times zero', 0x1e628820, { 1: 0x7ff0000000000000n, 2: 0x0n }, 0xfff8000000000000n],
  ['fmadd d0, d1, d2, d3: a quiet NaN plus infinity times zero', 0x1f420c20, { 1: 0x7ff0000000000000n, 2: 0x0n, 3: 0xfff8000000000456n }, 0x7ff8000000000000n],
  ['fmadd d0, d1, d2, d3: a signalling NaN plus infinity times zero', 0x1f420c20, { 1: 0x7ff0000000000000n, 2: 0x0n, 3: 0x7ff4000000000abcn }, 0x7ffc000000000abcn],
  ['fmaxnm d0, d1, d2: a quiet NaN and a number', 0x1e626820, { 1: 0x7ff8000000000123n, 2: 0xc014000000000000n }, 0xc014000000000000n],
  ['fmaxnm d0, d1, d2: a quiet NaN and a signalling one', 0x1e626820, { 1: 0x7ff8000000000123n, 2: 0x7ff4000000000abcn }, 0x7ffc000000000abcn],
  ['fmls v0.4s, v1.4s, v2.4s: NaNs in each', 0x4ea2cc20, { 0: 0x3f8000003f8000007fc000113f800000n, 1: 0xffa00033400000003f8000007fc00022n, 2: 0x3f8000007fc00044404000003f800000n }, 0x7fe000337fc000447fc00011ffc00022n],
  ['frinta v0.4s, v1.4s: halves away from zero', 0x6e218820, { 1: 0xbefffffd3f000000c020000040200000n }, 0x800000003f800000c040000040400000n],
  ['frecps v0.2d, v1.2d, v2.2d: of a NaN, negated first', 0x4e62fc20, { 1: 0x7ff80000000001237ff8000000000123n, 2: 0x3ff00000000000007ff4000000000abcn }, 0xfff80000000001237ffc000000000abcn],
  ['sqdmlal v0.4s, v1.4h, v2.4h: twice the product saturated before the sum', 0x0e629020, { 0: 0x7fffffff0000000580000000ffffffffn, 1: 0x8000800080008000n, 2: 0x8000800000018000n }, 0x7fffffff7fffffff800000007ffffffen, true],
      ['sqrdmulh v0.8h, v1.8h, v2.8h: the least times the least saturates', 0x6e62b420, { 1: 0x80000000000000007fff800080001234n, 2: 0xffff0000000000007fff80007fff4000n }, 0x10000000000007ffe7fff8001091an, true],
  ['sqrdmulh h0, h1, h2: only the lowest element counts', 0x7e62b420, { 1: 0x800080001234n, 2: 0x800080004000n }, 0x91an],
  ['sqrdmulh v0.4h, v1.4h, v2.4h: only the lower half counts', 0x2e62b420, { 1: 0x80000000000000001234n, 2: 0x80000000000000004000n }, 0x91an],
];

export class Machine {
  readonly memory = new WebAssembly.Memory({ initial: (CODE + CODE_SIZE) >> 16, maximum: (CODE + CODE_SIZE) >> 16, shared: true });
  readonly bytes = new Uint8Array(this.memory.buffer);
  readonly dv = new DataView(this.memory.buffer);
  readonly cpu = new Cpu(() => this.memory.buffer, STATE);
  private before: bigint[] = [];
  private vBefore: bigint[] = [];

  constructor() {
    for (let i = 0; i < CODE_SIZE; i++) this.bytes[CODE + i] = (i * 29 + 3) & 0xff;
  }

  resetData(): void {
    this.bytes.set(fillData, DATA);
  }

  vreg(i: number): bigint {
    return (this.cpu.vd.getBigUint64(i * 16 + 8, true) << 64n) | this.cpu.vd.getBigUint64(i * 16, true);
  }

  /** The state before a vector (gen-vectors.py's initial()), with the instruction at PC. */
  initial(insn: number, seed: number, kind: number): void {
    const cpu = this.cpu;
    const rng = splitMix(seed);
    for (let i = 0; i < 31; i++) {
      const r = rng();
      cpu.x[i] = (r & 3n) === 0n ? EDGE[Number((r >> 8n) & 7n)] : rng();
    }
    for (let i = 1; i < 5; i++) cpu.x[i] = BigInt(DATA_MID) + (rng() & 31n) * 16n;
    for (let i = 5; i < 8; i++) cpu.x[i] = rng() & 63n;
    cpu.x[31] = BigInt(DATA_MID + 0x1000) + (rng() & 31n) * 16n;
    cpu.nzcv = Number(rng() & 15n);
    for (let i = 0; i < 32; i++) {
      cpu.vb.fill(0, i * 16, i * 16 + 16);
      if (kind === 0) {
        cpu.vd.setBigUint64(i * 16, rng(), true);
        cpu.vd.setBigUint64(i * 16 + 8, rng(), true);
      } else if (kind === 1) cpu.vd.setFloat64(i * 16, NICE[Number(rng() % BigInt(NICE.length))], true);
      else if (kind === 2) cpu.vd.setFloat32(i * 16, NICE[Number(rng() % BigInt(NICE.length))], true);
      else {
        // Every element a double (3) or a single (4), three times in four one at an edge.
        const double = kind === 3;
        const special = double ? SPECIAL64 : SPECIAL32;
        for (let e = 0; e < (double ? 2 : 4); e++) {
          const r = rng();
          const at = i * 16 + e * (double ? 8 : 4);
          const pick = Number((r >> 2n) % BigInt(r & 3n ? special.length : NICE.length));
          if (r & 3n) {
            if (double) cpu.vd.setBigUint64(at, special[pick], true);
            else cpu.vd.setUint32(at, Number(special[pick]), true);
          } else if (double) cpu.vd.setFloat64(at, NICE[pick], true);
          else cpu.vd.setFloat32(at, NICE[pick], true);
        }
      }
    }
    cpu.fpcr = cpu.fpsr = 0;
    cpu.exclAddress = -1;
    this.resetData();
    cpu.pc = PC;
    this.dv.setUint32(PC, insn, true);
    this.before = [];
    this.vBefore = [];
    for (let i = 0; i < 32; i++) {
      this.before.push(cpu.x[i]);
      this.vBefore.push(this.vreg(i));
    }
  }

  /** The state after the instruction against what the judge left. */
  expect(at: string, pc: number, nzcv: number, changed: Record<string, string>, crc: number): void {
    const cpu = this.cpu;
    assert.equal(cpu.pc, pc, `${at}: pc`);
    assert.equal(cpu.nzcv, nzcv, `${at}: nzcv`);
    for (let i = 0; i < 32; i++) {
      const key = i === 31 ? 'sp' : `x${i}`;
      const want = changed[key] !== undefined ? BigInt('0x' + changed[key]) : this.before[i];
      assert.equal(cpu.x[i].toString(16), want.toString(16), `${at}: ${key}`);
    }
    for (let i = 0; i < 32; i++) {
      const want = changed[`v${i}`] !== undefined ? BigInt('0x' + changed[`v${i}`]) : this.vBefore[i];
      assert.equal(this.vreg(i).toString(16), want.toString(16), `${at}: v${i}`);
    }
    assert.equal(crc32(this.bytes.subarray(DATA, DATA + DATA_SIZE)), crc, `${at}: memory`);
    assert.equal(cpu.fpsr & FPSR_KEPT, parseInt(changed.fpsr ?? '0', 16) & FPSR_KEPT, `${at}: fpsr`);
  }
}

/**
 * The core as an interpreter and nothing else, whatever of the code has been translated: what translated code is
 * compared with. Runs the CPU whose block is at `state` for at most `budget` instructions; returns why it stopped.
 * (core_run()'s flag 1 interprets, and stops after every branch taken.)
 */
export function interpreter(core: Core, cpu: Cpu, state: number): (budget: number) => number {
  return (budget) => {
    let left = budget;
    for (;;) {
      cpu.enter();
      const before = cpu.coreCount;
      const why = core.core_run(state, left, 1);
      cpu.leave();
      const done = (cpu.coreCount - before) >>> 0;
      cpu.count += done;
      left -= done;
      if (why === EXIT_FAULT) cpu.faultAddress = cpu.coreFault;
      if (why !== EXIT_BUDGET || left <= 0) return why;
    }
  };
}

/** A compiled fixture (tests/programs/arm64/bin) in a memory of its own, as the runtime would have it at its first instruction. */
export interface Booted {
  memory: WebAssembly.Memory;
  cpu: Cpu;
  image: ElfImage;
  /** The thread's block, room for a second one after it, and the translator's arena. */
  block: number;
  arena: number;
}

export function boot(name: string): Booted {
  const elf = new Uint8Array(readFileSync(new URL(`../programs/arm64/bin/${name}`, import.meta.url)));
  const image = parseElf(elf);
  const page = (v: number): number => Math.ceil(v / 65536) * 65536;
  const block = page(image.end);
  const arena = block + 2 * page(BLOCK_BYTES);
  const pages = (arena + ARENA_BYTES) / 65536 + 4;
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
  loadSegments(new Uint8Array(memory.buffer), elf, image);
  const cpu = new Cpu(() => memory.buffer, block);
  cpu.exclAddress = -1;
  cpu.pc = image.entry;
  cpu.x[31] = BigInt(pages * 65536 - 64);
  return { memory, cpu, image, block, arena };
}

/** What a run leaves: registers, flags, pc, the instruction count, and the memory the program can see (its image and its stack). */
export function digest(m: Booted): string {
  const bytes = new Uint8Array(m.memory.buffer);
  const regs = [...m.cpu.x].map((v) => v.toString(16)).join(',');
  return `${regs} nzcv=${m.cpu.nzcv} pc=${m.cpu.pc.toString(16)} count=${m.cpu.count} mem=${crc32(bytes.subarray(0x10000, m.block))},${crc32(bytes.subarray(m.arena + ARENA_BYTES))}`;
}

/**
 * A minimal AArch64 executable: one segment at `vaddr` that holds the headers and `code` after them (the entry),
 * of type ET_EXEC (fixed) or ET_DYN; with `interp`, a PT_INTERP naming it.
 */
export function tinyElf({ vaddr, code, dyn = false, interp }: { vaddr: number; code: number[]; dyn?: boolean; interp?: string }): Uint8Array {
  const phnum = interp ? 2 : 1;
  const name = interp ? new TextEncoder().encode(interp + '\0') : new Uint8Array(0);
  const nameAt = 64 + 56 * phnum;
  const codeAt = (nameAt + name.length + 3) & ~3;
  const bytes = new Uint8Array(codeAt + 4 * code.length);
  const dv = new DataView(bytes.buffer);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  dv.setUint16(16, dyn ? 3 : 2, true);
  dv.setUint16(18, 183, true);
  dv.setUint32(20, 1, true);
  dv.setBigUint64(24, BigInt(vaddr + codeAt), true);
  dv.setBigUint64(32, 64n, true);
  dv.setUint16(52, 64, true);
  dv.setUint16(54, 56, true);
  dv.setUint16(56, phnum, true);
  const ph = (i: number, type: number, flags: number, offset: number, size: number): void => {
    const at = 64 + 56 * i;
    dv.setUint32(at, type, true);
    dv.setUint32(at + 4, flags, true);
    dv.setBigUint64(at + 8, BigInt(offset), true);
    dv.setBigUint64(at + 16, BigInt(vaddr + offset), true);
    dv.setBigUint64(at + 24, BigInt(vaddr + offset), true);
    dv.setBigUint64(at + 32, BigInt(size), true);
    dv.setBigUint64(at + 40, BigInt(size), true);
    dv.setBigUint64(at + 48, 4096n, true);
  };
  ph(0, 1, 5, 0, bytes.length);
  if (interp) ph(1, 3, 4, nameAt, name.length);
  bytes.set(name, nameAt);
  code.forEach((w, i) => dv.setUint32(codeAt + 4 * i, w, true));
  return bytes;
}

/** mov x0, #n; mov x8, #93 (exit); svc #0 */
export const exitWith = (n: number): number[] => [0xd2800000 | (n << 5), 0xd2800ba8, 0xd4000001];
