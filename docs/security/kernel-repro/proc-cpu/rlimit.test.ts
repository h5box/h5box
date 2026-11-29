import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('RLIMIT_CPU of 1 s and threads spinning in the start function', async () => {
  const t = boot();
  try {
    installFile(t.kernel, HERE + '/startspin2.wasm', '/bin/startspin');
    for (const mode of ['main', 'start']) {
      const t0 = performance.now();
      const r = await run(t.kernel, { path: '/bin/startspin', argv: ['startspin', mode, '2'], rlimits: { 0: { cur: 1n, max: 1n } }, timeoutMs: 5000 });
      console.log(mode, 'ended after', Math.round(performance.now() - t0), 'ms, signal', r.signal, '-', r.stdout.trim());
    }
  } finally { t.stop(); }
});
