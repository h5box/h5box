// The A64 decode table (src/arm64/decode.ts) and the core's decoder, which is generated from it: known encodings
// land on their rows, and the core decodes every word as the table says.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { instantiateCore } from '../../src/arm64/core.ts';
import { EXIT_BUDGET, EXIT_UNDEFINED } from '../../src/arm64/cpu.ts';
import { OPS } from '../../src/arm64/decode.ts';
import { Machine, PC, STATE, VECTORS } from './arm64-machine.ts';

const machine = new Machine();
const core = instantiateCore(new WebAssembly.Module(readFileSync(new URL('../../src/arm64/core.wasm', import.meta.url))), machine.memory, STATE);
/** What the table means: the first row whose fixed bits the word has. */
const first = (insn: number): number => OPS.findIndex((op) => ((insn & op.mask) >>> 0) === op.value);
const name = (insn: number): string => OPS[core.core_decode(insn)]?.name ?? '(none)';

describe('arm64 decode table', () => {
  it('rows are distinct and every fixed bit pattern matches itself', () => {
    assert.equal(new Set(OPS.map((op) => op.name)).size, OPS.length);
    for (const [i, op] of OPS.entries()) {
      // The row's own fixed bits decode to it, or to an earlier, more specific row.
      const at = first(op.value);
      assert.ok(at >= 0 && at <= i, `${op.name} is shadowed by ${OPS[at]?.name}`);
    }
  });

  it('the core was built from this table, and decodes as it says', () => {
    assert.equal(core.core_abi(0), OPS.length);
    const words = VECTORS.vectors.map((v) => parseInt(v[1], 16));
    // Every row's own fixed bits, and words from a generator that is the same on every run.
    for (const op of OPS) words.push(op.value, (op.value | ~op.mask) >>> 0);
    let s = 0x2545f491;
    for (let i = 0; i < 200000; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      words.push(s);
    }
    for (const insn of words) assert.equal(core.core_decode(insn), first(insn), insn.toString(16).padStart(8, '0'));
  });

  // Encodings as an assembler gives them (GNU as / LLVM), with the row they belong to.
  const KNOWN: [number, string, string][] = [
    [0x910003fd, 'addsub_imm', 'mov x29, sp'],
    [0xd2800c81, 'movewide', 'mov x1, #100'],
    [0xf1000421, 'addsub_imm', 'subs x1, x1, #1'],
    [0x8b010000, 'addsub_shift', 'add x0, x0, x1'],
    [0x8b21c000, 'addsub_ext', 'add x0, x0, w1, sxtw'],
    [0xaa0103e0, 'logical_reg', 'mov x0, x1'],
    [0x92401c00, 'logical_imm', 'and x0, x0, #0xff'],
    [0xd37ff800, 'bitfield', 'lsl x0, x0, #1'],
    [0x93c10c00, 'extr', 'extr x0, x0, x1, #3'],
    [0x90000000, 'adr', 'adrp x0, .'],
    [0x14000001, 'b', 'b .+4'],
    [0x97ffffff, 'b', 'bl .-4'],
    [0xb4000040, 'cbz', 'cbz x0, .+8'],
    [0x37000040, 'tbz', 'tbnz w0, #0, .+8'],
    [0x54000040, 'bcond', 'b.eq .+8'],
    [0xd65f03c0, 'ret', 'ret'],
    [0xd61f0200, 'br', 'br x16'],
    [0xd63f0020, 'blr', 'blr x1'],
    [0xd4000001, 'svc', 'svc #0'],
    [0xd503201f, 'hint', 'nop'],
    [0xd503245f, 'hint', 'bti c'],
    [0xd5033fdf, 'barrier', 'isb'],
    [0xd53bd040, 'mrs', 'mrs x0, tpidr_el0'],
    [0xd51bd040, 'msr', 'msr tpidr_el0, x0'],
    [0xd50b7420, 'sys', 'dc zva, x0'],
    [0xa9bf7bfd, 'ldstp', 'stp x29, x30, [sp, #-16]!'],
    [0xa8c17bfd, 'ldstp', 'ldp x29, x30, [sp], #16'],
    [0xf9400020, 'ldst_uimm', 'ldr x0, [x1]'],
    [0xf8408420, 'ldst_imm9', 'ldr x0, [x1], #8'],
    [0xf8627820, 'ldst_reg', 'ldr x0, [x1, x2, lsl #3]'],
    [0x58000040, 'ldr_lit', 'ldr x0, .+8'],
    [0xc85f7c20, 'ldstexcl', 'ldxr x0, [x1]'],
    [0xc8dffc20, 'ldstord', 'ldar x0, [x1]'],
    [0xc8a07c22, 'cas', 'cas x0, x2, [x1]'],
    [0xf8200020, 'ldst_atomic', 'ldadd x0, x0, [x1]'],
    [0x9a010000, 'adc', 'adc x0, x0, x1'],
    [0xfa410800, 'ccmp', 'ccmp x0, #1, #0, eq'],
    [0x9a811000, 'csel', 'csel x0, x0, x1, ne'],
    [0x9ac10800, 'dp2', 'udiv x0, x0, x1'],
    [0xdac01000, 'dp1', 'clz x0, x0'],
    [0x9b017c00, 'dp3', 'mul x0, x0, x1'],
    [0x9e670000, 'fp_int', 'fmov d0, x0'],
    [0x9e42d900, 'fp_fixed', 'scvtf d0, x8, #10'],
    [0x1e1984a4, 'fp_fixed', 'fcvtzu w4, s5, #31'],
    [0x1e604000, 'fp_dp1', 'fmov d0, d0'],
    [0x1e612000, 'fp_cmp', 'fcmp d0, d1'],
    [0x1e6e1000, 'fp_imm', 'fmov d0, #1.0'],
    [0x1e610800, 'fp_dp2', 'fmul d0, d0, d1'],
    [0x1f410000, 'fp_dp3', 'fmadd d0, d0, d1, d0'],
    [0x3d800000, 'ldst_uimm_fp', 'str q0, [x0]'],
    [0xad000000, 'ldstp_fp', 'stp q0, q0, [x0]'],
    [0x4e010c00, 'simd_copy', 'dup v0.16b, w0'],
    [0x4f000400, 'simd_modimm', 'movi v0.4s, #0'],
    [0x6e208c00, 'simd_3same', 'cmeq v0.16b, v0.16b, v0.16b'],
    [0x4c407000, 'ldst_simd_multi', 'ld1 {v0.16b}, [x0]'],
    [0x4e284806, 'crypto_aes', 'aese v6.16b, v0.16b'],
    [0x4e285820, 'crypto_aes', 'aesd v0.16b, v1.16b'],
    [0x4e286800, 'crypto_aes', 'aesmc v0.16b, v0.16b'],
    [0x4e287800, 'crypto_aes', 'aesimc v0.16b, v0.16b'],
    [0x5e280803, 'crypto_sha2', 'sha1h s3, s0'],
    [0x5e281820, 'crypto_sha2', 'sha1su1 v0.4s, v1.4s'],
    [0x5e2828a4, 'crypto_sha2', 'sha256su0 v4.4s, v5.4s'],
    [0x5e020020, 'crypto_sha3', 'sha1c q0, s1, v2.4s'],
    [0x5e021020, 'crypto_sha3', 'sha1p q0, s1, v2.4s'],
    [0x5e022020, 'crypto_sha3', 'sha1m q0, s1, v2.4s'],
    [0x5e023020, 'crypto_sha3', 'sha1su0 v0.4s, v1.4s, v2.4s'],
    [0x5e024020, 'crypto_sha3', 'sha256h q0, q1, v2.4s'],
    [0x5e025020, 'crypto_sha3', 'sha256h2 q0, q1, v2.4s'],
    [0x5e026020, 'crypto_sha3', 'sha256su1 v0.4s, v1.4s, v2.4s'],
    [0x00000000, '(none)', 'udf #0'],
  ];
  for (const [insn, row, text] of KNOWN) {
    it(`${text} is ${row}`, () => assert.equal(name(insn), row));
  }

  it('logical immediates', () => {
    const { cpu, dv } = machine;
    /** What `orr x0, xzr, #imm` (or the same in w0) leaves for the immediate N:immr:imms, or null where the encoding is reserved. */
    const immediate = (n: number, immr: number, imms: number, size: 32 | 64): bigint | null => {
      dv.setUint32(PC, ((size === 64 ? 0xb2000000 : 0x32000000) | (n << 22) | (immr << 16) | (imms << 10) | (31 << 5)) >>> 0, true);
      cpu.x[0] = 0x1234n;
      cpu.pc = PC;
      cpu.enter();
      const why = core.core_run(STATE, 1, 0);
      cpu.leave();
      if (why === EXIT_UNDEFINED) return null;
      assert.equal(why, EXIT_BUDGET);
      return cpu.x[0];
    };
    assert.equal(immediate(1, 0, 7, 64), 0xffn);
    assert.equal(immediate(0, 0, 0, 32), 1n);
    assert.equal(immediate(0, 0, 0x3c, 64), 0x5555555555555555n);
    assert.equal(immediate(0, 1, 0x3c, 64), 0xaaaaaaaaaaaaaaaan);
    assert.equal(immediate(1, 1, 0, 64), 0x8000000000000000n);
    assert.equal(immediate(0, 8, 0x27, 32), 0xff00ff00n);
    // Reserved: all ones in the element, and a 64-bit pattern in a 32-bit register.
    assert.equal(immediate(1, 0, 63, 64), null);
    assert.equal(immediate(1, 0, 7, 32), null);
    assert.equal(immediate(0, 0, 0x3f, 64), null);
  });
});
