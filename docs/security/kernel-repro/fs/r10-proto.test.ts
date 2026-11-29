import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, mount } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('odd names', async () => {
  mkdirSync(join(HERE, 'host5'), { recursive: true });
  const t = boot();
  try {
    installFile(t.kernel, join(HERE, 'fsx.wasm'), '/bin/fsx');
    await mount(t.kernel, '/mnt/h', { type: 'host', directory: join(HERE, 'host5') });
    const names = ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf'];
    const cmds = [];
    for (const d of ['/tmp', '/mnt/h']) for (const n of names) cmds.push(`fsx mkdir ${d}/${n}; fsx write ${d}/${n}/f ok; fsx cat ${d}/${n}/f`);
    cmds.push('mkdir -p /tmp/m; fsx seq mount __proto__ /tmp/m \; mount constructor /tmp/m \; mount toString /tmp/m \; mount nosuch /tmp/m');
    cmds.push('fsx cat /proc/__proto__; fsx cat /proc/1/__proto__; ls /tmp /mnt/h');
    const r = await t.exec(['sh', '-c', cmds.join('; ')]);
    console.log(r.stdout.replace(/\n/g, ' | '), r.stderr);
    console.log('kernel log lines:', t.logs.filter((l) => l.includes('kernel bug')).map((l) => l.split('\n')[0]));
  } finally { t.stop(); }
});
