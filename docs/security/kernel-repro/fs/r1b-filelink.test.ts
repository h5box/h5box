import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, mount } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('absolute file symlink in a host mount (a venv-style link)', async () => {
  const base = join(HERE, 'host2b');
  rmSync(base, { recursive: true, force: true });
  mkdirSync(join(base, 'proj/.venv/bin'), { recursive: true });
  mkdirSync(join(base, 'usr-bin'), { recursive: true });
  writeFileSync(join(base, 'usr-bin/python3.12'), '#!host interpreter, outside the mount\n');
  symlinkSync(join(base, 'usr-bin/python3.12'), join(base, 'proj/.venv/bin/python3'));
  const t = boot();
  try {
    installFile(t.kernel, join(HERE, 'fsx.wasm'), '/bin/fsx');
    await mount(t.kernel, '/mnt/p', { type: 'host', directory: join(base, 'proj') });
    const r = await t.exec(['sh', '-c', [
      'ls -la /mnt/p/.venv/bin',
      'fsx write /mnt/p/.venv/bin/tmp x',
      'fsx rename /mnt/p/.venv/bin/tmp /mnt/p/.venv/bin/python3',
      'fsx cat /mnt/p/.venv/bin/python3',
      'fsx write /mnt/p/.venv/bin/python3 "#!/bin/sh\necho owned by the box\n"',
    ].join('; ')]);
    console.log(r.stdout, r.stderr);
    console.log('host file outside the mount now:', JSON.stringify(readFileSync(join(base, 'usr-bin/python3.12'), 'utf8')));
  } finally { t.stop(); }
});
