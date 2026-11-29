import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('alarm past 2^31 ms', async () => {
  const t = boot();
  try {
    installFile(t.kernel, HERE + '/alarm.wasm', '/bin/alarm');
    console.log('default action:', JSON.stringify(await run(t.kernel, { path: '/bin/alarm', argv: ['alarm'], timeoutMs: 5000 })));
    console.log('with a handler:', JSON.stringify(await run(t.kernel, { path: '/bin/alarm', argv: ['alarm', 'h'], timeoutMs: 5000 })));
  } finally { t.stop(); }
});
