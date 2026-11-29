// The window between checkWriter() (get manifest) and put(manifest): both writers pass the check, the second
// put of the manifest replaces the first; the first writer's commit is gone, it is told nothing, and it unmounts
// cleanly (no further change, so no further check).
import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { bootH5Box, hostDirVolumeStore, installFile, type H5Box, type VolumeStore } from '../../../../src/node/index.ts';

const SCRATCH = await workdir(import.meta.dirname);
function newBox(): H5Box {
  const { box, kernel } = bootH5Box();
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const n of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${n}`);
  return box;
}
const manifest = (dir: string) => {
  const m = JSON.parse(readFileSync(join(dir, 'manifest'), 'utf8'));
  return `gen ${m.gen} writer ${m.writer} layers [${m.layers.map((l: { name: string }) => l.name.slice(0, 14)).join(', ')}]`;
};

test('both pass checkWriter(); the later manifest put wins; the other commit is silently lost', async () => {
  const dir = mkdtempSync(join(SCRATCH, 'race3-'));
  const a = newBox(), b = newBox(), c = newBox();
  try {
    const base = hostDirVolumeStore(dir);
    let gate: Promise<void> | null = null;
    const reached = Promise.withResolvers<void>();
    // A's store: its put of the manifest waits for the gate (A has read and checked the manifest already).
    const storeA: VolumeStore = { ...base, put: async (name, data) => { if (name === 'manifest' && gate) { reached.resolve(); await gate; } return base.put(name, data); } };
    await a.mount('/data', { type: 'volume', store: storeA, key: 'device-a' });
    await a.exec('echo base > /data/base');
    await a.sync();
    await b.mount('/data', { type: 'volume', store: hostDirVolumeStore(dir), key: 'device-b' });
    await a.exec('echo from-a > /data/a.txt');
    await b.exec('echo from-b > /data/b.txt');
    const release = Promise.withResolvers<void>();
    gate = release.promise;
    const aCommit = a.sync().then(() => 'ok', (e: Error) => `failed: ${e.message}`);
    await reached.promise;                       // A: layer put, manifest checked (gen 1), put of the manifest held
    const bCommit = await b.sync().then(() => 'ok', (e: Error) => `failed: ${e.message}`);
    console.log(`B commit: ${bCommit}; manifest now ${manifest(dir)}`);
    gate = null;
    release.resolve();
    console.log(`A commit: ${await aCommit}; manifest now ${manifest(dir)}`);
    console.log(`B status: ${JSON.stringify(await b.volumeStatus('/data'))}`);
    await b.unmount('/data').then(() => console.log('B unmounted without error'), (e: Error) => console.log(`B unmount: ${e.message}`));
    await a.unmount('/data').then(() => console.log('A unmounted without error'), (e: Error) => console.log(`A unmount: ${e.message}`));
    await c.mount('/data', { type: 'volume', store: hostDirVolumeStore(dir), key: 'later' });
    const r = await c.exec('ls /data; cat /data/b.txt');
    console.log(`later mount: ${r.stdout.trim().replace(/\n/g, ' ')} | ${r.stderr.trim()}`);
  } finally {
    await Promise.all([a.shutdown(), b.shutdown(), c.shutdown()]);
    rmSync(dir, { recursive: true, force: true });
  }
});
