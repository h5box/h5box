import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('mknod by uid 1000', async () => {
  const t = boot();
  try {
    installFile(t.kernel, join(HERE, 'fsx.wasm'), '/bin/fsx');
    let r = await t.exec(['fsx', 'stat', '/dev/kmsg']);
    console.log(r.stdout.trim());
    r = await t.exec(['fsx', 'asuser', '1000', '1000', 'seq', 'write', '/dev/kmsg', 'x', '1', ';', 'mknod', '/tmp/kmsg2', '020666', '0x10b', ';', 'stat', '/tmp/kmsg2', ';', 'write', '/tmp/kmsg2', 'forged-by-uid-1000', '1']);
    console.log(r.stdout.replace(/\n/g, ' | '), r.stderr);
    r = await t.exec(['sh', '-c', 'dmesg 2>/dev/null | tail -2; cat /proc/kmsg 2>/dev/null | tail -c 200']);
    console.log('log:', JSON.stringify(r.stdout.slice(-300)), 'kernel logs mention:', t.logs.some((l) => l.includes('forged-by-uid-1000')));
  } finally { t.stop(); }
});
