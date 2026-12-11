// Steady-state guest throughput (MIPS) of the AArch64 translator on a fixture of tests/programs/arm64/bin, for
// bench/ci/arm64-mips.mjs. Runs in a page (bundled by esbuild) or in Node (imported as it is): it only takes the
// translator's public modules (src/arm64/{core,cpu,elf,engine}.ts), the core's module and the fixture's bytes.
//
// The program runs to its exit again and again in one thread with the production engine (threshold HOT, translated
// code entered the way the runtime enters it, budget SLICE per run()): the image is loaded afresh before each run,
// what was translated stays. Guest instructions are the core's own counter (cpu.count, which coreInterpreter() adds up
// from the core's CPU_ICOUNT), the share of them that translated code ran its CPU_TRANSLATED. A run that does not end
// in exit(0), or that counts other than the interpreter alone does, throws: no figure without a trusted count.

import { ARENA_BYTES, instantiateCore } from '../../src/arm64/core.ts';
import { BLOCK_BYTES, Cpu, EXIT_BUDGET, EXIT_SVC } from '../../src/arm64/cpu.ts';
import { HOT, createEngine } from '../../src/arm64/engine.ts';
import { loadSegments, parseElf } from '../../src/arm64/elf.ts';

/** Instructions per engine.run(), as the runtime gives it between looks at pending signals (docs/arm64-jit.md). */
const SLICE = 65536;
const SYS_EXIT = 93n;
const STACK_BYTES = 256 << 10;

const page = (v) => Math.ceil(v / 65536) * 65536;

/** The fixture in a memory of its own with one thread, its engine translating (`jit`) or only interpreting. */
function machine(module, elf, jit) {
  const image = parseElf(elf);
  const block = page(image.end);
  const arena = block + page(BLOCK_BYTES);
  const top = arena + ARENA_BYTES + STACK_BYTES;
  const memory = new WebAssembly.Memory({ initial: top / 65536, maximum: top / 65536, shared: true });
  const u8 = new Uint8Array(memory.buffer);
  const cpu = new Cpu(() => memory.buffer, block);
  const engine = createEngine(cpu, { memory, state: block, core: instantiateCore(module, memory, block), jit, arena: () => arena });
  const reset = () => {
    u8.fill(0, image.start, image.end);
    loadSegments(u8, elf, image);
    u8.fill(0, arena + ARENA_BYTES, top);
    cpu.x.fill(0n);
    cpu.x[31] = BigInt(top - 64);
    cpu.vb.fill(0);
    cpu.nzcv = 0;
    cpu.fpcr = 0;
    cpu.fpsr = 0;
    cpu.exclAddress = -1;
    cpu.pc = image.entry;
  };
  /** One run from the entry to exit(0): the guest instructions, and those translated code ran. */
  const run = (name) => {
    reset();
    const before = cpu.count;
    let translated = 0;
    let why;
    do {
      const t = cpu.coreTranslated;
      why = engine.run(SLICE);
      translated += (cpu.coreTranslated - t) >>> 0;
    } while (why === EXIT_BUDGET);
    if (why !== EXIT_SVC || cpu.x[8] !== SYS_EXIT || cpu.x[0] !== 0n) {
      throw new Error(`${name}: stopped with ${why}, x8=${cpu.x[8]}, x0=${cpu.x[0]} (exit(0) expected: a check of the program failed)`);
    }
    return { insns: cpu.count - before, translated };
  };
  return { engine, run };
}

/**
 * Measures one fixture: warms up until a whole run compiles nothing new (at least `warmupRuns` runs and
 * `warmupMs`), then takes `batches` samples of at least `batchMs` each, every sample whole runs.
 */
export function measureProgram(module, name, elf, { warmupRuns = 20, warmupMs = 600, batches = 7, batchMs = 150, now = () => performance.now() } = {}) {
  const reference = machine(module, elf, false).run(name).insns;
  const m = machine(module, elf, true);
  const t0 = now();
  let warmRuns = 0;
  for (;;) {
    const compiled = m.engine.stats.compiled;
    const r = m.run(name);
    warmRuns++;
    if (r.insns !== reference) throw new Error(`${name}: ${r.insns} instructions translated, ${reference} interpreted`);
    if (warmRuns >= warmupRuns && now() - t0 >= warmupMs && m.engine.stats.compiled === compiled) break;
    if (warmRuns >= 20000) throw new Error(`${name}: still compiling after ${warmRuns} runs`);
  }
  const warmupDurationMs = now() - t0;
  const samples = [];
  let runs = 0;
  let insns = 0;
  let translated = 0;
  for (let b = 0; b < batches; b++) {
    let n = 0;
    const s0 = now();
    let elapsed = 0;
    do {
      const r = m.run(name);
      if (r.insns !== reference) throw new Error(`${name}: ${r.insns} instructions in a run, ${reference} expected`);
      n++;
      translated += r.translated;
      elapsed = now() - s0;
    } while (elapsed < batchMs);
    runs += n;
    insns += n * reference;
    samples.push((n * reference) / (elapsed * 1000));
  }
  const stats = m.engine.stats;
  return {
    name,
    insnsPerRun: reference,
    warmupRuns: warmRuns,
    warmupMs: warmupDurationMs,
    runs,
    insns,
    translatedPct: (translated / insns) * 100,
    regions: stats.regions,
    compiled: stats.compiled,
    mipsSamples: samples,
  };
}

/** Every fixture of `programs` ({ name: bytes }), one after another; `core` is the module of core.wasm. */
export function measureAll(core, programs, options = {}) {
  return { threshold: HOT, slice: SLICE, results: Object.entries(programs).map(([name, elf]) => measureProgram(core, name, elf, options)) };
}
