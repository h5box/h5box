import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('nested O_CREAT through symlinks', async () => {
  const t = boot();
  try {
    installFile(t.kernel, join(HERE, 'slow2.wasm'), '/bin/slow2');
    for (const reps of ['500', '2000']) {
      const r = await t.exec(['slow2', reps], { timeoutMs: 180000 });
      console.log(reps, r.stdout.trim().replace(/\n/g, ' | '), r.stderr.trim().slice(0, 200));
    }
  } finally { t.stop(); }
});
