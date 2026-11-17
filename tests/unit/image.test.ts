import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import {
  BytesSource,
  HEAD_PROBE,
  HEADER_SIZE,
  decodeHeader,
  encodeHeader,
  openImage,
  type ImageCache,
  type ImageEntry,
} from '../../src/kernel/fs/image.ts';
import { buildImage, type ImageSpecEntry } from '../../tools/mkimage.mjs';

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

/** An image whose index is `index` as given (a string: as is), around `data`. */
function craft(index: unknown, data = new Uint8Array(0)): Uint8Array {
  const packed = deflateRawSync(typeof index === 'string' ? index : JSON.stringify(index));
  const header = encodeHeader({
    indexOffset: HEADER_SIZE,
    indexLength: packed.length,
    dataOffset: HEADER_SIZE + packed.length,
    dataLength: data.length,
  });
  return Buffer.concat([header, packed, data]);
}

/** A Cache API stand-in. */
function memoryCache(): ImageCache & { entries: Map<string, Uint8Array> } {
  const entries = new Map<string, Uint8Array>();
  const key = (req: RequestInfo | URL): string => (typeof req === 'string' ? req : req instanceof URL ? req.href : req.url);
  return {
    entries,
    match: async (req: RequestInfo | URL) => {
      const data = entries.get(key(req));
      return data ? new Response(data.slice()) : undefined;
    },
    put: async (req: RequestInfo | URL, res: Response) => {
      entries.set(key(req), new Uint8Array(await res.arrayBuffer()));
    },
    delete: async (req: RequestInfo | URL) => entries.delete(key(req)),
    keys: async () => [...entries.keys()].map((k) => new Request(k)),
  } as ImageCache & { entries: Map<string, Uint8Array> };
}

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
    // A short pad, so that the chunk table is short too: a changed digit of a chunk's CRC is only noticed
    // when the chunk is read, and the damage below is sampled across the whole index.
    const { image } = build(sampleEntries().map((e) => (e.path === '/a/pad.bin' ? { ...e, data: noise(11, 80_000) } : e)));
    const open = (bytes: Uint8Array) => openImage(new BytesSource(bytes));
    await rejectsWith(open(new TextEncoder().encode('<!doctype html>\n<p>not found</p>\n'.repeat(4))), E.INVAL);
    const version = image.slice();
    version[8] = 2;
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
    await openImage(new BytesSource(craft(good)));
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
    ];
    for (const [what, index] of bad) {
      await assert.rejects(openImage(new BytesSource(craft(index))), (err) => err instanceof KError && err.errno === E.INVAL, what);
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
