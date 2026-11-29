import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';

const BIN = (await workdir(import.meta.dirname)) + '/startspin2.wasm';

for (const mode of ['main', 'start']) {
  test(`command cpuMs limit, threads spinning in ${mode}`, async () => {
    const t = boot();
    try {
      installFile(t.kernel, BIN, '/bin/startspin');
      const cpu0 = process.cpuUsage();
      const t0 = performance.now();
      const p = run(t.kernel, { path: '/bin/startspin', argv: ['startspin', mode, '2'], limits: { cpuMs: 300 }, timeoutMs: 3000 });
      await new Promise((r) => setTimeout(r, 1500));
      const u = t.kernel.limits.usage();
      console.log(mode, 'at 1.5 s: group cpuMs =', u.groups.map((g) => Math.round(g.cpuMs)), 'procs:', JSON.stringify(u.processes.map((q) => ({ pid: q.pid, comm: q.comm, threads: q.threads, userMs: Math.round(q.userMs) }))));
      const r = await p;
      const cpu = process.cpuUsage(cpu0);
      console.log(mode, 'ended after', Math.round(performance.now() - t0), 'ms; signal', r.signal, '; host CPU used', Math.round((cpu.user + cpu.system) / 1000), 'ms;', r.stdout.trim());
    } finally { t.stop(); }
  });
}
