import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { bootH5Box, hostDirVolumeStore, installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
const newBox = () => {
  const { box, kernel } = bootH5Box();
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const n of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${n}`);
  installFile(kernel, `${HERE}/mknod-vol.wasm`, '/bin/mk');
  return box;
};
test('one mknod with a 64-bit dev in a volume', async () => {
  const dir = mkdtempSync(join(HERE, 'mkvol-'));
  const a = newBox(), b = newBox();
  try {
    await a.mount('/home', { type: 'volume', store: hostDirVolumeStore(dir), key: 'home' });
    await a.exec('echo precious > /home/work.txt');
    await a.sync();
    console.log((await a.exec('/bin/mk /home/node; ls -l /home')).stdout.trim());
    console.log(`sync: ${await a.sync().then(() => 'ok', (e: Error) => e.message)}; status ${JSON.stringify(await a.volumeStatus('/home'))}`);
    await a.unmount('/home');
    const r = await b.mount('/home', { type: 'volume', store: hostDirVolumeStore(dir), key: 'home' }).then(() => 'mounted', (e: Error) => `refused: ${e.message}`);
    console.log(`next mount: ${r}`);
  } finally { await Promise.all([a.shutdown(), b.shutdown()]); rmSync(dir, { recursive: true, force: true }); }
});
