import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { MemFile, MemFs } from '../../src/kernel/fs/memfs.ts';
import {
  BytesSource,
  HEAD_PROBE,
  HEADER_SIZE,
  HttpSource,
  crc32,
  decodeHeader,
  encodeHeader,
  indexCheck,
  openImage,
  openImageUrl,
  type ImageCache,
  type ImageEntry,
  type OpenedImage,
} from '../../src/kernel/fs/image.ts';
import { buildImage, type ImageSpecEntry } from '../../tools/mkimage.mjs';
import { V010_PLAIN, asOldVersion, chunkOf, digestOf, forgeCrc, imageServer, indexOf, sha256 } from './image-forge.ts';

const CHUNK = 4096;

/** Deterministic incompressible bytes. */
function noise(seed: number, n: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed | 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/** Deterministic compressible text. */
function prose(seed: number, n: number): string {
  const words = ['kernel', 'process', 'signal', 'pipe', 'inode', 'chunk', 'worker', 'memory'];
  let s = '';
  for (let i = 0; s.length < n; i++) s += words[(seed + i * 7) % words.length] + (i % 9 === 8 ? '\n' : ' ');
  return s.slice(0, n);
}

const PAD = HEAD_PROBE + 16_000;
const deep = Array.from({ length: 40 }, (_, i) => `d${i}`).join('/');

function sampleEntries(): ImageSpecEntry[] {
  return [
    // First in the content stream, and longer than what the first read brings of it.
    { path: '/a/pad.bin', data: noise(11, PAD) },
    { path: '/empty', data: '' },
    { path: '/etc/hosts', data: '127.0.0.1 localhost\n' },
    { path: '/big/text.txt', data: prose(1, CHUNK * 5 + 123) },
    { path: '/big/noise.bin', data: noise(7, CHUNK * 3 + 7) },
    { path: `/deep/${deep}/leaf.txt`, data: 'at the bottom\n', mtime: 42_000 },
    { path: '/bin/tool', data: noise(3, 900), mode: 0o4755 },
    { path: '/bin/rel', type: 'symlink', target: 'tool' },
    { path: '/bin/abs', type: 'symlink', target: '/etc/hosts' },
    { path: '/home/u/secret', data: 'mine\n', mode: 0o600, uid: 1000, gid: 100, mtime: 1_234_567_000 },
    { path: '/home/u/hard', type: 'link', target: '/home/u/secret' },
    { path: '/home/u', type: 'dir', mode: 0o750, uid: 1000, gid: 100 },
    { path: '/dev/null', type: 'char', rdev: (1 << 8) | 3, mode: 0o666 },
    { path: '/run/fifo', type: 'fifo' },
    { path: '/dup/one', data: noise(9, 5000) },
    { path: '/dup/two', data: noise(9, 5000) },
    { path: '/tmp', type: 'dir', mode: 0o1777 },
  ];
}

const build = (entries = sampleEntries()) => buildImage({ entries, chunkSize: CHUNK, mtime: 1_000_000 });

/** Path -> entry; further names of a hard-linked inode map to its first entry. */
function flatten(root: ImageEntry): Map<string, ImageEntry> {
  const out = new Map<string, ImageEntry>();
  const inodes = new Map<number, ImageEntry>();
  const walk = (e: ImageEntry, path: string): void => {
    const entry = e.i !== undefined && inodes.has(e.i) ? inodes.get(e.i)! : e;
    if (e.i !== undefined) inodes.set(e.i, entry);
    out.set(path || '/', entry);
    for (const c of e.c ?? []) walk(c, `${path}/${c.n}`);
  };
  walk(root, '');
  return out;
}

const bytesOf = (data: string | Uint8Array | undefined): Uint8Array =>
  typeof data === 'string' ? new TextEncoder().encode(data) : (data ?? new Uint8Array(0));

async function rejectsWith(p: Promise<unknown>, errno: number): Promise<void> {
  await assert.rejects(p, (err) => err instanceof KError && err.errno === errno);
}

/** An image of version 3 whose index is `index` as given (a string: as is), around `data`. */
async function craft(index: unknown, data = new Uint8Array(0)): Promise<Uint8Array> {
  const packed = deflateRawSync(typeof index === 'string' ? index : JSON.stringify(index));
  const header = encodeHeader({
    indexCheck: await indexCheck(packed),
    indexOffset: HEADER_SIZE,
    indexLength: packed.length,
    dataOffset: HEADER_SIZE + packed.length,
    dataLength: data.length,
  });
  return Buffer.concat([header, packed, data]);
}

/** A Cache API stand-in; what anything on the origin can do to the cache, tests do to `entries` and `headers`. */
function memoryCache(): ImageCache & { entries: Map<string, Uint8Array>; headers: Map<string, Record<string, string>> } {
  const entries = new Map<string, Uint8Array>();
  const headers = new Map<string, Record<string, string>>();
  const key = (req: RequestInfo | URL): string => (typeof req === 'string' ? req : req instanceof URL ? req.href : req.url);
  return {
    entries,
    headers,
    match: async (req: RequestInfo | URL) => {
      const data = entries.get(key(req));
      return data ? new Response(data.slice(), { headers: headers.get(key(req)) }) : undefined;
    },
    put: async (req: RequestInfo | URL, res: Response) => {
      headers.set(key(req), Object.fromEntries(res.headers));
      entries.set(key(req), new Uint8Array(await res.arrayBuffer()));
    },
    delete: async (req: RequestInfo | URL) => {
      headers.delete(key(req));
      return entries.delete(key(req));
    },
    keys: async () => [...entries.keys()].map((k) => new Request(k)),
  } as ImageCache & { entries: Map<string, Uint8Array>; headers: Map<string, Record<string, string>> };
}

/** Cache writes are not awaited. */
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

describe('filesystem images', () => {
  it('round-trips a tree: contents, types, modes, owners, times, links', async () => {
    const spec = sampleEntries();
    const { image } = build(spec);
    const { root, reader } = await openImage(new BytesSource(image));
    const tree = flatten(root);

    for (const e of spec) {
      if (e.type && e.type !== 'file') continue;
      const entry = tree.get(e.path)!;
      assert.equal(entry.m, A.S_IFREG | (e.mode ?? 0o644), e.path);
      assert.deepEqual(await reader.read(entry.o!, entry.s!), bytesOf(e.data), e.path);
    }
    assert.equal(tree.get('/bin/tool')!.m, A.S_IFREG | 0o4755);
    assert.equal(tree.get('/bin/rel')!.l, 'tool');
    assert.equal(tree.get('/bin/abs')!.m, A.S_IFLNK | 0o777);
    assert.equal(tree.get(`/deep/${deep}/leaf.txt`)!.t, 42_000);
    assert.equal(tree.get(`/deep/${deep}`)!.t, 1_000_000, 'implicit directories get the default time');
    const secret = tree.get('/home/u/secret')!;
    assert.deepEqual([secret.m & 0o7777, secret.u, secret.g, secret.t], [0o600, 1000, 100, 1_234_567_000]);
    assert.equal(tree.get('/home/u/hard'), secret, 'a hard link names the same inode');
    assert.deepEqual([tree.get('/home/u')!.m, tree.get('/home/u')!.u], [A.S_IFDIR | 0o750, 1000]);
    assert.deepEqual([tree.get('/dev/null')!.m, tree.get('/dev/null')!.r], [A.S_IFCHR | 0o666, 0x103]);
    assert.equal(tree.get('/run/fifo')!.m & A.S_IFMT, A.S_IFIFO);
    assert.equal(tree.get('/tmp')!.m, A.S_IFDIR | 0o1777);
    assert.equal(tree.get('/empty')!.s, 0);
    // Identical files are stored once.
    assert.equal(tree.get('/dup/one')!.o, tree.get('/dup/two')!.o);
    // Children are sorted, so the order of the input does not matter.
    assert.deepEqual(root.c!.map((c) => c.n), ['a', 'big', 'bin', 'deep', 'dev', 'dup', 'empty', 'etc', 'home', 'run', 'tmp']);
  });

  it('does not fetch again what the first read brought of the data', async () => {
    const source = new BytesSource(build().image);
    const { root, reader } = await openImage(source);
    const pad = flatten(root).get('/a/pad.bin')!;
    await reader.read(0, 1000);
    assert.equal(source.requests, 1);
    assert.deepEqual(await reader.read(pad.o!, pad.s!), noise(11, PAD));
    assert.equal(source.requests, 2);
    assert.ok(source.bytes < build().image.length, 'nothing was read twice');
  });

  it('is deterministic, and its id follows the content', () => {
    const a = build();
    const b = build(sampleEntries().reverse());
    assert.deepEqual(a.image, b.image);
    const changed = sampleEntries();
    changed[1] = { path: '/etc/hosts', data: '127.0.0.2 localhost\n' };
    assert.notEqual(build(changed).id, a.id);
  });

  it('compresses what compresses and stores the rest as is', () => {
    const text = buildImage({ entries: [{ path: '/t', data: prose(2, 1 << 20) }] });
    assert.ok(text.image.length < (1 << 20) / 3, `text image is ${text.image.length} bytes`);
    const random = buildImage({ entries: [{ path: '/r', data: noise(5, 1 << 20) }] });
    assert.ok(random.image.length < (1 << 20) + 1024, `random image is ${random.image.length} bytes`);
  });

  it('opens with one read and fetches only the chunks a file needs', async () => {
    const { image } = build();
    const source = new BytesSource(image);
    const { root, reader } = await openImage(source);
    assert.equal(source.requests, 1, 'header and index in one read');
    const tree = flatten(root);
    const file = (p: string) => reader.read(tree.get(p)!.o!, tree.get(p)!.s!);

    await file('/etc/hosts');
    assert.equal(source.requests, 2);
    await file('/empty');
    await file('/bin/tool'); // most likely a neighbour; at worst one more chunk
    const afterSmall = source.requests;
    await file('/etc/hosts');
    assert.equal(source.requests, afterSmall, 'chunks in memory are not fetched again');

    // Adjacent chunks come in one request; a chunk in flight is not requested twice.
    const fresh = new BytesSource(image);
    const opened = await openImage(fresh);
    const t = tree.get('/big/text.txt')!;
    const [whole, part] = await Promise.all([opened.reader.read(t.o!, t.s!), opened.reader.read(t.o! + CHUNK, 10)]);
    assert.equal(fresh.requests, 2);
    assert.deepEqual(part, whole.subarray(CHUNK, CHUNK + 10));
    assert.equal(opened.reader.stats.fetched, Math.ceil((t.o! + t.s!) / CHUNK) - Math.floor(t.o! / CHUNK));
  });

  it('keeps decompressed chunks within a memory budget', async () => {
    const { image } = build();
    const source = new BytesSource(image);
    const { root, reader } = await openImage(source, { memoryBudget: 2 * CHUNK });
    const t = flatten(root).get('/big/text.txt')!;
    await reader.read(t.o!, t.s!);
    const before = source.requests;
    await reader.read(t.o! + t.s! - 1, 1); // the last chunk is still in memory
    assert.equal(source.requests, before);
    await reader.read(t.o!, 1); // the first one is not
    assert.equal(source.requests, before + 1);
  });

  it('keeps compressed chunks in a persistent cache under the image id', async () => {
    const { image, id } = build();
    const cache = memoryCache();
    const options = { cache, cacheBase: 'https://example.test/rootfs.h5img' };
    const first = await openImage(new BytesSource(image), options);
    const t = flatten(first.root).get('/big/noise.bin')!;
    const expected = await first.reader.read(t.o!, t.s!);
    await new Promise((resolve) => setTimeout(resolve, 10)); // cache writes are not awaited
    assert.ok([...cache.entries.keys()].every((k) => k.startsWith(`https://example.test/.h5box-image/${id}/`)));
    assert.equal(cache.entries.size, first.reader.stats.fetched);

    const source = new BytesSource(image);
    const second = await openImage(source, options);
    assert.deepEqual(await second.reader.read(t.o!, t.s!), expected);
    assert.equal(source.requests, 1, 'only the header and index were read');
    assert.equal(second.reader.stats.cached, first.reader.stats.fetched);

    // A damaged cached chunk is fetched again.
    const [someKey] = cache.entries.keys();
    cache.entries.get(someKey)![0] ^= 0xff;
    const third = await openImage(new BytesSource(image), options);
    assert.deepEqual(await third.reader.read(t.o!, t.s!), expected);
    assert.equal(third.reader.stats.fetched, 1);
  });

  it('rejects images that are not images, or not whole', async () => {
    // A short pad, so that the damage below, sampled across the whole index, hits the chunk table too.
    const { image } = build(sampleEntries().map((e) => (e.path === '/a/pad.bin' ? { ...e, data: noise(11, 80_000) } : e)));
    const open = (bytes: Uint8Array) => openImage(new BytesSource(bytes));
    await rejectsWith(open(new TextEncoder().encode('<!doctype html>\n<p>not found</p>\n'.repeat(4))), E.INVAL);
    const version = image.slice();
    version[8] = 4;
    await rejectsWith(open(version), E.INVAL);
    const { indexLength, dataOffset } = decodeHeader(image);
    for (const cut of [0, 20, HEADER_SIZE, HEADER_SIZE + (indexLength >> 1), dataOffset, image.length - 1]) {
      await rejectsWith(open(image.subarray(0, cut)), E.INVAL);
    }
    await rejectsWith(open(Buffer.concat([image, new Uint8Array(1)])), E.INVAL);
    for (let at = HEADER_SIZE; at < dataOffset; at += Math.max(1, indexLength >> 4)) {
      const damaged = image.slice();
      damaged[at] ^= 0x55;
      await rejectsWith(open(damaged), E.INVAL);
    }
  });

  it('rejects indexes that do not describe a sane tree', async () => {
    const good = { id: '0123456789abcdef', chunkSize: CHUNK, size: 0, chunks: [], root: { n: '', m: A.S_IFDIR | 0o755, t: 0 } };
    await openImage(new BytesSource(await craft(good)));
    const one = { ...good, size: 1, chunks: [[1, sha256('x')]] };
    await openImage(new BytesSource(await craft(one, new TextEncoder().encode('x'))));
    const layer = { ...good, lower: ['0'.repeat(16)], lowerSha256: ['0'.repeat(64)] };
    await openImage(new BytesSource(await craft(layer)));
    const file = (e: Partial<ImageEntry>) => ({ n: 'f', m: A.S_IFREG | 0o644, t: 0, s: 0, o: 0, ...e });
    // Written out by hand: JSON.stringify gives up long before JSON.parse does.
    const dir = `"n":"d","m":${A.S_IFDIR | 0o755},"t":0`;
    const deepest = `{${dir},"c":[`.repeat(2100) + `{${dir}}` + ']}'.repeat(2100);
    const bad: [string, unknown][] = [
      ['a tree deeper than any path', JSON.stringify({ ...good, root: { ...good.root, c: [0] } }).replace('[0]', `[${deepest}]`)],
      ['mode bits beyond st_mode', { ...good, root: { ...good.root, c: [file({ m: 0o1100644 })] } }],
      ['no id', { ...good, id: undefined }],
      ['an id unfit for a URL', { ...good, id: '../../etc' }],
      ['a root that is a file', { ...good, root: { ...file({}), n: '' } }],
      ['a name with a slash', { ...good, root: { ...good.root, c: [file({ n: 'a/b' })] } }],
      ['a dot-dot name', { ...good, root: { ...good.root, c: [file({ n: '..' })] } }],
      ['duplicate names', { ...good, root: { ...good.root, c: [file({}), file({})] } }],
      ['contents beyond the stream', { ...good, root: { ...good.root, c: [file({ s: 1 })] } }],
      ['a socket', { ...good, root: { ...good.root, c: [file({ m: A.S_IFSOCK | 0o644 })] } }],
      ['a symlink without target', { ...good, root: { ...good.root, c: [file({ m: A.S_IFLNK | 0o777 })] } }],
      ['chunks that do not cover the content', { ...good, size: 10 }],
      ['a link before its inode', { ...good, root: { ...good.root, c: [{ n: 'x', i: 0 }] } }],
      ['not JSON', 'nope'],
      // Version 3: a SHA-256 per chunk, the digests of the images below a layer.
      ['a chunk with a CRC-32', { ...one, chunks: [[1, crc32(new TextEncoder().encode('x'))]] }],
      ['a chunk with an uppercase SHA-256', { ...one, chunks: [[1, sha256('x').toUpperCase()]] }],
      ['a chunk with a short SHA-256', { ...one, chunks: [[1, sha256('x').slice(1)]] }],
      ['a layer without the digests below', { ...layer, lowerSha256: undefined }],
      ['a layer with a digest too few', { ...layer, lowerSha256: [] }],
      ['a layer with a digest that is not one', { ...layer, lowerSha256: ['0'.repeat(63)] }],
      ['digests below a plain image', { ...good, lowerSha256: [] }],
    ];
    for (const [what, index] of bad) {
      const data = (index as { size?: number }).size === 1 ? new TextEncoder().encode('x') : undefined;
      await assert.rejects(openImage(new BytesSource(await craft(index, data))), (err) => err instanceof KError && err.errno === E.INVAL, what);
    }
  });

  it('fails reads of damaged chunks with EIO, and only those', async () => {
    const { image } = build();
    const { dataOffset } = decodeHeader(image);
    const damaged = image.slice();
    damaged[dataOffset + 10] ^= 0x01; // inside the first chunk
    const { root, reader } = await openImage(new BytesSource(damaged));
    const tree = flatten(root);
    const first = [...tree.values()].find((e) => e.s && e.o === 0)!;
    await rejectsWith(reader.read(first.o!, first.s!), E.IO);
    const t = tree.get('/big/text.txt')!;
    const last = t.o! + t.s! - 100;
    assert.ok(last > CHUNK);
    assert.equal((await reader.read(last, 100)).length, 100);
  });
});

describe('images pinned by SHA-256', () => {
  const read = async (image: OpenedImage, path: string): Promise<Uint8Array> => {
    const e = flatten(image.root).get(path)!;
    return image.reader.read(e.o!, e.s!);
  };

  it('writes version 3: each chunk with its SHA-256, the header with a check of the index, and a digest of both', async () => {
    const { image, sha256: digest } = build();
    const h = decodeHeader(image);
    const index = indexOf(image);
    assert.equal(h.version, 3);
    index.chunks.forEach(([, sum], i) => assert.equal(sum, sha256(chunkOf(image, i)), `chunk ${i}`));
    assert.equal(h.indexCheck, await indexCheck(image.subarray(h.indexOffset, h.indexOffset + h.indexLength)));
    // The digest: everything before the data, header included (it says where the index and the data are).
    assert.equal(h.indexOffset + h.indexLength, h.dataOffset);
    assert.equal(digest, sha256(image.subarray(0, h.dataOffset)));
    assert.equal(digest, digestOf(image));
    const opened = await openImage(new BytesSource(image), { sha256: digest.toUpperCase() });
    assert.deepEqual([opened.version, opened.sha256, opened.lowerSha256], [3, digest, null]);
    assert.deepEqual(await read(opened, '/big/noise.bin'), noise(7, CHUNK * 3 + 7));
  });

  it('pins an image held in shared memory, which crypto.subtle does not hash as is', async () => {
    const { image, sha256: digest } = build();
    const shared = new Uint8Array(new SharedArrayBuffer(image.length));
    shared.set(image);
    const opened = await openImage(new BytesSource(shared), { sha256: digest });
    assert.equal(opened.sha256, digest);
    assert.deepEqual(await read(opened, '/big/noise.bin'), noise(7, CHUNK * 3 + 7));
  });

  it('reads versions 1 and 2: what v0.1.0 wrote, and images written again as they were', async () => {
    const old = await openImage(new BytesSource(V010_PLAIN));
    assert.equal(old.version, 1);
    assert.deepEqual(await read(old, '/usr/bin/tool'), Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31) & 0xff));
    const spec = sampleEntries();
    const again = await openImage(new BytesSource(asOldVersion(build(spec).image)));
    assert.equal(again.version, 1);
    for (const e of spec) if (!e.type || e.type === 'file') assert.deepEqual(await read(again, e.path), bytesOf(e.data), e.path);
  });

  it('finds a chunk changed in the cache though its CRC-32 was kept, and reads it again; versions 1 and 2 do not', async () => {
    const options = { cacheBase: 'https://example.test/rootfs.h5img' };
    const original = noise(7, CHUNK * 3 + 7);
    /** Fills a cache with the chunks of noise.bin, then changes one of them as anyone on the origin can: its CRC-32 kept. */
    const tampered = async (image: Uint8Array) => {
      const cache = memoryCache();
      await read(await openImage(new BytesSource(image), { ...options, cache }), '/big/noise.bin');
      await settled();
      const e = flatten((await openImage(new BytesSource(image))).root).get('/big/noise.bin')!;
      const key = `https://example.test/.h5box-image/${indexOf(image).id}/${Math.floor(e.o! / CHUNK) + 1}`;
      const stored = cache.entries.get(key)!;
      assert.equal(stored.length, CHUNK, 'incompressible: stored as it is');
      const changed = stored.slice().fill(0x41, 0, 64);
      forgeCrc(changed, CHUNK - 4, crc32(stored));
      assert.equal(crc32(changed), crc32(stored), 'what a CRC-32 in the index would still take');
      cache.entries.set(key, changed);
      return { cache, key, stored };
    };

    const { image } = build();
    const { cache, key, stored } = await tampered(image);
    const warnings: string[] = [];
    const again = await openImage(new BytesSource(image), { ...options, cache, warn: (m) => warnings.push(m) });
    assert.deepEqual(await read(again, '/big/noise.bin'), original);
    assert.deepEqual(again.reader.stats, { fetched: 1, cached: 3, discarded: 1 });
    assert.match(warnings.join('\n'), /^image [0-9a-f]+: chunk \d+ in the cache does not match the image; read again$/);
    await settled();
    assert.deepEqual(cache.entries.get(key), stored, 'the copy read again replaced it');

    // The same change in a cache of a version 1 image: its reader takes it.
    const old = asOldVersion(image);
    const oldCache = (await tampered(old)).cache;
    const taken = await openImage(new BytesSource(old), { ...options, cache: oldCache });
    const bytes = await read(taken, '/big/noise.bin');
    assert.notDeepEqual(bytes, original);
    assert.equal(taken.reader.stats.discarded, 0);
    assert.ok(bytes.includes(0x41) && bytes.length === original.length);
  });

  it('reads the header and index from the server every time: what the cache has of them changes nothing; with a digest, ones from the server that are not it fail, saying both digests', async () => {
    const server = await imageServer();
    try {
      const spec = sampleEntries();
      const real = build(spec);
      // What someone who can write the cache would put there: the same tree, /bin/tool theirs.
      const evil = build(spec.map((e) => (e.path === '/bin/tool' ? { ...e, data: 'echo owned\n' } : e)));
      server.serve(real.image);
      const cache = memoryCache();
      const warnings: string[] = [];
      const open = (sha256?: string) => openImageUrl(server.url, { cache, sha256, warn: (m) => warnings.push(m) });
      assert.deepEqual(await read(await open(), '/bin/tool'), noise(3, 900));
      await settled();
      // What the cache keeps of the image besides its chunks: which image they are of, nothing of the image itself.
      const noteKey = [...cache.entries.keys()].find((k) => k.includes('/.h5box-image/head?'))!;
      assert.equal(cache.entries.get(noteKey)!.length, 0);
      assert.equal(cache.headers.get(noteKey)!['x-image-id'], real.id);
      const realChunks = [...cache.entries.keys()].filter((k) => k.includes(`/${real.id}/`));
      assert.ok(realChunks.length > 0);

      // Everything the cache has: the other image's header and index (the key and the ETag the cache used to keep
      // them under), its chunks under its id, and in place of each chunk kept, the other image's chunk of that number.
      const origin = new URL(server.url).origin;
      const evilChunks = indexOf(evil.image).chunks.map((_, i) => `${origin}/.h5box-image/${evil.id}/${i}`);
      const forge = () => {
        cache.entries.set(noteKey, evil.image.subarray(0, decodeHeader(evil.image).dataOffset));
        cache.headers.set(noteKey, { etag: `"${sha256(real.image).slice(0, 16)}"`, 'x-image-id': evil.id });
        evilChunks.forEach((k, i) => cache.entries.set(k, chunkOf(evil.image, i)));
        for (const k of realChunks) cache.entries.set(k, chunkOf(evil.image, Number(k.slice(k.lastIndexOf('/') + 1))));
      };
      const tool = async (sha256?: string) => {
        forge();
        warnings.length = 0;
        const { responses, bytes } = server.sent;
        const image = await open(sha256);
        assert.equal(image.sha256, real.sha256);
        const data = await read(image, '/bin/tool');
        // Node's fetch has no HTTP cache: the server sends the header and index each time.
        assert.ok(server.sent.responses > responses && server.sent.bytes > bytes, 'asked the server');
        assert.match(warnings.join('\n'), /^image [0-9a-f]+: chunk \d+ in the cache does not match the image; read again$/);
        await settled();
        assert.ok(!evilChunks.some((k) => cache.entries.has(k)), "the other image's chunks are gone");
        assert.equal(cache.headers.get(noteKey)!['x-image-id'], real.id);
        return data;
      };
      // Without a digest and with it alike: the image on the server, its chunks from the cache read again.
      assert.deepEqual(await tool(), noise(3, 900));
      assert.deepEqual(await tool(real.sha256), noise(3, 900));

      // From the server, a header and index that are not the image pinned fail the mount, saying both digests.
      server.serve(evil.image);
      const both = (err: unknown) =>
        err instanceof KError && err.errno === E.IO && err.message.includes(`is ${evil.sha256}, not ${real.sha256} as given`);
      await assert.rejects(openImageUrl(server.url, { sha256: real.sha256 }), both);
      await assert.rejects(open(real.sha256), both, 'with the cache as well');

      // An image of version 1 cannot be pinned, not even by the digest of its own header and index.
      const old = asOldVersion(real.image);
      server.serve(old);
      await assert.rejects(openImageUrl(server.url, { sha256: digestOf(old) }), /EINVAL: .*the image is of version 1, whose chunks have no SHA-256/);

      // What is not a SHA-256: EINVAL, before anything is asked of the server. Either case is the same digest.
      const responses = server.sent.responses;
      for (const bad of ['', 'abc', real.sha256.slice(1), `${real.sha256}0`, ` ${real.sha256}`, `${real.sha256}\n`, `g${real.sha256.slice(1)}`, 42]) {
        await rejectsWith(openImageUrl(server.url, { sha256: bad as string }), E.INVAL);
      }
      assert.equal(server.sent.responses, responses);
      server.serve(real.image);
      assert.equal((await openImageUrl(server.url, { sha256: real.sha256.toUpperCase() })).sha256, real.sha256);
    } finally {
      await server.close();
    }
  });
});

describe('an image on a web server whose requests fail', () => {
  const file = noise(9, 4096);
  const URL_ = 'http://images.test/a.h5img';
  type Answer = 'network' | number | { etag: string };
  /** fetch() for the image: each request takes the next of `answers` ('network': it throws; a status; 206 with that ETag), 206 once they run out. */
  const serve = (t: TestContext, answers: Answer[]) =>
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const range = (init.headers as Record<string, string>).Range;
      const answer = answers.shift() ?? { etag: '"v1"' };
      if (answer === 'network') throw new TypeError('fetch failed');
      if (typeof answer === 'number') return new Response('no', { status: answer });
      const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range)!.map(Number);
      return new Response(file.slice(a, b + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes ${a}-${b}/${file.length}`, ETag: answer.etag },
      });
    });

  it('tries a request that failed on the network, with 5xx, 429 or 408 again, and reads the chunk', async (t) => {
    const fetch = serve(t, ['network', 503, 429, { etag: '"v1"' }]);
    const source = new HttpSource(URL_);
    assert.deepEqual(await source.read(100, 50), file.slice(100, 150));
    assert.equal(fetch.mock.callCount(), 4);
    assert.equal(source.requests, 4);
    serve(t, [408]);
    assert.deepEqual(await source.read(200, 50), file.slice(200, 250));
  });

  it('fails the read (EIO) after three more tries, about 1.4 s', async (t) => {
    const fetch = serve(t, [502, 'network', 500, 504]);
    const source = new HttpSource(URL_);
    const started = performance.now();
    // Marked unfetched as the network failing to the last try is (the server failing all along: what is not here yet cannot be had either).
    await assert.rejects(source.read(0, 10), (err: KError) => err.errno === E.IO && err.unfetched === true && /cannot fetch .*: HTTP 504$/.test(err.message));
    const ms = performance.now() - started;
    assert.equal(fetch.mock.callCount(), 4);
    assert.ok(ms >= 1350 && ms < 3000, `${ms} ms`);
  });

  it('fails a read the network failed on to the last try with EIO marked unfetched, and a file of it as well (another failure to load it: EIO unmarked)', async (t) => {
    serve(t, ['network', 'network', 'network', 'network']);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const source = new HttpSource(URL_);
    const read = source.read(0, 10);
    read.catch(() => {});
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 5; j++) await new Promise((r) => setImmediate(r));
      t.mock.timers.tick(1000);
    }
    await assert.rejects(read, (err: KError) => err.errno === E.IO && err.unfetched === true && /cannot fetch .*: fetch failed$/.test(err.message));
    // A file of the image whose contents are loaded when read: EIO, marked as what it could not load was.
    const fs = new MemFs({ openDevice: () => assert.fail(), openFifo: () => assert.fail() });
    for (const [thrown, unfetched] of [[await read.catch((e) => e), true], [new KError(E.IO, 'corrupt'), undefined], [new Error('odd'), undefined]] as const) {
      const file = new MemFile(fs, 0o644);
      file.setLazy(10, () => Promise.reject(thrown));
      await assert.rejects(Promise.resolve(file.readAsync(0, 10)), (err: KError) => err.errno === E.IO && err.unfetched === unfetched);
    }
  });

  it('fails at once, without trying again, when the image changed, is not there or the response is not the range', async (t) => {
    const source = new HttpSource(URL_);
    serve(t, [{ etag: '"v1"' }]);
    await source.read(0, 10);
    for (const answer of [{ etag: '"v2"' }, 404, 416, 200] as Answer[]) {
      const fetch = serve(t, [answer, { etag: '"v1"' }]);
      const started = performance.now();
      await assert.rejects(source.read(10, 10), (err: KError) => err.errno === E.IO);
      assert.equal(fetch.mock.callCount(), 1, JSON.stringify(answer));
      assert.ok(performance.now() - started < 90);
    }
  });

  it('stops trying once the box stops', async (t) => {
    const fetch = serve(t, [503, 503, 503, 503]);
    const stop = new AbortController();
    const source = new HttpSource(URL_, stop.signal);
    const started = performance.now();
    const read = assert.rejects(source.read(0, 10), /EIO: .*HTTP 503; the box stopped$/);
    setTimeout(() => stop.abort(), 150);
    await read;
    assert.ok(performance.now() - started < 1000);
    assert.equal(fetch.mock.callCount(), 2);
  });

  it('keeps other reads going while one waits to try again', async (t) => {
    serve(t, ['network', { etag: '"v1"' }]);
    const source = new HttpSource(URL_);
    let slowDone = false;
    const slow = source.read(0, 10).then(() => (slowDone = true));
    await new Promise((r) => setTimeout(r, 20));
    // The first request of `slow` failed and it waits 100 ms to try again: this read is answered meanwhile.
    const started = performance.now();
    assert.deepEqual(await source.read(1000, 10), file.slice(1000, 1010));
    assert.ok(performance.now() - started < 60 && !slowDone);
    await slow;
  });
});
