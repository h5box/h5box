// The shared test image cache (image-cache.ts): what its key reads, how big it may grow, and what stays out of it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CACHE_MAX_BYTES, cachedRootfsImage, keyInputs, pruneCache } from './image-cache.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The repository files `entry` imports statically, it included, read from the text: a second way to the graph. */
function staticImports(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const text = fs.readFileSync(path.join(root, entry), 'utf8');
  for (const [, spec] of text.matchAll(/^\s*(?:import|export)\s(?:[^'"`;]*?\sfrom\s)?['"](\.{1,2}\/[^'"]+)['"]/gm)) {
    staticImports(path.posix.normalize(path.posix.join(path.posix.dirname(entry), spec)), seen);
  }
  return seen;
}

describe('the test image cache key', () => {
  it('reads every repository file the image builders import statically, the image format among them, and no dynamic import', async () => {
    const inputs = await keyInputs();
    const graph = new Set([...staticImports('tools/mkimage.mjs'), ...staticImports('tools/mkrootfs.mjs')]);
    assert.ok(graph.has('src/kernel/fs/image.ts'));
    assert.deepEqual(inputs, [...graph].sort());
    assert.ok(!inputs.includes('src/node/index.ts'), 'mkrootfs imports the kernel only dynamically');
  });
});

describe('the test image cache directory', () => {
  /** Images of 100 bytes each, used at the given seconds (their access time), and a file that is no image. */
  const fill = (used: Record<string, number>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-image-cache-'));
    for (const [name, t] of Object.entries(used)) {
      fs.writeFileSync(path.join(dir, name), Buffer.alloc(100));
      fs.utimesSync(path.join(dir, name), t, t);
    }
    fs.writeFileSync(path.join(dir, 'notes.txt'), Buffer.alloc(1000));
    return dir;
  };
  const left = (dir: string) => fs.readdirSync(dir).sort();

  it('holds 2 GiB of images unless H5BOX_TEST_IMAGE_CACHE_MB says otherwise: a full run uses about 0.9 GiB', { skip: process.env.H5BOX_TEST_IMAGE_CACHE_MB !== undefined && 'H5BOX_TEST_IMAGE_CACHE_MB is set' }, () => {
    assert.equal(CACHE_MAX_BYTES, 2 * 1024 ** 3);
  });

  it('drops the least recently used images until it is within the limit, other files left alone', () => {
    const dir = fill({ 'a.h5img': 4000, 'b.h5img': 1000, 'c.h5img': 3000, 'd.h5img': 2000 });
    try {
      pruneCache(dir, path.join(dir, 'a.h5img'), 250);
      assert.deepEqual(left(dir), ['a.h5img', 'c.h5img', 'notes.txt']);
      pruneCache(dir, path.join(dir, 'a.h5img'), 1000);
      assert.deepEqual(left(dir), ['a.h5img', 'c.h5img', 'notes.txt']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks an image used when it is hit (its access time, not its mtime), so that it goes after the ones not used since', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-image-cache-'));
    try {
      const first = await cachedRootfsImage({ label: 'small', cacheDir: dir });
      const [name] = left(dir);
      fs.utimesSync(path.join(dir, name), 1000, 1000);
      assert.deepEqual(await cachedRootfsImage({ label: 'small', cacheDir: dir }), first);
      assert.deepEqual(left(dir), [name]);
      const st = fs.statSync(path.join(dir, name));
      assert.ok(st.atimeMs > Date.now() - 60_000); // wall clock: a file's time
      assert.equal(Math.floor(st.mtimeMs), 1_000_000, 'its mtime to the millisecond, which the ETag of scripts/serve.mjs is made of, stays');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never puts its image over one another process put there while it made it: a page may be reading that one', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-image-cache-'));
    try {
      // Another lane or shard missed on the same key at the same time and published first, while this one wrote its file.
      const write = fs.writeFileSync;
      let theirs: fs.Stats | undefined;
      t.mock.method(fs, 'writeFileSync', (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...rest: []) => {
        write(file, data, ...rest);
        const tmp = typeof file === 'string' ? /^(.*)\.tmp\.[^/]+$/.exec(file) : null;
        if (tmp && !theirs) {
          write(`${tmp[1]}.h5img`, data);
          fs.utimesSync(`${tmp[1]}.h5img`, 1000, 1000);
          theirs = fs.statSync(`${tmp[1]}.h5img`);
        }
      });
      const image = await cachedRootfsImage({ label: 'small', cacheDir: dir });
      t.mock.restoreAll();
      assert.ok(theirs, 'the other process published');
      const [name, ...more] = left(dir);
      assert.deepEqual(more, [], 'one image, no file left behind');
      const st = fs.statSync(path.join(dir, name));
      assert.equal(st.ino, theirs.ino, 'the image there stays the one a page may be reading');
      assert.equal(st.mtimeMs, theirs.mtimeMs, 'and its mtime, the ETag of scripts/serve.mjs, with it');
      assert.deepEqual(new Uint8Array(fs.readFileSync(path.join(dir, name))), image);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the millisecond of an image's mtime when it is hit, whatever the fraction under it: the ETag is made of it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-image-cache-'));
    try {
      await cachedRootfsImage({ label: 'small', cacheDir: dir });
      const [name] = left(dir);
      // A file's own mtime has nanoseconds; this one, passed back through a Date, came out a millisecond earlier.
      fs.utimesSync(path.join(dir, name), 1000, 1795796386.7573);
      const before = Math.floor(fs.statSync(path.join(dir, name)).mtimeMs);
      await cachedRootfsImage({ label: 'small', cacheDir: dir });
      assert.equal(Math.floor(fs.statSync(path.join(dir, name)).mtimeMs), before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the images used lately over the limit: other lanes and shards may be reading them', () => {
    const now = Date.now() / 1000; // wall clock: files' times
    const dir = fill({ 'a.h5img': 1000, 'b.h5img': now - 60, 'c.h5img': now - 30 });
    try {
      pruneCache(dir, path.join(dir, 'c.h5img'), 50, 3_600_000);
      assert.deepEqual(left(dir), ['b.h5img', 'c.h5img', 'notes.txt']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the image just written, even the least recently used or over the limit alone', () => {
    const dir = fill({ 'a.h5img': 1000, 'b.h5img': 2000 });
    try {
      pruneCache(dir, path.join(dir, 'a.h5img'), 50);
      assert.deepEqual(left(dir), ['a.h5img', 'notes.txt']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('an image with application packages', () => {
  it("has each at /usr/share/h5box/apps/<id>, its files' contents in the key: a changed one is another image", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-image-cache-'));
    const pkg = path.join(dir, 'pkgs', 'org.example.app');
    try {
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'manifest.json'), '{"id":"org.example.app","name":"App","entry":"index.html"}');
      fs.writeFileSync(path.join(pkg, 'index.html'), 'one');
      const cacheDir = path.join(dir, 'cache');
      const opts = { label: 'pkg', cacheDir, packages: [pkg], fontCache: false };
      const first = await cachedRootfsImage(opts);
      assert.ok(Buffer.from(first).includes('{"id":"org.example.app"'), 'the manifest is in the image');
      await cachedRootfsImage(opts);
      const images = () => fs.readdirSync(cacheDir).filter((f) => f.endsWith('.h5img'));
      assert.equal(images().length, 1, 'the same package: the same image');
      fs.writeFileSync(path.join(pkg, 'index.html'), 'two');
      const second = await cachedRootfsImage(opts);
      assert.equal(images().length, 2, 'a file of it changed: another image');
      assert.ok(Buffer.from(second).includes('two') && !Buffer.from(second).equals(Buffer.from(first)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('an image whose font cache could not be made', () => {
  it('is used this once and never written into the cache', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-image-cache-'));
    try {
      // matplotlib's font manager without a python3 to run it: fontCacheEntries warns and adds nothing.
      const extraEntries = [{ path: '/usr/lib/python3.13/site-packages/matplotlib/font_manager.py', data: '' }];
      const warnings: string[] = [];
      const image = await cachedRootfsImage({ label: 'fontless', cacheDir: dir, extraEntries, onWarning: (w) => warnings.push(w) });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /^matplotlib: no font cache in the image/);
      assert.ok(image.byteLength > 0);
      assert.deepEqual(fs.readdirSync(dir), []);
      // The same image without asking for the font cache is cached.
      await cachedRootfsImage({ label: 'fontless', cacheDir: dir, extraEntries, fontCache: false, onWarning: (w) => warnings.push(w) });
      assert.equal(warnings.length, 1);
      assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.h5img')).length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
