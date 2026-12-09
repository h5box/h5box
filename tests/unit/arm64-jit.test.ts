// The translator (src/arm64/core/src/translate.rs, in core.wasm) and the engine that compiles and runs what it
// translates (engine.ts):
//   * one instruction at a time against the judge's vectors, as the interpreters are checked;
//   * regions written by hand: loops, the ways out of a region, the budget;
//   * programs a compiler made (tests/programs/arm64), run by the core's interpreter alone and by the engine with
//     everything translated: the same state after the same number of instructions, wherever the run is stopped.
// What translated code is compared with is the interpreter (arm64-machine.ts interpreter()), which the judge's
// vectors and the programs' own checks vouch for (arm64-core.test.ts).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import { ARENA_BYTES, SLOT_PENDING, TRANSLATE_FOLLOW_ALL, TRANSLATE_SINGLE, instantiateCore } from '../../src/arm64/core.ts';
import { BLOCK_BYTES, CODE_EPOCH, Cpu, EXIT_BUDGET, EXIT_FAULT, EXIT_HOT, EXIT_SVC, EXIT_UNDEFINED } from '../../src/arm64/cpu.ts';
import { OPS } from '../../src/arm64/decode.ts';
import { createEngine, type Engine } from '../../src/arm64/engine.ts';
import { ARENA, CODE, DATA, DATA_MID, DATA_SIZE, Machine, PC, RARE, STATE, VECTORS, boot, digest, interpreter, vectorsByName, type Booted } from './arm64-machine.ts';

const CORE = new WebAssembly.Module(readFileSync(new URL('../../src/arm64/core.wasm', import.meta.url)));

/**
 * The rows of the decode table of which translated code runs every encoding the judge executes: with code of its
 * own, or by calling the interpreter's handler in the core (translate.rs call()).
 */
const FULL = new Set([
  'adr', 'addsub_imm', 'logical_imm', 'movewide', 'bitfield', 'extr', 'b', 'cbz', 'tbz', 'bcond', 'br', 'blr', 'ret', 'hint', 'ldr_lit', 'ldstp',
  'ldst_uimm', 'ldst_reg', 'ldst_imm9', 'logical_reg', 'addsub_shift', 'addsub_ext', 'adc', 'ccmp', 'csel', 'dp1', 'dp2', 'dp3', 'ldr_lit_fp',
  'ldstp_fp', 'ldst_uimm_fp', 'ldst_reg_fp', 'ldst_imm9_fp', 'ldstexcl', 'ldstexcl_pair', 'ldstord', 'cas', 'casp', 'ldst_atomic', 'ldst_simd_multi',
  'ldst_simd_multip', 'fp_int', 'fp_fixed', 'fp_dp1', 'fp_cmp', 'fp_imm', 'fp_ccmp', 'fp_dp2', 'fp_csel', 'fp_dp3', 'simd_copy', 'simd_modimm',
  'simd_shift_imm', 'simd_tbl', 'simd_permute', 'simd_ext', 'simd_3same', 'simd_2misc', 'simd_across', 'simd_scalar_pair', 'simd_scalar_2misc',
  'simd_scalar_3same', 'simd_scalar_shift', 'simd_3diff', 'simd_indexed', 'simd_scalar_indexed', 'simd_scalar_copy', 'simd_scalar_3diff',
  'ldst_simd_single', 'ldst_simd_singlep', 'crypto_aes', 'crypto_sha2', 'crypto_sha3',
]);
/** Of those, the rows that are called (all of the row, or the encodings there is no code for), or that lanes.rs emits. */
const CALLED = new Set([
  'dp2', 'ldstexcl_pair', 'casp', 'ldst_atomic', 'ldst_simd_multi', 'ldst_simd_multip', 'fp_int', 'fp_fixed', 'fp_dp1', 'fp_cmp', 'fp_imm', 'fp_ccmp', 'fp_dp2',
  'fp_csel', 'fp_dp3', 'simd_copy', 'simd_modimm', 'simd_shift_imm', 'simd_tbl', 'simd_permute', 'simd_ext', 'simd_3same', 'simd_2misc', 'simd_across',
  'simd_scalar_pair', 'simd_scalar_2misc', 'simd_scalar_3same', 'simd_scalar_shift', 'simd_3diff', 'simd_indexed', 'simd_scalar_indexed',
  'simd_scalar_copy', 'simd_scalar_3diff', 'ldst_simd_single', 'ldst_simd_singlep', 'crypto_aes', 'crypto_sha2', 'crypto_sha3',
]);

describe(`arm64 translator against ${VECTORS.judge}`, () => {
  const machine = new Machine();
  const { cpu } = machine;
  const core = instantiateCore(CORE, machine.memory, STATE);
  // Every address is translated the first time it is arrived at, one instruction to a region.
  const engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1, limit: 1, single: true });
  let total = 0;

  for (const [name, vectors] of vectorsByName()) {
    it(`${name} (${vectors.length})`, () => {
      let translated = 0;
      let valid = 0;
      for (const [, hex, seed, kind, pc, nzcv, changed, crc] of vectors) {
        // A row's vectors are its pattern filled at random: some are instructions of a row written before it.
        const row = OPS[core.core_decode(parseInt(hex, 16))]?.name;
        machine.initial(parseInt(hex, 16), seed, kind);
        const at = `${name} ${hex} seed ${seed}`;
        // What was at this address before is gone.
        engine.invalidate(PC, 4);
        const before = engine.stats.translated;
        const why = engine.run(1);
        const ran = engine.stats.translated - before;
        if (pc === null) {
          assert.equal(why, EXIT_UNDEFINED, `${at}: undefined for the judge`);
          assert.equal(ran, 0, `${at}: undefined for the judge, translated here`);
          continue;
        }
        assert.equal(why, EXIT_BUDGET, `${at}: exit`);
        machine.expect(at, pc, nzcv!, changed!, crc!);
        total += ran;
        if (row !== name) continue;
        valid++;
        translated += ran;
      }
      if (FULL.has(name)) assert.equal(translated, valid, `${name}: vectors translated`);
      else assert.equal(translated, 0, `${name}: translated, and not listed here`);
    });
  }

  it('translated the vectors of its rows', () => {
    assert.ok(total > 2500, `${total} vectors translated`);
  });

  it('and the rules the vectors rarely get to (arm64-machine.ts RARE), translated', () => {
    for (const [what, insn, before, after, saturated = false] of RARE) {
      cpu.vb.fill(0);
      cpu.fpsr = 0;
      for (const [r, v] of Object.entries(before)) {
        cpu.vd.setBigUint64(16 * Number(r), v & 0xffffffffffffffffn, true);
        cpu.vd.setBigUint64(16 * Number(r) + 8, v >> 64n, true);
      }
      machine.dv.setUint32(PC, insn, true);
      cpu.pc = PC;
      engine.invalidate(PC, 4);
      const translated = engine.stats.translated;
      assert.equal(engine.run(1), EXIT_BUDGET, what);
      assert.equal(engine.stats.translated - translated, 1, `${what}: translated`);
      assert.equal(machine.vreg(0).toString(16), after.toString(16), what);
      assert.equal((cpu.fpsr & (1 << 27)) !== 0, saturated, `${what}: FPSR.QC`);
    }
  });
});

describe('arm64 translator: an instruction that is called, among others of a region', () => {
  // A region keeps the general registers and the flags in locals; the handler of an instruction that is called
  // finds them in the block and leaves them there. So each vector of the rows that are called runs here in the
  // middle of a region that has changed every register and the flags before it and reads them all after it:
  // what the handler reads must have been written to the block, what it writes taken from there. Against
  // the interpreter on the same code.
  const machine = new Machine();
  const { cpu, dv, bytes } = machine;
  const core = instantiateCore(CORE, machine.memory, STATE);
  const interpret = interpreter(core, cpu, STATE);
  const engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1 });
  /** add xi, xi, #1 for every register; add sp, sp, #16. */
  const BUMP = [...Array.from({ length: 31 }, (_, i) => 0x91000400 | (i << 5) | i), 0x910043ff];
  const CMP_X5_X6 = 0xeb0600bf;
  const SVC = 0xd4000001;
  const state = (why: number, count: number): string =>
    [why, cpu.pc - PC, count, cpu.nzcv, cpu.fpsr, ...Array.from(cpu.x.subarray(0, 32), (v) => v.toString(16)), Buffer.from(cpu.vb).toString('hex'), createHash('sha1').update(bytes.subarray(DATA, DATA + DATA_SIZE)).digest('hex')].join(' ');

  for (const [name, vectors] of vectorsByName()) {
    if (!CALLED.has(name)) continue;
    it(`${name} (${vectors.length})`, () => {
      let called = 0;
      for (const [, hex, seed, kind, pc] of vectors) {
        if (pc === null) continue;
        const insn = parseInt(hex, 16);
        const words = [...BUMP, CMP_X5_X6, insn, ...BUMP, SVC];
        /** The vector's state where its instruction is reached; the flags there are the comparison's, not the block's. */
        const initial = (): void => {
          machine.initial(insn, seed, kind);
          for (let i = 0; i < 31; i++) cpu.x[i] -= 1n;
          cpu.x[31] -= 16n;
          words.forEach((w, i) => dv.setUint32(PC + 4 * i, w, true));
        };
        const at = `${name} ${hex} seed ${seed}`;
        initial();
        let count = cpu.count;
        const why = interpret(1 << 20);
        const want = state(why, cpu.count - count);
        initial();
        engine.invalidate(PC, 4 * words.length);
        count = cpu.count;
        const translated = engine.stats.translated;
        assert.equal(state(engine.run(1 << 20), cpu.count - count), want, at);
        if (why !== EXIT_SVC) continue;
        // All of it but the svc is one region's.
        assert.equal(engine.stats.translated - translated, words.length - 1, `${at}: translated`);
        called++;
      }
      assert.ok(called > 0, `${name}: no vector ran`);
    });
  }
});

describe('arm64 translator: regions', () => {
  const machine = new Machine();
  const { cpu, dv } = machine;
  const core = instantiateCore(CORE, machine.memory, STATE);
  const interpret = interpreter(core, cpu, STATE);
  let engine: Engine;
  /** Puts the code at PC, with registers as given, and an engine that translates at once. */
  const start = (words: number[], x: Record<number, bigint> = {}): void => {
    words.forEach((w, i) => dv.setUint32(PC + 4 * i, w, true));
    for (let i = 0; i < 32; i++) cpu.x[i] = x[i] ?? 0n;
    cpu.nzcv = 0;
    cpu.pc = PC;
    machine.resetData();
    engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1 });
  };
  /** Runs, and returns [why it stopped, instructions run, of them translated]. */
  const go = (budget: number): [number, number, number] => {
    const [count, translated] = [cpu.count, engine.stats.translated];
    const why = engine.run(budget);
    return [why, cpu.count - count, engine.stats.translated - translated];
  };

  // mov x0, #0; mov x1, #100; loop: add x0, x0, x1; subs x1, x1, #1; b.ne loop; svc #0
  const SUM = [0xd2800000, 0xd2800c81, 0x8b010000, 0xf1000421, 0x54ffffc1, 0xd4000001];

  it('a loop is a loop in the function, left when the budget is used up, and all of it is translated', () => {
    start(SUM);
    // The two instructions before the loop, then 10 turns of 3.
    assert.deepEqual(go(32), [EXIT_BUDGET, 32, 32]);
    assert.equal(cpu.pc, PC + 8);
    assert.equal(cpu.x[1], 90n);
    // The rest: 90 turns, then the svc, which the interpreter runs.
    assert.deepEqual(go(1 << 20), [EXIT_SVC, 271, 270]);
    assert.equal(cpu.pc, PC + 24);
    assert.equal(cpu.x[0], 5050n);
    assert.equal(cpu.nzcv, 0b0110);
    // One region from the start, and one from the loop's header, where the first run stopped.
    assert.equal(engine.stats.regions, 2);
  });

  /** add x<r>, x<r>, #1, `n` times. */
  const adds = (r: number, n: number): number[] => Array(n).fill(0x91000400 | (r << 5) | r);
  /** b.ne and cbz x<r> from index `from` of the code to index `to`. */
  const bne = (from: number, to: number): number => 0x54000001 | (((to - from) & 0x7ffff) << 5);
  const cbz = (r: number, from: number, to: number): number => 0xb4000000 | (((to - from) & 0x7ffff) << 5) | r;

  it('a block past the limit of the region leaves it for the dispatch loop, which gets a region there too', () => {
    // loop: cbz x2, skip; add x0 ×10; skip: add x3 ×10; subs x1, x1, #1; b.ne loop; svc #0. With 8 instructions to a
    // region, the one at the loop's head has the cbz, the leader after it and the first of the adds at skip: what
    // comes after the cbz is past its limit, and the run leaves there for the dispatch loop, which counts an
    // arrival and translates a region there. The interpreter, left to by the side, would have run on to the b.ne
    // every turn, and none of that would ever have been translated.
    const code = [cbz(2, 0, 11), ...adds(0, 10), ...adds(3, 10), 0xf1000421, bne(22, 0), 0xd4000001];
    start(code, { 1: 50n, 2: 1n });
    engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1, limit: 8 });
    const [why, ran, translated] = go(1 << 20);
    assert.deepEqual([why, ran, cpu.x[0], cpu.x[3]], [EXIT_SVC, 50 * 23 + 1, 500n, 500n]);
    // All but the svc.
    assert.equal(translated, ran - 1);
  });

  it('a loop longer than a region is cut where it already has regions: they go on from one another, and no more are made', () => {
    // loop: add x0 ×30; subs x1, x1, #1; b.ne loop; svc #0, from the loop's head, 12 instructions to a region: one
    // there, one at each place the one before leaves at the limit (12, 24), and the last goes back to the first.
    // Cut only at the limit, the one at 24 would take the head in again and leave at 4, and so on round the loop.
    const code = [...adds(0, 30), 0xf1000421, bne(31, 0), 0xd4000001];
    start(code, { 1: 200n });
    engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1, limit: 12 });
    const [why, ran, translated] = go(1 << 20);
    assert.deepEqual([why, ran, translated, cpu.x[0]], [EXIT_SVC, 200 * 32 + 1, 200 * 32, 6000n]);
    assert.equal(engine.stats.regions, 3);
  });

  it('both ways of a conditional branch are in the region; an indirect branch leaves it', () => {
    // cbz x0, .+12; add x1, x1, #1; add x1, x1, #2; ret
    const code = [0xb4000060, 0x91000421, 0x91000821, 0xd65f03c0];
    start(code, { 0: 5n, 30: BigInt(PC + 0x100) });
    dv.setUint32(PC + 0x100, 0xd4000001, true);
    assert.deepEqual(go(100), [EXIT_SVC, 5, 4]);
    assert.equal(cpu.x[1], 3n);
    assert.equal(cpu.pc, PC + 0x104);
    start(code, { 0: 0n, 30: BigInt(PC + 0x100) });
    assert.deepEqual(go(100), [EXIT_SVC, 3, 2]);
    assert.equal(cpu.x[1], 0n);
  });

  it('an access outside the memory leaves the region before the instruction, which the interpreter then faults on', () => {
    // add x2, x2, #1; ldr x0, [x1], #8; add x2, x2, #1; svc #0
    const code = [0x91000442, 0xf8408420, 0x91000442, 0xd4000001];
    start(code, { 1: BigInt(DATA_MID) });
    assert.deepEqual(go(100), [EXIT_SVC, 4, 3]);
    assert.equal(cpu.x[1], BigInt(DATA_MID + 8));
    assert.equal(cpu.x[2], 2n);
    // At the top of the memory: across its end, and just past it.
    const top = BigInt(machine.memory.buffer.byteLength);
    for (const bad of [0x7fff0000n, 0x100000000n + BigInt(DATA_MID), 0xffffffffffffff00n, 0x8000n, top - 4n, top + 0x100n]) {
      start(code, { 1: bad });
      assert.deepEqual(go(100), [EXIT_FAULT, 1, 1], bad.toString(16));
      assert.equal(cpu.pc, PC + 4);
      assert.equal(cpu.x[1], bad);
      assert.equal(cpu.x[2], 1n);
    }
    // The last 8 bytes are past what the region checks for (it leaves the last 64 to the interpreter), and are read.
    start(code, { 1: top - 8n });
    dv.setBigUint64(Number(top - 8n), 0x1122334455667788n, true);
    assert.equal(go(100)[0], EXIT_SVC);
    assert.equal(cpu.x[0], 0x1122334455667788n);
    assert.equal(cpu.x[1], top);
    assert.equal(cpu.x[2], 2n);
  });

  it('leaving by the side late in a long block, the count is exact: what was done of it is charged, and no more', () => {
    // add x2, x2, #1 two hundred times; ldr x0, [x1]; svc #0
    const code = [...adds(2, 200), 0xf9400020, 0xd4000001];
    start(code, { 1: 0x8000n });
    assert.deepEqual(go(1000), [EXIT_FAULT, 200, 200]);
    assert.equal(cpu.pc, PC + 800);
    assert.equal(cpu.x[2], 200n);
  });

  it('an access through a register with an offset uses the register for the address: one below 64 KiB is right where the sum is not', () => {
    // ldr x0, [x1, #16]; ldp x1, x2, [x1, #8]; add x3, x3, #1; svc #0
    const code = [0xf9400820, 0xa9408821, 0x91000463, 0xd4000001];
    start(code, { 1: 0xfff8n });
    // The pair loads its base first: the second of it is still from where the base was.
    dv.setBigUint64(0x10000, BigInt(DATA_MID), true);
    dv.setBigUint64(0x10008, 0x1122334455667788n, true);
    dv.setBigUint64(DATA_MID + 8, 0x5a5a5a5a5a5a5a5an, true);
    assert.deepEqual(go(100), [EXIT_SVC, 4, 3]);
    assert.deepEqual([cpu.x[0], cpu.x[1], cpu.x[2], cpu.x[3]], [0x1122334455667788n, BigInt(DATA_MID), 0x1122334455667788n, 1n]);
    // The sum below 64 KiB, or above 4 GiB: a fault at the first access, as interpreted.
    for (const bad of [0x8000n - 16n, 0x100000000n + 0xfff8n]) {
      start(code, { 1: bad });
      assert.deepEqual(go(100), [EXIT_FAULT, 0, 0], bad.toString(16));
      assert.equal(cpu.pc, PC);
    }
  });

  it('a module has the helper that works out N, Z, C and V only if a region of it calls that', () => {
    // The helper's body (function 0), as the module has it.
    const helper = (): Uint8Array => {
      const length = core.core_translate(STATE, PC, ARENA, ARENA_BYTES, 0, TRANSLATE_SINGLE);
      const bytes = new Uint8Array(machine.memory.buffer, ARENA + new Uint32Array(machine.memory.buffer, ARENA, 1)[0], length);
      let p = 8;
      const uleb = (): number => {
        let v = 0;
        for (let shift = 0; ; shift += 7) {
          const b = bytes[p++];
          v |= (b & 0x7f) << shift;
          if (b < 0x80) return v;
        }
      };
      for (;;) {
        const id = bytes[p++];
        const size = uleb();
        if (id !== 10) {
          p += size;
          continue;
        }
        uleb();
        const body = uleb();
        return bytes.slice(p, p + body);
      }
    };
    // The loop's flags are a subtraction's, which the branch compares: no helper.
    start(SUM);
    assert.deepEqual([...helper()], [0, 0x00, 0x0b]);
    assert.deepEqual(go(1000), [EXIT_SVC, 303, 302]);
    // V after an addition is worked out: adds x0, x0, #1; b.vs .+8; add x1, x1, #1; svc #0
    start([0xb1000400, 0x54000046, 0x91000421, 0xd4000001], { 0: 0x7fffffffffffffffn });
    assert.ok(helper().length > 100);
    assert.deepEqual(go(100), [EXIT_SVC, 3, 2]);
    assert.equal(cpu.x[1], 0n);
  });

  it('LDAXR emits Wasm atomic load opcodes for acquire ordering, unaligned falls back to the interpreter, and LDAXP loads pairs atomically', () => {
    const wasmBytes = (insn: number): Uint8Array => {
      start([insn, 0xd4000001], { 1: BigInt(DATA_MID) });
      const length = core.core_translate(STATE, PC, ARENA, ARENA_BYTES, 0, TRANSLATE_SINGLE);
      assert.ok(length > 0, `translate 0x${insn.toString(16)}`);
      return new Uint8Array(machine.memory.buffer, ARENA + new Uint32Array(machine.memory.buffer, ARENA, 1)[0], length).slice();
    };
    const hasOpcode = (bytes: Uint8Array, op: number): boolean => {
      for (let i = 0; i + 1 < bytes.length; i++) if (bytes[i] === 0xfe && bytes[i + 1] === op) return true;
      return false;
    };
    // LDAXRB/LDAXRH/LDAXR(W)/LDAXR(X) emit i64.atomic.load{8_u,16_u,32_u,} (0xfe 0x14/0x15/0x16/0x11).
    for (const [insn, op, name] of [
      [0x085ffc20, 0x14, 'ldaxrb'],
      [0x485ffc20, 0x15, 'ldaxrh'],
      [0x885ffc20, 0x16, 'ldaxr w'],
      [0xc85ffc20, 0x11, 'ldaxr x'],
    ] as const) {
      assert.equal(hasOpcode(wasmBytes(insn), op), true, `${name} should emit 0xfe 0x${op.toString(16)}`);
    }
    // Plain LDXR X does not emit an atomic load.
    assert.equal(wasmBytes(0xc85f7c20).includes(0xfe), false, 'ldxr x should remain a plain load');

    // Aligned LDAXR X runs translated; unaligned LDAXR X side-exits to the interpreter and reads the exact bytes.
    start([0xc85ffc20, 0xd4000001], { 1: BigInt(DATA_MID) });
    dv.setBigUint64(DATA_MID, 0x1122334455667788n, true);
    assert.deepEqual(go(100), [EXIT_SVC, 2, 1]);
    assert.equal(cpu.x[0], 0x1122334455667788n);
    start([0xc85ffc20, 0xd4000001], { 1: BigInt(DATA_MID + 1) });
    dv.setBigUint64(DATA_MID + 1, 0x8877665544332211n, true);
    assert.deepEqual(go(100), [EXIT_SVC, 2, 0]);
    assert.equal(cpu.x[0], 0x8877665544332211n);

    // 128-bit aligned LDAXP x0, x2, [x1] + STLXP w3, x4, x5, [x1] (under PAIR_LOCK) and 64-bit aligned LDAXP w0, w2, [x1].
    start([0xc87f8820, 0xc8239424, 0xd4000001], { 1: BigInt(DATA_MID), 4: 0xaaaabbbbccccddddn, 5: 0x123456789abcdef0n });
    dv.setBigUint64(DATA_MID, 0x0102030405060708n, true);
    dv.setBigUint64(DATA_MID + 8, 0x090a0b0c0d0e0f10n, true);
    assert.equal(go(100)[0], EXIT_SVC);
    assert.deepEqual([cpu.x[0], cpu.x[2], cpu.x[3]], [0x0102030405060708n, 0x090a0b0c0d0e0f10n, 0n]);
    assert.equal(dv.getBigUint64(DATA_MID, true), 0xaaaabbbbccccddddn);
    assert.equal(dv.getBigUint64(DATA_MID + 8, true), 0x123456789abcdef0n);

    start([0x887f8820, 0xd4000001], { 1: BigInt(DATA_MID) });
    dv.setUint32(DATA_MID, 0xdeadbeef, true);
    dv.setUint32(DATA_MID + 4, 0xcafebabe, true);
    assert.equal(go(100)[0], EXIT_SVC);
    assert.deepEqual([cpu.x[0], cpu.x[2]], [0xdeadbeefn, 0xcafebaben]);
  });

  it('SHA-256 MOV+SHA256H+SHA256H2 peephole fusion fires only when safe (aliases, jump targets, region limits)', () => {
    const movV = (d: number, n: number) => (0x4ea01c00 | (n << 16) | (n << 5) | d) >>> 0;
    const sha256h = (d: number, n: number, m: number) => (0x5e004000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha256h2 = (d: number, n: number, m: number) => (0x5e005000 | (m << 16) | (n << 5) | d) >>> 0;
    const NOP = 0xd503201f;
    const SVC = 0xd4000001;
    const seedV = (): void => {
      for (let r = 0; r < 8; r++) {
        cpu.vd.setBigUint64(r * 16, 0x0123456789abcdef0n ^ (BigInt(r + 1) * 0x1111222233334444n), true);
        cpu.vd.setBigUint64(r * 16 + 8, 0xfedcba9876543210n ^ (BigInt(r + 1) * 0x5555666677778888n), true);
      }
    };
    const translateLen = (words: number[]): number => {
      start(words);
      seedV();
      const len = core.core_translate(STATE, PC, ARENA, ARENA_BYTES, 0, TRANSLATE_SINGLE);
      assert.ok(len > 0);
      return len;
    };
    const lockstep = (label: string, words: number[], x: Record<number, bigint> = {}, limit = 0): void => {
      start(words, x);
      seedV();
      const c0 = cpu.count;
      assert.equal(interpret(1000), EXIT_SVC, `${label}: interp`);
      const want = [cpu.pc, cpu.count - c0, Buffer.from(cpu.vb.subarray(0, 8 * 16)).toString('hex')].join(' ');

      start(words, x);
      seedV();
      engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1, limit });
      const [why, ran, translated] = go(1000);
      assert.equal(why, EXIT_SVC, `${label}: jit`);
      assert.equal([cpu.pc, ran, Buffer.from(cpu.vb.subarray(0, 8 * 16)).toString('hex')].join(' '), want, `${label}: state`);
      assert.equal(translated, ran - 1, `${label}: all non-svc translated`);
    };

    // 1. Positive fusion: contiguous MOV+SHA256H+SHA256H2 produces strictly smaller Wasm than with a NOP between H and H2.
    const fusedCode = [movV(2, 0), sha256h(0, 1, 3), sha256h2(1, 2, 3), SVC];
    const unfusedCode = [movV(2, 0), sha256h(0, 1, 3), NOP, sha256h2(1, 2, 3), SVC];
    const fusedLen = translateLen(fusedCode);
    const unfusedLen = translateLen(unfusedCode);
    assert.ok(fusedLen + 100 < unfusedLen, `expected fusion to shrink Wasm: fused=${fusedLen}, unfused=${unfusedLen}`);
    lockstep('fused distinct (t=2,a=0,b=1,w=3)', fusedCode);
    // b == w is also safe to fuse.
    const bwCode = [movV(2, 0), sha256h(0, 1, 1), sha256h2(1, 2, 1), SVC];
    assert.ok(translateLen(bwCode) + 100 < translateLen([movV(2, 0), sha256h(0, 1, 1), NOP, sha256h2(1, 2, 1), SVC]));
    lockstep('fused b==w', bwCode);

    // 2. Aliasing guards: each forbidden alias must NOT fuse and must match the interpreter bit-for-bit.
    const aliases: [string, number[]][] = [
      ['t == a', [movV(0, 0), sha256h(0, 1, 3), sha256h2(1, 0, 3), SVC]],
      ['t == b', [movV(1, 0), sha256h(0, 1, 3), sha256h2(1, 1, 3), SVC]],
      ['t == w', [movV(3, 0), sha256h(0, 1, 3), sha256h2(1, 3, 3), SVC]],
      ['a == b', [movV(2, 0), sha256h(0, 0, 3), sha256h2(0, 2, 3), SVC]],
      ['a == w', [movV(2, 0), sha256h(0, 1, 0), sha256h2(1, 2, 0), SVC]],
      ['wrong mov src', [movV(2, 4), sha256h(0, 1, 3), sha256h2(1, 2, 3), SVC]],
      ['wrong sha256h2 rd', [movV(2, 0), sha256h(0, 1, 3), sha256h2(4, 2, 3), SVC]],
      ['wrong sha256h2 rn', [movV(2, 0), sha256h(0, 1, 3), sha256h2(1, 4, 3), SVC]],
      ['wrong sha256h2 rm', [movV(2, 0), sha256h(0, 1, 3), sha256h2(1, 2, 4), SVC]],
    ];
    for (const [label, code] of aliases) {
      assert.ok(translateLen(code) > fusedLen + 100, `${label} must not fuse`);
      lockstep(label, code);
    }

    // 3. Jump target landing on sha256h (index 2) or sha256h2 (index 3) splits the basic block -> must not fuse across it.
    // cbz x0, +2 (to sha256h); mov v2, v0; sha256h v0, v1, v3; sha256h2 v1, v2, v3; svc
    const jumpToH = [cbz(0, 0, 2), movV(2, 0), sha256h(0, 1, 3), sha256h2(1, 2, 3), SVC];
    lockstep('jump to sha256h (taken)', jumpToH, { 0: 0n });
    lockstep('jump to sha256h (fallthrough)', jumpToH, { 0: 1n });
    const jumpToH2 = [cbz(0, 0, 3), movV(2, 0), sha256h(0, 1, 3), sha256h2(1, 2, 3), SVC];
    lockstep('jump to sha256h2 (taken)', jumpToH2, { 0: 0n });
    lockstep('jump to sha256h2 (fallthrough)', jumpToH2, { 0: 1n });

    // 4. Region limit cutting inside the 3-instruction sequence.
    lockstep('limit=1 split', fusedCode, {}, 1);
    lockstep('limit=2 split', fusedCode, {}, 2);
  });

  it('SHA scalar lane cache and deferred V write-back stay exact across evictions, aliases, called(), NaN fallback, and side exits', () => {
    const sha1h = (d: number, n: number) => (0x5e280800 | (n << 5) | d) >>> 0;
    const sha1su1 = (d: number, n: number) => (0x5e281800 | (n << 5) | d) >>> 0;
    const sha1c = (d: number, n: number, m: number) => (0x5e000000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha1p = (d: number, n: number, m: number) => (0x5e001000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha1m = (d: number, n: number, m: number) => (0x5e002000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha1su0 = (d: number, n: number, m: number) => (0x5e003000 | (m << 16) | (n << 5) | d) >>> 0;
    const aese = (d: number, n: number) => (0x4e284800 | (n << 5) | d) >>> 0;
    const faddS = (d: number, n: number, m: number) => (0x1e202800 | (m << 16) | (n << 5) | d) >>> 0;
    const ldrX2FromX1 = 0xf9400022;
    const SVC = 0xd4000001;
    const seedV = (): void => {
      for (let r = 0; r < 10; r++) {
        for (let lane = 0; lane < 4; lane++) {
          cpu.vd.setUint32(r * 16 + lane * 4, Math.imul(r + 1, 0x9e3779b1) ^ Math.imul(lane + 3, 0x85ebca6b), true);
        }
      }
      // Put a signaling-like NaN payload in s9 for NaN cold-path check.
      cpu.vd.setUint32(9 * 16, 0x7fc01234, true);
    };
    const lockstep = (label: string, words: number[], x: Record<number, bigint> = {}, expectExit = EXIT_SVC): void => {
      start(words, x);
      seedV();
      const wantWhy = interpret(1000);
      assert.equal(wantWhy, expectExit, `${label}: interp`);
      const want = [cpu.pc, Buffer.from(cpu.vb.subarray(0, 10 * 16)).toString('hex')].join(' ');
      start(words, x);
      seedV();
      engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1 });
      const [why] = go(1000);
      assert.equal(why, expectExit, `${label}: jit`);
      assert.equal([cpu.pc, Buffer.from(cpu.vb.subarray(0, 10 * 16)).toString('hex')].join(' '), want, `${label}: state`);
    };

    // Chaining, >3 sv evictions (v0,v1,v2,v3), >2 se evictions (v4,v5,v6), self-aliases (d==n, d==m, d==n==m), and sha1su0/sha1su1.
    lockstep('sha1 cache evictions + aliases', [
      sha1h(4, 0),
      sha1h(5, 1),
      sha1h(6, 2),
      sha1c(0, 4, 7),
      sha1p(1, 5, 7),
      sha1m(2, 6, 7),
      sha1c(3, 4, 7),
      sha1h(0, 0),
      sha1c(1, 1, 7),
      sha1p(2, 5, 2),
      sha1m(3, 3, 3),
      sha1su0(7, 8, 2),
      sha1su1(7, 3),
      SVC,
    ]);
    // Flush before called() (aese reading scalar-cached v0 & v4) and before NaN cold-path (fadd s8, s9, s1).
    lockstep('flush before called() and NaN fallback', [
      sha1h(4, 0),
      sha1c(0, 4, 7),
      aese(0, 4),
      sha1h(5, 0),
      sha1p(1, 5, 7),
      faddS(8, 9, 1),
      sha1m(0, 5, 8),
      SVC,
    ]);
    // Flush before a faulting side_if load: Cpu.v[] must reflect all preceding SHA writes.
    lockstep('flush before faulting side_if', [
      sha1h(4, 0),
      sha1c(0, 4, 7),
      sha1su1(7, 8),
      ldrX2FromX1,
      SVC,
    ], { 1: 0x8000n }, EXIT_FAULT);
  });

  it('so does a load or store of structures, before it changes anything; the last 64 bytes it does itself', () => {
    // add x2, x2, #1; ld4 {v0.16b-v3.16b}, [x1], #64 (st4 the same); add x2, x2, #1; svc #0
    const top = BigInt(machine.memory.buffer.byteLength);
    for (const [insn, name] of [[0x4cdf0020, 'ld4'], [0x4c9f0020, 'st4']] as const) {
      for (const bad of [top - 32n, top + 0x100n, 0x8000n, 0x7fff0000n]) {
        start([0x91000442, insn, 0x91000442, 0xd4000001], { 1: bad });
        cpu.vb.fill(0x5a);
        assert.deepEqual(go(100), [EXIT_FAULT, 1, 1], `${name} at ${bad.toString(16)}`);
        assert.equal(cpu.pc, PC + 4);
        assert.equal(cpu.x[1], bad);
        assert.ok(cpu.vb.every((b) => b === 0x5a), name);
      }
    }
    start([0x4cdf0020, 0xd4000001], { 1: top - 64n });
    for (let i = 0; i < 64; i++) dv.setUint8(Number(top) - 64 + i, i);
    assert.deepEqual(go(100), [EXIT_SVC, 2, 1]);
    // Byte 4i of memory is byte i of v0.
    assert.equal(machine.vreg(0), BigInt('0x' + Array.from({ length: 16 }, (_, i) => (4 * (15 - i)).toString(16).padStart(2, '0')).join('')));
    assert.equal(cpu.x[1], top);
  });

  it('bl and blr set the link register; blr x30 goes to the old value', () => {
    start([0x94000010], {}); // bl .+64
    dv.setUint32(PC + 64, 0xd4000001, true);
    assert.deepEqual(go(100), [EXIT_SVC, 2, 1]);
    assert.equal(cpu.x[30], BigInt(PC + 4));
    start([0xd63f03c0], { 30: BigInt(PC + 64) }); // blr x30
    assert.deepEqual(go(100), [EXIT_SVC, 2, 1]);
    assert.equal(cpu.x[30], BigInt(PC + 4));
  });

  // mov x1, #50; loop: bl f; bl f; subs x1, x1, #1; b.ne loop; svc #0; f: add x0, x0, #3; ret
  const CALLS = [0xd2800641, 0x94000005, 0x94000004, 0xf1000421, 0x54ffffa1, 0xd4000001, 0x91000c00, 0xd65f03c0];
  /** The same run by the interpreter: [why it stopped, instructions run]. */
  const reference = (words: number[], x: Record<number, bigint> = {}): [number, number] => {
    start(words, x);
    const count = cpu.count;
    return [interpret(1 << 24), cpu.count - count];
  };

  it('a call of a small procedure is followed: the procedure is in the region once for each call, and its ret goes on after that call', () => {
    start(CALLS);
    // Everything arrived at once, so that the procedure is one the dispatch loop has seen.
    engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1, calls: 'all' });
    // The mov, 50 turns of 8, the svc: all but the svc in the one region.
    assert.deepEqual(go(1 << 20), [EXIT_SVC, 402, 401]);
    assert.equal(cpu.x[0], 300n);
    assert.equal(cpu.x[30], BigInt(PC + 12));
    assert.equal(engine.stats.regions, 1);
    // The source the module was made from has the procedure twice.
    const length = core.core_translate(STATE, PC, ARENA, ARENA_BYTES, 0, TRANSLATE_SINGLE | TRANSLATE_FOLLOW_ALL);
    assert.ok(length > 0);
    const told = new Uint32Array(machine.memory.buffer, ARENA, 4);
    const source = new Uint32Array(machine.memory.buffer, ARENA + told[2], told[3]);
    const runs: number[] = [];
    for (let i = 0; i < source.length; i += 2 + source[i + 1]) runs.push(source[i]);
    assert.equal(runs.filter((at) => at === PC + 24).length, 2);
  });

  it('a call that is not followed is a call of the procedure\'s region, which returns to it; the count is exact wherever the run stops', () => {
    const [why, ran] = reference(CALLS);
    assert.deepEqual([why, ran, cpu.x[0]], [EXIT_SVC, 402, 300n]);
    for (const slice of [1 << 20, 1, 3, 7, 50]) {
      start(CALLS);
      engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1, calls: 'none' });
      let total = 0;
      let got = EXIT_BUDGET;
      while (got === EXIT_BUDGET) {
        const [stopped, count] = go(slice);
        // Never more than the budget by a region's length, and here not at all: every block is shorter than a slice or ends in a call.
        assert.ok(count <= slice + 4, `${count} instructions in a slice of ${slice}`);
        total += count;
        got = stopped;
      }
      assert.deepEqual([got, total, cpu.x[0], cpu.pc], [EXIT_SVC, 402, 300n, PC + 24], `stopped every ${slice}`);
    }
    // Three regions: the procedure's; what the first call comes back to, which is the second call; and what that
    // comes back to, which goes round the loop to the first call. What comes after a call is a region of its own:
    // the function that made the call goes on to it when the call has come back.
    start(CALLS);
    engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 3, calls: 'none' });
    assert.deepEqual(go(1 << 20).slice(0, 2), [EXIT_SVC, 402]);
    assert.equal(engine.stats.regions, 3);
    assert.ok(engine.stats.translated > 300, `${engine.stats.translated} instructions translated`);
  });

  // A dynamically linked program's calls: mov x1, #50; loop: bl plt; subs x1, x1, #1; b.ne loop; svc #0; then the PLT
  // entry: adrp x16, GOT; ldr x17, [x16, #8]; add x16, x16, #8; br x17. Its GOT slot is DATA + 8; the procedures it
  // may hold are add x0, x0, #3; ret (at FAR, or NEAR the entry, as a slot that binds lazily points into the PLT)
  // and add x0, x0, #5; ret (at FAR + 8).
  const ENTRY = PC + 20;
  const adrp = (from: number, to: number): number => {
    const pages = ((to >> 12) - (from >> 12)) & 0x1fffff;
    return (0x90000010 | ((pages & 3) << 29) | ((pages >> 2) << 5)) >>> 0;
  };
  const LINKED = [0xd2800641, 0x94000004, 0xf1000421, 0x54ffffc1, 0xd4000001, adrp(ENTRY, DATA), 0xf9400611, 0x91002210, 0xd61f0220, 0x91000c00, 0xd65f03c0];
  const NEAR = ENTRY + 16;
  const FAR = DATA_MID;
  /** LINKED, with its GOT slot holding `slot`, and the procedures at FAR. */
  const linked = (slot: number): void => {
    start(LINKED);
    dv.setBigUint64(DATA + 8, BigInt(slot), true);
    [0x91000c00, 0xd65f03c0, 0x91001400, 0xd65f03c0].forEach((w, i) => dv.setUint32(FAR + 4 * i, w, true));
  };

  it('a call through a PLT entry is a call of the procedure its GOT slot holds, made with the region; once the slot holds another, the run leaves at the entry', () => {
    linked(FAR);
    const count = cpu.count;
    assert.equal(interpret(1 << 20), EXIT_SVC);
    assert.deepEqual([cpu.count - count, cpu.x[0], cpu.x[16], cpu.x[17]], [452, 150n, BigInt(DATA + 8), BigInt(FAR)]);
    linked(FAR);
    engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1, calls: 'all' });
    // The procedure is followed: everything but the svc is translated, in one region, the entry's instructions counted.
    assert.deepEqual(go(1 << 20), [EXIT_SVC, 452, 451]);
    assert.deepEqual([cpu.x[0], cpu.x[16], cpu.x[17], cpu.x[30]], [150n, BigInt(DATA + 8), BigInt(FAR), BigInt(PC + 8)]);
    assert.equal(engine.stats.regions, 1);
    // What the module was made from has the entry and the slot, so that it is used only where both are the same.
    assert.ok(core.core_translate(STATE, PC, ARENA, ARENA_BYTES, 0, TRANSLATE_SINGLE | TRANSLATE_FOLLOW_ALL) > 0);
    const told = new Uint32Array(machine.memory.buffer, ARENA, 7);
    // The region's code is the procedure's (at FAR), the loop's, and the entry's: a change to any of them is one to it.
    assert.deepEqual([told[5], told[6]], [FAR, ENTRY + 16]);
    const source = new Uint32Array(machine.memory.buffer, ARENA + told[2], told[3]);
    const runs = new Map<number, number[]>();
    for (let at = 0; at < source.length; at += 2 + source[at + 1]) runs.set(source[at], [...source.subarray(at + 2, at + 2 + source[at + 1])]);
    assert.deepEqual(runs.get(ENTRY), LINKED.slice(5, 9));
    assert.deepEqual(runs.get(DATA + 8), [FAR, 0]);
    // The slot changes after about 20 calls: the other procedure from then on, by way of the entry.
    for (const calls of ['all', 'none'] as const) {
      linked(FAR);
      engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1, calls });
      let ran = go(1)[1];
      while (cpu.x[1] > 30n) ran += go(4)[1];
      // Calls that read the slot before it changed: those done, and one that is at the procedure.
      const before = Number(cpu.x[0]) / 3 + (cpu.pc === FAR || cpu.pc === FAR + 4 ? 1 : 0);
      assert.ok(before >= 19 && before <= 21, `${before} calls before the change`);
      dv.setBigUint64(DATA + 8, BigInt(FAR + 8), true);
      let why = EXIT_BUDGET;
      while (why === EXIT_BUDGET) {
        const [stopped, n] = go(1 << 20);
        why = stopped;
        ran += n;
      }
      assert.deepEqual([why, ran, cpu.x[0], cpu.x[17]], [EXIT_SVC, 452, BigInt(3 * before + 5 * (50 - before)), BigInt(FAR + 8)], calls);
    }
  });

  it('an entry whose ADRP goes to a page past 4 GiB has no slot: the ldr faults translated as interpreted, not reading the slot at its low 32 bits', () => {
    const far = DATA + 2 ** 32;
    const pages = (Math.floor(far / 4096) - Math.floor(ENTRY / 4096)) & 0x1fffff;
    const words = [...LINKED];
    words[5] = (0x90000010 | ((pages & 3) << 29) | ((pages >> 2) << 5)) >>> 0;
    const run = (jit: boolean): [number, number, bigint] => {
      linked(FAR);
      words.forEach((w, i) => dv.setUint32(PC + 4 * i, w, true));
      engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit, arena: () => ARENA, threshold: 1, calls: 'all' });
      const [why] = go(1 << 20);
      return [why, cpu.pc, cpu.x[16]];
    };
    assert.deepEqual(run(false), [EXIT_FAULT, ENTRY + 4, BigInt(far)]);
    assert.deepEqual(run(true), [EXIT_FAULT, ENTRY + 4, BigInt(far)]);
  });

  it('a slot that does not hold a procedure yet is not read: the entry is followed, and its br is a call that comes back after the call of the entry', () => {
    linked(NEAR);
    const count = cpu.count;
    assert.equal(interpret(1 << 20), EXIT_SVC);
    assert.deepEqual([cpu.count - count, cpu.x[0]], [452, 150n]);
    linked(NEAR);
    engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 1, calls: 'all' });
    // The procedure's region first, run from its address back to the svc.
    cpu.pc = NEAR;
    cpu.x[30] = BigInt(PC + 16);
    assert.deepEqual(go(1 << 20), [EXIT_SVC, 3, 2]);
    assert.equal(engine.stats.regions, 1);
    cpu.pc = PC;
    cpu.x[0] = 0n;
    assert.deepEqual(go(1 << 20), [EXIT_SVC, 452, 451]);
    assert.deepEqual([cpu.x[0], cpu.x[17], cpu.x[30]], [150n, BigInt(NEAR), BigInt(PC + 8)]);
    // Then the loop's, which goes on after the entry's br has come back: what comes after the call needs no region.
    assert.equal(engine.stats.regions, 2);
  });

  it('a procedure that returns somewhere else than after its call ends the caller\'s function too, and the run goes on where it returned to', () => {
    // mov x1, #40; loop: bl f; add x0, x0, #100 (passed over); subs x1, x1, #1; b.ne loop; svc #0; f: add x0, x0, #1; add x30, x30, #4; ret
    const code = [0xd2800501, 0x94000005, 0x91019000, 0xf1000421, 0x54ffffa1, 0xd4000001, 0x91000400, 0x910013de, 0xd65f03c0];
    const [why, ran] = reference(code);
    assert.deepEqual([why, ran, cpu.x[0]], [EXIT_SVC, 242, 40n]);
    for (const calls of ['none', 'all', undefined] as const) {
      start(code);
      engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 2, calls });
      assert.deepEqual(go(1 << 20).slice(0, 2), [EXIT_SVC, 242], String(calls));
      assert.equal(cpu.x[0], 40n);
    }
  });

  it('procedures that call themselves ten thousand deep: regions wait for one another only so far, and the rest is found again on the way back', () => {
    // mov x0, #10000; bl f; svc #0; f: cbz x0, out; stp x29, x30, [sp, #-16]!; sub x0, x0, #1; bl f; add x1, x1, #1; ldp x29, x30, [sp], #16; out: ret
    const code = [0xd284e200, 0x94000002, 0xd4000001, 0xb40000c0, 0xa9bf7bfd, 0xd1000400, 0x97fffffd, 0x91000421, 0xa8c17bfd, 0xd65f03c0];
    const sp = BigInt(DATA_MID + 0x30000);
    const [why, ran] = reference(code, { 31: sp });
    assert.deepEqual([why, cpu.x[1], cpu.x[31]], [EXIT_SVC, 10000n, sp]);
    for (const calls of ['none', undefined] as const) {
      for (const slice of [1 << 24, 4099]) {
        start(code, { 31: sp });
        engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 2, calls });
        let total = 0;
        let got = EXIT_BUDGET;
        while (got === EXIT_BUDGET) {
          const [stopped, count] = go(slice);
          total += count;
          got = stopped;
        }
        assert.deepEqual([got, total, cpu.x[1], cpu.x[31]], [EXIT_SVC, ran, 10000n, sp], `${calls}, stopped every ${slice}`);
        assert.ok(engine.stats.translated > ran * 0.8, `${engine.stats.translated} of ${ran} instructions translated`);
      }
    }
  });

  it('the flags go into a call and come out of it as the instructions left them, whatever they were kept as on either side', () => {
    // cmp x0, x1; bl f; cset w2, lo; adds x3, x0, x1; bl g; cset w4, eq; svc #0;
    // f: cset w5, lt; ret (leaves them); g: tst x0, #1; ret (sets them)
    const code = [0xeb01001f, 0x94000006, 0x1a9f27e2, 0xab010003, 0x94000005, 0x1a9f17e4, 0xd4000001, 0x1a9fa7e5, 0xd65f03c0, 0xf240001f, 0xd65f03c0];
    const x = { 0: 4n, 1: 9n };
    reference(code, x);
    const want = [cpu.x[2], cpu.x[3], cpu.x[4], cpu.x[5], cpu.nzcv];
    assert.deepEqual(want, [1n, 13n, 1n, 1n, 0b0100]);
    for (const calls of ['none', 'all'] as const) {
      for (const threshold of [1, 2]) {
        start(code, x);
        engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold, calls });
        assert.equal(go(1 << 20)[0], EXIT_SVC);
        assert.deepEqual([cpu.x[2], cpu.x[3], cpu.x[4], cpu.x[5], cpu.nzcv], want, `${calls}, translated after ${threshold}`);
      }
    }
  });

  it('the flags a region leaves are those of the last instruction that set them, whatever they were kept as', () => {
    // subs x2, x0, x1; b.lt .+12; adds w3, w0, w1; b .+8; ands x3, x0, x1; svc #0
    const code = [0xeb010002, 0x5400006b, 0x2b010003, 0x14000002, 0xea010003, 0xd4000001];
    for (const [a, b, nzcv] of [
      [5n, 3n, 0b0000],
      [0xffffffffn, 1n, 0b0110],
      [3n, 5n, 0b0000],
      [0x8000000000000000n, 0x8000000000000001n, 0b1000],
    ] as const) {
      start(code, { 0: a, 1: b });
      assert.equal(go(100)[0], EXIT_SVC);
      assert.equal(cpu.nzcv, nzcv, `${a.toString(16)}, ${b.toString(16)}`);
    }
  });

  it('an exclusive store succeeds if the memory still has what the exclusive load read at that address', () => {
    // ldxr x2, [x1]; add x4, x2, #1; stxr w3, x4, [x1]; cbnz w3, .-12; svc #0
    const increment = [0xc85f7c22, 0x91000444, 0xc8037c24, 0x35ffffa3, 0xd4000001];
    start(increment, { 1: BigInt(DATA_MID), 3: 7n });
    dv.setBigUint64(DATA_MID, 41n, true);
    assert.deepEqual(go(100), [EXIT_SVC, 5, 4]);
    assert.equal(dv.getBigUint64(DATA_MID, true), 42n);
    assert.equal(cpu.x[3], 0n);
    // Not aligned: the store is the interpreter's (the others cannot be atomic there), with the same outcome.
    start(increment, { 1: BigInt(DATA_MID + 1) });
    dv.setBigUint64(DATA_MID + 1, 0xffffffffffffffffn, true);
    assert.deepEqual(go(100), [EXIT_SVC, 5, 2]);
    assert.equal(dv.getBigUint64(DATA_MID + 1, true), 0n);
    assert.equal(cpu.x[3], 0n);

    // Without a load before it (clrex), and at another address than the load's: it fails, and nothing is stored.
    // clrex; stxr w3, x4, [x1]; svc #0
    start([0xd503305f, 0xc8037c24, 0xd4000001], { 1: BigInt(DATA_MID), 4: 5n });
    dv.setBigUint64(DATA_MID, 41n, true);
    assert.deepEqual(go(100), [EXIT_SVC, 3, 2]);
    assert.equal(cpu.x[3], 1n);
    assert.equal(dv.getBigUint64(DATA_MID, true), 41n);
    // ldxr x2, [x1]; stxr w3, x4, [x5]; stxr w6, x4, [x1]; svc #0: the first store also clears the monitor.
    start([0xc85f7c22, 0xc8037ca4, 0xc8067c24, 0xd4000001], { 1: BigInt(DATA_MID), 5: BigInt(DATA_MID + 8), 4: 5n });
    dv.setBigUint64(DATA_MID, 41n, true);
    dv.setBigUint64(DATA_MID + 8, 43n, true);
    assert.deepEqual(go(100), [EXIT_SVC, 4, 3]);
    assert.deepEqual([cpu.x[3], cpu.x[6]], [1n, 1n]);
    assert.deepEqual([dv.getBigUint64(DATA_MID, true), dv.getBigUint64(DATA_MID + 8, true)], [41n, 43n]);

    // What was read is no longer there: ldxr x2, [x1]; str x6, [x1]; stxr w3, x4, [x1]; svc #0
    for (const [between, status, after] of [
      [99n, 1n, 99n],
      [41n, 0n, 5n],
    ]) {
      start([0xc85f7c22, 0xf9000026, 0xc8037c24, 0xd4000001], { 1: BigInt(DATA_MID), 4: 5n, 6: between });
      dv.setBigUint64(DATA_MID, 41n, true);
      assert.deepEqual(go(100), [EXIT_SVC, 4, 3]);
      assert.equal(cpu.x[3], status);
      assert.equal(dv.getBigUint64(DATA_MID, true), after);
    }

    // Marked by a load of another size: ldxr x2, [x1]; stxrh w3, w4, [x1]; svc #0. It fails, and nothing is stored,
    // whatever the low bytes of what was read are: by the interpreter as well.
    for (const translated of [true, false]) {
      start([0xc85f7c22, 0x48037c24, 0xd4000001], { 1: BigInt(DATA_MID), 4: 5n });
      dv.setBigUint64(DATA_MID, 0x1122334455667788n, true);
      if (translated) assert.deepEqual(go(100), [EXIT_SVC, 3, 2]);
      else assert.equal(interpret(100), EXIT_SVC);
      assert.equal(cpu.x[3], 1n);
      assert.equal(dv.getBigUint64(DATA_MID, true), 0x1122334455667788n);
    }

    // A byte: ldxrb w2, [x1]; add x4, x2, #1; stxrb w3, w4, [x1]; svc #0. Its neighbours stay.
    start([0x085f7c22, 0x91000444, 0x08037c24, 0xd4000001], { 1: BigInt(DATA_MID + 3), 2: 0xdeadbeefcafef00dn });
    dv.setBigUint64(DATA_MID, 0x11223344ff667788n, true);
    assert.deepEqual(go(100), [EXIT_SVC, 4, 3]);
    assert.equal(cpu.x[2], 0xffn);
    assert.equal(cpu.x[3], 0n);
    assert.equal(dv.getBigUint64(DATA_MID, true), 0x1122334400667788n);
  });

  it('dc zva clears the 64 bytes the address lies in', () => {
    // dc zva, x1; svc #0
    const code = [0xd50b7421, 0xd4000001];
    start(code, { 1: BigInt(DATA_MID + 70) });
    for (let i = 0; i < 256; i++) dv.setUint8(DATA_MID + i, 0xaa);
    assert.deepEqual(go(100), [EXIT_SVC, 2, 1]);
    for (let i = 0; i < 256; i++) assert.equal(dv.getUint8(DATA_MID + i), i >= 64 && i < 128 ? 0 : 0xaa, `byte ${i}`);
    start(code, { 1: 0x7fff0000n });
    assert.deepEqual(go(100), [EXIT_FAULT, 0, 0]);
    assert.equal(cpu.pc, PC);
  });

  it('an atomic instruction at an address that is not aligned is the interpreter\'s', () => {
    // cas x2, x4, [x1]; ldadd x4, x5, [x1]; svc #0
    const code = [0xc8a27c24, 0xf8240025, 0xd4000001];
    for (const [at, translated] of [
      [DATA_MID, 2],
      [DATA_MID + 4, 0],
    ]) {
      start(code, { 1: BigInt(at), 2: 41n, 4: 5n });
      dv.setBigUint64(at, 41n, true);
      assert.deepEqual(go(100), [EXIT_SVC, 3, translated], `at ${at.toString(16)}`);
      assert.deepEqual([cpu.x[2], cpu.x[5], dv.getBigUint64(at, true)], [41n, 5n, 10n]);
    }
  });

  it('LDAR and STLR are atomic accesses, and DMB the host\'s barrier; not aligned they are the interpreter\'s', () => {
    // stlr x2, [x1]; ldar x3, [x1]; stlrb w2, [x1]; ldarh w4, [x1]; stlr w5, [x1]; ldar w6, [x1]; dmb ish; dsb sy; isb; sb; svc #0
    const code = [0xc89ffc22, 0xc8dffc23, 0x089ffc22, 0x48dffc24, 0x889ffc25, 0x88dffc26, 0xd5033bbf, 0xd5033f9f, 0xd5033fdf, 0xd50330ff, 0xd4000001];
    for (const [at, translated] of [
      [DATA_MID, 10],
      // The first one leaves by the side, and the interpreter goes on to the next branch taken: there is none.
      [DATA_MID + 3, 0],
    ]) {
      start(code, { 1: BigInt(at), 2: 0x1122334455667788n, 5: 0xaabbccdd99aabbccn, 6: 0xffffffffffffffffn });
      const next = dv.getBigUint64(at + 8, true);
      assert.deepEqual(go(100), [EXIT_SVC, 11, translated], `at ${at.toString(16)}`);
      assert.deepEqual([cpu.x[3], cpu.x[4], cpu.x[6]], [0x1122334455667788n, 0x7788n, 0x99aabbccn]);
      assert.equal(dv.getBigUint64(at, true), 0x1122334499aabbccn);
      assert.equal(dv.getBigUint64(at + 8, true), next);
    }
    // In what the translator made of it: atomic.fence twice, an atomic store and an atomic load of 64 bits.
    start(code);
    const length = core.core_translate(STATE, PC, ARENA, ARENA_BYTES, 0, TRANSLATE_SINGLE);
    const bytes = new Uint8Array(machine.memory.buffer, ARENA + new Uint32Array(machine.memory.buffer, ARENA, 1)[0], length);
    const times = (...seq: number[]): number => bytes.reduce((n, _, i) => n + Number(seq.every((b, k) => bytes[i + k] === b)), 0);
    assert.equal(times(0xfe, 0x03, 0x00), 2);
    assert.equal(times(0xfe, 0x18, 0x03), 1);
    assert.equal(times(0xfe, 0x11, 0x03), 1);
  });

  it('an instruction without code of its own is a call of the interpreter\'s handler, and the region goes on after it', () => {
    // mov x0, #5; cmp x0, #5; mrs x1, nzcv; mov x2, #0x80000000; msr nzcv, x2; cset w3, mi; msr fpsr, x0; mrs x5, fpsr;
    // fmov d0, x0; fmov x7, d0; scvtf d1, x0; fcmp d1, d1; cset w8, eq; adr x6, .; dc cvau, x6; add x9, x7, #1; svc #0
    const code = [
      0xd28000a0, 0xf100141f, 0xd53b4201, 0xd2b00002, 0xd51b4202, 0x1a9f57e3, 0xd51b4420, 0xd53b4425, 0x9e670000, 0x9e660007, 0x9e620001, 0x1e612020,
      0x1a9f17e8, 0x10000006, 0xd50b7b26, 0x910004e9, 0xd4000001,
    ];
    start(code);
    // One region, all of it: the flags the comparison left are read by the first mrs, what msr set by the cset.
    assert.deepEqual(go(100), [EXIT_SVC, 17, 16]);
    assert.deepEqual([cpu.x[1], cpu.x[3], cpu.x[5], cpu.x[7], cpu.x[8], cpu.x[9]], [0x60000000n, 1n, 5n, 5n, 1n, 6n]);
    assert.equal(cpu.vd.getFloat64(16, true), 5);
    assert.equal(cpu.nzcv, 0b0110);
    assert.equal(engine.stats.regions, 1);
    // In what the translator made of it: five calls through the table of functions (the msr and mrs, dc cvau),
    // each followed by the look at whether the handler completed (a br_if out by the side). The scalar floating
    // point has code of its own.
    const length = core.core_translate(STATE, PC, ARENA, ARENA_BYTES, 0, TRANSLATE_SINGLE);
    const bytes = new Uint8Array(machine.memory.buffer, ARENA + new Uint32Array(machine.memory.buffer, ARENA, 1)[0], length);
    assert.equal(bytes.reduce((n, b, i) => n + Number(b === 0x11 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 0x0d), 0), 5);
  });

  it('ic ivau is the interpreter\'s: the change is taken note of before anything translated runs again', () => {
    // add x1, x1, #1; adr x6, .; ic ivau, x6; add x1, x1, #1; b .+8; nop; add x1, x1, #1; svc #0
    const code = [0x91000421, 0x10000006, 0xd50b7526, 0x91000421, 0x14000002, 0xd503201f, 0x91000421, 0xd4000001];
    start(code);
    // The region ends before ic ivau; from the branch on it is another, which is the code as it is now.
    assert.deepEqual(go(100), [EXIT_SVC, 7, 3]);
    assert.equal(cpu.x[1], 3n);
    assert.equal(engine.stats.regions, 2);
    // The first region was made from the code of the line that ic ivau named: it is translated again.
    cpu.pc = PC;
    assert.deepEqual(go(100), [EXIT_SVC, 7, 3]);
    assert.equal(engine.stats.regions, 4);
  });

  it('a handler that does not complete has changed nothing: the instruction is the interpreter\'s, with what it gets there', () => {
    // add x1, x1, #1; mrs x0, cntvct_el0 (the host's clock); add x1, x1, #1; fmov d0, x1; ldxp x2, x3, [x4] (outside the memory); svc #0
    const code = [0x91000421, 0xd53be040, 0x91000421, 0x9e670020, 0xc87f0c82, 0xd4000001];
    start(code, { 0: 0n, 4: 0x7fff0000n });
    // One region as far as ldxp, which does not complete: out by the side, and the interpreter finds the fault.
    assert.deepEqual(go(100), [EXIT_FAULT, 4, 4]);
    assert.equal(cpu.pc, PC + 16);
    assert.equal(cpu.faultAddress, 0x7fff0000);
    assert.ok(cpu.x[0] > 0n);
    assert.deepEqual([cpu.x[1], cpu.x[2], cpu.x[3], cpu.vd.getBigUint64(0, true)], [2n, 0n, 0n, 2n]);
    // With memory there it completes.
    cpu.x[4] = BigInt(DATA_MID);
    dv.setBigUint64(DATA_MID, 7n, true);
    dv.setBigUint64(DATA_MID + 8, 9n, true);
    assert.deepEqual(go(100), [EXIT_SVC, 2, 1]);
    assert.deepEqual([cpu.x[2], cpu.x[3]], [7n, 9n]);
    // An encoding the row's handler has nothing for: add x1, x1, #1; fmadd of half precision; svc #0.
    start([0x91000421, 0x1fc20c20, 0xd4000001]);
    assert.deepEqual(go(100), [EXIT_UNDEFINED, 1, 1]);
    assert.equal(cpu.pc, PC + 4);
    assert.equal(cpu.x[1], 1n);
  });

  it('a block that ends in a conditional branch leaves the flags as its successors take them, whatever the branch needed', () => {
    // The flags of one instruction, a branch on each condition, and on either side every condition read again
    // (cset x4..x17): against the interpreter. A branch whose condition is not one comparison of the operands works
    // N, Z, C and V out, which changes how the flags are kept from there on.
    const csets = Array.from({ length: 14 }, (_, c) => (0x9a9f07e0 | ((c ^ 1) << 12) | (4 + c)) >>> 0);
    const operands: [bigint, bigint][] = [
      [0x100n, 0xffffffffffffff00n],
      [0x1234n, 0x1234n],
      [0x7fffffffffffffffn, 1n],
      [0x8000000000000000n, 0x8000000000000000n],
      [0x7fffffffn, 0x80000001n],
      [3n, 5n],
    ];
    // adds, subs, ands of x1 and x2 into x0, and adds, subs of w1 and w2 into w0.
    for (const setter of [0xab020020, 0xeb020020, 0xea020020, 0x2b020020, 0x6b020020]) {
      for (let c = 0; c < 14; c++) {
        // setter; b.c .+64; 14 csets; svc #0; 14 csets; svc #0
        const code = [setter, (0x54000200 | c) >>> 0, ...csets, 0xd4000001, ...csets, 0xd4000001];
        for (const [a, b] of operands) {
          const at = `${setter.toString(16)}, condition ${c}, ${a.toString(16)}, ${b.toString(16)}`;
          start(code, { 1: a, 2: b });
          assert.equal(interpret(100), EXIT_SVC, at);
          const want = [cpu.pc, cpu.nzcv, ...cpu.x.slice(0, 18)];
          start(code, { 1: a, 2: b });
          assert.deepEqual(go(100), [EXIT_SVC, 17, 16], at);
          assert.deepEqual([cpu.pc, cpu.nzcv, ...cpu.x.slice(0, 18)], want, at);
        }
      }
    }
  });

  it('a branch to where no code can be is a fault there, as in the interpreter', () => {
    // movz x0, #0; blr x0 (a call through a null pointer); ret to 0; br x0 to an address that is not a multiple
    // of 4, to one above 4 GiB whose low half is where a region is, and to one below the lowest a program has.
    // The code is not where the table of regions has its first entry for: that one is empty, as address 0's is.
    const AT = PC + 0x100;
    for (const [code, x] of [
      [[0xd2800000, 0xd63f0000], {}],
      [[0xd65f03c0], { 30: 0n }],
      [[0xd61f0000], { 0: BigInt(AT + 2) }],
      [[0xd61f0000], { 0: 0x100000000n + BigInt(AT) }],
      [[0xd61f0000], { 0: 0x8000n }],
    ] as [number[], Record<number, bigint>][]) {
      const at = `${code.map((w) => w.toString(16))} ${JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString(16) : v))}`;
      const place = (): void => {
        start([], x);
        code.forEach((w, i) => dv.setUint32(AT + 4 * i, w, true));
        cpu.pc = AT;
      };
      place();
      const count = cpu.count;
      const why = interpret(100);
      const want = [why, cpu.pc, cpu.count - count, cpu.x[30]];
      assert.equal(why === EXIT_FAULT || why === EXIT_UNDEFINED, true, at);
      place();
      // Twice: the second time the address has been looked at before.
      for (let i = 0; i < 2; i++) {
        cpu.pc = AT;
        for (const r in x) cpu.x[r] = x[r];
        const [got, ran] = go(100);
        assert.deepEqual([got, cpu.pc, ran, cpu.x[30]], want, at);
      }
    }
  });

  it('the table of functions does not grow when translations are forgotten and made again', () => {
    start(SUM);
    assert.equal(go(1 << 20)[0], EXIT_SVC);
    const table = core.__indirect_function_table;
    const length = table.length;
    for (let i = 0; i < 5; i++) {
      engine.invalidate(PC, 4);
      cpu.pc = PC;
      assert.equal(go(1 << 20)[0], EXIT_SVC);
    }
    assert.equal(engine.stats.regions, 6);
    assert.equal(table.length, length);
  });

  it('regions found together go into the table of regions together: with too little room, everything else goes first', () => {
    // mov x1, #10; loop: bl f; bl g; subs x1, x1, #1; b.ne loop; svc #0; f: add x0, x0, #1; ret; g: add x0, x0, #2; ret
    const code = [0xd2800141, 0x94000005, 0x94000006, 0xf1000421, 0x54ffffa1, 0xd4000001, 0x91000400, 0xd65f03c0, 0x91000800, 0xd65f03c0];
    // Translated at the third arrival, with no call followed into the procedure: f first, alone; then what
    // follows the call of f, with the procedure it calls (g, which the dispatch loop has seen) and what follows
    // that call, where g comes back to.
    const regions = (fill: number): number => {
      start(code);
      engine = createEngine(cpu, { memory: machine.memory, state: STATE, core, jit: true, arena: () => ARENA, threshold: 3, calls: 'none' });
      for (let i = 0; i < fill; i++) assert.equal(core.core_register(STATE, 0x4000000 + 4 * i, 0), 1);
      assert.equal(go(1 << 20)[0], EXIT_SVC);
      assert.equal(cpu.x[0], 30n);
      return engine.stats.regions;
    };
    assert.equal(regions(0), 4);
    // Room for f and one more: the three that come together empty the table first, and f is translated again
    // when it has been arrived at three more times. None of the three is.
    assert.equal(regions(4096 - 2), 5);
  });

  it('with the module, the translator tells the instructions it was made from: every one of the region, as the memory has them', () => {
    // mov x0, #0; mov x1, #100; b skip; nop; skip: add x0, x0, x1; subs x1, x1, #1; b.ne skip; svc #0
    const code = [0xd2800000, 0xd2800c81, 0x14000002, 0xd503201f, 0x8b010000, 0xf1000421, 0x54ffffc1, 0xd4000001];
    start(code);
    assert.ok(core.core_translate(STATE, PC, ARENA, ARENA_BYTES, 0, TRANSLATE_SINGLE) > 0);
    const told = new Uint32Array(machine.memory.buffer, ARENA, 7);
    assert.deepEqual([told[1], told[4], told[5], told[6]], [1, PC, PC, PC + 28], 'one region, from the first instruction to the svc');
    const source = new Uint32Array(machine.memory.buffer, ARENA + told[2], told[3]);
    const seen = new Map<number, number>();
    for (let at = 0; at < source.length; at += 2 + source[at + 1]) {
      for (let k = 0; k < source[at + 1]; k++) seen.set(source[at] + 4 * k, source[at + 2 + k]);
    }
    // The nop is jumped over and the svc is not translated: neither is among them.
    assert.deepEqual([...seen.keys()].sort((a, b) => a - b), [0, 1, 2, 4, 5, 6].map((i) => PC + 4 * i));
    for (const [at, word] of seen) assert.equal(word, dv.getUint32(at, true), `at ${at.toString(16)}`);
  });

  it('a pending address keeps what the thread found out itself, gets its region when there is one, and is stopped at sooner than a hot one', () => {
    const A = 0x4100000;
    core.core_flush(STATE);
    assert.equal(core.core_register(STATE, A, SLOT_PENDING), 1);
    assert.equal(core.core_register(STATE, A, SLOT_PENDING), 1);
    // A region takes the place of "pending", and nothing takes the region's until it is taken out.
    assert.equal(core.core_register(STATE, A, 77), 1);
    for (const slot of [SLOT_PENDING, 78, 0]) assert.equal(core.core_register(STATE, A, slot), 2);
    core.core_unregister(STATE, A);
    assert.equal(core.core_register(STATE, A, SLOT_PENDING), 1);
    // That there is nothing to translate at an address stands as well.
    assert.equal(core.core_register(STATE, A + 4, 0), 1);
    assert.equal(core.core_register(STATE, A + 4, SLOT_PENDING), 2);
    // Pending addresses take half the room, and leave the other half.
    core.core_flush(STATE);
    let entered = 0;
    for (let i = 0; i < 4096; i++) entered += core.core_register(STATE, A + 4 * i, SLOT_PENDING);
    assert.equal(entered, 2048);
    assert.equal(core.core_room(STATE), 2048);

    // loop: subs x2, x2, #1; b.ne loop; svc #0. Hot after 400 arrivals; pending, after a sixteenth of that.
    const arrivals = (pending: boolean): number => {
      start([0xf1000442, 0x54ffffe1, 0xd4000001], { 2: 1000n });
      cpu.hot = 400;
      if (pending) assert.equal(core.core_register(STATE, PC, SLOT_PENDING), 1);
      cpu.enter();
      const before = cpu.coreCount;
      assert.equal(core.core_run(STATE, 1 << 20, 0), EXIT_HOT);
      cpu.leave();
      assert.equal(cpu.pc, PC);
      return (cpu.coreCount - before) / 2 + 1;
    };
    assert.equal(arrivals(false), 400);
    assert.equal(arrivals(true), 25);
  });

  it('code the embedder says it is about to read counts as translated: a change to it is entered', () => {
    const fresh = new Machine();
    const other = instantiateCore(CORE, fresh.memory, STATE);
    const epoch = (): number => Atomics.load(new Uint32Array(fresh.memory.buffer, CODE_EPOCH, 1), 0);
    other.core_invalidate(PC, 0x100);
    assert.equal(epoch(), 0);
    other.core_mark(PC + 0x20000, 8);
    other.core_invalidate(PC, 0x100);
    assert.equal(epoch(), 0, 'elsewhere');
    // Marked across the end of one 64 KiB and the start of the next: a change in either is entered.
    other.core_mark(0x40fffc, 8);
    other.core_invalidate(PC, 4);
    other.core_invalidate(0x410000, 4);
    assert.equal(epoch(), 2);
  });

  it('invalidate() forgets the regions of the code that changed, and only then', () => {
    start(SUM);
    assert.equal(go(1 << 20)[0], EXIT_SVC);
    assert.equal(engine.stats.regions, 1);
    // Elsewhere: nothing happens. The loop now adds twice: add x0, x0, x1, lsl #1.
    engine.invalidate(PC + 0x1000, 0x1000);
    dv.setUint32(PC + 8, 0x8b010400, true);
    engine.invalidate(PC + 8, 4);
    cpu.pc = PC;
    assert.equal(go(1 << 20)[0], EXIT_SVC);
    assert.equal(cpu.x[0], 10100n);
    assert.equal(engine.stats.regions, 2);
  });
});

describe('arm64 translator: the threads of a process', () => {
  // Two threads on one memory: each has its block, its instance of the core, its arena and its engine. Here they
  // take turns on the test's own thread; the last case has a real second one.
  const machine = new Machine();
  const { dv } = machine;
  const STATE_B = STATE + BLOCK_BYTES;
  const ARENA_B = ARENA + ARENA_BYTES;
  const cpuA = machine.cpu;
  const cpuB = new Cpu(() => machine.memory.buffer, STATE_B);
  const coreA = instantiateCore(CORE, machine.memory, STATE);
  const coreB = instantiateCore(CORE, machine.memory, STATE_B);
  const interpretA = interpreter(coreA, cpuA, STATE);
  const epoch = (memory = machine.memory): number => Atomics.load(new Uint32Array(memory.buffer, CODE_EPOCH, 1), 0);
  const put = (at: number, words: number[]): void => words.forEach((w, i) => dv.setUint32(at + 4 * i, w, true));
  const reset = (cpu: Cpu, pc: number, x: Record<number, bigint> = {}): void => {
    for (let i = 0; i < 32; i++) cpu.x[i] = x[i] ?? 0n;
    cpu.nzcv = 0;
    cpu.exclAddress = -1;
    cpu.pc = pc;
  };
  const engineOf = (which: 'a' | 'b'): Engine =>
    which === 'a'
      ? createEngine(cpuA, { memory: machine.memory, state: STATE, core: coreA, jit: true, arena: () => ARENA, threshold: 1 })
      : createEngine(cpuB, { memory: machine.memory, state: STATE_B, core: coreB, jit: true, arena: () => ARENA_B, threshold: 1 });

  // loop: bl f; add x1, x1, x0; subs x2, x2, #1; b.ne loop; svc #0, and f: mov x0, #1; ret
  const F = PC + 0x100;
  const LOOP = [0x94000040, 0x8b000021, 0xf1000442, 0x54ffffa1, 0xd4000001];
  const ONE = [0xd2800020, 0xd65f03c0];
  const TWO = 0xd2800040;
  /** What the interpreter leaves when f is changed after `first` instructions. */
  const reference = (first: number, turns: bigint): bigint[] => {
    put(F, ONE);
    reset(cpuA, PC, { 2: turns });
    assert.equal(interpretA(first), EXIT_BUDGET);
    dv.setUint32(F, TWO, true);
    assert.equal(interpretA(1 << 24), EXIT_SVC);
    return [cpuA.x[0], cpuA.x[1], cpuA.x[2], BigInt(cpuA.pc)];
  };

  for (const how of ['munmap and the like', 'IC IVAU'] as const) {
    it(`code one thread changes (${how}) is not run as it was by another that had translated it`, () => {
      put(PC, LOOP);
      put(F, ONE);
      reset(cpuB, PC, { 2: 1000n });
      const b = engineOf('b');
      const count = cpuB.count;
      assert.equal(b.run(2000), EXIT_BUDGET);
      const first = cpuB.count - count;
      const [regions, translated, before] = [b.stats.regions, b.stats.translated, epoch()];
      assert.ok(translated > 1900, `${translated} of 2000 instructions translated`);

      // The other thread writes f anew, and says so.
      dv.setUint32(F, TWO, true);
      const a = engineOf('a');
      if (how === 'IC IVAU') {
        // ic ivau, x1; svc #0
        put(PC + 0x400, [0xd50b7521, 0xd4000001]);
        reset(cpuA, PC + 0x400, { 1: BigInt(F) });
        assert.equal(a.run(100), EXIT_SVC);
      } else a.invalidate(F, 8);
      assert.equal(epoch(), before + 1);

      assert.equal(b.run(1 << 24), EXIT_SVC);
      const got = [cpuB.x[0], cpuB.x[1], cpuB.x[2], BigInt(cpuB.pc)];
      assert.ok(b.stats.regions > regions, 'f was translated again');
      assert.ok(b.stats.translated - translated > 3900, `${b.stats.translated - translated} of the rest translated`);
      assert.deepEqual(got, reference(first, 1000n));
    });
  }

  it('changes elsewhere leave what a thread has; more of them than are kept make it forget everything', () => {
    put(PC, LOOP);
    put(F, ONE);
    reset(cpuB, PC, { 2: 100000n });
    const b = engineOf('b');
    const a = engineOf('a');
    assert.equal(b.run(2000), EXIT_BUDGET);
    const regions = b.stats.regions;
    // In the 64 KiB that have translated code, but not where it is.
    for (let i = 0; i < 10; i++) a.invalidate(CODE + 16 * i, 4);
    assert.equal(b.run(2000), EXIT_BUDGET);
    assert.equal(b.stats.regions, regions);
    for (let i = 0; i < 63; i++) a.invalidate(CODE + 16 * i, 4);
    assert.equal(b.run(2000), EXIT_BUDGET);
    assert.equal(b.stats.regions, regions, '63 behind: read from the ring');
    // 64 behind: the place of the oldest change not read is where the next one goes, maybe while it is read.
    const before = epoch();
    for (let i = 0; i < 64; i++) a.invalidate(CODE + 16 * i, 4);
    assert.equal(epoch(), before + 64);
    assert.equal(b.run(2000), EXIT_BUDGET);
    assert.ok(b.stats.regions > regions, 'translated again');
    assert.equal(cpuB.seen, epoch());
    assert.equal(b.run(1 << 24), EXIT_SVC);
    assert.equal(cpuB.x[1], 100000n);
  });

  it('a change where no thread has translated anything is entered for none', () => {
    const fresh = new Machine();
    const cpu = fresh.cpu;
    const engine = createEngine(cpu, { memory: fresh.memory, state: STATE, core: instantiateCore(CORE, fresh.memory, STATE), jit: true, arena: () => ARENA, threshold: 1 });
    engine.invalidate(PC, 0x1000);
    assert.equal(epoch(fresh.memory), 0);
    // mov x0, #7; svc #0
    fresh.dv.setUint32(PC, 0xd28000e0, true);
    fresh.dv.setUint32(PC + 4, 0xd4000001, true);
    reset(cpu, PC);
    assert.equal(engine.run(100), EXIT_SVC);
    assert.equal(engine.stats.regions, 1);
    // Data, and code far from what was translated: still nothing. The code that was: entered.
    engine.invalidate(DATA, 0x40000);
    engine.invalidate(PC - 0x100000, 0x1000);
    assert.equal(epoch(fresh.memory), 0);
    engine.invalidate(PC + 0x2000, 4);
    assert.equal(epoch(fresh.memory), 1);
    // A range that only begins below it, and one that covers everything.
    engine.invalidate(PC - 0x100000, 0x200000);
    engine.invalidate(0, 0xffffffff);
    assert.equal(epoch(fresh.memory), 3);
  });

  it('what is translated does not depend on the thread: the same bytes, and one thread\'s module runs in another', () => {
    put(PC, LOOP);
    put(F, ONE);
    const bytesOf = (core: typeof coreA, state: number, arena: number, pc: number): Uint8Array => {
      const length = core.core_translate(state, pc, arena, ARENA_BYTES, 0, TRANSLATE_SINGLE);
      assert.ok(length > 0);
      const [offset, count] = new Uint32Array(machine.memory.buffer, arena, 2);
      assert.equal(count, 1);
      return new Uint8Array(machine.memory.buffer, arena + offset, length).slice();
    };
    reset(cpuB, PC, { 2: 50n });
    engineOf('b');
    for (const pc of [PC, PC + 4, F]) {
      const bytes = bytesOf(coreA, STATE, ARENA, pc);
      assert.deepEqual(bytesOf(coreB, STATE_B, ARENA_B, pc), bytes, `the region at ${pc.toString(16)}`);
      // Thread A's translation, in thread B's table of functions.
      const table = coreB.__indirect_function_table;
      const slot = table.length;
      table.grow(1);
      new WebAssembly.Instance(new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>), { env: { memory: machine.memory, table, base: slot } });
      assert.equal(coreB.core_register(STATE_B, pc, slot), 1);
    }
    // Translated regions run, and nothing more is translated.
    cpuB.hot = 1 << 30;
    cpuB.enter();
    const before = cpuB.coreTranslated;
    assert.equal(coreB.core_run(STATE_B, 1 << 20, 0), EXIT_SVC);
    const translated = cpuB.coreTranslated - before;
    cpuB.leave();
    assert.equal(cpuB.x[1], 50n);
    assert.ok(translated >= 290, `${translated} of 300 instructions translated`);
  });

  it('a thread inside translated code takes note of a change at its next ISB', async () => {
    // loop: isb; bl f; cbz x0, loop; svc #0, and f: mov x0, #0; ret. Without the ISB the thread would go on in
    // what it has translated until its budget is used up: here, a quarter of a billion instructions.
    put(PC, [0xd5033fdf, 0x9400003f, 0xb4ffffc0, 0xd4000001]);
    put(F, [0xd2800000, 0xd65f03c0]);
    const SIGNAL = DATA + 0x3f000;
    const flag = new Int32Array(machine.memory.buffer, SIGNAL, 2);
    flag[0] = 0;
    reset(cpuB, PC);
    const worker = new Worker(new URL('./arm64-thread.ts', import.meta.url), {
      workerData: { memory: machine.memory, module: CORE, state: STATE_B, arena: ARENA_B, pc: PC, signal: SIGNAL, warm: 10000, budget: 1 << 28 },
    });
    const done = new Promise<{ runs: number[]; x0: bigint; regions: number; translated: number; count: number }>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      setTimeout(() => reject(new Error('the thread never came to the svc')), 60000).unref();
    });
    try {
      // The thread is past its warming up, and well into its long run.
      assert.notEqual(Atomics.wait(flag, 0, 0, 20000), 'timed-out');
      Atomics.wait(flag, 1, 0, 50);
      // f returns 1 from now on.
      dv.setUint32(F, 0xd2800020, true);
      engineOf('a').invalidate(F, 4);
      const r = await done;
      assert.deepEqual(r.runs, [EXIT_BUDGET, EXIT_SVC], 'the run in which the code changed ended at the svc');
      assert.equal(r.x0, 1n);
      assert.ok(r.translated > r.count * 0.99, `${r.translated} of ${r.count} instructions translated`);
    } finally {
      await worker.terminate();
    }
  });
});

for (const name of ['compute', 'flow', 'float', 'neon']) {
  describe(`arm64 engine: the interpreter and translated code agree on ${name}`, () => {
    const reference = boot(name);
    it('the interpreter runs the program to its exit, all checks passed', () => {
      assert.equal(interpreter(instantiateCore(CORE, reference.memory, reference.block), reference.cpu, reference.block)(100_000_000), EXIT_SVC);
      assert.equal(reference.cpu.x[8], 93n);
      assert.equal(reference.cpu.x[0], 0n, 'the number of the check that failed');
      assert.ok(reference.cpu.count > 200_000, `${reference.cpu.count} instructions`);
    });

    const engineOf = (m: Booted, options: object): Engine =>
      createEngine(m.cpu, { memory: m.memory, state: m.block, core: instantiateCore(CORE, m.memory, m.block), jit: true, arena: () => m.arena, ...options });

    for (const [threshold, slice, limit] of [
      [1, 1 << 20, 0],
      [1, 997, 0],
      [3, 61, 0],
      [400, 4099, 0],
      [1, 5003, 7],
      [2, 5003, 40],
    ]) {
      it(`translated after ${threshold} arrivals${limit ? `, ${limit} instructions to a region` : ''}, stopping every ${slice} instructions`, () => {
        const m = boot(name);
        const engine = engineOf(m, { threshold, limit });
        let why = EXIT_BUDGET;
        for (let turns = 0; why === EXIT_BUDGET && turns < 10_000_000; turns++) why = engine.run(slice);
        assert.equal(why, EXIT_SVC);
        assert.equal(digest(m), digest(reference));
        assert.ok(engine.stats.regions > 0, `${engine.stats.regions} regions`);
        // With regions as the translator makes them, nearly everything runs translated.
        if (threshold < 10 && !limit) assert.ok(engine.stats.translated > m.cpu.count * 0.9, `${engine.stats.translated} of ${m.cpu.count} instructions translated`);
      });
    }

    it('wherever the run stops, the state is the interpreter\'s after as many instructions', () => {
      const m = boot(name);
      const step = boot(name);
      const interpret = interpreter(instantiateCore(CORE, step.memory, step.block), step.cpu, step.block);
      const engine = engineOf(m, { threshold: 1 });
      let why = EXIT_BUDGET;
      for (let turns = 0; why === EXIT_BUDGET && turns < 1_000_000; turns++) {
        why = engine.run(1 + ((turns * 7919) % 3001));
        interpret(m.cpu.count - step.cpu.count);
        assert.equal(digest(m), digest(step), `after ${m.cpu.count} instructions`);
      }
      assert.equal(why, EXIT_SVC);
    });

    it('a forked child, whose block is a copy, starts with no regions of its own', () => {
      const m = boot(name);
      const engine = engineOf(m, { threshold: 1 });
      assert.equal(engine.run(20_000), EXIT_BUDGET);
      assert.ok(engine.stats.regions > 0);
      // The same memory and block with a new instance of the core, as the child's worker has.
      const child = engineOf(m, { threshold: 1 });
      let why = EXIT_BUDGET;
      while (why === EXIT_BUDGET) why = child.run(1 << 20);
      assert.equal(why, EXIT_SVC);
      assert.equal(digest(m), digest(reference));
    });
  });
}
