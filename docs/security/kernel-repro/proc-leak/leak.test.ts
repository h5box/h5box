import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';

const BIN = (await workdir(import.meta.dirname)) + '/leak.wasm';

test('fork child reads a dead root process memory from the pool', async () => {
  const t = boot();
  try {
    installFile(t.kernel, BIN, '/bin/leak');
    const attacker = run(t.kernel, { path: '/bin/leak', argv: ['leak', 'attack', '40'], uid: 1000, gid: 1000, timeoutMs: 15000 });
    await new Promise((r) => setTimeout(r, 300));
    const victim = await run(t.kernel, { path: '/bin/leak', argv: ['leak', 'victim', '32'], timeoutMs: 15000 });
    console.log('victim:', JSON.stringify(victim));
    const a = await attacker;
    console.log('attacker:', JSON.stringify(a));
    console.log('pool stats', JSON.stringify(t.kernel.memoryPool.stats));
  } finally { t.stop(); }
});
