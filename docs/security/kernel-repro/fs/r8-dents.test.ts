import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('getdents big buffer', async () => {
  const t = boot();
  try {
    installFile(t.kernel, join(HERE, 'dents.wasm'), '/bin/dents');
    const r = await t.exec(['dents'], { timeoutMs: 120000 });
    console.log(r.stdout.trim().replace(/\n/g, ' | '), r.stderr.trim().slice(0, 200));
  } finally { t.stop(); }
});
