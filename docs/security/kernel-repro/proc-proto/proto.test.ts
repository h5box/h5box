import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';

const D = (await workdir(import.meta.dirname)) + '/';

test('Object.prototype pollution through an import module named __proto__ gives a later process another process memory', async () => {
  const t = boot();
  try {
    installFile(t.kernel, D + 'pollute.wasm', '/bin/pollute');
    installFile(t.kernel, D + 'peek.wasm', '/bin/peek');
    installFile(t.kernel, D + 'victim.wasm', '/bin/victim');
    const user = { uid: 1000, gid: 1000, timeoutMs: 10000 };
    // 1. uid 1000 pollutes four workers, each with its own memory, which go back to the pool.
    const a = await Promise.all([1, 2, 3, 4].map(() => run(t.kernel, { path: '/bin/pollute', argv: ['pollute'], ...user })));
    console.log('pollute:', a.map((r) => r.status).join(','), 'pool', JSON.stringify(t.kernel.memoryPool.stats), 'workers', JSON.stringify(t.kernel.workers.stats()));
    // 2. A root process starts: it gets one of those memories.
    const v = run(t.kernel, { path: '/bin/victim', argv: ['victim'], timeoutMs: 10000 });
    await new Promise((r) => setTimeout(r, 300));
    // 3. uid 1000 runs peek in the polluted workers.
    // Each peek that finds nothing traps, so its worker is ended and the next one gets another worker.
    for (let i = 0; i < 8; i++) {
      const r = await run(t.kernel, { path: '/bin/peek', argv: ['peek'], ...user });
      console.log(`peek #${i}:`, JSON.stringify(r));
      if (r.status === 0) break;
    }
    console.log('victim:', JSON.stringify(await v));
  } finally { t.stop(); }
});
