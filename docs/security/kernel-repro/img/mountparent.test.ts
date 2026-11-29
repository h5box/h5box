import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { bootH5Box, installFile, mount, mountImage } from '../../../../src/node/index.ts';
import { buildImage, DIR } from './craft.ts';
const HERE = await workdir(import.meta.dirname);
test('an image mounted later replaces the parent of a host mount', async () => {
  const host = mkdtempSync(join(HERE, 'hostdir-'));
  writeFileSync(join(host, 'on-host.txt'), 'host\n');
  const { box, kernel } = bootH5Box();
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const n of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${n}`);
  try {
    await mount(kernel, '/mnt/project', { type: 'host', directory: host });
    console.log((await box.exec('ls /mnt/project')).stdout.trim());
    const index = { id: 'cccccccccccccccccccccccccccccccc', chunkSize: 262144, size: 0, chunks: [],
      root: { n: '', m: DIR, t: 0, c: [{ n: 'mnt', m: 0o120777, t: 0, l: '/tmp' }] } };
    const { bytes, sha256 } = buildImage(JSON.stringify(index), new Uint8Array(0));
    await mountImage(kernel, bytes, { sha256 });
    const r = await box.exec('ls -l /mnt; mkdir -p /mnt/project; echo box > /mnt/project/new.txt; ls /mnt/project; grep project /proc/mounts');
    console.log(r.stdout.trim(), r.stderr.trim());
    console.log(`host has new.txt: ${existsSync(join(host, 'new.txt'))}`);
    console.log(`unmount: ${await box.unmount('/mnt/project').then(() => 'ok', (e: Error) => e.message)}`);
  } finally { await box.shutdown(); rmSync(host, { recursive: true, force: true }); }
});
