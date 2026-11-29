import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { bootH5Box, installFile } from '../../../../src/node/index.ts';
const MiB = 1 << 20;
const HERE = await workdir(import.meta.dirname);
test('open, unlink, write: not charged', async () => {
  const { box, kernel } = bootH5Box({ limits: { fsBytes: 8 * MiB } });
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const n of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8'))) kernel.symlink('toolbox', `/bin/${n}`);
  installFile(kernel, `${HERE}/fill.wasm`, '/bin/fill');
  try {
    const r = await box.exec('fill /tmp/u 128 unlink', { timeoutMs: 60000 });
    console.log(r.stdout.trim(), r.stderr.trim());
    const u = (await box.usage()).box;
    console.log(`usage: fsBytes ${u.fsBytes} of ${u.limits.fsBytes}`);
  } finally { await box.shutdown(); }
});
