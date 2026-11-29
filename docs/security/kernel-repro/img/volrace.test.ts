// Two mounts of one volume store (another device, another Node process: no Web Lock between them; here two
// kernels with different keys, which is the same as far as the store is concerned). docs/volumes.md says such
// concurrency is detected before each commit (the manifest's gen and writer). The orphan sweep at mount time
// and the window between checkWriter() and put(manifest) are not covered.
import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

/** `store`, but a get of the manifest waits for `gate` while it is set (checkWriter() of a commit in flight). */
function gated(store: VolumeStore) {
  const s = { gate: null as Promise<void> | null, reached: Promise.withResolvers<void>() };
  const wrapped: VolumeStore = {
    list: () => store.list(),
    get: async (name) => {
      if (name === 'manifest' && s.gate) {
        s.reached.resolve();
        await s.gate;
      }
      return store.get(name);
    },
    put: (name, data) => store.put(name, data),
    delete: (names) => store.delete(names),
  };
  return { store: wrapped, s };
}

const listing = (dir: string) => readdirSync(dir).filter((n) => !n.startsWith('.')).sort().join(' ');
const manifest = (dir: string) => {
  const m = JSON.parse(readFileSync(join(dir, 'manifest'), 'utf8'));
  return `gen ${m.gen} writer ${m.writer} layers [${m.layers.map((l: { name: string }) => l.name.slice(0, 14)).join(', ')}]`;
};

test('the mount-time orphan sweep deletes the layer of a commit in flight elsewhere: the store is left unmountable', async () => {
  const dir = mkdtempSync(join(SCRATCH, 'race-'));
  const a = newBox();
  const b = newBox();
  const c = newBox();
  try {
    const g = gated(hostDirVolumeStore(dir));
    await a.mount('/data', { type: 'volume', store: g.store, key: 'device-a' });
    await a.exec('echo first > /data/one');
    await a.sync();
    console.log(`after A's first commit: ${listing(dir)}; manifest ${manifest(dir)}`);

    // A commits again; it is held in checkWriter(), after its layer is in the store and before the manifest.
    await a.exec('echo second > /data/two');
    const release = Promise.withResolvers<void>();
    g.s.gate = release.promise;
    const committing = a.sync().then(() => 'ok', (e: Error) => `failed: ${e.message}`);
    await g.s.reached.promise;
    console.log(`A's commit in flight: ${listing(dir)}`);

    // Meanwhile B (another device) mounts the same store.
    await b.mount('/data', { type: 'volume', store: hostDirVolumeStore(dir), key: 'device-b' });
    console.log(`B mounted: ${listing(dir)}`);

    g.s.gate = null;
    release.resolve();
    console.log(`A's commit: ${await committing}; ${listing(dir)}; manifest ${manifest(dir)}`);
    console.log(`A status: ${JSON.stringify(await a.volumeStatus('/data'))}`);
    await a.unmount('/data').then(() => console.log('A unmounted'), (e: Error) => console.log(`A unmount: ${e.message}`));
    await b.unmount('/data').then(() => console.log('B unmounted'), (e: Error) => console.log(`B unmount: ${e.message}`));

    // Any later mount of the store.
    const later = await c.mount('/data', { type: 'volume', store: hostDirVolumeStore(dir), key: 'later' }).then(
      () => 'mounted',
      (e: Error) => `refused: ${e.message}`,
    );
    console.log(`later mount: ${later}`);
  } finally {
    await Promise.all([a.shutdown(), b.shutdown(), c.shutdown()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two writers both pass checkWriter(): one commit is silently dropped, and its writer unmounts cleanly', async () => {
  const dir = mkdtempSync(join(SCRATCH, 'race2-'));
  const a = newBox();
  const b = newBox();
  const c = newBox();
  try {
    const ga = gated(hostDirVolumeStore(dir));
    await a.mount('/data', { type: 'volume', store: ga.store, key: 'device-a' });
    await a.exec('echo base > /data/base');
    await a.sync();
    await b.mount('/data', { type: 'volume', store: hostDirVolumeStore(dir), key: 'device-b' });

    // A's commit reads the manifest (gen 1, as A wrote it) and is held there; B commits in full meanwhile? No:
    // B also still sees gen 1 by A, so B is refused. The window is the other way round: both read, then both put.
    await a.exec('echo from-a > /data/a.txt');
    const release = Promise.withResolvers<void>();
    ga.s.gate = release.promise;
    const aCommit = a.sync().then(() => 'ok', (e: Error) => `failed: ${e.message}`);
    await ga.s.reached.promise;
    // A has put its layer; now let it read the manifest (gen 1) but hold its put of the manifest: simplest is to
    // let B read gen 1 first, then let both go. B reads the manifest in its own checkWriter right away.
    await b.exec('echo from-b > /data/b.txt');
    ga.s.gate = null;
    release.resolve();
    const [ra, rb] = await Promise.all([aCommit, b.sync().then(() => 'ok', (e: Error) => `failed: ${e.message}`)]);
    console.log(`A commit: ${ra}; B commit: ${rb}; manifest ${manifest(dir)}`);
    await a.unmount('/data').then(() => console.log('A unmounted'), (e: Error) => console.log(`A unmount: ${e.message}`));
    await b.unmount('/data').then(() => console.log('B unmounted'), (e: Error) => console.log(`B unmount: ${e.message}`));
    await c.mount('/data', { type: 'volume', store: hostDirVolumeStore(dir), key: 'later' });
    const r = await c.exec('ls /data; cat /data/a.txt /data/b.txt');
    console.log(`later mount sees: ${r.stdout.trim().replace(/\n/g, ' ')} | ${r.stderr.trim()}`);
  } finally {
    await Promise.all([a.shutdown(), b.shutdown(), c.shutdown()]);
    rmSync(dir, { recursive: true, force: true });
  }
});
