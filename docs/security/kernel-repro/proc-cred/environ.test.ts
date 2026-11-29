import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('/proc/<pid>/environ of a root process is readable by uid 1000', async () => {
  const t = boot();
  try {
    installFile(t.kernel, HERE + '/cred.wasm', '/bin/cred');
    const sleeper = run(t.kernel, { path: '/bin/cred', argv: ['cred', 'sleep'], env: ['API_TOKEN=sk-live-0123456789'], timeoutMs: 10000 });
    await new Promise((r) => setTimeout(r, 300));
    const pid = [...t.kernel.procs.values()].find((p) => p.comm === 'cred')!.pid;
    const r = await run(t.kernel, { path: '/bin/sh', argv: ['sh', '-c', `id; ls -l /proc/${pid}/environ; cat /proc/${pid}/environ.wali`], uid: 1000, gid: 1000, timeoutMs: 10000 });
    console.log(JSON.stringify(r));
    t.kernel.sendSignal([...t.kernel.procs.values()].find((p) => p.pid === pid)!, 9);
    await sleeper;
  } finally { t.stop(); }
});
