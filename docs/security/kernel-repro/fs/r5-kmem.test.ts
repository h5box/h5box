import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
const mib = (n: number) => (n / 2 ** 20).toFixed(0);
test('kernel memory outside the limits', async () => {
  const t = boot({ kernel: { limits: { memoryBytes: 256 << 20, fsBytes: 16 << 20, fsFiles: 1000 } } });
  try {
    installFile(t.kernel, join(HERE, 'kmem.wasm'), '/bin/kmem');
    for (const args of [['pipes', '400', '1500'], ['inotify', '1000', '1500', '1500']]) {
      
      const m0 = process.memoryUsage();
      const p = t.exec(['kmem', ...args], { timeoutMs: 60000 });
      await new Promise((r) => setTimeout(r, 1200));
      const m1 = process.memoryUsage();
      const b = t.kernel.limits.usage().box;
      console.log(JSON.stringify(args), 'host: arrayBuffers +', mib(m1.arrayBuffers - m0.arrayBuffers), 'MiB, heapUsed +', mib(m1.heapUsed - m0.heapUsed), 'MiB; box usage memory', mib(b.memoryBytes), 'MiB of', mib(b.limits.memoryBytes!), 'fsBytes', mib(b.fsBytes));
      const r = await p;
      console.log(r.stdout.trim().replace(/\n/g, ' | '), r.stderr.trim());
    }
  } finally { t.stop(); }
});
