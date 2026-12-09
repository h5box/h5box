// The core (src/arm64/core: Rust, built into src/arm64/core.wasm) as an interpreter: the judge's vectors one
// instruction at a time, cases by hand for what the vectors leave out, the fused multiply-add against exact
// arithmetic, and compiled programs that check themselves, run to the same state wherever the run is stopped.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { instantiateCore } from '../../src/arm64/core.ts';
import { BLOCK_BYTES, CPU_BYTES, Cpu, EXIT_BREAK, EXIT_BUDGET, EXIT_FAULT, EXIT_SVC, EXIT_UNDEFINED } from '../../src/arm64/cpu.ts';
import { createEngine } from '../../src/arm64/engine.ts';
import { DATA_MID, Machine, PC, RARE, STATE, VECTORS, boot, digest, interpreter, vectorsByName } from './arm64-machine.ts';

const CORE = new WebAssembly.Module(readFileSync(new URL('../../src/arm64/core.wasm', import.meta.url)));

/**
 * Vectors the judge executes and the core does not: operations it lacks of rows it has in part (Advanced SIMD: the
 * saturating, rounding, polynomial and floating-point ones, the interleaving loads and stores, the widening
 * arithmetic). Exactly this many per row, so that one more is a mistake and one fewer is taken off here.
 */
describe('arm64 core: the module', () => {
  it('imports the memory and the clock and nothing else, and keeps its constants below 64 KiB', () => {
    assert.deepEqual(WebAssembly.Module.imports(CORE).map((i) => `${i.kind} ${i.module}.${i.name}`).sort(), ['function env.now', 'memory env.memory']);
    const machine = new Machine();
    const before = machine.bytes.slice(0x10000);
    const core = instantiateCore(CORE, machine.memory, STATE);
    assert.ok((core as unknown as { __data_end: WebAssembly.Global }).__data_end.value <= 0x10000);
    // Instantiating it writes nothing above them: a second thread's instance changes nothing the first one uses.
    assert.deepEqual(machine.bytes.slice(0x10000), before);
    assert.equal(core.__stack_pointer.value, STATE + 0x20000);
  });

  it('what the state of a thread (Cpu) lets be set it lets be read: a setter alone reads as undefined, and TypeScript does not say so', () => {
    const setOnly = Object.entries(Object.getOwnPropertyDescriptors(Cpu.prototype)).filter(([, d]) => d.set && !d.get).map(([name]) => name);
    assert.deepEqual(setOnly, []);
  });
});

describe(`arm64 core against ${VECTORS.judge}`, () => {
  const machine = new Machine();
  const { cpu } = machine;
  const core = instantiateCore(CORE, machine.memory, STATE);

  for (const [name, vectors] of vectorsByName()) {
    it(`${name} (${vectors.length})`, () => {
      let ran = 0;
      for (const [, hex, seed, kind, pc, nzcv, changed, crc] of vectors) {
        machine.initial(parseInt(hex, 16), seed, kind);
        const at = `${name} ${hex} seed ${seed}`;
        cpu.enter();
        const why = core.core_run(STATE, 1, 0);
        cpu.leave();
        if (pc === null) {
          assert.equal(why, EXIT_UNDEFINED, `${at}: undefined for the judge`);
          continue;
        }
        assert.equal(why, EXIT_BUDGET, `${at}: exit`);
        ran++;
        machine.expect(at, pc, nzcv!, changed!, crc!);
      }
      assert.ok(ran > 0 || vectors.every((v) => v[4] === null), `${name}: no vector ran`);
    });
  }
});

describe('arm64 core: cases by hand', () => {
  const machine = new Machine();
  const { cpu, dv } = machine;
  const core = instantiateCore(CORE, machine.memory, STATE);
  const exec = (words: number[], x: Record<number, bigint> = {}, budget = words.length, flags = 0): number => {
    for (let i = 0; i < 32; i++) cpu.x[i] = x[i] ?? 0n;
    cpu.nzcv = 0;
    cpu.exclAddress = -1;
    machine.resetData();
    words.forEach((w, i) => dv.setUint32(PC + 4 * i, w, true));
    cpu.pc = PC;
    cpu.enter();
    const why = core.core_run(STATE, budget, flags);
    cpu.leave();
    return why;
  };

  it('svc stops after the instruction, brk and udf at it; only completed instructions count', () => {
    const count = (): number => cpu.coreCount;
    let before = count();
    assert.equal(exec([0xd503201f, 0xd4000001], {}, 10), EXIT_SVC); // nop; svc #0
    assert.equal(cpu.pc, PC + 8);
    assert.equal(count() - before, 2);
    before = count();
    assert.equal(exec([0xd503201f, 0xd4200000], {}, 10), EXIT_BREAK); // nop; brk #0
    assert.equal(cpu.pc, PC + 4);
    assert.equal(count() - before, 1);
    assert.equal(exec([0x00000000]), EXIT_UNDEFINED);
    assert.equal(cpu.pc, PC);
  });

  it('an access outside the memory is a fault at the instruction, with nothing changed', () => {
    assert.equal(exec([0xf8408420], { 1: 0x7fff0000n }), EXIT_FAULT); // ldr x0, [x1], #8
    assert.equal(cpu.pc, PC);
    assert.equal(cpu.coreFault, 0x7fff0000);
    assert.equal(cpu.x[1], 0x7fff0000n);
    // An address with bits above 32 is outside the address space; a branch there faults when the target is fetched.
    assert.equal(exec([0xf9400020], { 1: 0x100000000n + BigInt(DATA_MID) }), EXIT_FAULT);
    assert.equal(exec([0xd61f0020], { 1: 0xffff000000001000n }, 2), EXIT_FAULT);
    assert.equal(exec([0xd61f0020], { 1: BigInt(PC + 2) }, 2), EXIT_FAULT); // a target that is not an instruction's address
  });

  it('the budget is exact, and the flag stops it after a branch taken', () => {
    // mov x0, #0; mov x1, #100; loop: add x0, x0, x1; subs x1, x1, #1; b.ne loop; svc #0
    const sum = [0xd2800000, 0xd2800c81, 0x8b010000, 0xf1000421, 0x54ffffc1, 0xd4000001];
    assert.equal(exec(sum, {}, 7), EXIT_BUDGET);
    assert.equal(cpu.pc, PC + 16);
    assert.equal(cpu.x[1], 98n);
    assert.equal(exec(sum, {}, 1000, 1), EXIT_BUDGET);
    assert.equal(cpu.pc, PC + 8, 'after the first b.ne taken');
    assert.equal(cpu.x[1], 99n);
    assert.equal(exec(sum, {}, 1000), EXIT_SVC);
    assert.equal(cpu.x[0], 5050n);
  });

  it('the exclusive pair, the system registers and DC ZVA', () => {
    const a = BigInt(DATA_MID);
    // ldxr x2, [x1]; add x2, x2, #1; stxr w3, x2, [x1]
    assert.equal(exec([0xc85f7c22, 0x91000442, 0xc8037c22], { 1: a, 3: 9n }), EXIT_BUDGET);
    assert.equal(cpu.x[3], 0n);
    assert.equal(dv.getBigUint64(DATA_MID, true), cpu.x[2]);
    assert.equal(exec([0xc85f7c22, 0xd5033f5f, 0xc8037c22], { 1: a }), EXIT_BUDGET); // with clrex in between
    assert.equal(cpu.x[3], 1n);
    // Another writer in between: the store fails and the memory keeps the other's value.
    assert.equal(exec([0xc85f7c22, 0x91000442, 0xc8037c22], { 1: a }, 2), EXIT_BUDGET);
    dv.setBigUint64(DATA_MID, 77n, true);
    cpu.enter();
    assert.equal(core.core_run(STATE, 1, 0), EXIT_BUDGET);
    cpu.leave();
    assert.equal(cpu.x[3], 1n);
    assert.equal(dv.getBigUint64(DATA_MID, true), 77n);
    // msr tpidr_el0, x1; mrs x2, tpidr_el0; mrs x3, dczid_el0; msr nzcv, x4; mrs x5, nzcv
    assert.equal(exec([0xd51bd041, 0xd53bd042, 0xd53b00e3, 0xd51b4204, 0xd53b4205], { 1: 0x1234n, 4: 0xa0000000n }), EXIT_BUDGET);
    assert.deepEqual([cpu.tpidr, cpu.x[2], cpu.x[3], cpu.x[5]], [0x1234n, 0x1234n, 4n, 0xa0000000n]);
    assert.equal(exec([0xd50b7421], { 1: BigInt(DATA_MID + 70) }), EXIT_BUDGET); // dc zva, x1
    assert.ok(machine.bytes.subarray(DATA_MID + 64, DATA_MID + 128).every((b) => b === 0));
    assert.notEqual(machine.bytes[DATA_MID + 63], 0);
    // The counter is the host's clock, in the nanoseconds its frequency says: mrs x0, cntvct_el0; mrs x1, cntfrq_el0;
    // mrs x2, cntvct_el0. A register there is none of is undefined: mrs x0, cntpct_el0 (the physical one, not EL0's).
    const clock = performance.now() * 1e6;
    assert.equal(exec([0xd53be040, 0xd53be001, 0xd53be042]), EXIT_BUDGET);
    assert.equal(cpu.x[1], 1000000000n);
    assert.ok(Number(cpu.x[0]) >= clock && cpu.x[2] >= cpu.x[0] && Number(cpu.x[2]) <= performance.now() * 1e6, `${cpu.x[0]}, ${cpu.x[2]}`);
    assert.equal(exec([0xd53be020]), EXIT_UNDEFINED);
    assert.equal(cpu.pc, PC);
    // The cache maintenance by address is done here: ic ivau, x1; dc cvau, x1; dc civac, x1. Another sys is undefined.
    assert.equal(exec([0xd50b7521, 0xd50b7b21, 0xd50b7e21], { 1: BigInt(PC) }), EXIT_BUDGET);
    assert.equal(cpu.pc, PC + 12);
    assert.equal(exec([0xd508101f]), EXIT_UNDEFINED);
  });

  it('atomic minimum and maximum narrower than 64 bits compare only those bits', () => {
    // The judge compares the whole of Rs here (a defect of its QEMU), so the generator leaves these out.
    // ldsminah w15, w24, [x1] and its kin: the memory holds 0xef6c (negative as 16 bits); Rs has other bits set above.
    const at = (insn: number): number => {
      assert.equal(exec([insn], { 1: BigInt(DATA_MID), 15: 0x96162012d4d90c65n }, 0), EXIT_BUDGET);
      dv.setUint16(DATA_MID, 0xef6c, true);
      cpu.enter();
      assert.equal(core.core_run(STATE, 1, 0), EXIT_BUDGET);
      cpu.leave();
      assert.equal(cpu.x[24], 0xef6cn);
      return dv.getUint16(DATA_MID, true);
    };
    assert.equal(at(0x78af5038), 0xef6c); // signed minimum: -4244 against 3173
    assert.equal(at(0x78af4038), 0x0c65); // signed maximum
    assert.equal(at(0x78af7038), 0x0c65); // unsigned minimum
    assert.equal(at(0x78af6038), 0xef6c); // unsigned maximum
  });

  it('enter and leave carry pc and the flags through the block; the system registers are read and written there', () => {
    cpu.pc = 0x1234;
    cpu.nzcv = 0b1010;
    cpu.tpidr = 0xabcdefn;
    cpu.fpcr = 0x400000;
    cpu.exclAddress = -1;
    cpu.enter();
    cpu.pc = cpu.nzcv = 0;
    cpu.leave();
    assert.deepEqual([cpu.pc, cpu.nzcv, cpu.tpidr, cpu.fpcr, cpu.exclAddress], [0x1234, 0b1010, 0xabcdefn, 0x400000, -1]);
    assert.equal(dv.getUint32(STATE + 0x108, true), 0xa0000000);
    assert.equal(dv.getBigUint64(STATE + 0x110, true), 0xabcdefn);
    assert.equal(dv.getBigUint64(STATE + 0x120, true), 0xffffffffffffffffn);
    cpu.exclAddress = 0x2000;
    assert.equal(dv.getBigUint64(STATE + 0x120, true), 0x2000n);
    // A pc outside 32 bits comes back as an address that faults when it is fetched.
    dv.setBigUint64(STATE + 0x100, 0x1_0000_0000n, true);
    cpu.leave();
    assert.equal(cpu.pc, 0xfffffffc);
    assert.ok(CPU_BYTES >= 0x348);
  });

  it('LDAR and STLR are accesses of their size wherever the address is; the barriers do nothing to the state', () => {
    // stlr x2, [x1]; ldar x3, [x1]; stlrb w2, [x1]; ldarh w4, [x1]; stlr w5, [x1]; ldar w6, [x1]; dmb ish; dsb sy; isb
    const code = [0xc89ffc22, 0xc8dffc23, 0x089ffc22, 0x48dffc24, 0x889ffc25, 0x88dffc26, 0xd5033bbf, 0xd5033f9f, 0xd5033fdf];
    for (const at of [DATA_MID, DATA_MID + 3]) {
      machine.resetData();
      const next = dv.getBigUint64(at + 8, true);
      assert.equal(exec(code, { 1: BigInt(at), 2: 0x1122334455667788n, 5: 0xaabbccdd99aabbccn, 6: 0xffffffffffffffffn }), EXIT_BUDGET);
      assert.equal(cpu.pc, PC + 4 * code.length);
      assert.deepEqual([cpu.x[3], cpu.x[4], cpu.x[6]], [0x1122334455667788n, 0x7788n, 0x99aabbccn], `at ${at.toString(16)}`);
      assert.equal(dv.getBigUint64(at, true), 0x1122334499aabbccn);
      assert.equal(dv.getBigUint64(at + 8, true), next);
    }
    assert.equal(exec([0xc8dffc23], { 1: 0x7fff0000n }), EXIT_FAULT);
    assert.equal(cpu.pc, PC);
  });

  it('NaNs as the architecture passes them on, and other rules the vectors rarely get to', () => {
    for (const [what, insn, before, after, saturated = false] of RARE) {
      cpu.vb.fill(0);
      cpu.fpsr = 0;
      for (const [r, v] of Object.entries(before)) {
        cpu.vd.setBigUint64(16 * Number(r), v & 0xffffffffffffffffn, true);
        cpu.vd.setBigUint64(16 * Number(r) + 8, v >> 64n, true);
      }
      assert.equal(exec([insn]), EXIT_BUDGET, what);
      assert.equal(machine.vreg(0).toString(16), after.toString(16), what);
      assert.equal((cpu.fpsr & (1 << 27)) !== 0, saturated, `${what}: FPSR.QC`);
    }
  });

  it('PMULL/PMULL2 64-bit carry-less multiply matches reference across edge patterns and GHASH inputs', () => {
    const clmulRef = (a: bigint, b: bigint): bigint => {
      let r = 0n;
      for (let i = 0n; i < 64n; i++) if ((b >> i) & 1n) r ^= a << i;
      return r;
    };
    const cases: [bigint, bigint][] = [
      [0n, 0n],
      [1n, 1n],
      [1n << 63n, 1n << 63n],
      [0xffffffffffffffffn, 0xffffffffffffffffn],
      [0xaaaaaaaaaaaaaaaaan & 0xffffffffffffffffn, 0x5555555555555555n],
      [0x1111111111111111n, 0xffffffffffffffffn],
      [0x8888888888888888n, 0x8888888888888888n],
      // NIST SP 800-38D AES-128-GCM Test Case 2 H halves
      [0x66e94bd4ef8a2c3bn, 0x884cfa59ca342b2en],
      [0x0388dace60b6a392n, 0xf328c2b971b2fe78n],
    ];
    let s = 0x123456789abcdef0n;
    const next64 = (): bigint => {
      s = (s * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
      return s;
    };
    for (let i = 0; i < 64; i++) cases.push([next64(), next64()]);
    // pmull v0.1q, v1.1d, v2.1d (0x0ee2e020) and pmull2 v0.1q, v1.2d, v2.2d (0x4ee2e020)
    for (const [q, insn] of [[0, 0x0ee2e020], [1, 0x4ee2e020]] as const) {
      for (const [a, b] of cases) {
        cpu.vb.fill(0);
        cpu.vd.setBigUint64(16 + q * 8, a, true);
        cpu.vd.setBigUint64(32 + q * 8, b, true);
        assert.equal(exec([insn]), EXIT_BUDGET);
        assert.equal(machine.vreg(0), clmulRef(a, b), `pmull${q ? '2' : ''}(${a.toString(16)}, ${b.toString(16)})`);
      }
    }
  });

  it('CRC32 and CRC32C match IEEE 802.3 and Castagnoli check values across B/H/W/X widths', () => {
    // "123456789" -> IEEE CRC32 = 0xcbf43926, Castagnoli CRC32C = 0xe3069283
    const bytes = [0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39];
    const runCrc = (castagnoli: boolean, mode: 'b' | 'h' | 'w' | 'x'): number => {
      const c = castagnoli ? 1 : 0;
      const op = (sz: number) => (0x1ac24000 | ((sz === 3 ? 1 : 0) << 31) | (c << 12) | (sz << 10)) >>> 0; // crc32* w0, w0, w2/x2
      let crc = 0xffffffffn;
      let i = 0;
      const step = mode === 'b' ? 1 : mode === 'h' ? 2 : mode === 'w' ? 4 : 8;
      while (i < bytes.length) {
        const take = i + step <= bytes.length ? step : 1;
        let v = 0n;
        for (let k = 0; k < take; k++) v |= BigInt(bytes[i + k]) << BigInt(8 * k);
        const sz = take === 1 ? 0 : take === 2 ? 1 : take === 4 ? 2 : 3;
        assert.equal(exec([op(sz)], { 0: crc, 2: v }), EXIT_BUDGET);
        crc = cpu.x[0];
        i += take;
      }
      return Number((crc ^ 0xffffffffn) & 0xffffffffn);
    };
    for (const mode of ['b', 'h', 'w', 'x'] as const) {
      assert.equal(runCrc(false, mode), 0xcbf43926, `crc32${mode}`);
      assert.equal(runCrc(true, mode), 0xe3069283, `crc32c${mode}`);
    }
  });

  it('AES instructions (AESE/AESD/AESMC/AESIMC) pass NIST FIPS 197 Appendix B and C vectors (AES-128/192/256)', () => {
    const aese = (d: number, n: number) => (0x4e284800 | (n << 5) | d) >>> 0;
    const aesd = (d: number, n: number) => (0x4e285800 | (n << 5) | d) >>> 0;
    const aesmc = (d: number, n: number) => (0x4e286800 | (n << 5) | d) >>> 0;
    const aesimc = (d: number, n: number) => (0x4e287800 | (n << 5) | d) >>> 0;
    const eorV = (d: number, n: number, m: number) => (0x6e201c00 | (m << 16) | (n << 5) | d) >>> 0;
    const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'));
    const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
    const setV = (r: number, b: Uint8Array): void => cpu.vb.set(b, r * 16);
    const getV = (r: number): Uint8Array => cpu.vb.slice(r * 16, r * 16 + 16);

    // AES key schedule using AESE with zero state for SubWord (exercises S-box cleanly via AESE too).
    const sbox = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      cpu.vb.fill(0, 0, 32);
      cpu.vb[0] = i;
      assert.equal(exec([aese(0, 1)]), EXIT_BUDGET);
      sbox[i] = cpu.vb[0];
    }
    const rcon = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];
    const expandKey = (key: Uint8Array): Uint8Array[] => {
      const nk = key.length / 4;
      const nr = nk + 6;
      const w = new Uint8Array((nr + 1) * 16);
      w.set(key);
      for (let i = nk; i < (nr + 1) * 4; i++) {
        let b0 = w[(i - 1) * 4];
        let b1 = w[(i - 1) * 4 + 1];
        let b2 = w[(i - 1) * 4 + 2];
        let b3 = w[(i - 1) * 4 + 3];
        if (i % nk === 0) {
          [b0, b1, b2, b3] = [sbox[b1] ^ rcon[i / nk - 1], sbox[b2], sbox[b3], sbox[b0]];
        } else if (nk > 6 && i % nk === 4) {
          [b0, b1, b2, b3] = [sbox[b0], sbox[b1], sbox[b2], sbox[b3]];
        }
        w[i * 4] = w[(i - nk) * 4] ^ b0;
        w[i * 4 + 1] = w[(i - nk) * 4 + 1] ^ b1;
        w[i * 4 + 2] = w[(i - nk) * 4 + 2] ^ b2;
        w[i * 4 + 3] = w[(i - nk) * 4 + 3] ^ b3;
      }
      return Array.from({ length: nr + 1 }, (_, r) => w.slice(r * 16, r * 16 + 16));
    };

    const vectors: [string, string, string, string][] = [
      ['FIPS 197 App B (AES-128)', '2b7e151628aed2a6abf7158809cf4f3c', '3243f6a8885a308d313198a2e0370734', '3925841d02dc09fbdc118597196a0b32'],
      ['FIPS 197 App C.1 (AES-128)', '000102030405060708090a0b0c0d0e0f', '00112233445566778899aabbccddeeff', '69c4e0d86a7b0430d8cdb78070b4c55a'],
      ['FIPS 197 App C.2 (AES-192)', '000102030405060708090a0b0c0d0e0f1011121314151617', '00112233445566778899aabbccddeeff', 'dda97ca4864cdfe06eaf70a0ec0d7191'],
      ['FIPS 197 App C.3 (AES-256)', '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', '00112233445566778899aabbccddeeff', '8ea2b7ca516745bfeafc49904b496089'],
    ];

    for (const [label, keyHex, ptHex, ctHex] of vectors) {
      const rks = expandKey(fromHex(keyHex));
      const nr = rks.length - 1;
      // Encrypt: v0 = state, v1..v(nr+1) = round keys.
      cpu.vb.fill(0);
      setV(0, fromHex(ptHex));
      rks.forEach((rk, i) => setV(1 + i, rk));
      const encCode: number[] = [];
      for (let r = 0; r < nr - 1; r++) encCode.push(aese(0, 1 + r), aesmc(0, 0));
      encCode.push(aese(0, 1 + nr - 1), eorV(0, 0, 1 + nr));
      assert.equal(exec(encCode), EXIT_BUDGET, `${label} enc`);
      assert.equal(toHex(getV(0)), ctHex, `${label} encrypt`);

      // Decrypt (equivalent inverse cipher using AESIMC on middle round keys).
      cpu.vb.fill(0);
      setV(0, fromHex(ctHex));
      rks.forEach((rk, i) => setV(1 + i, rk));
      const decCode: number[] = [];
      for (let r = 1; r < nr; r++) decCode.push(aesimc(1 + r, 1 + r));
      decCode.push(aesd(0, 1 + nr), aesimc(0, 0));
      for (let r = nr - 1; r >= 2; r--) decCode.push(aesd(0, 1 + r), aesimc(0, 0));
      decCode.push(aesd(0, 2), eorV(0, 0, 1));
      assert.equal(exec(decCode), EXIT_BUDGET, `${label} dec`);
      assert.equal(toHex(getV(0)), ptHex, `${label} decrypt`);
    }
  });

  it('SHA-1 and SHA-256 instructions pass NIST FIPS 180-4 vectors and block boundaries', () => {
    const sha1h = (d: number, n: number) => (0x5e280800 | (n << 5) | d) >>> 0;
    const sha1su1 = (d: number, n: number) => (0x5e281800 | (n << 5) | d) >>> 0;
    const sha256su0 = (d: number, n: number) => (0x5e282800 | (n << 5) | d) >>> 0;
    const sha1c = (d: number, n: number, m: number) => (0x5e000000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha1p = (d: number, n: number, m: number) => (0x5e001000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha1m = (d: number, n: number, m: number) => (0x5e002000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha1su0 = (d: number, n: number, m: number) => (0x5e003000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha256h = (d: number, n: number, m: number) => (0x5e004000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha256h2 = (d: number, n: number, m: number) => (0x5e005000 | (m << 16) | (n << 5) | d) >>> 0;
    const sha256su1 = (d: number, n: number, m: number) => (0x5e006000 | (m << 16) | (n << 5) | d) >>> 0;
    const movV = (d: number, n: number) => (0x4ea01c00 | (n << 16) | (n << 5) | d) >>> 0;
    const add4s = (d: number, n: number, m: number) => (0x4ea08400 | (m << 16) | (n << 5) | d) >>> 0;

    // Unallocated opcodes in crypto_sha2 (op=3) and crypto_sha3 (op=7) must raise EXIT_UNDEFINED.
    assert.equal(exec([0x5e283820]), EXIT_UNDEFINED);
    assert.equal(exec([0x5e027020]), EXIT_UNDEFINED);

    const setWords = (r: number, w: number[]): void => {
      for (let i = 0; i < 4; i++) cpu.vd.setUint32(r * 16 + i * 4, w[i] >>> 0, true);
    };
    const getWords = (r: number): number[] => [0, 1, 2, 3].map((i) => cpu.vd.getUint32(r * 16 + i * 4, true));
    const pad64 = (msg: Uint8Array): Uint8Array => {
      const bitLen = BigInt(msg.length) * 8n;
      const total = Math.ceil((msg.length + 9) / 64) * 64;
      const buf = new Uint8Array(total);
      buf.set(msg);
      buf[msg.length] = 0x80;
      new DataView(buf.buffer).setBigUint64(total - 8, bitLen, false);
      return buf;
    };

    const sha1ViaCore = (msg: Uint8Array): string => {
      const padded = pad64(msg);
      let abcd = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
      let e = 0xc3d2e1f0;
      const K = [0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xca62c1d6];
      const dvIn = new DataView(padded.buffer);
      // v0=abcd, v1=e, v2=tmp_e, v3=w0, v4=w1, v5=w2, v6=w3, v7=tmp_wk, v8..v11=K0..K3, v12=saved_abcd, v13=saved_e
      const blockCode: number[] = [movV(12, 0), movV(13, 1)];
      const wRegs = [3, 4, 5, 6];
      for (let g = 0; g < 20; g++) {
        const wr = wRegs[g & 3];
        const kr = 8 + (g / 5 | 0);
        if (g >= 4) {
          // Schedule next 4 words into wr from [g-4..g-1]
          blockCode.push(sha1su0(wr, wRegs[(g + 1) & 3], wRegs[(g + 2) & 3]), sha1su1(wr, wRegs[(g + 3) & 3]));
        }
        blockCode.push(add4s(7, wr, kr));
        blockCode.push(sha1h(2, 0));
        const roundOp = g < 5 ? sha1c : g < 10 ? sha1p : g < 15 ? sha1m : sha1p;
        blockCode.push(roundOp(0, 1, 7), movV(1, 2));
      }
      blockCode.push(add4s(0, 0, 12), add4s(1, 1, 13));
      for (let off = 0; off < padded.length; off += 64) {
        cpu.vb.fill(0);
        setWords(0, abcd);
        setWords(1, [e, 0, 0, 0]);
        for (let i = 0; i < 4; i++) setWords(3 + i, [0, 1, 2, 3].map((j) => dvIn.getUint32(off + (i * 4 + j) * 4, false)));
        for (let i = 0; i < 4; i++) setWords(8 + i, [K[i], K[i], K[i], K[i]]);
        assert.equal(exec(blockCode), EXIT_BUDGET);
        abcd = getWords(0);
        e = getWords(1)[0];
      }
      return [...abcd, e].map((x) => x.toString(16).padStart(8, '0')).join('');
    };

    const SHA256_K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    const sha256ViaCore = (msg: Uint8Array): string => {
      const padded = pad64(msg);
      let abcd = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a];
      let efgh = [0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
      const dvIn = new DataView(padded.buffer);
      // v0=abcd, v1=efgh, v2=tmp_a, v3..v6=w0..w3, v7=wk, v8=saved_abcd, v9=saved_efgh, v16..v31=K[0..15]
      const blockCode: number[] = [movV(8, 0), movV(9, 1)];
      const wRegs = [3, 4, 5, 6];
      for (let g = 0; g < 16; g++) {
        const wr = wRegs[g & 3];
        if (g >= 4) {
          blockCode.push(sha256su0(wr, wRegs[(g + 1) & 3]), sha256su1(wr, wRegs[(g + 2) & 3], wRegs[(g + 3) & 3]));
        }
        blockCode.push(add4s(7, wr, 16 + g), movV(2, 0), sha256h(0, 1, 7), sha256h2(1, 2, 7));
      }
      blockCode.push(add4s(0, 0, 8), add4s(1, 1, 9));
      for (let off = 0; off < padded.length; off += 64) {
        cpu.vb.fill(0);
        setWords(0, abcd);
        setWords(1, efgh);
        for (let i = 0; i < 4; i++) setWords(3 + i, [0, 1, 2, 3].map((j) => dvIn.getUint32(off + (i * 4 + j) * 4, false)));
        for (let g = 0; g < 16; g++) setWords(16 + g, SHA256_K.slice(g * 4, g * 4 + 4));
        assert.equal(exec(blockCode), EXIT_BUDGET);
        abcd = getWords(0);
        efgh = getWords(1);
      }
      return [...abcd, ...efgh].map((x) => x.toString(16).padStart(8, '0')).join('');
    };

    const inputs: [string, Uint8Array, string?, string?][] = [
      ['empty', new Uint8Array(0), 'da39a3ee5e6b4b0d3255bfef95601890afd80709', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['abc', Buffer.from('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
      ['448-bit FIPS', Buffer.from('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'), '84983e441c3bd26ebaae4aa1f95129e5e54670f1', '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
      ['55 bytes', Buffer.alloc(55, 0x61)],
      ['56 bytes', Buffer.alloc(56, 0x61)],
      ['64 bytes', Buffer.alloc(64, 0x61)],
      ['1024 bytes', Uint8Array.from({ length: 1024 }, (_, i) => (i * 37 + 13) & 0xff)],
    ];
    for (const [label, data, want1, want256] of inputs) {
      const ref1 = createHash('sha1').update(data).digest('hex');
      const ref256 = createHash('sha256').update(data).digest('hex');
      if (want1) assert.equal(ref1, want1);
      if (want256) assert.equal(ref256, want256);
      assert.equal(sha1ViaCore(data), ref1, `sha1 ${label}`);
      assert.equal(sha256ViaCore(data), ref256, `sha256 ${label}`);
    }
  });
});

describe('arm64 core: the fused multiply-add rounds once', () => {
  // FMADD has no counterpart in WebAssembly: the core computes it with integers (fp.rs fma()). Against the same
  // done exactly here, with integers of any size, on operands made to round hard; the judge's vectors and the
  // float fixture (whose expected values a C library's fma made) check it too.
  const scratch = new DataView(new ArrayBuffer(8));
  const bitsOf = (v: number): bigint => (scratch.setFloat64(0, v), scratch.getBigUint64(0));
  /** A finite, non-zero double as mantissa × 2^exponent. */
  const split = (v: number): [bigint, number] => {
    const b = bitsOf(v);
    const exp = Number((b >> 52n) & 0x7ffn);
    const frac = b & 0xfffffffffffffn;
    const m = exp === 0 ? frac : frac | (1n << 52n);
    return [b >> 63n ? -m : m, (exp === 0 ? 1 : exp) - 1075];
  };
  /** x × y + a, exactly, then rounded to nearest (a tie to even): to a double, or to a single. */
  const exact = (x: number, y: number, a: number, single: boolean): number => {
    if (!Number.isFinite(x) || !Number.isFinite(y) || x === 0 || y === 0) return x * y + a;
    if (!Number.isFinite(a)) return a;
    if (a === 0) return single ? Math.fround(x * y) : x * y;
    const [mx, ex] = split(x);
    const [my, ey] = split(y);
    const [ma, ea] = split(a);
    const e0 = Math.min(ex + ey, ea);
    const sum = ((mx * my) << BigInt(ex + ey - e0)) + (ma << BigInt(ea - e0));
    if (sum === 0n) return 0;
    const mag = sum < 0n ? -sum : sum;
    // The exponent of the last bit kept: by the precision, or the least a subnormal has.
    const last = Math.max(mag.toString(2).length - 1 + e0 - (single ? 23 : 52), single ? -149 : -1074);
    let q = mag;
    if (last > e0) {
      const drop = BigInt(last - e0);
      q = mag >> drop;
      const rest = mag & ((1n << drop) - 1n);
      const half = 1n << (drop - 1n);
      if (rest > half || (rest === half && q & 1n)) q += 1n;
    }
    const scale = Math.max(last, e0);
    const r = scale < -1022 ? Number(q) * 2 ** -1022 * 2 ** (scale + 1022) : scale > 1023 ? Infinity : Number(q) * 2 ** scale;
    return (sum < 0n ? -1 : 1) * (single ? Math.fround(r) : r);
  };

  const machine = new Machine();
  const { cpu } = machine;
  const core = instantiateCore(CORE, machine.memory, STATE);
  let s = 0x9e3779b9;
  const pick = (n: number): number => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    s ^= s >>> 12;
    s = Math.imul(s, 0x297a2d39) >>> 0;
    return ((s ^ (s >>> 15)) >>> 0) % n;
  };

  for (const single of [false, true]) {
    it(single ? 'to a single' : 'to a double', () => {
      const [least, most, width] = single ? [-149, 127, 23] : [-1074, 1023, 52];
      /** A number with the exponent `e` and `sig` bits of its mantissa at random, the rest zero. */
      const make = (e: number, sig: number): number => {
        let frac = ((BigInt(pick(0x100000000)) << 32n) | BigInt(pick(0x100000000))) & ((1n << BigInt(width)) - 1n);
        if (sig < width) frac &= ~((1n << BigInt(width - sig)) - 1n);
        const v = (pick(2) ? -1 : 1) * (Number(frac) / 2 ** width + 1) * 2 ** e;
        return single ? Math.fround(v) : v;
      };
      // fmadd d0, d1, d2, d3; fmadd s0, s1, s2, s3
      machine.initial(single ? 0x1f020c20 : 0x1f420c20, 1, 0);
      let subnormal = 0;
      let overflow = 0;
      const check = (x: number, y: number, a: number): void => {
        if (single) [x, y, a] = [Math.fround(x), Math.fround(y), Math.fround(a)];
        [x, y, a].forEach((v, i) => {
          cpu.vb.fill(0, 16 * (i + 1), 16 * (i + 2));
          if (single) cpu.vd.setFloat32(16 * (i + 1), v, true);
          else cpu.vd.setFloat64(16 * (i + 1), v, true);
        });
        cpu.pc = PC;
        cpu.enter();
        assert.equal(core.core_run(STATE, 1, 0), EXIT_BUDGET);
        cpu.leave();
        const got = single ? cpu.vd.getFloat32(0, true) : cpu.vd.getFloat64(0, true);
        const want = exact(x, y, a, single);
        if (want !== 0 && Math.abs(want) < 2 ** (least + width)) subnormal++;
        if (Math.abs(want) === Infinity) overflow++;
        if (Number.isNaN(want)) return assert.ok(Number.isNaN(got), `fma(${x}, ${y}, ${a})`);
        assert.equal(bitsOf(got).toString(16), bitsOf(want).toString(16), `fma(${x}, ${y}, ${a}) to a ${single ? 'single' : 'double'}: ${got}, exactly ${want}`);
      };
      const range = single ? 40 : 60;
      for (let i = 0; i < 45000; i++) {
        const kind = i % 9;
        const sig = [width, width, 6, 12, width, 3, width, 20, (width + 1) >> 1][kind];
        if (kind < 4) {
          // The addend from far below the product to far above it.
          const [ex, ey] = [pick(range) - range / 2, pick(range) - range / 2];
          check(make(ex, sig), make(ey, sig), make(ex + ey + pick(2 * width + 30) - width - 15, kind === 2 ? 2 : sig));
        } else if (kind === 4) {
          // The addend cancels the product but for its last bits.
          const [x, y] = [make(pick(20) - 10, sig), make(pick(20) - 10, sig)];
          const p = single ? Math.fround(x * y) : x * y;
          check(x, y, -p * (1 + (pick(5) - 2) * 2 ** -width));
        } else if (kind === 5) {
          // Few bits everywhere: ties.
          const [ex, ey] = [pick(10) - 5, pick(10) - 5];
          check(make(ex, sig), make(ey, sig), make(ex + ey - width - 2 + pick(5), 1));
        } else if (kind === 6) {
          // Results among the subnormals and around the least normal number.
          const ex = pick(range) - range / 2;
          const ey = least + pick(width + 12) - 4 - ex;
          check(make(ex, sig), make(ey, sig), pick(4) ? make(Math.max(least, ex + ey + pick(40) - 20), sig) : 0);
        } else if (kind === 7) {
          // And around the largest.
          const ex = pick(range);
          check(make(ex, sig), make(most - pick(3) - ex, sig), make(most - pick(60), sig));
        } else {
          // A product of one bit more than the result holds, often exactly between two results, and an addend
          // far below its last bit: all it does is say which of the two.
          const [ex, ey] = [pick(range) - range / 2, pick(range) - range / 2];
          check(make(ex, sig), make(ey, sig), make(ex + ey - 2 * width - 8 - pick(200), pick(2) ? 1 : width));
        }
      }
      // Zeros and their signs, infinities, NaNs, the ends of the range, a product that overflows beside an infinite addend.
      const max = single ? 3.4028234663852886e38 : Number.MAX_VALUE;
      const special = [0, -0, 1, -1, Infinity, -Infinity, NaN, 2 ** least, -(2 ** least), max, -max, 2 ** (least + width), 1.5, 2 ** -60];
      for (const x of special) for (const y of special) for (const a of special) check(x, y, a);
      assert.ok(subnormal > 2000 && overflow > 500, `${subnormal} subnormal results, ${overflow} infinite`);
    });
  }
});

describe('arm64 core: a compiled program', () => {
  const reference = boot('compute');
  it('runs to its exit, all checks passed', () => {
    assert.equal(interpreter(instantiateCore(CORE, reference.memory, reference.block), reference.cpu, reference.block)(50_000_000), EXIT_SVC);
    assert.equal(reference.cpu.x[0], 0n, 'the number of the check that failed');
  });

  for (const slice of [1 << 20, 997, 61]) {
    it(`the same, stopping every ${slice} instructions`, () => {
      const m = boot('compute');
      const engine = createEngine(m.cpu, { memory: m.memory, state: m.block, core: instantiateCore(CORE, m.memory, m.block) });
      let why = EXIT_BUDGET;
      for (let turns = 0; why === EXIT_BUDGET && turns < 10_000_000; turns++) why = engine.run(slice);
      assert.equal(why, EXIT_SVC);
      assert.equal(digest(m), digest(reference));
      assert.ok(CPU_BYTES <= BLOCK_BYTES);
    });
  }

  it('two threads of a process each run on an instance of their own', () => {
    // The same memory, two blocks: a run of the second instance changes nothing in the first one's block.
    const m = boot('compute');
    const { memory, cpu, block } = m;
    const bytes = new Uint8Array(memory.buffer);
    const other = m.arena - 0x50000;
    assert.ok(other >= block + BLOCK_BYTES);
    const first = createEngine(cpu, { memory, state: block, core: instantiateCore(CORE, memory, block) });
    assert.equal(first.run(1000), EXIT_BUDGET);
    const before = bytes.slice(block, block + BLOCK_BYTES);
    const cpu2 = new Cpu(() => memory.buffer, other);
    cpu2.exclAddress = -1;
    cpu2.pc = m.arena;
    // mov x0, #7; svc #0, somewhere the program does not use
    new DataView(memory.buffer).setUint32(m.arena, 0xd28000e0, true);
    new DataView(memory.buffer).setUint32(m.arena + 4, 0xd4000001, true);
    const second = createEngine(cpu2, { memory, state: other, core: instantiateCore(CORE, memory, other) });
    assert.equal(second.run(1000), EXIT_SVC);
    assert.equal(cpu2.x[0], 7n);
    assert.deepEqual(bytes.slice(block, block + BLOCK_BYTES), before);
    // And the first goes on to the end as if alone.
    let why = EXIT_BUDGET;
    while (why === EXIT_BUDGET) why = first.run(1 << 20);
    assert.equal(why, EXIT_SVC);
    assert.equal(cpu.x[0], 0n);
    assert.equal(cpu.count, reference.cpu.count);
  });
});
