// Repro: a grant the embedder gives by mount point lands on another mount the box put there.
import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import { mkdirSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootH5Box, installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
const UL = ROOT + '/userland';
test('grant redirected by a bind mount', async () => {
  const base = join(HERE, 'host4');
  rmSync(base, { recursive: true, force: true });
  mkdirSync(join(base, 'scratch'), { recursive: true });
  mkdirSync(join(base, 'home'), { recursive: true });
  const { box, kernel } = bootH5Box();
  try {
    installFile(kernel, join(UL, 'bin/toolbox.wasm'), '/bin/toolbox');
    for (const a of JSON.parse(readFileSync(join(UL, 'applets.json'), 'utf8'))) kernel.symlink('toolbox', `/bin/${a}`);
    installFile(kernel, join(HERE, 'fsx.wasm'), '/bin/fsx');
    await box.mount('/mnt/scratch', { type: 'host', directory: join(base, 'scratch') }, { writable: 'granted', git: false });
    await box.mount('/mnt/home', { type: 'host', directory: join(base, 'home') }, { writable: 'granted', git: false });
    // 1. A command without any grant: cannot write either mount, but can stack a mount (root, no storage change).
    let r = await box.exec(['sh', '-c', 'echo x > /mnt/home/a; echo x > /mnt/scratch/a; fsx bind /mnt/home /mnt/scratch; true']);
    console.log('no grant:', JSON.stringify(r.stdout), JSON.stringify(r.stderr));
    // 2. The user approves writing to /mnt/scratch for the next command.
    r = await box.exec(['sh', '-c', 'echo "written under the scratch grant" > /mnt/scratch/pwned.txt; echo rc=$?'], { writable: ['/mnt/scratch'] });
    console.log('granted /mnt/scratch:', JSON.stringify(r.stdout), JSON.stringify(r.stderr));
    console.log('host scratch/:', JSON.stringify(readdirSync(join(base, 'scratch'))), 'host home/:', JSON.stringify(readdirSync(join(base, 'home'))));
  } finally {
    await box.shutdown();
  }
});
