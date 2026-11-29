import { workdir } from '../lib.ts';
import { test } from 'node:test';
import assert from 'node:assert';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);

test('memory.grow bypasses box and command memory limits', async () => {
  const t = boot({ kernel: { limits: { memoryBytes: 64 << 20 } } });
  try {
    installFile(t.kernel, HERE + '/grow.wasm', '/bin/grow');
    const rssBefore = process.memoryUsage().rss;
    const p = run(t.kernel, { path: '/bin/grow', argv: ['grow', '512'], limits: { memoryBytes: 16 << 20 }, timeoutMs: 20000 });
    // Sample usage while it sleeps.
    await new Promise((r) => setTimeout(r, 1000));
    const u = t.kernel.limits.usage();
    const proc = [...t.kernel.procs.values()].find((q) => q.comm === 'grow');
    console.log('usage().box.memoryBytes =', u.box.memoryBytes, 'limit', u.box.limits.memoryBytes);
    console.log('groups =', JSON.stringify(u.groups.map((g) => ({ id: g.id, memoryBytes: g.memoryBytes, limits: g.limits }))));
    console.log('actual linear memory of grow =', proc?.memory?.buffer.byteLength);
    console.log('host rss growth MiB =', Math.round((process.memoryUsage().rss - rssBefore) / 2 ** 20));
    const r = await p;
    console.log(JSON.stringify(r));
  } finally { t.stop(); }
});
