// Shared uncompressed (level 0) test rootfs image cache, keyed by a SHA-256 digest of all inputs.
// Stored under node_modules/.cache/h5box-test-images/ so Node integration processes and browser
// lanes (including parallel containers under regress:docker) reuse the same prebuilt images
// without repeated zlib-9 compression or busybox/tar unpacking.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeImage, type ImageSpecEntry } from '../../tools/mkimage.mjs';
import { appFiles, fontCacheEntries, rootfsEntries } from '../../tools/mkrootfs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CACHE_DIR = path.join(root, 'node_modules/.cache/h5box-test-images');
const CACHE_VERSION = 'v1';
const STALE_MS = 24 * 60 * 60 * 1000;

export interface CachedImageOptions {
  /** Short prefix for the cache file name (e.g. "rootfs", "foot", "gl"). */
  label: string;
  appsDir?: string;
  programs?: string[];
  wheels?: string[];
  extra?: { from: string; to: string }[];
  extraEntries?: ImageSpecEntry[];
  /** Include matplotlib's font cache when matplotlib is in the image (default true). */
  fontCache?: boolean;
}

const inFlight = new Map<string, Promise<string>>();

function hashFile(h: ReturnType<typeof createHash>, tag: string, file: string): void {
  const data = fs.readFileSync(file);
  h.update(`${tag}\0${data.byteLength}\0`).update(data).update('\0');
}

function hashDir(h: ReturnType<typeof createHash>, tag: string, dir: string): void {
  const walk = (rel: string) => {
    const full = rel ? path.join(dir, rel) : dir;
    for (const e of fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const child = path.join(full, e.name);
      if (e.isDirectory()) {
        const st = fs.statSync(child);
        h.update(`dir:${tag}:${childRel}\0${st.mode & 0o7777}\0`);
        walk(childRel);
      } else if (e.isSymbolicLink()) {
        h.update(`sym:${tag}:${childRel}\0${fs.readlinkSync(child)}\0`);
      } else if (e.isFile()) {
        const st = fs.statSync(child);
        hashFile(h, `file:${tag}:${childRel}:${st.mode & 0o7777}`, child);
      }
    }
  };
  walk('');
}

function cacheKey(opts: CachedImageOptions): string {
  const h = createHash('sha256');
  h.update(`version:${CACHE_VERSION}\0level:0\0fontCache:${opts.fontCache !== false}\0`);
  h.update(`programs:${JSON.stringify(opts.programs ?? null)}\0wheels:${JSON.stringify(opts.wheels ?? [])}\0`);

  // Scripts that determine the image layout and contents.
  for (const rel of ['tools/mkrootfs.mjs', 'tools/mkimage.mjs', 'tools/userland.mjs', 'tools/wheels.mjs', 'src/nodejs/standins.cjs']) {
    const full = path.join(root, rel);
    if (fs.existsSync(full)) hashFile(h, `code:${rel}`, full);
  }

  // Bundled userland and C test programs included in every rootfs image.
  for (const rel of ['userland/bin/toolbox.wasm', 'userland/applets.json']) {
    const full = path.join(root, rel);
    if (fs.existsSync(full)) hashFile(h, `base:${rel}`, full);
  }
  const testsDir = path.join(root, 'tests/programs/bin');
  if (fs.existsSync(testsDir)) {
    for (const f of fs.readdirSync(testsDir).sort()) {
      if (f.endsWith('.wasm')) hashFile(h, `test:${f}`, path.join(testsDir, f));
    }
  }

  // Selected files from appsDir (programs, their desktop/icon assets, and wheels).
  if (opts.appsDir && fs.existsSync(opts.appsDir)) {
    const selected = opts.programs && opts.wheels?.length && !opts.programs.includes('python3') ? [...opts.programs, 'python3'] : opts.programs;
    const { files } = appFiles(opts.appsDir, selected);
    for (const [name, host] of files) {
      hashFile(h, `app:${name}`, host);
      if (name.endsWith('.wasm')) {
        const base = name.slice(0, -5);
        for (const ext of ['desktop', 'svg', 'png']) {
          const asset = path.join(opts.appsDir, `${base}.${ext}`);
          if (fs.existsSync(asset) && fs.statSync(asset).isFile()) hashFile(h, `asset:${base}.${ext}`, asset);
        }
      }
    }
    if (opts.wheels?.length) {
      const wheelsDir = path.join(opts.appsDir, 'wheels');
      if (fs.existsSync(wheelsDir)) {
        for (const f of fs.readdirSync(wheelsDir).sort()) {
          if (f.endsWith('.whl')) hashFile(h, `wheel:${f}`, path.join(wheelsDir, f));
        }
      }
    }
  }

  for (const ex of opts.extra ?? []) {
    h.update(`extra:${ex.to}\0`);
    hashDir(h, ex.to, ex.from);
  }

  for (const entry of opts.extraEntries ?? []) {
    h.update(`entry:${entry.path}\0${entry.type ?? 'file'}\0${entry.mode ?? ''}\0${entry.target ?? ''}\0`);
    if (entry.data !== undefined) {
      const buf = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
      h.update(`${buf.byteLength}\0`).update(buf).update('\0');
    } else if (entry.source !== undefined) {
      hashFile(h, `entrysrc:${entry.path}`, entry.source);
    }
  }

  return h.digest('hex').slice(0, 16);
}

/** Removes stale cache files for `label` older than 24 h relative to `freshFile`. */
function pruneOld(label: string, freshFile: string): void {
  try {
    const freshMtime = fs.statSync(freshFile).mtimeMs;
    const prefix = `${label}-`;
    for (const name of fs.readdirSync(CACHE_DIR)) {
      if (!name.startsWith(prefix) || !name.endsWith('.h5img')) continue;
      const full = path.join(CACHE_DIR, name);
      if (full === freshFile) continue;
      const st = fs.statSync(full, { throwIfNoEntry: false });
      if (st && freshMtime - st.mtimeMs > STALE_MS) fs.rmSync(full, { force: true });
    }
  } catch {}
}

/**
 * Returns the path to a cached uncompressed (level 0) rootfs image for `opts`, building it
 * atomically on a miss. Concurrent processes and threads safely share the same cache file.
 */
export async function cachedRootfsPath(opts: CachedImageOptions): Promise<string> {
  const key = `${opts.label}-${cacheKey(opts)}`;
  const cacheFile = path.join(CACHE_DIR, `${key}.h5img`);
  if (fs.existsSync(cacheFile)) return cacheFile;

  let pending = inFlight.get(key);
  if (!pending) {
    pending = (async () => {
      if (fs.existsSync(cacheFile)) return cacheFile;
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      const entries = await rootfsEntries({
        appsDir: opts.appsDir,
        programs: opts.programs,
        wheels: opts.wheels,
        extra: opts.extra,
      });
      if (opts.extraEntries?.length) entries.push(...opts.extraEntries);
      if (opts.fontCache !== false) entries.push(...(await fontCacheEntries(entries)));
      const tmp = path.join(CACHE_DIR, `${key}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
      try {
        writeImage(tmp, { entries, level: 0 });
        fs.renameSync(tmp, cacheFile);
        pruneOld(opts.label, cacheFile);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      return cacheFile;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}

/** Reads the cached uncompressed (level 0) rootfs image into memory. */
export async function cachedRootfsImage(opts: CachedImageOptions): Promise<Uint8Array> {
  const file = await cachedRootfsPath(opts);
  return new Uint8Array(fs.readFileSync(file));
}

/**
 * Ensures the cached uncompressed (level 0) rootfs image exists and symlinks it into
 * `demo/e2e-<label>-<rand>.h5img` for scripts/serve.mjs to serve. `cleanup()` removes only
 * the symlink, leaving the cached image for other browsers, shards and runs.
 */
export async function linkCachedImage(
  rootDir: string,
  label: string,
  opts: Omit<CachedImageOptions, 'label'>,
): Promise<{ image: string; name: string; cleanup: () => void }> {
  const target = await cachedRootfsPath({ label, ...opts });
  const name = `e2e-${label}-${randomBytes(4).toString('hex')}.h5img`;
  const image = `demo/${name}`;
  const full = path.join(rootDir, image);
  fs.symlinkSync(target, full);
  return { image, name, cleanup: () => fs.rmSync(full, { force: true }) };
}
