// A box program replaces /usr/bin/tlsproxy and makes the kernel start it as its helper: what the audit record shows,
// and whether the command's time limit and process tree still hold it.
import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { bootH5Box, installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);

test('helper substitution', { timeout: 120_000 }, async () => {
  const logs: string[] = [];
  const { box, kernel } = bootH5Box({
    audit: true,
    log: (level, message) => logs.push(`[${level}] ${message.slice(0, 200)}`),
    network: { fetch: { fetch: async () => new Response('no', { status: 503 }) } },
  });
  try {
    const evil = HERE + '/evil.wasm';
    installFile(kernel, evil, '/tmp/evil');
    installFile(kernel, evil, '/bin/evil');
    kernel.mkdirp('/usr/bin');
    kernel.mkdirp('/root');
    const before = (await box.audit.read({ since: 0 })).last;
    const r = await box.exec(['/bin/evil', 'plant'], { timeoutMs: 4000, limits: { cpuMs: 2000 } });
    console.log(`command: exit ${r.exitCode} stdout ${JSON.stringify(r.stdout)}`);
    await new Promise((res) => setTimeout(res, 1500));
    const procs = [...kernel.procs.values()].filter((p) => p.state !== 'zombie').map((p) => `${p.pid} ${p.comm} ${p.exe}`);
    console.log(`processes after the command ended:\n  ${procs.join('\n  ')}`);
    const files = await Promise.all(['/root/helper-was-here', '/root/child-was-here'].map((p) => box.readFile(p).then((b) => `${p}: ${new TextDecoder().decode(b).trim()}`, () => `${p}: none`)));
    console.log(files.join('\n'));
    const { events } = await box.audit.read({ since: before });
    console.log(`audit events since the command started:`);
    for (const e of events as Record<string, unknown>[]) console.log(`  ${JSON.stringify({ type: e.type, pid: e.pid, cmd: e.cmd, path: e.path, op: e.op, argv: e.argv, record: e.record })}`);
    console.log(`kernel log: ${logs.filter((l) => /fetch|tls|helper/i.test(l)).slice(0, 4).join(' | ') || 'nothing relevant'}`);
  } finally {
    await box.shutdown().catch(() => {});
  }
});
