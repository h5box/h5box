import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { bootH5Box, hostDirVolumeStore, installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
const MiB = 1 << 20;
test('a commit that fails its read-back leaves its layer in the store, every retry', async () => {
  const dir = mkdtempSync(join(HERE, 'mkvol2-'));
  const { box, kernel } = bootH5Box({ limits: { fsBytes: 16 * MiB } });
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const n of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${n}`);
  installFile(kernel, `${HERE}/mknod-vol.wasm`, '/bin/mk');
  installFile(kernel, `${HERE}/fill.wasm`, '/bin/fill');
  const store = () => {
    const names = readdirSync(dir).filter((n) => !n.startsWith('.'));
    const bytes = names.reduce((s, n) => s + statSync(join(dir, n)).size, 0);
    return `${names.filter((n) => n.startsWith('layer-')).length} layers, ${(bytes / MiB).toFixed(1)} MiB`;
  };
  try {
    await box.mount('/home', { type: 'volume', store: hostDirVolumeStore(dir), key: 'home', compress: false });
    await box.exec('echo precious > /home/work.txt');
    await box.sync();
    console.log(`committed: ${store()}`);
    // New contents (4 MiB, under fsBytes and the volume's size) and the node, in one batch.
    console.log((await box.exec('fill /home/data 4; /bin/mk /home/node')).stdout.trim().replace(/\n/g, '; '));
    await box.sync().catch((e: Error) => console.log(`sync: ${e.message}`));
    for (let i = 1; i <= 3; i++) {
      await new Promise((r) => setTimeout(r, 5600));
      console.log(`after ${i * 5.6} s: store ${store()}; status ${JSON.stringify(await box.volumeStatus('/home'))}`);
    }
  } finally {
    await Promise.race([box.shutdown(), new Promise((r) => setTimeout(r, 3000))]);
    rmSync(dir, { recursive: true, force: true });
  }
});
