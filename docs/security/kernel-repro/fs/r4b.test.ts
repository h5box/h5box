import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('exchange leak', async () => {
  const t = boot({ kernel: { limits: { fsFiles: 400, fsBytes: 64 << 20 } } });
  try {
    installFile(t.kernel, join(HERE, 'fsx.wasm'), '/bin/fsx');
    const u = () => { const b = t.kernel.limits.usage().box; return `fsFiles=${b.fsFiles} fsBytes=${b.fsBytes}`; };
    console.log('start', u());
    let r = await t.exec(['sh', '-c', 'mkdir /tmp/x; mkdir /tmp/x/y; mkdir /tmp/x/y/z; fsx write /tmp/x/y/big "$(seq 1 20000)"; ls /tmp/x/y']);
    console.log('made', u(), r.stdout.trim().replace(/\n/g, ' '));
    r = await t.exec(['sh', '-c', 'fsx renameat2 /tmp/x/y/z /tmp/x 2; rmdir /tmp/x; ls /tmp']);
    console.log('after exchange+rmdir', u(), r.stdout.trim().replace(/\n/g, ' '));
  } finally { t.stop(); }
});
