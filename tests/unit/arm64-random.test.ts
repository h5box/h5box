// Programs made at random from the instructions the translator has (src/arm64/core/src/translate.rs), run by
// the core's interpreter and by the engine with everything translated: the same registers, flags, memory and number
// of instructions, however the code is cut into regions and wherever the run is stopped on the way.
//
// The vectors (arm64-jit.test.ts) check one instruction at a time, and the compiled fixtures only what a compiler
// writes. What is between the two is here: any flag-setting instruction followed by any branch, by any reader of
// the flags on either side of it, inside loops, across the edges of regions; and procedures that call one another,
// directly, through a register and over again, return, return somewhere else, and jump through a register. The
// programs are the same on every run (the generator is seeded).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { instantiateCore } from '../../src/arm64/core.ts';
import { EXIT_BUDGET } from '../../src/arm64/cpu.ts';
import { createEngine } from '../../src/arm64/engine.ts';
import { ARENA, DATA, DATA_MID, DATA_SIZE, Machine, PC, STATE, interpreter } from './arm64-machine.ts';

const CORE = new WebAssembly.Module(readFileSync(new URL('../../src/arm64/core.wasm', import.meta.url)));

/** mulberry32. */
function random(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % n) >>> 0;
  };
}

// The registers a program computes with; the others have fixed jobs.
const DATA_REGS = 8;
/** An index into the data, kept below 4096 and a multiple of 8 by the instruction that sets it. */
const INDEX = 9;
/** A pointer that moves (the forms with write-back), one for the atomic instructions, one for dc zva. */
const MOVING = 10;
const ATOMIC = 11;
const ZVA = 12;
/** Loop counters: only a loop's own subs changes one. */
const COUNTERS = [24, 25, 26];
/** The data's address. */
const BASE = 28;
/** Holds the address of a procedure (blr), of an instruction further on (br). */
const CALLEE = 16;
const TARGET = 17;
/** Calls the program may still make: a procedure that finds none left returns at once. */
const FUEL = 21;

/** What a body of instructions is part of. */
interface Shape {
  /** With the instructions translated code calls the interpreter's handler for among them (floating point, the copies between general and SIMD registers, and the like). */
  called?: boolean;
  /** x30 is the caller's: none of its jumps is a bl. */
  leaf?: boolean;
  /** Where the body is in the program, and the procedures it may call, in words from the program's start. */
  at?: number;
  procedures?: number[];
  /** A procedure that returns to the second instruction after its call. */
  skipper?: number;
}

// What a word of a body is planned to be, where it is not left to chance: a call; the two words of a call or of a
// jump through a register; a call of the procedure that returns one instruction further on, and that instruction.
const P_CALL = 1;
const P_BLR = 2;
const P_BR = 4;
const P_SKIP = 6;

const u = (w: number): number => w >>> 0;

/**
 * A body of `length` instructions and the svc that ends it. Branches go forward, except a loop's, which is taken
 * while its counter is above zero; so does a jump through a register. A call goes to a procedure, which comes back
 * (procedures()).
 */
function program(rnd: (n: number) => number, length: number, shape: Shape = {}): number[] {
  const called = shape.called ?? false;
  const r = (): number => rnd(DATA_REGS);
  /** One of the FP and SIMD registers the programs use. */
  const v = (): number => rnd(4);
  /** A register, or now and then the zero register. */
  const rz = (): number => (rnd(12) === 0 ? 31 : r());
  const sf = (): number => rnd(2);
  // Which instructions are a loop's two: no branch may land on the second, which belongs with the first.
  const loopAt = new Array<number>(length + 1).fill(-1);
  const plan = new Array<number>(length + 1).fill(0);
  let loops = 0;
  for (let i = shape.procedures ? 0 : 4; i + 1 < length; i++) {
    if (i >= 4 && loops < COUNTERS.length && rnd(18) === 0) {
      loopAt[i] = loops++;
      loopAt[i + 1] = -2;
      i++;
    } else if (shape.procedures && rnd(6) === 0) {
      const kind = rnd(8);
      if (kind < 4) plan[i] = P_CALL;
      else {
        plan[i] = kind < 6 ? P_BLR : kind < 7 || shape.skipper === undefined ? P_BR : P_SKIP;
        plan[i + 1] = plan[i] + 1;
        i++;
      }
    }
  }
  /** The second word of a pair: nothing may land on it, it belongs with the first. */
  const second = (i: number): boolean => loopAt[i] === -2 || plan[i] === P_BLR + 1 || plan[i] === P_BR + 1 || plan[i] === P_SKIP + 1;
  const landing = (i: number): number => (second(i) ? i + 1 : i);
  /** A bl to the procedure at `to`, from word `i` of this body. */
  const call = (i: number, to: number): number => u(0x94000000 | ((to - ((shape.at ?? 0) + i)) & 0x3ffffff));
  const procedure = (): number => shape.procedures![rnd(shape.procedures!.length)];
  const calledInstruction = (pick: number): number => {
    const ty = rnd(2);
    if (pick < 5) {
      // fmul, fdiv, fadd, fsub, fmax, fmin, fmaxnm, fminnm, fnmul.
      return 0x1e200800 | (ty << 22) | (v() << 16) | (rnd(9) << 12) | (v() << 5) | v();
    }
    if (pick < 7) {
      // fmov, fabs, fneg, fsqrt, fcvt to the other precision, frint*.
      return 0x1e204000 | (ty << 22) | ([0, 1, 2, 3, ty ? 4 : 5, 8, 9, 10, 11, 12, 14, 15][rnd(12)] << 15) | (v() << 5) | v();
    }
    if (pick < 9) {
      // fcmp, fcmpe, with a register or with zero.
      return 0x1e202000 | (ty << 22) | (v() << 16) | (v() << 5) | (rnd(4) << 3);
    }
    if (pick < 11) {
      // fccmp, fccmpe.
      return 0x1e200400 | (ty << 22) | (v() << 16) | (rnd(16) << 12) | (v() << 5) | rnd(32);
    }
    if (pick < 13) {
      return 0x1e200c00 | (ty << 22) | (v() << 16) | (rnd(16) << 12) | (v() << 5) | v();
    }
    if (pick < 14) {
      return 0x1e201000 | (ty << 22) | (rnd(256) << 13) | v();
    }
    if (pick < 16) {
      // scvtf, ucvtf: an integer becomes a number the others then compute with.
      return 0x1e220000 | (rnd(2) << 31) | (ty << 22) | (rnd(2) << 16) | (rz() << 5) | v();
    }
    if (pick < 18) {
      // fcvtn, p, m, z and a, signed and unsigned, to a general register.
      const [rmode, opcode] = [[0, 0], [1, 0], [2, 0], [3, 0], [0, 4]][rnd(5)];
      return 0x1e200000 | (rnd(2) << 31) | (ty << 22) | (rmode << 19) | ((opcode + rnd(2)) << 16) | (v() << 5) | rz();
    }
    if (pick === 18 && rnd(2)) {
      // The same from and to a fixed-point number: scvtf, ucvtf, fcvtzs, fcvtzu with a scale.
      const wide = rnd(2);
      const scale = 64 - (1 + rnd(wide ? 64 : 32));
      const to = rnd(2);
      return 0x1e000000 | (wide << 31) | (ty << 22) | ((to ? 2 + rnd(2) : 0x18 + rnd(2)) << 16) | (scale << 10) | ((to ? rz() : v()) << 5) | (to ? v() : rz());
    }
    if (pick < 20) {
      // fmov between a general register and a scalar's bits, or the upper half of a vector.
      const to = rnd(2);
      const [gpr, fp] = [to ? rz() : r(), v()];
      const fields = to ? (gpr << 5) | fp : (fp << 5) | gpr;
      return [0x1e260000, 0x9e660000, 0x9eae0000][rnd(3)] | (to << 16) | fields;
    }
    if (pick < 22) {
      // dup and ins of a general register, umov, smov; dup and ins of an element.
      const size = rnd(4);
      const imm5 = (1 << size) | (rnd(16 >> size) << (size + 1));
      switch (rnd(6)) {
        case 0:
          return 0x0e000c00 | ((size === 3 ? 1 : rnd(2)) << 30) | (imm5 << 16) | (rz() << 5) | v();
        case 1:
          return 0x4e001c00 | (imm5 << 16) | (rz() << 5) | v();
        case 2:
          return 0x0e003c00 | ((size === 3 ? 1 : 0) << 30) | (imm5 << 16) | (v() << 5) | r();
        case 3: {
          // smov: of a word only to X.
          const q = size >= 2 ? 1 : rnd(2);
          const small = size === 3 ? (1 << 2) | (rnd(4) << 3) : imm5;
          return 0x0e002c00 | (q << 30) | (small << 16) | (v() << 5) | r();
        }
        case 4:
          return 0x0e000400 | ((size === 3 ? 1 : rnd(2)) << 30) | (imm5 << 16) | (v() << 5) | v();
        default:
          return 0x6e000400 | (imm5 << 16) | ((rnd(16 >> size) << size) << 11) | (v() << 5) | v();
      }
    }
    if (pick < 23) {
      // movi, mvni, orr, bic, fmov of a constant into a vector.
      const cmode = rnd(16);
      const op = rnd(2);
      return 0x0f000400 | ((cmode === 15 && op ? 1 : rnd(2)) << 30) | (op << 29) | (rnd(8) << 16) | (cmode << 12) | (rnd(32) << 5) | v();
    }
    if (pick >= 24 && pick < 26) {
      // fmadd, fmsub, fnmadd, fnmsub.
      return 0x1f000000 | (ty << 22) | (rnd(2) << 21) | (v() << 16) | (rnd(2) << 15) | (v() << 10) | (v() << 5) | v();
    }
    if (pick >= 26) {
      // Advanced SIMD between whole registers.
      const size = rnd(4);
      const q = size === 3 ? 1 : rnd(2);
      const u = rnd(2);
      switch (rnd(11)) {
        case 9:
        case 10:
          return arithmetic();
        case 0:
          // and, bic, orr, orn, eor, bsl, bit, bif.
          return 0x0e201c00 | (rnd(2) << 30) | (u << 29) | (size << 22) | (v() << 16) | (v() << 5) | v();
        case 1: {
          // add, sub, cmtst, cmeq, cmgt, cmhi, cmge, cmhs, sshl, ushl, smax, umax, smin, umin, mul, pmul (of bytes only;
          // of 64 bits no maximum, minimum or product).
          const op = [16, 17, 6, 7, 8, 12, 13, 19][rnd(size === 3 ? 5 : 8)];
          return 0x0e200400 | (q << 30) | (u << 29) | ((op === 19 && u ? 0 : size) << 22) | (v() << 16) | (op << 11) | (v() << 5) | v();
        }
        case 2: {
          // shl, sshr, ushr.
          const left = rnd(2);
          return 0x0f000400 | (q << 30) | ((left ? 0 : u) << 29) | (((8 << size) | rnd(8 << size)) << 16) | ((left ? 10 : 0) << 11) | (v() << 5) | v();
        }
        case 3:
          // cmgt, cmge, cmeq, cmle, cmlt with zero; abs, neg.
          return 0x0e200800 | (q << 30) | (u << 29) | (size << 22) | ([8, 9, 11][rnd(3)] << 12) | (v() << 5) | v();
        case 6: {
          // cnt, not; cmlt with zero; rev64, rev32, rev16; xtn, xtn2.
          const [op, uu, sz] = [[5, rnd(2), 0], [10, 0, size], [0, 0, rnd(3)], [0, 1, rnd(2)], [1, 0, 0], [18, 0, rnd(3)]][rnd(6)];
          return 0x0e200800 | ((sz === 3 ? 1 : rnd(2)) << 30) | (uu << 29) | (sz << 22) | (op << 12) | (v() << 5) | v();
        }
        case 7:
          // tbl and tbx with a table of two to four registers; ARMv8.0 crypto (SHA-1, SHA-256, AES).
          if (rnd(2)) return 0x0e000000 | (rnd(2) << 30) | (v() << 16) | ((1 + rnd(3)) << 13) | (rnd(2) << 12) | (v() << 5) | v();
          switch (rnd(3)) {
            case 0:
              // aese, aesd, aesmc, aesimc
              return 0x4e284800 | (rnd(4) << 12) | (v() << 5) | v();
            case 1:
              // sha1h, sha1su1, sha256su0
              return 0x5e280800 | (rnd(3) << 12) | (v() << 5) | v();
            default:
              // sha1c, sha1p, sha1m, sha1su0, sha256h, sha256h2, sha256su1
              return 0x5e000000 | (v() << 16) | (rnd(7) << 12) | (v() << 5) | v();
          }
        case 8:
          // The scalar forms of 64 bits: add, sub, cmtst, cmeq, cmgt, cmhi, cmge, cmhs; shl, sshr, ushr.
          if (rnd(2)) return 0x5ee00400 | (u << 29) | (v() << 16) | ([16, 17, 6, 7][rnd(4)] << 11) | (v() << 5) | v();
          return rnd(2) ? 0x5f405400 | (rnd(64) << 16) | (v() << 5) | v() : 0x5f400400 | (u << 29) | (rnd(64) << 16) | (v() << 5) | v();
        case 4:
          // uzp1, trn1, zip1, uzp2, trn2, zip2.
          return 0x0e000800 | (q << 30) | (size << 22) | (v() << 16) | ([1, 2, 3, 5, 6, 7][rnd(6)] << 12) | (v() << 5) | v();
        default: {
          // ext; tbl and tbx with a table of one register.
          const whole = rnd(2);
          if (rnd(2)) return 0x2e000000 | (whole << 30) | (v() << 16) | (rnd(whole ? 16 : 8) << 11) | (v() << 5) | v();
          return 0x0e000000 | (whole << 30) | (v() << 16) | (rnd(2) << 12) | (v() << 5) | v();
        }
      }
    }
    switch (rnd(6)) {
      case 0:
        return 0xd53b4200 | r();
      case 1:
        return 0xd51b4200 | r();
      case 2: {
        // crc32 and crc32c of 1, 2, 4 and 8 bytes.
        const sz = rnd(4);
        return 0x1ac04000 | ((sz === 3 ? 1 : 0) << 31) | (rz() << 16) | (rnd(2) << 12) | (sz << 10) | (rz() << 5) | r();
      }
      case 3: {
        // ldxp, and stxp with its status in a third register.
        const t = r();
        const t2 = (t + 1 + rnd(DATA_REGS - 1)) % DATA_REGS;
        if (rnd(2)) return 0x887f0000 | (rnd(2) << 30) | (t2 << 10) | (ATOMIC << 5) | t;
        let status = r();
        while (status === t || status === t2) status = r();
        return 0x88200000 | (rnd(2) << 30) | (status << 16) | (t2 << 10) | (ATOMIC << 5) | t;
      }
      case 4:
        return structure(BASE);
      default:
        // And with the pointer moved on by their length.
        return structure(MOVING);
    }
  };
  /**
   * ld1..ld4 and st1..st4: of one to four whole registers, of elements interleaved across two to four, of one element
   * of each (a lane); ld1r..ld4r. From MOVING, which they then move on by their length.
   */
  const structure = (base: number): number => {
    const post = base === MOVING;
    const q = rnd(2);
    const load = rnd(2);
    const selem = rnd(4);
    const single = (post ? 0x0d9f0000 : 0x0d000000) | (q << 30) | ((selem & 1) << 21) | (base << 5) | v();
    switch (rnd(3)) {
      case 0: {
        const op = [7, 10, 6, 2, 8, 4, 0][rnd(7)];
        const size = rnd(4);
        const whole = size === 3 && (op === 8 || op === 4 || op === 0) ? 1 : q;
        return (post ? 0x0c9f0000 : 0x0c000000) | (whole << 30) | (load << 22) | (op << 12) | (size << 10) | (base << 5) | v();
      }
      case 1: {
        // Bytes (index Q:S:size), halfwords (Q:S:size<1>), words (Q:S) or doublewords (Q).
        const [scale, s, size] = [[0, rnd(2), rnd(4)], [1, rnd(2), rnd(2) << 1], [2, rnd(2), 0], [2, 0, 1]][rnd(4)];
        return single | (load << 22) | (((scale << 1) | (selem >> 1)) << 13) | (s << 12) | (size << 10);
      }
      default:
        return single | (1 << 22) | ((6 | (selem >> 1)) << 13) | (rnd(4) << 10);
    }
  };
  /**
   * What the translator calls the core for: saturating, halving and widening integer forms, by element, narrowing,
   * across the lanes; floating point of vectors, and its conversions and estimates.
   */
  const arithmetic = (): number => {
    const q = rnd(2);
    const u = rnd(2);
    const size = rnd(3);
    const sz = rnd(2);
    switch (rnd(7)) {
      case 0:
        // shadd, sqadd, srhadd, shsub, sqsub, sabd, saba, sqshl, srshl, sqrshl, and the unsigned ones.
        return 0x0e200400 | (q << 30) | (u << 29) | (size << 22) | (v() << 16) | ([0, 1, 2, 4, 5, 14, 15, 9, 10, 11][rnd(10)] << 11) | (v() << 5) | v();
      case 1: {
        // saddl, saddw, ssubl, ssubw, addhn, sabal, subhn, sabdl, smlal, smlsl, smull, and the unsigned ones; sqdmlal,
        // sqdmlsl, sqdmull.
        const op = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 9, 11, 13][rnd(14)];
        const sat = op === 9 || op === 11 || op === 13;
        return 0x0e200000 | (q << 30) | ((sat ? 0 : u) << 29) | ((sat ? 1 + rnd(2) : size) << 22) | (v() << 16) | (op << 12) | (v() << 5) | v();
      }
      case 2: {
        // mul, mla, smull, sqdmulh by an element (of v0..v15 for halfwords); fmla, fmul by an element.
        if (rnd(2)) {
          const [uu, op] = [[0, 8], [1, 0], [rnd(2), 10], [0, 12]][rnd(4)];
          const half = rnd(2);
          const m = half ? v() & 15 : v();
          return 0x0f000000 | (q << 30) | (uu << 29) | ((1 + (half ? 0 : 1)) << 22) | (rnd(2) << 21) | ((half ? rnd(2) : m >> 4) << 20) | ((m & 15) << 16) | (op << 12) | (rnd(2) << 11) | (v() << 5) | v();
        }
        const m = v();
        return 0x0f800000 | ((sz ? 1 : q) << 30) | (sz << 22) | ((sz ? 0 : rnd(2)) << 21) | ((m >> 4) << 20) | ((m & 15) << 16) | ([1, 9][rnd(2)] << 12) | (rnd(2) << 11) | (v() << 5) | v();
      }
      case 3: {
        // fadd, fsub, fmul, fdiv, fmax, fmin, fmaxnm, faddp, fabd, fmla, fmls, fcmeq, fcmgt, frecps, fmulx.
        const [uu, op, a] = [[0, 26, 0], [0, 26, 1], [1, 27, 0], [1, 31, 0], [0, 30, 0], [0, 30, 1], [0, 24, 0], [1, 26, 0], [1, 26, 1], [0, 25, 0], [0, 25, 1], [0, 28, 0], [1, 28, 1], [0, 31, 0], [0, 27, 0]][rnd(15)];
        return 0x0e200400 | ((sz ? 1 : q) << 30) | (uu << 29) | (a << 23) | (sz << 22) | (v() << 16) | (op << 11) | (v() << 5) | v();
      }
      case 4: {
        // fcvtl, fcvtn (of half precision too), frintn, frintm, fcvtzs, fcvtns, scvtf, frecpe, frsqrte, fsqrt, fabs, fneg.
        const [uu, op, a] = [[0, 23, 0], [0, 22, 0], [0, 24, 0], [0, 25, 0], [0, 27, 1], [0, 26, 0], [0, 29, 0], [0, 29, 1], [1, 29, 1], [1, 31, 1], [0, 15, 1], [1, 15, 1]][rnd(12)];
        const whole = op < 22 || op > 23 ? (sz ? 1 : q) : q;
        return 0x0e200800 | (whole << 30) | (uu << 29) | (a << 23) | (sz << 22) | (op << 12) | (v() << 5) | v();
      }
      case 5: {
        // sqxtn, uqxtn, sqxtun, suqadd, sqabs, sqneg, clz, cls; addv, saddlv, umaxv, sminv.
        if (rnd(2)) return 0x0e200800 | (q << 30) | (u << 29) | (size << 22) | ([20, 3, 7, 4][rnd(4)] << 12) | (v() << 5) | v();
        return 0x0e300800 | ((size === 2 ? 1 : q) << 30) | (u << 29) | (size << 22) | ([27, 3, 10, 26][rnd(4)] << 12) | (v() << 5) | v();
      }
      default: {
        // ssra, urshr, sri, sli, sqshlu, sqshl, sqrshrn, uqshrn, rshrn by an immediate; dup of an element into a scalar.
        if (rnd(4) === 0) return 0x5e000400 | ((((1 << size) | (rnd(16 >> size) << (size + 1))) & 31) << 16) | (v() << 5) | v();
        const [uu, op] = [[0, 2], [1, 4], [1, 8], [1, 10], [1, 12], [rnd(2), 14], [rnd(2), 19], [1, 18], [0, 17]][rnd(9)];
        return 0x0f000400 | (q << 30) | (uu << 29) | (((8 << size) | rnd(8 << size)) << 16) | (op << 11) | (v() << 5) | v();
      }
    }
  };
  const words: number[] = [];
  for (let i = 0; i < length; i++) {
    /** Words from here to a later instruction (the svc at most). */
    const ahead = (): number => landing(Math.min(length, i + 1 + rnd(9))) - i;
    if (loopAt[i] >= 0) {
      const c = COUNTERS[loopAt[i]];
      words.push(u(0xf1000400 | (c << 5) | c));
      continue;
    }
    if (loopAt[i] === -2) {
      let back = i - 1 - rnd(Math.min(i - 1, 14));
      while (second(back)) back--;
      words.push(u(0x5400000c | (((back - i) & 0x7ffff) << 5)));
      continue;
    }
    if (plan[i] !== 0) {
      switch (plan[i]) {
        case P_CALL:
          words.push(call(i, procedure()));
          break;
        case P_BLR:
          // adr x16, procedure; blr x16.
          words.push(u(0x10000000 | (((procedure() - ((shape.at ?? 0) + i)) & 0x7ffff) << 5) | CALLEE), 0xd63f0000 | (CALLEE << 5));
          break;
        case P_BR:
          // adr x17, further on; br x17.
          words.push(u(0x10000000 | (ahead() << 5) | TARGET), 0xd61f0000 | (TARGET << 5));
          break;
        case P_SKIP:
          // The procedure comes back after the nop.
          words.push(call(i, shape.skipper!), 0xd503201f);
          break;
      }
      continue;
    }
    const s = sf();
    const bits = s ? 64 : 32;
    // Occasionally emit a 3-instruction MOV + SHA256H + SHA256H2 fusion pattern (distinct and aliased registers)
    // when the next two slots are free of loop/call plans; forward branches may still land in the middle.
    if (called && i + 2 < length && loopAt[i + 1] === -1 && loopAt[i + 2] === -1 && plan[i + 1] === 0 && plan[i + 2] === 0 && rnd(25) === 0) {
      let a: number;
      let b: number;
      let t: number;
      let vw: number;
      if (rnd(3) !== 0) {
        // All distinct among v0..v3 -> triggers peephole fusion when kept in one block.
        const perm = [0, 1, 2, 3];
        for (let k = 3; k > 0; k--) {
          const j = rnd(k + 1);
          [perm[k], perm[j]] = [perm[j], perm[k]];
        }
        [a, b, t, vw] = perm;
      } else {
        // Random (often aliased) registers -> exercises aliasing guards.
        [a, b, t, vw] = [v(), v(), v(), v()];
      }
      words.push(
        u(0x4ea01c00 | (a << 16) | (a << 5) | t),
        u(0x5e004000 | (vw << 16) | (b << 5) | a),
        u(0x5e005000 | (vw << 16) | (t << 5) | b),
      );
      i += 2;
      continue;
    }
    const pick = called && rnd(3) === 0 ? 100 + rnd(30) : rnd(100);
    let w: number;
    if (pick >= 100) {
      w = calledInstruction(pick - 100);
    } else if (pick < 8) {
      // add, sub, adds, subs with an immediate; cmp and cmn among them.
      const flags = rnd(2);
      w = 0x11000000 | (s << 31) | (rnd(2) << 30) | (flags << 29) | (rnd(4) === 0 ? 1 << 22 : 0) | (rnd(4096) << 10) | (r() << 5) | (flags && rnd(3) === 0 ? 31 : r());
    } else if (pick < 16) {
      // The same with a shifted register.
      w = 0x0b000000 | (s << 31) | (rnd(2) << 30) | (rnd(2) << 29) | (rnd(3) << 22) | (rz() << 16) | (rnd(bits) << 10) | (rz() << 5) | rz();
    } else if (pick < 19) {
      // And with an extended register.
      const flags = rnd(2);
      w = 0x0b200000 | (s << 31) | (rnd(2) << 30) | (flags << 29) | (rz() << 16) | (rnd(8) << 13) | (rnd(5) << 10) | (r() << 5) | (flags && rnd(3) === 0 ? 31 : r());
    } else if (pick < 27) {
      // and, orr, eor, ands and their inverted forms; tst among them.
      w = 0x0a000000 | (s << 31) | (rnd(4) << 29) | (rnd(4) << 22) | (rnd(2) << 21) | (rz() << 16) | (rnd(bits) << 10) | (rz() << 5) | rz();
    } else if (pick < 31) {
      const opc = rnd(4);
      w = 0x12000000 | (s << 31) | (opc << 29) | (s << 22) | (rnd(bits) << 16) | (rnd(bits - 1) << 10) | (rz() << 5) | (opc === 3 && rnd(2) === 0 ? 31 : r());
    } else if (pick < 34) {
      w = 0x12800000 | (s << 31) | ([0, 2, 3][rnd(3)] << 29) | (rnd(s ? 4 : 2) << 21) | (rnd(65536) << 5) | r();
    } else if (pick < 37) {
      w = 0x13000000 | (s << 31) | (rnd(3) << 29) | (s << 22) | (rnd(bits) << 16) | (rnd(bits) << 10) | (rz() << 5) | r();
    } else if (pick < 38) {
      w = 0x13800000 | (s << 31) | (s << 22) | (rz() << 16) | (rnd(bits) << 10) | (rz() << 5) | r();
    } else if (pick < 42) {
      // adc, sbc, adcs, sbcs.
      w = 0x1a000000 | (s << 31) | (rnd(2) << 30) | (rnd(2) << 29) | (rz() << 16) | (rz() << 5) | rz();
    } else if (pick < 47) {
      // ccmp, ccmn, with a register or an immediate.
      w = 0x3a400000 | (s << 31) | (rnd(2) << 30) | (rnd(2) << 11) | (rnd(32) << 16) | (rnd(16) << 12) | (rz() << 5) | rnd(16);
      if (!(w & 0x800)) w = (w & ~(31 << 16)) | (rz() << 16);
    } else if (pick < 54) {
      // csel, csinc, csinv, csneg; cset and the like among them.
      w = 0x1a800000 | (s << 31) | (rnd(2) << 30) | (rz() << 16) | (rnd(16) << 12) | (rnd(2) << 10) | (rz() << 5) | r();
    } else if (pick < 57) {
      w = 0x1ac00000 | (s << 31) | (rz() << 16) | ([2, 3, 8, 9, 10, 11][rnd(6)] << 10) | (rz() << 5) | r();
    } else if (pick < 59) {
      // rbit, rev16, rev32 or rev, rev, clz, cls (of 32 bits: rbit, rev16, rev, clz, cls).
      w = 0x5ac00000 | (s << 31) | ((s ? rnd(6) : [0, 1, 2, 4, 5][rnd(5)]) << 10) | (rz() << 5) | r();
    } else if (pick < 62) {
      const op31 = s ? [0, 0, 1, 2, 5, 6][rnd(6)] : 0;
      const high = op31 === 2 || op31 === 6;
      w = 0x1b000000 | (s << 31) | (op31 << 21) | (rz() << 16) | (high ? 0 : rnd(2) << 15) | ((high ? 31 : rz()) << 10) | (rz() << 5) | r();
    } else if (pick < 63) {
      w = 0x10000000 | (rnd(2) << 31) | (rnd(4) << 29) | (rnd(64) << 5) | r();
    } else if (pick < 64) {
      // A load of the program's own words.
      w = [0x18000000, 0x58000000, 0x98000000][rnd(3)] | (ahead() << 5) | r();
    } else if (pick < 70) {
      // Loads and stores at the data's address plus an immediate.
      const size = rnd(4);
      const opc = rnd(size === 3 ? 2 : size === 2 ? 3 : 4);
      w = 0x39000000 | (size << 30) | (opc << 22) | (rnd(64) << 10) | (BASE << 5) | (opc === 0 ? rz() : r());
    } else if (pick < 73) {
      // Pairs.
      const opc = rnd(3);
      const load = opc === 1 ? 1 : rnd(2);
      const t = r();
      w = 0x29000000 | (opc << 30) | (load << 22) | (rnd(16) << 15) | (((t + 1 + rnd(DATA_REGS - 1)) % DATA_REGS) << 10) | (BASE << 5) | t;
    } else if (pick < 74) {
      // The index for the register-offset forms: and x9, xn, #0xff8.
      w = 0x92400000 | (61 << 16) | (8 << 10) | (r() << 5) | INDEX;
    } else if (pick < 77) {
      const size = rnd(4);
      const opc = rnd(size === 3 ? 2 : size === 2 ? 3 : 4);
      w = 0x38200800 | (size << 30) | (opc << 22) | (INDEX << 16) | ([2, 3, 6, 7][rnd(4)] << 13) | (rnd(2) << 12) | (BASE << 5) | (opc === 0 ? rz() : r());
    } else if (pick < 79) {
      // With write-back, before or after: the pointer moves by a little.
      const size = rnd(4);
      const opc = rnd(size === 3 ? 2 : size === 2 ? 3 : 4);
      w = 0x38000400 | (size << 30) | (opc << 22) | (((rnd(9) - 4) * 8 & 0x1ff) << 12) | (rnd(2) << 11) | (MOVING << 5) | r();
    } else if (pick < 82) {
      // The FP and SIMD registers, to and from memory: s, d and q.
      w = [0xbd000000, 0xbd400000, 0xfd000000, 0xfd400000, 0x3d800000, 0x3dc00000][rnd(6)] | (rnd(32) << 10) | (BASE << 5) | rnd(4);
    } else if (pick < 85) {
      // Exclusive accesses: ldxr and stxr of each size, at one address.
      const size = rnd(4);
      w = rnd(2) ? 0x085f7c00 | (size << 30) | (ATOMIC << 5) | r() : 0x08007c00 | (size << 30) | (r() << 16) | (ATOMIC << 5) | r();
    } else if (pick < 87) {
      // cas, ldadd, ldclr, ldeor, ldset, swp, and the ones the interpreter has (the minima and maxima).
      const size = rnd(4);
      w = rnd(3) === 0 ? 0x08a07c00 | (size << 30) | (r() << 16) | (ATOMIC << 5) | r() : 0x38200000 | (size << 30) | (r() << 16) | ([0, 1, 2, 3, 4, 6, 8][rnd(7)] << 12) | (ATOMIC << 5) | rz();
    } else if (pick < 88) {
      w = [0xd50b7420 | ZVA, 0xd53bd040 | r(), 0xd503305f, 0xd503201f][rnd(4)];
    } else if (pick < 93) {
      w = 0x54000000 | (ahead() << 5) | rnd(16);
    } else if (pick < 96) {
      w = 0x34000000 | (s << 31) | (rnd(2) << 24) | (ahead() << 5) | r();
    } else if (pick < 98) {
      const bit = rnd(64);
      w = 0x36000000 | ((bit >> 5) << 31) | (rnd(2) << 24) | ((bit & 31) << 19) | (ahead() << 5) | r();
    } else {
      // b, and now and then bl: a jump that also sets x30.
      w = (rnd(4) === 0 && !shape.leaf ? 0x94000000 : 0x14000000) | ahead();
    }
    words.push(u(w));
  }
  words.push(0xd4000001);
  return words;
}

/**
 * A program of procedures: a body that calls them, and each a body of its own that ends by returning (with ret, with
 * br x30, or by jumping to another procedure, which returns for it). A leaf leaves x30 where it is and calls
 * nothing; the others save it and may call any procedure, themselves included, and jump through a register. One
 * leaf returns to the second instruction after its call. Every procedure first takes one from the calls that are
 * left (x21) and returns at once when there is none: so every program ends, and what was called before comes back
 * from however deep. Returns the words, and the address (in words) of a procedure for x16 to start with.
 */
function procedures(rnd: (n: number) => number, called: boolean): { words: number[]; first: number } {
  const count = 2 + rnd(4);
  const main = 12 + rnd(30);
  // What each is and how long, first: the bodies have to know where all of them are.
  const framed = Array.from({ length: count }, () => rnd(5) >= 2);
  const lengths = framed.map((f) => (f ? 3 + rnd(18) : 1 + rnd(8)));
  const starts: number[] = [];
  let at = main + 1;
  for (let k = 0; k < count; k++) {
    starts.push(at);
    at += 3 + lengths[k] + (framed[k] ? 3 : 1);
  }
  const skipper = rnd(3) === 0 ? undefined : at;
  const words = program(rnd, main, { called, at: 0, procedures: starts, skipper });
  const FUEL_CHECK = [u(0xf1000400 | (FUEL << 5) | FUEL), 0x54000045, 0xd65f03c0]; // subs x21, x21, #1; b.pl over a ret
  for (let k = 0; k < count; k++) {
    words.push(...FUEL_CHECK);
    if (framed[k]) {
      words.push(0xa9bf7bfd); // stp x29, x30, [sp, #-16]!
      words.push(...program(rnd, lengths[k], { called, at: starts[k] + 4, procedures: starts, skipper }).slice(0, lengths[k]));
      words.push(0xa8c17bfd); // ldp x29, x30, [sp], #16
      const end = rnd(6);
      words.push(end === 0 ? 0xd61f03c0 : end === 1 ? u(0x14000000 | ((starts[rnd(count)] - words.length) & 0x3ffffff)) : 0xd65f03c0);
    } else {
      words.push(...program(rnd, lengths[k], { called, leaf: true }).slice(0, lengths[k]));
      words.push(rnd(8) === 0 ? 0xd61f03c0 : 0xd65f03c0);
    }
  }
  if (skipper !== undefined) words.push(...FUEL_CHECK, 0x910013de, 0xd65f03c0); // add x30, x30, #4; ret
  return { words, first: starts[0] };
}

describe('arm64 engine: the interpreter and translated code agree on programs made at random', () => {
  const machine = new Machine();
  const { cpu, dv, bytes } = machine;
  const interpret = interpreter(instantiateCore(CORE, machine.memory, STATE), cpu, STATE);
  const EDGES = [0n, 1n, 0xffffffffffffffffn, 0x8000000000000000n, 0x7fffffffffffffffn, 0xffffffffn, 0x80000000n, 0x7fffffffn];
  // NaNs (quiet with a payload, signalling, negative), infinities, zeros, 1, -2.5, the least subnormal, 2^52 and
  // 2^31 (where rounding and conversion end), 0.5 and 2.5 (ties), 1.5 and -0.75 (that each rounding makes
  // something else of).
  const SPECIAL_DOUBLES = [
    0x7ff8000000000001n, 0x7ff0000000000001n, 0xfff8000000000000n, 0x7ff0000000000000n, 0xfff0000000000000n, 0n, 0x8000000000000000n,
    0x3ff0000000000000n, 0xc004000000000000n, 1n, 0x4330000000000000n, 0x41e0000000000000n, 0x3fe0000000000000n, 0x4004000000000000n,
    0x3ff8000000000000n, 0xbfe8000000000000n,
  ];
  const SPECIAL_SINGLES = [
    0x7fc00001, 0x7f800001, 0xffc00000, 0x7f800000, 0xff800000, 0, 0x80000000, 0x3f800000, 0xc0200000, 1, 0x4b000000, 0x4f000000, 0x3f000000,
    0x40200000, 0x3fc00000, 0xbf400000,
  ];

  /** The state a program starts from, the same for every run of it. */
  const initial = (rnd: (n: number) => number, words: number[], first = 0): void => {
    const wide = (): bigint => (rnd(4) === 0 ? EDGES[rnd(EDGES.length)] : (BigInt(rnd(0x100000000)) << 32n) | BigInt(rnd(0x100000000)));
    for (let i = 0; i < 32; i++) cpu.x[i] = i < DATA_REGS ? wide() : 0n;
    cpu.x[MOVING] = BigInt(DATA_MID + 0x4000);
    cpu.x[ATOMIC] = BigInt(DATA_MID + 0x8000);
    cpu.x[ZVA] = BigInt(DATA_MID + 0xa028);
    COUNTERS.forEach((c) => (cpu.x[c] = BigInt(2 + rnd(5))));
    cpu.x[BASE] = BigInt(DATA_MID);
    cpu.x[CALLEE] = BigInt(PC + 4 * first);
    cpu.x[FUEL] = BigInt(8 + rnd(40));
    cpu.x[31] = BigInt(DATA_MID + 0x10000);
    cpu.nzcv = rnd(16);
    // Of the FP registers' halves, a third hold a double, or a single in their low half, the arithmetic has to get
    // right in particular.
    for (let i = 0; i < 4 * 16; i += 8) {
      const [lo, hi] = [rnd(0x100000000), rnd(0x100000000)];
      const pick = rnd(6);
      const special = pick === 0 ? SPECIAL_DOUBLES[rnd(SPECIAL_DOUBLES.length)] : pick === 1 ? BigInt(SPECIAL_SINGLES[rnd(SPECIAL_SINGLES.length)]) | (BigInt(hi) << 32n) : -1n;
      cpu.vd.setBigUint64(i, special >= 0n ? special : (BigInt(hi) << 32n) | BigInt(lo), true);
    }
    cpu.exclAddress = -1;
    cpu.tpidr = 0x123456789abcn;
    cpu.pc = PC;
    machine.resetData();
    words.forEach((w, i) => dv.setUint32(PC + 4 * i, w, true));
  };
  /** Everything a run leaves. */
  const state = (why: number, count: number): string =>
    [why, cpu.pc - PC, count, cpu.nzcv, ...Array.from(cpu.x.subarray(0, 32), (v) => v.toString(16)), Buffer.from(cpu.vb.subarray(0, 64)).toString('hex'), Buffer.from(bytes.subarray(DATA, DATA + DATA_SIZE)).toString('base64')].join(' ');

  /**
   * Runs the program with the interpreter, then with everything translated in each of several ways, and compares
   * all that a run leaves. Returns the instructions translated code ran, and all there were to run.
   */
  const check = (seed: number, words: number[], first = 0): [number, number] => {
    const at = `program ${seed}: ${words.map((w) => w.toString(16).padStart(8, '0')).join(' ')}`;
    initial(random(seed), words, first);
    let count = cpu.count;
    const why = interpret(1 << 20);
    assert.notEqual(why, EXIT_BUDGET, at);
    const ran = cpu.count - count;
    const want = state(why, ran);
    let translated = 0;
    let total = 0;
    // Whole, one region where the code allows; cut into small regions that go on to one another; and with some of
    // it interpreted first, stopped every few instructions.
    const rnd = random(seed ^ 0x5bd1e995);
    for (const [options, slice] of [
      [{ threshold: 1 }, 1 << 20],
      [{ threshold: 1, limit: 2 + rnd(12) }, 1 << 20],
      [{ threshold: 2 }, 3 + rnd(40)],
      [{ threshold: 1, limit: 1 + rnd(6) }, 1 + rnd(9)],
      // And with every call followed into the procedure called, where that is small: the region goes on there.
      [{ threshold: 1, calls: 'all' }, 1 << 20],
      [{ threshold: 2, calls: 'all' }, 3 + rnd(40)],
      [{ threshold: 1, calls: 'all', limit: 6 + rnd(40) }, 1 + rnd(9)],
      [{ threshold: 1, calls: 'none' }, 1 << 20],
    ] as [object, number][]) {
      initial(random(seed), words, first);
      // An instance of the core for each engine: the table of functions, with what was translated, goes with it.
      const core = instantiateCore(CORE, machine.memory, STATE);
      const engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, ...options });
      count = cpu.count;
      let got = EXIT_BUDGET;
      for (let turns = 0; got === EXIT_BUDGET && turns < 1 << 20; turns++) got = engine.run(slice);
      assert.equal(state(got, cpu.count - count), want, `${at}\n${JSON.stringify(options)}, stopped every ${slice}`);
      translated += engine.stats.translated;
      total += ran;
    }
    return [translated, total];
  };

  for (let batch = 0; batch < 12; batch++) {
    // The last third are those with the instructions that are called among them.
    const called = batch >= 8;
    it(`programs ${batch * 50} to ${batch * 50 + 49}${called ? ', with instructions whose handler is called' : ''}`, () => {
      let translated = 0;
      let total = 0;
      for (let seed = batch * 50; seed < batch * 50 + 50; seed++) {
        const [t, n] = check(seed, program(random(seed * 7919 + 1), 20 + (seed % 5) * 14, { called }));
        translated += t;
        total += n;
      }
      // Nearly everything is translated code's: what is not is the first arrivals, the svc, the few instructions
      // the translator leaves to the interpreter, and what a region left by the side goes on with.
      assert.ok(translated > total * 0.6, `${translated} of ${total} instructions translated`);
    });
  }

  for (let batch = 0; batch < 8; batch++) {
    const called = batch >= 6;
    it(`programs of procedures ${batch * 50} to ${batch * 50 + 49}${called ? ', with instructions whose handler is called' : ''}`, () => {
      let translated = 0;
      let total = 0;
      for (let seed = 1000 + batch * 50; seed < 1000 + batch * 50 + 50; seed++) {
        const { words, first } = procedures(random(seed * 7919 + 1), called);
        const [t, n] = check(seed, words, first);
        translated += t;
        total += n;
      }
      assert.ok(translated > total * 0.6, `${translated} of ${total} instructions translated`);
    });
  }
});
