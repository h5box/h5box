import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('exec of a crafted module stalls the kernel', async () => {
  const t = boot();
  try {
    installFile(t.kernel, HERE + '/quad.wasm', '/tmp/quad', 0o755);
    const r0 = performance.now();
    await t.exec(['true']);
    console.log('baseline: `true` took', Math.round(performance.now() - r0), 'ms');
    const t0 = performance.now();
    // uid 1000 execs the file.
    const q = run(t.kernel, { path: '/bin/sh', argv: ['sh', '-c', '/tmp/quad; echo exec said $?'], uid: 1000, gid: 1000, timeoutMs: 600000 });
    await new Promise((r) => setTimeout(r, 1000));
    const t1 = performance.now();
    console.log('a 1000 ms timer on the kernel thread fired after', Math.round(t1 - t0), 'ms');
    const other = await t.exec(['echo', 'hello from another command']);
    console.log('another command, asked for at 1000 ms, finished at', Math.round(performance.now() - t0), 'ms:', other.stdout.trim());
    const res = await q;
    console.log('the exec took', Math.round(performance.now() - t0), 'ms:', JSON.stringify(res.stdout + res.stderr));
  } finally { t.stop(); }
});
