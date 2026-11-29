import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('one syscall stalls the box', async () => {
  const t = boot();
  try {
    installFile(t.kernel, join(HERE, 'slow2.wasm'), '/bin/slow2');
    let done = false;
    const attack = t.exec(['slow2', '12000'], { timeoutMs: 180000 }).finally(() => (done = true));
    const lat: number[] = [];
    const start = performance.now();
    while (!done) {
      const t0 = performance.now();
      await t.exec(['true']);
      lat.push(performance.now() - t0);
      // Host-side timer latency too (the kernel runs on this thread under Node).
      const t1 = performance.now();
      await new Promise((r) => setTimeout(r, 10));
      lat.push(performance.now() - t1 - 10);
    }
    const r = await attack;
    console.log('attacker:', r.stdout.trim().replace(/\n/g, ' | '));
    console.log('meanwhile', lat.length / 2, 'runs of `true` over', ((performance.now() - start) / 1000).toFixed(1), 's; worst latency', Math.max(...lat).toFixed(0), 'ms');
  } finally { t.stop(); }
});
