import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('tkill/tgkill have no permission check', async () => {
  const t = boot();
  try {
    installFile(t.kernel, HERE + '/cred.wasm', '/bin/cred');
    const sleeper = run(t.kernel, { path: '/bin/cred', argv: ['cred', 'sleep'], timeoutMs: 10000 });
    await new Promise((r) => setTimeout(r, 300));
    const pid = [...t.kernel.procs.values()].find((p) => p.comm === 'cred')!.pid;
    const k = await run(t.kernel, { path: '/bin/cred', argv: ['cred', 'kill', String(pid)], uid: 1000, gid: 1000, timeoutMs: 10000 });
    console.log('attacker:', JSON.stringify(k.stdout));
    console.log('root sleeper:', JSON.stringify(await sleeper));
  } finally { t.stop(); }
});
