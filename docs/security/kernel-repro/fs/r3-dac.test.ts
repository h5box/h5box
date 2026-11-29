import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('dac', async () => {
  const t = boot();
  try {
    installFile(t.kernel, join(HERE, 'dac.wasm'), '/bin/dac');
    const r = await t.exec(['sh', '-c', 'ls -ld /tmp /root; dac'], { env: { SECRET_TOKEN: 'sk-root-only-123' }, timeoutMs: 30000 });
    console.log(r.status, r.stdout, r.stderr);
  } finally { t.stop(); }
});
