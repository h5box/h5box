// A further thread for arm64-jit.test.ts and arm64-share.test.ts: an engine of its own on the memory the test
// shares with it, running the code the test put there. It waits at the gate, if it is given one, so that several
// start together; warms up (everything it runs is translated), says that it is going on, and runs until the
// guest's svc; what it reports is how each run ended.

import { parentPort, workerData } from 'node:worker_threads';
import { instantiateCore } from '../../src/arm64/core.ts';
import { Cpu, EXIT_BUDGET } from '../../src/arm64/cpu.ts';
import { createEngine } from '../../src/arm64/engine.ts';

const { memory, module, state, arena, pc, signal, warm, budget, cache, gate } = workerData as {
  memory: WebAssembly.Memory;
  module: WebAssembly.Module;
  state: number;
  arena: number;
  pc: number;
  /** Where this thread says that it is past its warming up (an i32). */
  signal: number;
  warm: number;
  budget: number;
  /** The translations the threads share (cache.ts), and where they wait to be let go (an i32 that becomes 1). */
  cache?: SharedArrayBuffer;
  gate?: number;
};

const cpu = new Cpu(() => memory.buffer, state);
const core = instantiateCore(module, memory, state);
const engine = createEngine(cpu, { memory, state, core, jit: true, arena: () => arena, threshold: 1, cache });
cpu.exclAddress = -1;
cpu.pc = pc;
if (gate) Atomics.wait(new Int32Array(memory.buffer, gate, 1), 0, 0);
const runs: number[] = [engine.run(warm)];
const flag = new Int32Array(memory.buffer, signal, 1);
Atomics.store(flag, 0, 1);
Atomics.notify(flag, 0);
while (runs[runs.length - 1] === EXIT_BUDGET) runs.push(engine.run(budget));
parentPort!.postMessage({ runs, x0: cpu.x[0], x1: cpu.x[1], regions: engine.stats.regions, adopted: engine.stats.adopted, translated: engine.stats.translated, count: cpu.count });
