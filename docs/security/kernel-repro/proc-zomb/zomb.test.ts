import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('zombies are not counted against the process limit', async () => {
  const t = boot({ kernel: { limits: { processes: 16, tasks: 32 } } });
  try {
    installFile(t.kernel, HERE + '/zomb.wasm', '/bin/zomb');
    (globalThis as any).gc?.();
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const p = run(t.kernel, { path: '/bin/zomb', argv: ['zomb', process.env.N ?? '20', process.env.KIB ?? '64'], timeoutMs: 120000 });
    await new Promise((r) => setTimeout(r, 200)); console.log("procs", t.kernel.procs.size, [...t.kernel.procs.values()].map(q=>q.comm+":"+q.state).join(" "));
    let last = 0;
    for (;;) {
      const z = [...t.kernel.procs.values()].filter((q) => q.state === 'zombie').length;
      if (z === last && z > 0) break;
      last = z;
      await new Promise((r) => setTimeout(r, 1000));
    }
    (globalThis as any).gc?.();
    const procs = [...t.kernel.procs.values()];
    console.log(`after ${Math.round(performance.now() - t0)} ms: ${procs.length} processes in the table (limit 16), ${procs.filter((q) => q.state === 'zombie').length} zombies, running ${procs.filter((q) => q.state === 'running').length}; kernel heap +${Math.round((process.memoryUsage().heapUsed - h0) / 2 ** 20)} MiB`);
    const r = await p;
    console.log(JSON.stringify(r.stdout));
  } finally { t.stop(); }
});
