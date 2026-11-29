// Repro: (1) a read-only host mount remounted rw by the box's root; (2) a hidden host symlink reached by a failed rename.
import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, mount } from '../../../../src/node/index.ts';

const HERE = await workdir(import.meta.dirname);
const FSX = join(HERE, 'fsx.wasm');

test('read-only host mount: remount rw', async () => {
  const base = join(HERE, 'host1');
  rmSync(base, { recursive: true, force: true });
  mkdirSync(join(base, 'ro/sub'), { recursive: true });
  writeFileSync(join(base, 'ro/a.txt'), 'precious A\n');
  writeFileSync(join(base, 'ro/sub/b.txt'), 'precious B\n');
  const t = boot();
  try {
    installFile(t.kernel, FSX, '/bin/fsx');
    const info = await mount(t.kernel, '/mnt/ro', { type: 'host', directory: join(base, 'ro') }, { readOnly: true });
    console.log('mounted', JSON.stringify(info));
    const r = await t.exec(['sh', '-c', [
      'fsx unlink /mnt/ro/a.txt',
      'fsx remount /mnt/ro',
      'fsx unlink /mnt/ro/a.txt',
      'fsx rename /mnt/ro/sub /mnt/ro/moved',
      'fsx mkdir /mnt/ro/newdir',
      'fsx write /mnt/ro/new.txt hello',
      'fsx write /mnt/ro/moved/b.txt overwritten 1',
      'ls -la /mnt/ro /mnt/ro/moved',
    ].join('; ')], { timeoutMs: 20000 });
    console.log(r.stdout, r.stderr);
    console.log('HOST after:', JSON.stringify(readdirSync(join(base, 'ro'), { recursive: true })));
    for (const f of ['a.txt', 'moved/b.txt', 'new.txt']) if (existsSync(join(base, 'ro', f))) console.log(f, '=', JSON.stringify(readFileSync(join(base, 'ro', f), 'utf8')));
  } finally {
    t.stop();
  }
});

test('host symlink inside the mount reached through a failed rename', async () => {
  const base = join(HERE, 'host2');
  rmSync(base, { recursive: true, force: true });
  mkdirSync(join(base, 'mnt'), { recursive: true });
  mkdirSync(join(base, 'outside'), { recursive: true });
  writeFileSync(join(base, 'outside/secret.txt'), 'TOP SECRET OUTSIDE THE MOUNT\n');
  // A symlink the user's directory happens to have (left out of the box's listing).
  symlinkSync('../outside', join(base, 'mnt/evil'));
  const t = boot();
  try {
    installFile(t.kernel, FSX, '/bin/fsx');
    await mount(t.kernel, '/mnt/h', { type: 'host', directory: join(base, 'mnt') });
    const r = await t.exec(['sh', '-c', [
      'ls -la /mnt/h',
      'fsx mkdir /mnt/h/real',
      'fsx write /mnt/h/real/secret.txt placeholder',
      'fsx rename /mnt/h/real /mnt/h/evil',
      'ls -la /mnt/h /mnt/h/evil',
      'fsx cat /mnt/h/evil/secret.txt',
      'fsx write /mnt/h/evil/secret.txt OVERWRITTEN-BY-BOX 01',
      'fsx write /mnt/h/evil/planted.txt planted-by-box',
    ].join('; ')], { timeoutMs: 20000 });
    console.log(r.stdout, r.stderr);
    console.log('HOST outside/:', JSON.stringify(readdirSync(join(base, 'outside'))));
    for (const f of readdirSync(join(base, 'outside'))) console.log('outside/' + f, '=', JSON.stringify(readFileSync(join(base, 'outside', f), 'utf8')));
    console.log('HOST mnt/:', JSON.stringify(readdirSync(join(base, 'mnt'), { recursive: true })));
  } finally {
    t.stop();
  }
});
