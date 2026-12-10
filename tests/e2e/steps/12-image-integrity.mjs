// Images (src/kernel/fs/image.ts, docs/snapshots.md "格式与完整性") against what any script on the box's
// origin can do, as a preview page of a portal can: change the image cache (the Cache API) and a snapshot
// kept in OPFS. The page makes the cache say that the chunks it has of an image are of another image, puts
// that one's header and index where the cache used to keep them (with the ETag the server gives) and its
// chunks under its id, and changes a chunk of the image itself, its CRC-32 kept (what versions 1 and 2
// would have taken). With the image's SHA-256 or without, the box runs the image on the server: its header
// and index are asked of the server at every mount (Chromium's HTTP cache answers when the server says 304;
// in Firefox and WebKit they are expected to come again, 256 KiB: the step logs which), the other image's
// chunks go, a changed chunk is read again. A server whose image is not the one pinned fails the mount with
// both digests; a snapshot changed in OPFS fails the boot. With the digest the cache keeps the header and index (under
// the digest, for the next mount to take without a request): an entry that is another image's is not used, the server is
// asked, and the entry put right. The step's images are written next to the demo's
// under names of this run (another browser's run may share the tree) and removed after. Every wait in the
// page has a named time limit.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildImage } from '../../../tools/mkimage.mjs';
import { crc32, decodeHeader, HEAD_PROBE } from '../../../src/kernel/fs/image.ts';
import { chunkOf, digestOf, forgeCrc, indexOf } from '../../unit/image-forge.ts';

let seed = 0x1d872b41;
const noise = (n) =>
  Uint8Array.from({ length: n }, () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed & 0xff;
  });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const CHUNK = 256 * 1024;

export default async function ({ page, step, assert, root, server, requested, browserName }) {
  const seen = requested.length;
  const demo = fs.readFileSync(path.join(root, 'demo/rootfs.h5img'));
  if (demo.readUInt32LE(8) !== 3) throw new Error('demo/rootfs.h5img is not of version 3: run `npm run build`');
  const data = noise(1 << 20);
  const files = (run, bytes) => [
    { path: '/opt/e2e/data.bin', data: bytes },
    { path: '/opt/e2e/run.sh', data: run, mode: 0o755 },
  ];
  const real = buildImage({ entries: files('echo "the image as built"\n', data) });
  const evil = buildImage({ entries: files('echo "changed in the cache"\n', noise(1 << 20)) });
  // A chunk wholly in data.bin (noise: stored as it is) beyond HEAD_PROBE (so it is not already covered by
  // the unpinned head read's prefix), changed, its CRC-32 kept.
  const at = Math.ceil(HEAD_PROBE / CHUNK);
  const stored = chunkOf(real.image, at);
  assert.equal(stored.length, CHUNK);
  const forged = stored.slice().fill(0x41, 0, 4096);
  forgeCrc(forged, forged.length - 4, crc32(stored));
  const tag = randomBytes(4).toString('hex');
  const names = { real: `e2e-integrity-${tag}.h5img`, evil: `e2e-integrity-other-${tag}.h5img`, forged: `e2e-integrity-chunk-${tag}.bin` };
  fs.writeFileSync(path.join(root, 'demo', names.real), real.image);
  fs.writeFileSync(path.join(root, 'demo', names.evil), evil.image);
  fs.writeFileSync(path.join(root, 'demo', names.forged), forged);
  const h = decodeHeader(evil.image);
  let start = h.dataOffset;
  const plan = {
    names,
    demoSha: digestOf(demo),
    real: { id: real.id, sha256: real.sha256, data: sha256(data), chunks: real.chunks },
    evil: { id: evil.id, sha256: evil.sha256, head: h.indexOffset + h.indexLength, chunks: indexOf(evil.image).chunks.map(([len]) => [start, (start += len)]) },
    forged: at,
    stored: sha256(stored),
  };
  // What the server sends of the image.
  const log = [];
  const count = (req, res) => {
    if (!req.url.split('?')[0].endsWith(`/${names.real}`)) return;
    res.on('finish', () => log.push([res.statusCode, Number(res.getHeader('content-length') ?? 0)]));
  };
  server.on('request', count);
  const part = async (name) => {
    const mark = log.length;
    const result = await page.evaluate(inPage, { plan, part: name });
    return { ...result, served: log.slice(mark) };
  };
  try {
    /** What the server sent at a mount, the header and index taken off: one response, a 304 in Chromium. */
    const heads = [];
    const afterHead = (served) => {
      const [first, ...rest] = served;
      heads.push(first);
      if (browserName === 'chromium') assert.deepEqual(first, [304, 0], JSON.stringify(served));
      else assert.ok([[304, 0], [206, HEAD_PROBE]].some(([s, n]) => first?.[0] === s && first?.[1] === n), JSON.stringify(served));
      return rest;
    };
    await step('integrity: a changed image cache changes nothing: with the SHA-256 or without, the box runs the image on the server', async () => {
      await part('prime');
      const ms = [];
      for (const pinned of [false, true]) {
        await part('change the header and index');
        // The header and index the cache keeps for the pinned image: another image's, which is not used.
        if (pinned) await part('change the kept header');
        const r = await part(pinned ? 'mount pinned' : 'mount');
        assert.deepEqual([r.run, r.data], ['the image as built\n', plan.real.data]);
        assert.ok(!r.warnings.some((w) => w.includes('cache')), r.warnings.join('\n'));
        assert.equal(r.otherChunks, 0);
        assert.deepEqual(afterHead(r.served), [], 'nothing but the header and index');
        ms.push(r.ms);
      }
      // A chunk changed with its CRC-32 kept: found and read again, that chunk alone. With the digest the header and
      // index are the cache's own now (put right by the mount before): the server is asked for no more than the chunk.
      for (const pinned of [false, true]) {
        await part('change a chunk');
        const r = await part(pinned ? 'mount pinned' : 'mount');
        assert.deepEqual([r.run, r.data], ['the image as built\n', plan.real.data]);
        assert.match(r.warnings.join('\n'), new RegExp(`image ${plan.real.id}: chunk ${at} in the cache does not match the image; read again`));
        if (pinned) assert.deepEqual(r.served, [[206, CHUNK]], 'the chunk alone: no request for the header and index');
        else assert.deepEqual(afterHead(r.served), [[206, CHUNK]]);
        ms.push(r.ms);
      }
      console.log(
        `  mounted without the digest ${Math.round(ms[0])} ms, with it ${Math.round(ms[1])} ms; one chunk read again ${Math.round(ms[2])} / ${Math.round(ms[3])} ms; ` +
          `the header and index each time: ${[...new Set(heads.map(([s, n]) => `${s} ${n}`))].join(', ')}`,
      );
    });

    await step('integrity: a server whose image is not the one pinned, a malformed digest, a snapshot changed in OPFS', async () => {
      const r = await part('refusals');
      assert.equal(r.mismatch.code, 'EIO');
      assert.ok(r.mismatch.message.includes(`is ${plan.real.sha256}, not ${plan.evil.sha256} as given`), r.mismatch.message);
      assert.deepEqual(r.malformed, ['EINVAL', 'EINVAL', 'EINVAL']);
      if (r.noOpfs) return console.log(`     (no OPFS in this browser context: ${r.noOpfs})`);
      assert.equal(r.snapshot.pinned, 'kept\n');
      assert.match(r.snapshot.changed, /^EIO: .*the SHA-256 of the image's header and index is [0-9a-f]{64}, not [0-9a-f]{64} as given/);
      console.log(`  booted from the snapshot in OPFS, pinned, in ${Math.round(r.snapshot.ms)} ms`);
    });
  } finally {
    server.off('request', count);
    for (const name of Object.values(names)) fs.rmSync(path.join(root, 'demo', name), { force: true });
    // Boxes of its own: run.mjs counts worker-script downloads per load of the page (as 10-clock.mjs).
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}

/** In the page: one part of the scenario. */
async function inPage({ plan, part }) {
  const limit = (what, p, ms = 30_000) => {
    let timer;
    const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${part}: ${what}: no answer within ${ms} ms`)), ms)));
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  };
  const hex = async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
  const url = new URL(plan.names.real, location.href).href;
  const key = (id, i) => new URL(`/.h5box-image/${id}/${i}`, location.href).href;
  const cache = await limit('caches.open()', caches.open('h5box-images'));
  /** What the cache says the chunks it has of `url` are of (X-Image-Id), where it once kept the header and index. */
  const noteKey = new URL(`/.h5box-image/head?${encodeURIComponent(url)}`, location.href).href;
  const pinnedDemo = { rootfs: 'rootfs.h5img', rootfsSha256: plan.demoSha };
  /** Where the cache keeps the header and index of the image pinned by its digest (src/shared/image-head.ts pinnedHeadKey). */
  const keptKey = new URL(`/.h5box-image/pinned/${plan.real.sha256}?${encodeURIComponent(url)}`, location.href).href;
  /** A box of the demo's image with the step's image mounted (pinned by `sha256`, if given): what it runs and reads; `then` runs before it shuts down. */
  const mount = async (sha256, then) => {
    const box = await limit('boot() of the demo image, pinned', window.boot(pinnedDemo));
    const warnings = [];
    box.onLog((level, message) => level === 'warn' && warnings.push(message));
    const t = performance.now();
    try {
      await limit('mountImage()', box.mountImage(url, sha256 ? { sha256 } : {}));
      const run = (await limit('sh /opt/e2e/run.sh', box.exec(['/bin/sh', '/opt/e2e/run.sh']))).stdout;
      const data = await hex(await limit('readFile(data.bin)', box.readFile('/opt/e2e/data.bin')));
      const ms = performance.now() - t;
      await then?.();
      return { run, data, warnings, ms };
    } finally {
      await limit('shutdown()', box.shutdown());
    }
  };
  /** Waits for what the box does to the cache (it does not wait for its writes). */
  const until = async (what, done) => {
    const t = performance.now();
    while (!(await done())) {
      if (performance.now() - t > 10_000) throw new Error(`${part}: the cache has not got ${what} within 10 s`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const otherChunks = async () => (await limit('cache.keys()', cache.keys())).filter((k) => k.url.includes(`/${plan.evil.id}/`)).length;
  /** Mounts the image, then waits until the cache says its chunks are of it, the other image's are gone and the changed one is put right. */
  const mountAgain = async (sha256) => {
    const intact = async () => {
      const res = await cache.match(key(plan.real.id, plan.forged));
      return res !== undefined && (await hex(await res.arrayBuffer())) === plan.stored;
    };
    // With the digest: the header and index kept for the next mount are the image's (their SHA-256 is its digest).
    const kept = async () => {
      const res = await cache.match(keptKey);
      return res !== undefined && (await hex(await res.arrayBuffer())) === plan.real.sha256;
    };
    const settled = async () =>
      (await cache.match(noteKey))?.headers.get('X-Image-Id') === plan.real.id && (await otherChunks()) === 0 && (await intact()) && (!sha256 || (await kept()));
    const r = await mount(sha256, () => limit('the cache put right', until('the note of the image, the other chunks gone, the chunk as built', settled), 15_000));
    return { ...r, otherChunks: await otherChunks() };
  };

  switch (part) {
    case 'prime': {
      // A first mount, pinned, puts every chunk read in the cache, and which image they are of.
      // The box does not wait for its writes to the cache, and ending it may cut them short: it stays up until they are there.
      const keys = [noteKey, ...Array.from({ length: plan.real.chunks }, (_, i) => key(plan.real.id, i))];
      const all = async () => (await Promise.all(keys.map((k) => cache.match(k)))).every(Boolean);
      await mount(plan.real.sha256, () => limit('cache writes', until(keys.join(', '), all), 15_000));
      return {};
    }
    case 'change the header and index': {
      // What a preview page can do: the cache says its chunks are another image's, keeps that one's header and index
      // where it used to, with the image's ETag (a cache that revalidated them would hear 304), and has its chunks.
      const etag = (await limit('fetch() of the ETag', fetch(url, { method: 'HEAD', cache: 'no-store' }))).headers.get('ETag');
      const other = new Uint8Array(await limit('fetch() of the other image', fetch(plan.names.evil).then((r) => r.arrayBuffer())));
      const headers = { ETag: etag, 'X-Image-Id': plan.evil.id };
      await limit('cache.put(head)', cache.put(noteKey, new Response(other.slice(0, plan.evil.head), { headers })));
      for (const [i, [from, to]] of plan.evil.chunks.entries()) await limit('cache.put(chunk)', cache.put(key(plan.evil.id, i), new Response(other.slice(from, to))));
      return {};
    }
    case 'change the kept header': {
      // As a script of the origin can: the other image's header and index under the digest of this one.
      const other = new Uint8Array(await limit('fetch() of the other image', fetch(plan.names.evil).then((r) => r.arrayBuffer())));
      await limit('cache.put(kept)', cache.put(keptKey, new Response(other.slice(0, plan.evil.head))));
      return {};
    }
    case 'change a chunk': {
      const forged = await limit('fetch() of the changed chunk', fetch(plan.names.forged).then((r) => r.arrayBuffer()));
      await limit('cache.put(chunk)', cache.put(key(plan.real.id, plan.forged), new Response(forged)));
      return {};
    }
    case 'mount':
      return mountAgain(null);
    case 'mount pinned':
      return mountAgain(plan.real.sha256);
  }

  // part === 'refusals'
  const code = (p) => p.then(() => 'resolved', (err) => err.code);
  const box = await limit('boot() of the demo image, pinned', window.boot(pinnedDemo));
  const out = {};
  try {
    // A server whose image is not the one pinned: the mount fails, saying both digests.
    out.mismatch = await limit('mountImage() pinned to another image', box.mountImage(url, { sha256: plan.evil.sha256 })).then(
      () => ({ code: 'resolved' }),
      (err) => ({ code: err.code, message: err.message }),
    );
    out.malformed = [
      await code(limit('boot() with a short digest', window.boot({ ...pinnedDemo, rootfsSha256: plan.demoSha.slice(1) }))),
      await code(limit('boot() with a digest and no rootfs', window.boot({ rootfsSha256: plan.demoSha }))),
      await code(limit('mountImage() with a digest that is not one', box.mountImage(url, { sha256: 'sha256-x' }))),
    ];
    // A snapshot kept in OPFS, as an embedder without a frame keeps one, pinned by the digest its export gave; then changed there.
    await limit('writeFile()', box.writeFile('/root/kept.txt', 'kept\n'));
    const exported = await limit('exportSnapshot()', box.exportSnapshot(null));
    let dir;
    try {
      dir = await limit('navigator.storage.getDirectory()', navigator.storage.getDirectory());
    } catch (err) {
      out.noOpfs = `${err.name}: ${err.message}`;
      return out;
    }
    const file = await limit('getFileHandle()', dir.getFileHandle('integrity-e2e.h5img', { create: true }));
    const write = async (blob) => {
      const w = await limit('createWritable()', file.createWritable());
      await limit('write()', w.write(blob));
      await limit('close()', w.close());
    };
    const boot = async () =>
      window.boot({ ...pinnedDemo, snapshot: await limit('getFile()', file.getFile()), snapshotSha256: exported.sha256 });
    await write(exported.blob);
    const t = performance.now();
    const again = await limit('boot() from the snapshot in OPFS', boot());
    out.snapshot = { ms: performance.now() - t, pinned: await limit('readFile(kept.txt)', again.readFile('/root/kept.txt', 'utf-8')) };
    await limit('shutdown()', again.shutdown());
    const bytes = new Uint8Array(await limit('arrayBuffer()', exported.blob.arrayBuffer()));
    bytes[60] ^= 0x01; // in the index
    await write(new Blob([bytes]));
    out.snapshot.changed = await limit('boot() from the changed snapshot', boot()).then(
      (b) => (b.shutdown(), 'booted'),
      (err) => err.message,
    );
    await limit('removeEntry()', dir.removeEntry('integrity-e2e.h5img'));
  } finally {
    await limit('shutdown()', box.shutdown());
  }
  return out;
}
