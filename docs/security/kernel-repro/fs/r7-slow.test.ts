import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('path walk cost', async () => {
  const t = boot();
  try {
    installFile(t.kernel, join(HERE, 'slow.wasm'), '/bin/slow');
    for (const reps of ['1000', '20000', '60000']) {
      // Another process measures how long a trivial syscall waits meanwhile.
      const r = await t.exec(['slow', reps], { timeoutMs: 120000 });
      console.log(reps, r.stdout.trim().replace(/\n/g, ' | '), r.stderr.trim().slice(0, 200));
    }
  } finally { t.stop(); }
});
