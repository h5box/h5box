import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { before, describe, it, type TestContext } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { pinnedHeadKey, prefetchImageHead } from '../../src/shared/image-head.ts';
import { MemFile, MemFs } from '../../src/kernel/fs/memfs.ts';
import {
  BlobSource,
  BytesSource,
  HEAD_PROBE,
  HEADER_SIZE,
  HttpSource,
  crc32,
  decodeHeader,
  encodeHeader,
  encodeImage,
  indexCheck,
  openImage,
  openImageUrl,
  unpackChunkInline,
  type ChunkUnpacker,
  type ImageCache,
  type ImageEntry,
  type ImageSource,
  type OpenedImage,
} from '../../src/kernel/fs/image.ts';
import { createChunkCodec } from '../../src/kernel/packer.web.ts';
import { buildImage, type ImageSpecEntry } from '../../tools/mkimage.mjs';
import { V010_PLAIN, asOldVersion, chunkOf, digestOf, forgeCrc, imageServer, indexOf, sha256 } from './image-forge.ts';

const CHUNK = 4096;
/** Before any test replaces it (a test that mocks it twice restores the first mock only). */
const realFetch = globalThis.fetch;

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

  it('pinned open verifies header+index with a single SHA-256 while still rejecting tampered bytes', async () => {
    const { image, sha256: digest } = build();
    const orig = crypto.subtle.digest.bind(crypto.subtle);
    let calls = 0;
    crypto.subtle.digest = ((alg: AlgorithmIdentifier, data: BufferSource) => {
      calls++;
      return orig(alg, data);
    }) as typeof crypto.subtle.digest;
    try {
      const opened = await openImage(new BytesSource(image), { sha256: digest });
      assert.equal(opened.sha256, digest);
      assert.equal(calls, 1, 'pinned decodeHead hashes header+index once, skipping redundant indexCheck');

      // Flipping a byte in the index still fails with EIO under pinned verification.
      const tampered = image.slice();
      tampered[HEADER_SIZE + 2] ^= 0xff;
      await rejectsWith(openImage(new BytesSource(tampered), { sha256: digest }), E.IO);
    } finally {
      crypto.subtle.digest = orig;
    }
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
      // With the cache as well, which keeps the header and index of a pinned image (below) only after one was read from the server.
      for (const k of [...cache.entries.keys()]) if (k.includes('/pinned/')) cache.entries.delete(k);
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

describe('an image whose first request the page made (prefetchImageHead)', () => {
  before(() => void (globalThis.fetch = realFetch));
  const read = async (image: OpenedImage, path: string): Promise<Uint8Array> => {
    const e = flatten(image.root).get(path)!;
    return image.reader.read(e.o!, e.s!);
  };
  const served = async () => {
    const server = await imageServer();
    const real = build();
    server.serve(real.image);
    return { server, real };
  };

  it('asks for what the kernel would, and the kernel opens from it without a request of its own', async () => {
    const { server, real } = await served();
    try {
      const first = (await prefetchImageHead(server.url))!;
      assert.equal(first.bytes.length, Math.min(HEAD_PROBE, real.image.length));
      assert.equal(server.sent.responses, 1);
      for (const sha256 of [undefined, real.sha256]) {
        const image = await openImageUrl(server.url, { first, sha256 });
        assert.equal(server.sent.responses, 1, 'no request for the header and index');
        assert.equal(image.sha256, real.sha256);
        assert.deepEqual(await read(image, '/bin/tool'), noise(3, 900));
        // What is read next is checked against the page's answer: the same ETag and length.
        assert.ok(server.sent.responses > 1);
        server.sent.responses = 1;
      }
      // What came with the first request of the data region is used as if the kernel had read it.
      const image = await openImageUrl(server.url, { first });
      server.sent.responses = 0;
      assert.deepEqual(await read(image, '/a/pad.bin'), noise(11, PAD));
      assert.equal(server.sent.responses, 1, 'the chunks after the first read only');
    } finally {
      await server.close();
    }
  });

  it('reads the rest of an index longer than the first read, as before', async () => {
    const server = await imageServer();
    try {
      const entries = Array.from({ length: 20_000 }, (_, i): ImageSpecEntry => ({ path: `/files/${sha256(String(i)).slice(0, 32)}`, data: String(i) }));
      const big = buildImage({ entries, chunkSize: CHUNK, mtime: 1_000_000 });
      assert.ok(decodeHeader(big.image).dataOffset > HEAD_PROBE);
      server.serve(big.image);
      const first = (await prefetchImageHead(server.url))!;
      const image = await openImageUrl(server.url, { first, sha256: big.sha256 });
      assert.equal(server.sent.responses, 2, 'the prefetch and the rest of the index');
      assert.equal(image.sha256, big.sha256);
    } finally {
      await server.close();
    }
  });

  it('judges it as it would its own answer: one that does not pass is dropped and the kernel reads the image itself', async () => {
    const { server, real } = await served();
    try {
      const good = (await prefetchImageHead(server.url))!;
      const evil = build(sampleEntries().map((e) => (e.path === '/bin/tool' ? { ...e, data: 'echo owned\n' } : e)));
      const flipped = Uint8Array.from(good.bytes);
      flipped[HEADER_SIZE + 5] ^= 1;
      const short = good.bytes.subarray(0, good.bytes.length - 1);
      const cases: [string, typeof good][] = [
        ['no Content-Range', { ...good, range: null }],
        ['another offset', { ...good, range: `bytes 1-${good.bytes.length}/${real.image.length}` }],
        ['a body shorter than its range', { ...good, bytes: short }],
        ['a total that is not the file (the header says more)', { ...good, range: `bytes 0-${good.bytes.length - 1}/${real.image.length + 1}` }],
        ['an index with a byte changed', { ...good, bytes: flipped }],
        ['not an image', { ...good, bytes: new Uint8Array(good.bytes.length).fill(7) }],
        ["another image's header and index", { ...good, bytes: evil.image.subarray(0, good.bytes.length) }],
      ];
      for (const [what, first] of cases) {
        for (const sha256 of [undefined, real.sha256]) {
          const before = server.sent.responses;
          const image = await openImageUrl(server.url, { first, sha256 });
          assert.equal(server.sent.responses, before + 1, `${what}: one request of the kernel's own`);
          assert.equal(image.sha256, real.sha256, what);
          assert.deepEqual(await read(image, '/bin/tool'), noise(3, 900), what);
        }
      }
    } finally {
      await server.close();
    }
  });

  it('checks the digest of the page\'s bytes as of any: another image there fails nothing, the pinned one is what is read', async () => {
    const { server, real } = await served();
    try {
      const evil = build(sampleEntries().map((e) => (e.path === '/bin/tool' ? { ...e, data: 'echo owned\n' } : e)));
      const first = { bytes: Uint8Array.from(evil.image), etag: null, range: `bytes 0-${evil.image.length - 1}/${evil.image.length}` };
      const image = await openImageUrl(server.url, { first, sha256: real.sha256 });
      assert.equal(image.sha256, real.sha256);
      assert.deepEqual(await read(image, '/bin/tool'), noise(3, 900));
      // The server's image is not the pinned one: as without the page's bytes, EIO saying both.
      server.serve(evil.image);
      await assert.rejects(
        openImageUrl(server.url, { first: (await prefetchImageHead(server.url))!, sha256: real.sha256 }),
        (err) => err instanceof KError && err.errno === E.IO && err.message.includes(`is ${evil.sha256}, not ${real.sha256} as given`),
      );
      // A malformed digest is EINVAL whatever the page brought.
      await rejectsWith(openImageUrl(server.url, { first: (await prefetchImageHead(server.url))!, sha256: 'abc' }), E.INVAL);
    } finally {
      await server.close();
    }
  });

  it('keeps the ETag of the page\'s answer: a later read that finds another one fails as for a file that changed', async () => {
    const { server } = await served();
    try {
      const first = (await prefetchImageHead(server.url))!;
      const image = await openImageUrl(server.url, { first: { ...first, etag: '"someone else"' } });
      await assert.rejects(read(image, '/big/text.txt'), /EIO: .*changed on the server; reload/);
      // And the file it brought is the file: the same ETag as the server's gives reads that pass.
      const same = await openImageUrl(server.url, { first });
      assert.deepEqual(await read(same, '/big/noise.bin'), noise(7, CHUNK * 3 + 7));
    } finally {
      await server.close();
    }
  });

  it('brings nothing from a server that does not answer a range with 206, or does not answer', async () => {
    const plain = http.createServer((_req, res) => res.end(new Uint8Array(1000)));
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
    try {
      assert.equal(await prefetchImageHead(`http://127.0.0.1:${(plain.address() as AddressInfo).port}/x`), null);
    } finally {
      await new Promise<void>((resolve) => plain.close(() => resolve()));
    }
    assert.equal(await prefetchImageHead('http://127.0.0.1:1/x'), null);
  });

  it('adopt() takes a first answer only when nothing of it is wrong, and leaves the source as it was otherwise', () => {
    const source = new HttpSource('http://example.invalid/image.h5img');
    const body = new Uint8Array(100);
    assert.throws(() => source.adopt({ bytes: body, etag: '"a"', range: 'bytes 0-98/200' }), /short response/);
    assert.deepEqual([source.size, source.etag, source.bytes], [null, null, 0]);
    assert.deepEqual(source.adopt({ bytes: body, etag: '"a"', range: 'bytes 0-99/200' }), body);
    assert.deepEqual([source.size, source.etag, source.bytes, source.requests], [200, '"a"', 100, 0]);
  });
});

describe('an image whose data starts with the files a boot reads (buildImage `first`)', () => {
  const entries = (): ImageSpecEntry[] => [
    { path: '/bin/sh', data: noise(1, 3000) },
    { path: '/bin/ls', data: noise(2, 2000) },
    { path: '/usr/share/applications/b.desktop', data: 'B\n' },
    { path: '/usr/share/applications/a.desktop', data: 'A\n' },
    { path: '/usr/share/icons/a.svg', data: '<svg/>' },
    { path: '/usr/share/icons/sub/dup.svg', data: 'A\n' },
    { path: '/zz/last', data: noise(3, 500) },
  ];
  const offsets = (image: Uint8Array): Map<string, number> => {
    const out = new Map<string, number>();
    for (const [path, e] of flatten(indexOf(image).root)) if (e.o !== undefined) out.set(path, e.o);
    return out;
  };

  it('lays the paths out first, in the order given, a directory as the tree would; the rest follows as before', () => {
    const plain = build(entries());
    const led = build(entries());
    assert.deepEqual(plain.image, led.image, 'no `first`: the same image');
    const first = buildImage({ entries: entries(), chunkSize: CHUNK, mtime: 1_000_000, first: ['/usr/share/icons', '/usr/share/applications', '/zz/last'] });
    const at = offsets(first.image);
    // icons: a.svg, then sub/dup.svg ("A\n"); applications: a.desktop (its "A\n" is stored already), b.desktop; then /zz/last.
    assert.deepEqual(
      ['/usr/share/icons/a.svg', '/usr/share/icons/sub/dup.svg', '/usr/share/applications/a.desktop', '/usr/share/applications/b.desktop', '/zz/last'].map((p) => at.get(p)),
      [0, 6, 6, 8, 10],
    );
    assert.equal(indexOf(first.image).warm, 510);
    // The rest in the tree's order, after them.
    const rest = [...at].filter(([p]) => p.startsWith('/bin/')).map(([, o]) => o);
    assert.deepEqual(rest.sort((a, b) => a - b), [510, 510 + 2000]);
    assert.equal(indexOf(plain.image).warm, undefined);
    assert.equal(first.size, plain.size);
    assert.equal(first.stored, plain.stored);
  });

  it('is the same image every time, and every file reads back whole', async () => {
    const options = { entries: entries(), chunkSize: CHUNK, mtime: 1_000_000, first: ['/zz/last', '/usr/share/applications'] };
    const a = buildImage(options);
    const b = buildImage({ ...options, entries: entries() });
    assert.deepEqual(a.image, b.image);
    assert.equal(a.sha256, b.sha256);
    const opened = await openImage(new BytesSource(a.image), { sha256: a.sha256 });
    assert.equal(opened.warm, 504);
    for (const [path, e] of flatten(opened.root)) {
      if (e.s === undefined) continue;
      const want = entries().find((x) => x.path === path)!;
      assert.deepEqual(await opened.reader.read(e.o!, e.s), bytesOf(want.data), path);
    }
  });

  it('refuses a path the image does not have, and an index whose warm length is not within the content', async () => {
    assert.throws(() => buildImage({ entries: entries(), first: ['/nope'] }), /first: \/nope is not in the image/);
    const real = build(entries());
    const index = indexOf(real.image);
    const stored = new Uint8Array(index.chunks.reduce((n, c) => n + c[0], 0));
    assert.equal((await openImage(new BytesSource(await craft({ ...index, warm: index.size }, stored)))).warm, index.size);
    for (const warm of [-1, 1.5, '7', index.size + 1]) {
      await rejectsWith(openImage(new BytesSource(await craft({ ...index, warm }, stored))), E.INVAL);
    }
  });
});

describe('the header and index of an image pinned by a digest, kept in the cache', () => {
  before(() => void (globalThis.fetch = realFetch));
  const read = async (image: OpenedImage, path: string): Promise<Uint8Array> => {
    const e = flatten(image.root).get(path)!;
    return image.reader.read(e.o!, e.s!);
  };
  const served = async () => {
    const server = await imageServer();
    const real = build();
    server.serve(real.image);
    const cache = memoryCache();
    const head = real.image.subarray(0, decodeHeader(real.image).dataOffset);
    return { server, real, cache, head, key: pinnedHeadKey(server.url, real.sha256) };
  };
  const open = (server: { url: string }, cache: ReturnType<typeof memoryCache>, sha256?: string) => openImageUrl(server.url, { cache, sha256 });

  it('keeps them after one is read from the server, and the next open asks the server for nothing', async () => {
    const { server, real, cache, head, key } = await served();
    try {
      const first = await open(server, cache, real.sha256);
      await settled();
      assert.deepEqual(cache.entries.get(key), head, 'the header and index as they were, under the digest and the URL');
      assert.deepEqual(cache.headers.get(key), {}, 'and nothing with them');
      const asked = server.sent.responses;
      const again = await open(server, cache, real.sha256);
      assert.equal(server.sent.responses, asked, 'no request for the header and index');
      assert.equal(again.sha256, real.sha256);
      assert.equal(again.reader.id, first.reader.id);
      // What it reads next is the server's, checked against the index: one request for the chunk.
      assert.deepEqual(await read(again, '/bin/tool'), noise(3, 900));
      assert.ok(server.sent.responses > asked);
      // Another digest, or another URL, is another key.
      assert.notEqual(pinnedHeadKey(server.url, 'f'.repeat(64)), key);
      assert.notEqual(pinnedHeadKey(`${server.url}2`, real.sha256), key);
    } finally {
      await server.close();
    }
  });

  it('without a digest keeps nothing of them, and asks the server every time, as before', async () => {
    const { server, cache } = await served();
    try {
      await open(server, cache);
      await settled();
      assert.ok(![...cache.entries.keys()].some((k) => k.includes('/pinned/')));
      const asked = server.sent.responses;
      await open(server, cache);
      assert.ok(server.sent.responses > asked);
    } finally {
      await server.close();
    }
  });

  it('uses what the cache has only once its SHA-256 is the digest: anything else is dropped, and the server is asked', async () => {
    const { server, real, cache, head, key } = await served();
    try {
      await open(server, cache, real.sha256);
      await settled();
      const evil = build(sampleEntries().map((e) => (e.path === '/bin/tool' ? { ...e, data: 'echo owned\n' } : e)));
      const flipped = Uint8Array.from(head);
      flipped[HEADER_SIZE + 3] ^= 1;
      const cases: [string, Uint8Array][] = [
        ["another image's header and index", evil.image.subarray(0, decodeHeader(evil.image).dataOffset)],
        ['a changed byte in the index', flipped],
        ['a truncated index', head.subarray(0, head.length - 1)],
        ['bytes that are no image', new Uint8Array(head.length).fill(7)],
        ['nothing', new Uint8Array(0)],
      ];
      for (const [what, bytes] of cases) {
        cache.entries.set(key, bytes);
        const asked = server.sent.responses;
        const image = await open(server, cache, real.sha256);
        assert.ok(server.sent.responses > asked, `${what}: asked the server`);
        assert.equal(image.sha256, real.sha256, what);
        assert.deepEqual(await read(image, '/bin/tool'), noise(3, 900), what);
        await settled();
        assert.deepEqual(cache.entries.get(key), head, `${what}: put right again`);
      }
    } finally {
      await server.close();
    }
  });

  it('a server whose file is another one fails the reads that follow, as for a file that changed on it', async () => {
    const { server, real, cache, key } = await served();
    try {
      await open(server, cache, real.sha256);
      await settled();
      // A file of another length: the first chunk asked for says so.
      const other = build([...sampleEntries(), { path: '/tmp/more', data: noise(5, 777) }]);
      server.serve(other.image);
      const image = await open(server, cache, real.sha256);
      await assert.rejects(read(image, '/bin/tool'), (err) => err instanceof KError && err.errno === E.IO && /changed on the server; reload$/.test(err.message));
      // The same length, other bytes where the file is: its chunk is not the one the index names.
      const same = new Uint8Array(real.image);
      for (let i = decodeHeader(real.image).dataOffset; i < same.length; i++) same[i] ^= 1;
      server.serve(same);
      const again = await open(server, cache, real.sha256);
      await assert.rejects(read(again, '/bin/tool'), (err) => err instanceof KError && err.errno === E.IO && /image chunk \d+ is corrupt/.test(err.message));
      // What a script of the origin puts beside them counts for nothing: the image opens and reads as before.
      server.serve(real.image);
      cache.headers.set(key, { 'x-image-size': '1', 'x-image-etag': '"forged"' });
      const asked = server.sent.responses;
      const forged = await open(server, cache, real.sha256);
      assert.equal(server.sent.responses, asked, 'from the cache');
      assert.deepEqual(await read(forged, '/bin/tool'), noise(3, 900));
    } finally {
      await server.close();
    }
  });

  it('once the image at the URL is another one, what was kept under the digest of the one before goes', async () => {
    const { server, real, cache, key } = await served();
    try {
      await open(server, cache, real.sha256);
      await settled();
      assert.ok(cache.entries.has(key));
      const next = build([...sampleEntries(), { path: '/tmp/more', data: noise(5, 777) }]);
      server.serve(next.image);
      await open(server, cache, next.sha256);
      await settled();
      await settled();
      assert.ok(!cache.entries.has(key), 'the header and index of the image before');
      assert.ok(cache.entries.has(pinnedHeadKey(server.url, next.sha256)), 'those of the image there now');
    } finally {
      await server.close();
    }
  });

  it('the page asks for the first request of such an image only when the cache lacks them', async () => {
    const { server, real, cache, head, key } = await served();
    const was = Object.getOwnPropertyDescriptor(globalThis, 'caches');
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => cache } });
    try {
      assert.ok(await prefetchImageHead(server.url, real.sha256), 'not in the cache: the request is made');
      assert.equal(server.sent.responses, 1);
      cache.entries.set(key, head);
      const kept = await prefetchImageHead(server.url, real.sha256);
      assert.equal(kept?.kept, true, 'in it: read from cache without a network request');
      assert.deepEqual(kept?.bytes, head);
      assert.equal(server.sent.responses, 1);
      // Opening with the prefetched kept head succeeds with zero network requests, and tampered bytes still fall back.
      const opened = await openImageUrl(server.url, { cache, sha256: real.sha256, first: kept });
      assert.equal(opened.sha256, real.sha256);
      assert.equal(server.sent.responses, 1);
      const bad = head.slice();
      bad[bad.length - 1] ^= 0xff;
      const recovered = await openImageUrl(server.url, { cache, sha256: real.sha256, first: { ...kept!, bytes: bad } });
      assert.equal(recovered.sha256, real.sha256);
      assert.equal(server.sent.responses, 2);
      assert.ok(await prefetchImageHead(server.url), 'no digest: as before');
      assert.equal(server.sent.responses, 3);
    } finally {
      if (was) Object.defineProperty(globalThis, 'caches', was);
      else delete (globalThis as { caches?: unknown }).caches;
      await server.close();
    }
  });

  it('yields macrotasks during large multi-chunk reads from source and persistent cache', async () => {
    const payload = prose(3, CHUNK * 400);
    const expected = bytesOf(payload);
    const built = buildImage({ entries: [{ path: '/big.txt', data: payload }], chunkSize: CHUNK, mtime: 1_000_000 });
    const cache = memoryCache();
    let yields = 0;
    const yieldTurn = (): Promise<void> => {
      yields++;
      return new Promise((resolve) => setImmediate(resolve));
    };

    const server = await imageServer();
    server.serve(built.image);
    try {
      const cold = await openImageUrl(server.url, { cache, yieldTurn });
      const entry = flatten(cold.root).get('/big.txt')!;
      const gotCold = await cold.reader.read(entry.o!, entry.s!);
      assert.deepEqual(gotCold, expected);
      assert.ok(yields > 0, `expected yieldTurn during cold multi-chunk decode, got ${yields}`);

      await settled();
      const yieldsBeforeWarm = yields;
      const warm = await openImageUrl(server.url, { cache, yieldTurn });
      const gotWarm = await warm.reader.read(entry.o!, entry.s!);
      assert.deepEqual(gotWarm, expected);
      assert.equal(warm.reader.stats.fetched, 0, 'all chunks from cache');
      assert.ok(yields > yieldsBeforeWarm, `expected yieldTurn during cached multi-chunk decode, got ${yields - yieldsBeforeWarm}`);
    } finally {
      await server.close();
    }
  });
});

describe('parallel unpack, streaming Range, and deferred cache writes', () => {
  before(() => void (globalThis.fetch = realFetch));

  it('unpacks multiple chunks concurrently via ChunkUnpacker while preserving LRU order and deferred cache writes', async () => {
    const payload = prose(5, CHUNK * 12 + 37);
    const expected = bytesOf(payload);
    const built = buildImage({ entries: [{ path: '/big.txt', data: payload }], chunkSize: CHUNK, mtime: 1_000_000 });
    const cache = memoryCache();
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    let putDuringRead = 0;
    let reading = false;
    const origPut = cache.put;
    cache.put = async (req, res) => {
      if (reading) putDuringRead++;
      return origPut(req, res);
    };
    const unpack: ChunkUnpacker = async (stored, rawLength, sum) => {
      calls++;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      // Deliberately complete earlier chunks slower so out-of-order completion is exercised.
      await new Promise((r) => setTimeout(r, (15 - (calls % 15)) * 1));
      const res = await unpackChunkInline(stored, rawLength, sum);
      inFlight--;
      return res;
    };

    const source = new BytesSource(built.image);
    const opened = await openImage(source, { cache, cacheBase: 'https://example.test/img.h5img', memoryBudget: 2 * CHUNK, unpack });
    const entry = flatten(opened.root).get('/big.txt')!;
    reading = true;
    const got = await opened.reader.read(entry.o!, entry.s!);
    reading = false;
    assert.deepEqual(got, expected);
    assert.ok(maxInFlight >= 4, `expected concurrent unpacks, got maxInFlight=${maxInFlight}`);
    assert.equal(putDuringRead, 0, 'cache.put is deferred until active read completes');

    // LRU order stays ascending despite out-of-order unpack completion: the last chunk stays resident.
    const reqsBefore = source.requests;
    await opened.reader.read(entry.o! + entry.s! - 1, 1);
    assert.equal(source.requests, reqsBefore, 'last chunk stays in memory LRU');

    await settled();
    assert.equal(cache.entries.size, opened.reader.stats.fetched, 'deferred cache puts flushed after read');

    // Warm read also runs through parallel unpack and hits cache with zero source requests.
    maxInFlight = 0;
    const warmSource = new BytesSource(built.image);
    const warm = await openImage(warmSource, { cache, cacheBase: 'https://example.test/img.h5img', unpack });
    assert.deepEqual(await warm.reader.read(entry.o!, entry.s!), expected);
    assert.equal(warmSource.requests, 1, 'warm read only fetched header/index');
    assert.equal(warm.reader.stats.cached, opened.reader.stats.fetched);
    assert.ok(maxInFlight >= 4, `expected concurrent cached unpacks, got maxInFlight=${maxInFlight}`);
  });

  it('rejects corrupt, wrong-size, and undecodable chunks on the parallel unpack path and refetches tampered cached chunks', async () => {
    const payload = prose(9, CHUNK * 6 + 19);
    const expected = bytesOf(payload);
    const built = buildImage({ entries: [{ path: '/f.txt', data: payload }], chunkSize: CHUNK, mtime: 1_000_000 });
    const entry = flatten(indexOf(built.image).root).get('/f.txt')!;

    // 1. Corrupt byte on remote source -> EIO and never cached.
    const damaged = built.image.slice();
    const { dataOffset } = decodeHeader(built.image);
    damaged[dataOffset + 12] ^= 0xff;
    const cacheBad = memoryCache();
    const openedBad = await openImage(new BytesSource(damaged), {
      cache: cacheBad,
      cacheBase: 'https://example.test/bad.h5img',
      unpack: unpackChunkInline,
    });
    await assert.rejects(openedBad.reader.read(entry.o!, entry.s!), (err) => err instanceof KError && err.errno === E.IO && /image chunk 0 is corrupt/.test(err.message));
    await settled();
    assert.equal(cacheBad.entries.has(`https://example.test/.h5box-image/${built.id}/0`), false, 'corrupt chunk is not cached');

    // 2. Wrong size and decompress failure reported by ChunkUnpacker -> EIO with matching message.
    for (const [reason, pattern] of [
      ['size', /has the wrong size/],
      ['decompress', /does not decompress/],
    ] as const) {
      const opened = await openImage(new BytesSource(built.image), {
        unpack: async () => ({ ok: false, reason }),
      });
      await assert.rejects(opened.reader.read(entry.o!, entry.s!), (err) => err instanceof KError && err.errno === E.IO && pattern.test(err.message));
    }

    // 3. Tampered cached chunk -> discarded, warned, and refetched cleanly through parallel unpack.
    const cache = memoryCache();
    const first = await openImage(new BytesSource(built.image), { cache, cacheBase: 'https://example.test/ok.h5img', unpack: unpackChunkInline });
    assert.deepEqual(await first.reader.read(entry.o!, entry.s!), expected);
    await settled();
    const key = `https://example.test/.h5box-image/${built.id}/2`;
    cache.entries.get(key)![0] ^= 0x55;
    const warnings: string[] = [];
    const second = await openImage(new BytesSource(built.image), {
      cache,
      cacheBase: 'https://example.test/ok.h5img',
      unpack: unpackChunkInline,
      warn: (m) => warnings.push(m),
    });
    assert.deepEqual(await second.reader.read(entry.o!, entry.s!), expected);
    assert.equal(second.reader.stats.discarded, 1);
    assert.equal(second.reader.stats.fetched, 1);
    assert.match(warnings.join('\n'), /chunk 2 in the cache does not match/);
  });

  it('streams Range responses piece by piece, resumes after a mid-stream drop, and aborts on corrupt chunks', async (t) => {
    const payload = noise(13, CHUNK * 10 + 111);
    const built = buildImage({
      entries: [
        { path: '/a/pad.bin', data: noise(21, PAD) },
        { path: '/z/stream.bin', data: payload },
      ],
      chunkSize: CHUNK,
      mtime: 1_000_000,
    });
    const entry = flatten(indexOf(built.image).root).get('/z/stream.bin')!;
    const headEnd = decodeHeader(built.image).dataOffset;
    const img = built.image;

    // Serve Range responses split into tiny 700-byte pieces, dropping mid-body once on the first data Range.
    let droppedOnce = false;
    let rangeCalls = 0;
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const range = (init.headers as Record<string, string>).Range;
      const [, a, bRaw] = /^bytes=(\d+)-(\d+)$/.exec(range)!.map(Number);
      const b = Math.min(bRaw, img.length - 1);
      const slice = img.subarray(a, b + 1);
      const headers = { 'Content-Range': `bytes ${a}-${b}/${img.length}`, ETag: '"stream-v1"' };
      if (a === 0) return new Response(slice.slice(), { status: 206, headers });
      rangeCalls++;
      const shouldDrop = !droppedOnce && a >= headEnd;
      if (shouldDrop) droppedOnce = true;
      let off = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (shouldDrop && off >= 2100) {
            controller.error(new TypeError('connection reset'));
            return;
          }
          if (off >= slice.length) {
            controller.close();
            return;
          }
          const next = Math.min(off + 700, slice.length);
          controller.enqueue(slice.slice(off, next));
          off = next;
        },
      });
      return new Response(body, { status: 206, headers });
    });

    const opened = await openImageUrl('http://stream.test/img.h5img', { unpack: unpackChunkInline });
    const got = await opened.reader.read(entry.o!, entry.s!);
    assert.deepEqual(got, payload);
    assert.equal(droppedOnce, true, 'exercised mid-stream drop');
    assert.equal(rangeCalls, 2, 'resumed the remaining tail in one retry request');

    // Corrupt chunk early in a streamed Range cancels the stream without fetching the tail.
    const damaged = img.slice();
    const firstChunk = Math.floor(entry.o! / CHUNK);
    let dataPos = headEnd;
    for (let i = 0; i < firstChunk; i++) dataPos += indexOf(img).chunks[i][0];
    damaged[dataPos + 10] ^= 0xff;
    let cancelled = false;
    let pulls = 0;
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const range = (init.headers as Record<string, string>).Range;
      const [, a, bRaw] = /^bytes=(\d+)-(\d+)$/.exec(range)!.map(Number);
      const b = Math.min(bRaw, damaged.length - 1);
      const slice = damaged.subarray(a, b + 1);
      const headers = { 'Content-Range': `bytes ${a}-${b}/${damaged.length}`, ETag: '"stream-v2"' };
      if (a === 0) return new Response(slice.slice(), { status: 206, headers });
      let off = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          pulls++;
          if (off >= slice.length) {
            controller.close();
            return;
          }
          // Pause briefly after the first chunk so its SHA-256 rejection arrives before the rest streams.
          if (off >= CHUNK) await new Promise((r) => setTimeout(r, 20));
          const next = Math.min(off + CHUNK, slice.length);
          controller.enqueue(slice.slice(off, next));
          off = next;
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 206, headers });
    });

    const bad = await openImageUrl('http://stream.test/bad.h5img', { unpack: unpackChunkInline });
    await assert.rejects(bad.reader.read(entry.o!, entry.s!), (err) => err instanceof KError && err.errno === E.IO && /is corrupt/.test(err.message));
    assert.equal(cancelled, true, 'corrupt chunk cancelled remaining stream');
    assert.ok(pulls < 10, `expected early abort before streaming all chunks, got ${pulls} pulls`);
  });

  it('caches large files as compressed stripes verified per chunk and refetches tampered or truncated stripes', async () => {
    // 1.5 MiB with 128 KiB chunks -> 12 chunks (>= STRIPE_MIN_CHUNKS and >= STRIPE_MIN_BYTES) -> 1 stripe.
    const bigChunk = 128 * 1024;
    const payload = new Uint8Array(bigChunk * 12);
    payload.set(bytesOf(prose(7, bigChunk * 6)), 0);
    payload.set(noise(17, bigChunk * 6), bigChunk * 6);
    const built = buildImage({ entries: [{ path: '/app.wasm', data: payload }], chunkSize: bigChunk, mtime: 1_000_000 });
    const entry = flatten(indexOf(built.image).root).get('/app.wasm')!;

    const cache = memoryCache();
    let matches = 0;
    const origMatch = cache.match;
    cache.match = async (req) => {
      matches++;
      return origMatch(req);
    };
    const base = 'https://example.test/desktop.h5img';
    const cold = await openImage(new BytesSource(built.image), { cache, cacheBase: base, unpack: unpackChunkInline });
    assert.deepEqual(await cold.reader.read(entry.o!, entry.s!), payload);
    await settled();
    const stripeKeys = [...cache.entries.keys()].filter((k) => k.includes(`/${built.id}/s/`));
    assert.equal(stripeKeys.length, 1, `expected 1 stripe entry, got ${JSON.stringify([...cache.entries.keys()])}`);
    assert.equal(cache.entries.size, 1, 'no per-chunk duplicates written for full stripe');

    // Warm read hits the single stripe in 1 cache.match with zero data source requests.
    matches = 0;
    const warmSource = new BytesSource(built.image);
    const warm = await openImage(warmSource, { cache, cacheBase: base, unpack: unpackChunkInline });
    assert.deepEqual(await warm.reader.read(entry.o!, entry.s!), payload);
    assert.equal(matches, 1, 'single Cache API lookup for the entire stripe');
    assert.equal(warmSource.requests, 1, 'header/index only');
    assert.equal(warm.reader.stats.cached, 12);
    assert.equal(warm.reader.stats.fetched, 0);

    // Tamper 1 byte inside chunk 7 (an incompressible chunk inside the stripe): per-chunk SHA-256 must catch it.
    const stripeKey = stripeKeys[0];
    const saved = cache.entries.get(stripeKey)!.slice();
    const tampered = saved.slice();
    let chunk7Off = 0;
    for (let i = 0; i < 7; i++) chunk7Off += indexOf(built.image).chunks[i][0];
    tampered[chunk7Off + 32] ^= 0xff;
    cache.entries.set(stripeKey, tampered);

    const warnings: string[] = [];
    const refetchSource = new BytesSource(built.image);
    const afterTamper = await openImage(refetchSource, {
      cache,
      cacheBase: base,
      unpack: unpackChunkInline,
      warn: (m) => warnings.push(m),
    });
    assert.deepEqual(await afterTamper.reader.read(entry.o!, entry.s!), payload);
    assert.equal(afterTamper.reader.stats.discarded, 1);
    assert.equal(afterTamper.reader.stats.cached, 11);
    assert.equal(afterTamper.reader.stats.fetched, 1, 'only the tampered chunk was refetched');
    assert.match(warnings.join('\n'), /chunk 7 in the cache does not match/);
    await settled();
    assert.deepEqual(cache.entries.get(stripeKey), saved, 'clean stripe restored after refetch');

    // Truncated stripe in Cache API -> discarded, warned, and refetched in full.
    cache.entries.set(stripeKey, saved.subarray(0, 100));
    warnings.length = 0;
    const afterTrunc = await openImage(new BytesSource(built.image), {
      cache,
      cacheBase: base,
      unpack: unpackChunkInline,
      warn: (m) => warnings.push(m),
    });
    assert.deepEqual(await afterTrunc.reader.read(entry.o!, entry.s!), payload);
    assert.equal(afterTrunc.reader.stats.discarded, 1);
    assert.equal(afterTrunc.reader.stats.fetched, 12);
    assert.match(warnings.join('\n'), /chunk 0 in the cache does not match/);
  });

  it('persists shared boundary chunks of a stripe so adjacent files opened in reverse order stay 0-fetch warm', async () => {
    // Two large files sharing a mid-chunk boundary (chunk 8): file A warms stripe s/0-8 plus boundary chunk 8,
    // then file B (chunks 8..16) only fetches 9..16 in the same session. A fresh reader opening B first must hit 0 fetches.
    const bigChunk = 128 * 1024;
    const dataA = noise(41, bigChunk * 8 + 40_000);
    const dataB = noise(42, bigChunk * 8 + 40_000);
    const built = buildImage({
      entries: [
        { path: '/a.bin', data: dataA },
        { path: '/b.bin', data: dataB },
      ],
      chunkSize: bigChunk,
      mtime: 1_000_000,
    });
    const tree = flatten(indexOf(built.image).root);
    const a = tree.get('/a.bin')!;
    const b = tree.get('/b.bin')!;
    assert.equal(Math.floor((a.o! + a.s! - 1) / bigChunk), Math.floor(b.o! / bigChunk), 'files share boundary chunk');

    const cache = memoryCache();
    const base = 'https://example.test/boundary.h5img';
    const cold = await openImage(new BytesSource(built.image), { cache, cacheBase: base, unpack: unpackChunkInline });
    assert.deepEqual(await cold.reader.read(a.o!, a.s!), dataA);
    assert.deepEqual(await cold.reader.read(b.o!, b.s!), dataB);
    await settled();

    // Fresh reader opens B before A: boundary chunk 8 must come from persistent cache, zero source reads for data.
    const warmSource = new BytesSource(built.image);
    const warm = await openImage(warmSource, { cache, cacheBase: base, unpack: unpackChunkInline });
    assert.deepEqual(await warm.reader.read(b.o!, b.s!), dataB);
    assert.equal(warmSource.requests, 1, 'header/index only');
    assert.equal(warm.reader.stats.fetched, 0);
    await settled();
    assert.ok([...cache.entries.keys()].some((k) => k.includes(`/${built.id}/s/8-16`)), 'B stripe promoted after warm hit');
  });

  it('colocates requested directories contiguously after warm without pulling them into warm', () => {
    const dupA = noise(31, CHUNK * 2 + 100);
    const dupB = noise(32, CHUNK * 2 + 100);
    const gap = noise(33, CHUNK * 2);
    const entries: ImageSpecEntry[] = [
      { path: '/lead/a.txt', data: 'warm\n' },
      // Alphabetically before /usr/share/fonts, with a third file separating dupA and dupB.
      { path: '/usr/lib/py/fonts/A.ttf', data: dupA },
      { path: '/usr/lib/py/fonts/B-gap.ttf', data: gap },
      { path: '/usr/lib/py/fonts/C.ttf', data: dupB },
      { path: '/usr/share/fonts/dejavu/A.ttf', data: dupA },
      { path: '/usr/share/fonts/dejavu/C.ttf', data: dupB },
    ];
    const plain = buildImage({ entries, chunkSize: CHUNK, mtime: 1_000_000, first: ['/lead'] });
    const coloc = buildImage({ entries, chunkSize: CHUNK, mtime: 1_000_000, first: ['/lead'], colocate: ['/usr/share/fonts', '/no/such'] });
    assert.equal(indexOf(coloc.image).warm, indexOf(plain.image).warm, 'colocate does not expand warm');
    assert.equal(coloc.stored, plain.stored, 'deduplication stays identical');
    const plainTree = flatten(indexOf(plain.image).root);
    const colocTree = flatten(indexOf(coloc.image).root);
    const plainA = plainTree.get('/usr/share/fonts/dejavu/A.ttf')!;
    const plainC = plainTree.get('/usr/share/fonts/dejavu/C.ttf')!;
    assert.ok(plainC.o! > plainA.o! + plainA.s!, 'without colocate, gap file sits between dejavu fonts');
    const colocA = colocTree.get('/usr/share/fonts/dejavu/A.ttf')!;
    const colocC = colocTree.get('/usr/share/fonts/dejavu/C.ttf')!;
    assert.equal(colocC.o!, colocA.o! + colocA.s!, 'with colocate, dejavu fonts are contiguous');
  });

  it('createChunkCodec().close() rejects in-flight jobs, prevents respawning workers, and revokes leaked blob URLs on worker init error', async () => {
    const origWorker = globalThis.Worker;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let created = 0;
    let terminated = 0;
    let posted = 0;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let failCtor = false;

    class FakeWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      constructor(_url: string | URL, _opts?: WorkerOptions) {
        if (failCtor) throw new Error('blocked by CSP');
        created++;
      }
      postMessage(_msg: unknown, _transfer?: Transferable[]): void {
        posted++;
      }
      terminate(): void {
        terminated++;
      }
    }

    URL.createObjectURL = () => {
      const u = `blob:fake-${createdUrls.length + 1}`;
      createdUrls.push(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revokedUrls.push(u);
    };
    (globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;

    const within = <T>(p: Promise<T>, ms = 200): Promise<T> => {
      let timer: ReturnType<typeof setTimeout>;
      return Promise.race([
        p,
        new Promise<T>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`promise hung for ${ms} ms`)), ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };

    try {
      const codec = createChunkCodec(2);
      const big = new Uint8Array(70_000);
      const inFlightUnpack = codec.unpackChunk(big, big.length, sha256(big), false);
      const inFlightPack = codec.packChunk(new Uint8Array(1024));
      assert.equal(created, 2);
      assert.equal(posted, 2);
      assert.equal(terminated, 0);

      codec.close();
      await assert.rejects(within(inFlightUnpack), (err) => err instanceof KError && err.errno === E.IO && /closed/.test(err.message));
      await assert.rejects(within(inFlightPack), (err) => err instanceof KError && err.errno === E.IO && /closed/.test(err.message));
      assert.equal(terminated, 2, 'all active workers terminated on close');
      assert.deepEqual(revokedUrls, createdUrls, 'blob URL revoked on close');

      // Calling unpackChunk/packChunk after close must reject immediately without spawning new workers or URLs.
      const workersAfterClose = created;
      const urlsAfterClose = createdUrls.length;
      await assert.rejects(within(codec.unpackChunk(big, big.length, sha256(big), false)), (err) => err instanceof KError && err.errno === E.IO && /closed/.test(err.message));
      await assert.rejects(within(codec.packChunk(new Uint8Array(1024))), (err) => err instanceof KError && err.errno === E.IO && /closed/.test(err.message));
      assert.equal(created, workersAfterClose, 'no worker spawned after close');
      assert.equal(createdUrls.length, urlsAfterClose, 'no blob URL created after close');

      // Initial Worker constructor failure (e.g. CSP blocking blob:) immediately revokes the created URL and falls back inline.
      failCtor = true;
      const codecCsp = createChunkCodec(2);
      const raw = bytesOf('inline fallback payload');
      const res = await codecCsp.unpackChunk(raw, raw.length, sha256(raw), false);
      assert.equal(res.ok, true);
      assert.deepEqual(revokedUrls, createdUrls, 'blob URL revoked immediately when initial Worker construction throws');
      codecCsp.close();
    } finally {
      (globalThis as unknown as { Worker: unknown }).Worker = origWorker;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('HttpSource.readStream() forwards AbortSignal to fetch and does not retry non-KError thrown by onPiece or ChunkUnpacker', async (t) => {
    // 1. Stalled fetch cancels immediately when AbortController aborts (signal forwarded to fetch, 0 retries).
    const stop = new AbortController();
    let abortCalls = 0;
    let sawSignal = false;
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      abortCalls++;
      sawSignal = init?.signal === stop.signal;
      return await new Promise<Response>((_resolve, reject) => {
        if (!init?.signal) {
          setTimeout(() => reject(new Error('fetch never received AbortSignal')), 150);
          return;
        }
        const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
        if (init.signal.aborted) onAbort();
        else init.signal.addEventListener('abort', onAbort, { once: true });
      });
    });
    const abortSource = new HttpSource('http://stream-abort.test/img.h5img', stop.signal);
    const abortStart = performance.now();
    const abortPromise = abortSource.readStream(0, 1024, () => {});
    setTimeout(() => stop.abort(), 15);
    await assert.rejects(abortPromise, (err: KError) => err instanceof KError && err.errno === E.IO && err.unfetched !== true);
    assert.equal(sawSignal, true, 'fetch received HttpSource AbortSignal');
    assert.equal(abortCalls, 1, 'aborted stream is not retried');
    assert.ok(performance.now() - abortStart < 500, 'aborted promptly without waiting for retry backoff');

    // 2. Non-KError thrown by onPiece cancels the stream immediately with zero retries.
    let pieceCalls = 0;
    let streamCancelled = false;
    t.mock.method(globalThis, 'fetch', async () => {
      pieceCalls++;
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new Uint8Array(64));
          } else {
            controller.enqueue(new Uint8Array(64));
          }
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-127/128', ETag: '"cb-v1"' },
      });
    });
    const cbSource = new HttpSource('http://stream-cb.test/img.h5img');
    const cbStart = performance.now();
    await assert.rejects(
      cbSource.readStream(0, 128, () => {
        throw new Error('consumer failure');
      }),
      /consumer failure/,
    );
    assert.equal(pieceCalls, 1, 'non-KError from onPiece is not retried');
    assert.equal(streamCancelled, true, 'response stream cancelled when onPiece throws');
    assert.ok(performance.now() - cbStart < 90, 'rejected immediately without retry delay');

    // 3. Non-KError rejection from ChunkUnpacker on parallel streaming path fails once as EIO without retrying HTTP Range.
    const built = buildImage({
      entries: [
        { path: '/a/pad.bin', data: noise(3, PAD) },
        { path: '/z/data.bin', data: noise(4, CHUNK * 4) },
      ],
      chunkSize: CHUNK,
      mtime: 1_000_000,
    });
    const entry = flatten(indexOf(built.image).root).get('/z/data.bin')!;
    const img = built.image;
    let dataRangeCalls = 0;
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const range = (init.headers as Record<string, string>).Range;
      const [, a, bRaw] = /^bytes=(\d+)-(\d+)$/.exec(range)!.map(Number);
      const b = Math.min(bRaw, img.length - 1);
      const slice = img.subarray(a, b + 1);
      const headers = { 'Content-Range': `bytes ${a}-${b}/${img.length}`, ETag: '"unpack-err"' };
      if (a === 0) return new Response(slice.slice(), { status: 206, headers });
      dataRangeCalls++;
      let off = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (off >= slice.length) {
            controller.close();
            return;
          }
          if (off >= CHUNK) await new Promise((r) => setTimeout(r, 10));
          const next = Math.min(off + CHUNK, slice.length);
          controller.enqueue(slice.slice(off, next));
          off = next;
        },
      });
      return new Response(body, { status: 206, headers });
    });
    const opened = await openImageUrl('http://stream-unpack.test/img.h5img', {
      unpack: async () => {
        throw new TypeError('subtle digest boom');
      },
    });
    const uStart = performance.now();
    await assert.rejects(opened.reader.read(entry.o!, entry.s!), (err) => err instanceof KError && err.errno === E.IO && /subtle digest boom/.test(err.message));
    assert.equal(dataRangeCalls, 1, 'non-KError from ChunkUnpacker did not trigger Range retries');
    assert.ok(performance.now() - uStart < 150, 'failed fast without retry backoff');
  });

  it('splits large incompressible stripes within ChunkCache pending byte limit instead of silently dropping them', async () => {
    // 14 uncompressed 4 MiB chunks = 56 MiB (> 48 MiB ChunkCache pending cap, <= 256 MAX_STRIPE_CHUNKS).
    const bigChunk = 4 << 20;
    const count = 14;
    const total = bigChunk * count;
    const pieces: Uint8Array[] = [];
    for (let i = 0; i < count; i++) {
      const buf = new Uint8Array(bigChunk);
      buf.fill((i + 1) & 0xff);
      buf[0] = i;
      buf[bigChunk - 1] = 255 - i;
      pieces.push(buf);
    }
    const root: ImageEntry = {
      n: '',
      m: A.S_IFDIR | 0o755,
      t: 1_000_000,
      c: [{ n: 'large.bin', m: A.S_IFREG | 0o644, t: 1_000_000, s: total, o: 0 }],
    };
    const encoded = await encodeImage(root, pieces, { compress: false, chunkSize: bigChunk });
    const cache = memoryCache();
    const base = 'https://example.test/large-stripe.h5img';

    // Cold read: stripes must be capped <= 32 MiB so ChunkCache does not silently drop them.
    const cold = await openImage(new BlobSource(encoded.blob), {
      cache,
      cacheBase: base,
      memoryBudget: bigChunk,
      unpack: unpackChunkInline,
    });
    const gotCold = await cold.reader.read(0, total);
    assert.equal(gotCold.length, total);
    assert.equal(gotCold[0], 0);
    assert.equal(gotCold[total - 1], 255 - (count - 1));
    await settled();

    const stripes1 = [...cache.entries.entries()].filter(([k]) => k.includes(`/${encoded.id}/s/`));
    assert.ok(stripes1.length >= 1, 'large incompressible file must persist split stripes instead of dropping all');
    for (const [k, bytes] of stripes1) {
      assert.ok(bytes.byteLength <= 32 << 20, `stripe ${k} exceeds 32 MiB cap: ${bytes.byteLength}`);
    }

    // Second read hits persisted stripe(s) and caches the remaining split stripe; third read is 100% cached (0 fetched).
    const second = await openImage(new BlobSource(encoded.blob), {
      cache,
      cacheBase: base,
      memoryBudget: bigChunk,
      unpack: unpackChunkInline,
    });
    await second.reader.read(0, total);
    assert.ok(second.reader.stats.cached > 0, `expected cached chunks on second read, got ${second.reader.stats.cached}`);
    await settled();

    const thirdSource = new BlobSource(encoded.blob);
    const third = await openImage(thirdSource, {
      cache,
      cacheBase: base,
      memoryBudget: bigChunk,
      unpack: unpackChunkInline,
    });
    const gotThird = await third.reader.read(0, total);
    assert.equal(gotThird[0], 0);
    assert.equal(gotThird[total - 1], 255 - (count - 1));
    assert.equal(third.reader.stats.fetched, 0, 'all split stripes hit persistent cache with 0 source fetches');
    assert.equal(third.reader.stats.cached, count);
    assert.equal(thirdSource.requests, 1, 'header/index only on warm read');
  });

  it('aborts lingering runs on multi-run load failure without deleting a subsequent reader pending entry', async () => {
    // Pad beyond HEAD_PROBE so /z/six.bin chunks are fetched from source rather than satisfied by readHead's prefix.
    const padBytes = Math.ceil(PAD / CHUNK) * CHUNK;
    const payload = noise(55, CHUNK * 6);
    const built = buildImage({
      entries: [
        { path: '/a/pad.bin', data: noise(54, padBytes) },
        { path: '/z/six.bin', data: payload },
      ],
      chunkSize: CHUNK,
      mtime: 1_000_000,
    });
    const entry = flatten(indexOf(built.image).root).get('/z/six.bin')!;
    const idx = indexOf(built.image);
    const { dataOffset } = decodeHeader(built.image);
    const firstChunk = Math.floor(entry.o! / CHUNK);
    assert.equal(entry.o! % CHUNK, 0, 'six.bin starts on a chunk boundary');

    // Pre-cache chunk (firstChunk + 2) so reading all 6 chunks splits remote fetches into two concurrent runs:
    // runA = [firstChunk, firstChunk + 1] and runB = [firstChunk + 3, firstChunk + 4, firstChunk + 5].
    const cache = memoryCache();
    const base = 'https://example.test/multirun.h5img';
    cache.entries.set(`https://example.test/.h5box-image/${built.id}/${firstChunk + 2}`, chunkOf(built.image, firstChunk + 2));

    let chunk3Start = dataOffset;
    for (let i = 0; i < firstChunk + 3; i++) chunk3Start += idx.chunks[i][0];
    let chunk3Reads = 0;
    const baseSource = new BytesSource(built.image);
    const source: ImageSource = {
      get size() {
        return baseSource.size;
      },
      get requests() {
        return baseSource.requests;
      },
      get bytes() {
        return baseSource.bytes;
      },
      async read(offset: number, length: number): Promise<Uint8Array> {
        if (offset === chunk3Start) chunk3Reads++;
        return baseSource.read(offset, length);
      },
    };

    const gateB = Promise.withResolvers<void>();
    const gateNew = Promise.withResolvers<void>();
    const enteredB = Promise.withResolvers<void>();
    const enteredNew = Promise.withResolvers<void>();
    const sum0 = idx.chunks[firstChunk][1] as string;
    const sum3 = idx.chunks[firstChunk + 3][1] as string;
    let chunk3Unpacks = 0;

    const unpack: ChunkUnpacker = async (stored, rawLength, sum) => {
      if (sum === sum0) {
        // Wait until runB is actively in-flight inside unpack before failing runA.
        await enteredB.promise;
        return { ok: false, reason: 'corrupt' };
      }
      if (sum === sum3) {
        chunk3Unpacks++;
        if (chunk3Unpacks === 1) {
          enteredB.resolve();
          await gateB.promise;
        } else if (chunk3Unpacks === 2) {
          enteredNew.resolve();
          await gateNew.promise;
        }
      }
      return unpackChunkInline(stored, rawLength, sum);
    };

    // memoryBudget: 0 ensures remember() does not hide a mistakenly deleted pending entry.
    const opened = await openImage(source, { cache, cacheBase: base, memoryBudget: 0, unpack });

    // Start p1 covering all 6 chunks: runB pauses at gateB, then runA fails and rejects p1.
    const p1 = opened.reader.read(entry.o!, entry.s!);
    await assert.rejects(p1, (err) => err instanceof KError && err.errno === E.IO && new RegExp(`chunk ${firstChunk} is corrupt`).test(err.message));

    // Immediately start a new reader p2 for chunk (firstChunk + 3); it installs a new pending entry and pauses at gateNew.
    const p2 = opened.reader.read(entry.o! + CHUNK * 3, CHUNK);
    await enteredNew.promise;
    assert.equal(chunk3Reads, 2, 'runB and p2 each read chunk +3 once');

    // Release the lingering runB from failed p1: it must NOT delete p2 pending entry or bump fetched stats.
    gateB.resolve();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(opened.reader.stats.fetched, 0, 'aborted lingering run did not settle or count chunks');

    // While p2 is still pending, p3 must coalesce onto p2 pending entry rather than issuing a duplicate source read.
    const p3 = opened.reader.read(entry.o! + CHUNK * 3, CHUNK);
    await new Promise((r) => setImmediate(r));
    assert.equal(chunk3Reads, 2, 'p3 coalesced onto p2 pending entry (not deleted by lingering runB)');

    gateNew.resolve();
    const [got2, got3] = await Promise.all([p2, p3]);
    assert.deepEqual(got2, payload.subarray(CHUNK * 3, CHUNK * 4));
    assert.deepEqual(got3, payload.subarray(CHUNK * 3, CHUNK * 4));
    assert.equal(chunk3Reads, 2);
  });
});
