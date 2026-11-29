import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('symlink targets', async () => {
  const t = boot({ kernel: { limits: { fsBytes: 8 << 20, fsFiles: 2000 } } });
  try {
    installFile(t.kernel, join(HERE, 'grow.wasm'), '/bin/grow');
    for (const args of [['symlinks', '2', '120'], ['symlinks', '2', '125'], ['symlinks', '2', '128'], ['symlinks', '1900', '100']]) {
      const h0 = process.memoryUsage().heapUsed;
      const r = await t.exec(['grow', ...args], { timeoutMs: 120000 });
      const u = t.kernel.limits.usage();
      console.log(JSON.stringify(args), 'status', r.status, JSON.stringify(r.stdout), JSON.stringify(r.stderr.slice(0, 300)), 'fsBytes', u.box.fsBytes, 'fsFiles', u.box.fsFiles, 'heap +', ((process.memoryUsage().heapUsed - h0) / 2 ** 20).toFixed(0), 'MiB');
      await t.exec(['rm', '-rf', '/tmp/links']);
    }
  } finally { t.stop(); }
});
