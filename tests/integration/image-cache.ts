// Shared uncompressed (level 0) test rootfs image cache, keyed by a SHA-256 digest of the
// resolved image entries (from rootfsEntries + extraEntries), the text of every repository file
// tools/mkimage.mjs and tools/mkrootfs.mjs import statically (keyInputs: the image format among
// them) and the cache schema version. Stored under node_modules/.cache/h5box-test-images/ so
// Node integration processes and browser lanes (including parallel containers under
// regress:docker) reuse the same prebuilt images without hand-listing inputs or repeating zlib-9
// compression and matplotlib font scans. An image once there is never replaced. A hit refreshes the file's access time; after a write the least
// recently used images go until the directory is within H5BOX_TEST_IMAGE_CACHE_MB (default 2048).

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { buildImage, writeImage, type ImageSpecEntry } from '../../tools/mkimage.mjs';
import { fontCacheEntries, rootfsEntries } from '../../tools/mkrootfs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CACHE_DIR = path.join(root, 'node_modules/.cache/h5box-test-images');
const CACHE_VERSION = 'v3';
const BUILDERS = ['tools/mkimage.mjs', 'tools/mkrootfs.mjs'];
/** The cache directory's size limit in bytes (H5BOX_TEST_IMAGE_CACHE_MB, default 2 GiB). */
export const CACHE_MAX_BYTES = Number(process.env.H5BOX_TEST_IMAGE_CACHE_MB || 2048) * 1024 * 1024;
/** Images used this recently stay over the limit: a run's other lanes and shards may be reading them (a full run's are near 1 GiB). */
const IN_USE_MS = 2 * 60 * 60 * 1000;

export interface CachedImageOptions {
  /** Short prefix for the cache file name (e.g. "rootfs", "foot", "gl"). */
  label: string;
  appsDir?: string;
  programs?: string[];
  wheels?: string[];
  /** Built application packages (dist/apps/<id>), each at /usr/share/h5box/apps/<id> (rootfsEntries `packages`). */
  packages?: string[];
  extra?: { from: string; to: string }[];
  extraEntries?: ImageSpecEntry[];
  /** Include matplotlib's font cache when matplotlib is in the image (default true). */
  fontCache?: boolean;
  /** Optional warning callback forwarded to rootfsEntries and fontCacheEntries. */
  onWarning?: (message: string) => void;
  /** Override the cache directory (defaults to node_modules/.cache/h5box-test-images). */
  cacheDir?: string;
}

type ResolvedImage = { cached: true; file: string } | { cached: false; bytes: Uint8Array };

const inFlight = new Map<string, Promise<ResolvedImage>>();

let inputs: Promise<string[]> | undefined;

/**
 * The repository files the image builders import statically (them included), repository-relative and sorted,
 * from esbuild's import graph: dynamic imports (mkrootfs runs a kernel through one) stay out, packages too.
 */
export function keyInputs(): Promise<string[]> {
  inputs ??= esbuild
    .build({
      entryPoints: BUILDERS,
      absWorkingDir: root,
      bundle: true,
      write: false,
      metafile: true,
      outdir: 'out',
      platform: 'node',
      format: 'esm',
      packages: 'external',
      logLevel: 'silent',
      plugins: [{ name: 'static-only', setup: (b) => b.onResolve({ filter: /.*/ }, (a) => (a.kind === 'dynamic-import' ? { path: a.path, external: true } : undefined)) }],
    })
    .then((r) => Object.keys(r.metafile.inputs).sort());
  return inputs;
}

/** Digests the resolved image entries, the files of keyInputs, mtime, fontCache flag and cache version. */
export function entriesDigest(entries: ImageSpecEntry[], mtime: number, fontCache: boolean, code: string[]): string {
  const h = createHash('sha256');
  h.update(`version:${CACHE_VERSION}\0level:0\0mtime:${mtime}\0fontCache:${fontCache}\0`);
  for (const rel of code) {
    const data = fs.readFileSync(path.join(root, rel));
    h.update(`code:${rel}\0${data.byteLength}\0`).update(data).update('\0');
  }
  for (const entry of entries) {
    h.update(
      `e:${entry.path}\0${entry.type ?? 'file'}\0${entry.mode ?? ''}\0${entry.uid ?? ''}\0${entry.gid ?? ''}\0${entry.mtime ?? ''}\0${entry.target ?? ''}\0${entry.rdev ?? ''}\0`,
    );
    if (entry.data !== undefined) {
      const buf = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
      h.update(`d:${buf.byteLength}\0`).update(buf).update('\0');
    } else if (entry.source !== undefined) {
      const buf = fs.readFileSync(entry.source);
      h.update(`s:${buf.byteLength}\0`).update(buf).update('\0');
    } else {
      h.update('n\0');
    }
  }
  return h.digest('hex').slice(0, 16);
}

/**
 * Marks a cached image as just used, for pruneCache: its access time only. Its mtime stays to the millisecond, for
 * scripts/serve.mjs makes the ETag of that, and a page still reading the image would take a new one for a changed image.
 * Set again as the middle of that millisecond: seconds in a double, as utimes takes them, lose the nanoseconds a written
 * file has, and its own mtime (or a Date of it) passed back can come out a millisecond earlier.
 */
function touch(file: string): void {
  try {
    fs.utimesSync(file, new Date(), (Math.floor(fs.statSync(file).mtimeMs) + 0.5) / 1000); // wall clock: a file's access time
  } catch {}
}

/**
 * Deletes the least recently used images (oldest access time first) of `cacheDir` until the images there take at most
 * `maxBytes`; `keep` (the one just written) and the images used in the last `inUseMs` stay whatever their size.
 */
export function pruneCache(cacheDir: string, keep: string, maxBytes = CACHE_MAX_BYTES, inUseMs = IN_USE_MS): void {
  const recent = Date.now() - inUseMs; // wall clock: against files' access times
  const names = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.h5img'));
  const images = names
    .map((name) => ({ file: path.join(cacheDir, name), st: fs.statSync(path.join(cacheDir, name), { throwIfNoEntry: false }) }))
    .filter((i) => i.st !== undefined)
    .sort((a, b) => a.st!.atimeMs - b.st!.atimeMs);
  let total = images.reduce((n, i) => n + i.st!.size, 0);
  for (const { file, st } of images) {
    if (total <= maxBytes || st!.atimeMs > recent) break;
    if (file === keep) continue;
    fs.rmSync(file, { force: true });
    total -= st!.size;
  }
}

/**
 * Puts the image written to `tmp` at `file`, unless another process (a lane, a shard that missed on the same key at the
 * same time) has put one there first: never over it, for a page may be reading that one, and scripts/serve.mjs makes
 * the ETag of its mtime (a new file of the same bytes is a changed image to the page: EIO).
 */
function publish(tmp: string, file: string): void {
  try {
    fs.linkSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
}

/**
 * Resolves `opts` to either a cached uncompressed `.h5img` on disk or one-off bytes in memory.
 * Builds entries via `rootfsEntries` first so the cache key reflects everything going into the
 * image; if `fontCacheEntries` emits a warning, the resulting image is returned for this call
 * only and never written into the shared cache.
 */
async function resolveImage(opts: CachedImageOptions): Promise<ResolvedImage> {
  const mtime = Number(process.env.SOURCE_DATE_EPOCH ?? 0) * 1000;
  const wantFontCache = opts.fontCache !== false;
  const cacheDir = opts.cacheDir ?? CACHE_DIR;
  const entries = await rootfsEntries({
    appsDir: opts.appsDir,
    programs: opts.programs,
    wheels: opts.wheels,
    packages: opts.packages,
    extra: opts.extra,
    onWarning: opts.onWarning,
  });
  if (opts.extraEntries?.length) entries.push(...opts.extraEntries);

  const key = `${opts.label}-${entriesDigest(entries, mtime, wantFontCache, await keyInputs())}`;
  const cacheFile = path.join(cacheDir, `${key}.h5img`);
  if (fs.existsSync(cacheFile)) {
    touch(cacheFile);
    return { cached: true, file: cacheFile };
  }

  const flightKey = `${cacheDir}\0${key}`;
  let pending = inFlight.get(flightKey);
  if (!pending) {
    pending = (async (): Promise<ResolvedImage> => {
      if (fs.existsSync(cacheFile)) return { cached: true, file: cacheFile };
      let fontWarned = false;
      if (wantFontCache) {
        const fontEntries = await fontCacheEntries(entries, {
          onWarning: (w) => {
            fontWarned = true;
            opts.onWarning?.(w);
          },
        });
        entries.push(...fontEntries);
      }
      if (fontWarned) {
        return { cached: false, bytes: buildImage({ entries, mtime, level: 0 }).image };
      }
      fs.mkdirSync(cacheDir, { recursive: true });
      const tmp = path.join(cacheDir, `${key}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
      try {
        writeImage(tmp, { entries, mtime, level: 0 });
        publish(tmp, cacheFile);
        pruneCache(cacheDir, cacheFile);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      return { cached: true, file: cacheFile };
    })().finally(() => inFlight.delete(flightKey));
    inFlight.set(flightKey, pending);
  }
  return pending;
}

/** Reads the cached uncompressed (level 0) rootfs image into memory. */
export async function cachedRootfsImage(opts: CachedImageOptions): Promise<Uint8Array> {
  const res = await resolveImage(opts);
  return res.cached ? new Uint8Array(fs.readFileSync(res.file)) : res.bytes;
}

/**
 * Ensures the cached uncompressed (level 0) rootfs image exists and symlinks it into
 * `demo/e2e-<label>-<rand>.h5img` for scripts/serve.mjs to serve (or writes it directly when
 * uncached, e.g. if font cache generation warned). `cleanup()` removes the `demo/` path,
 * leaving any shared cache file for other browsers, shards and runs.
 */
export async function linkCachedImage(
  rootDir: string,
  label: string,
  opts: Omit<CachedImageOptions, 'label'>,
): Promise<{ image: string; name: string; cleanup: () => void }> {
  const res = await resolveImage({ label, ...opts });
  const name = `e2e-${label}-${randomBytes(4).toString('hex')}.h5img`;
  const image = `demo/${name}`;
  const full = path.join(rootDir, image);
  if (res.cached) fs.symlinkSync(res.file, full);
  else fs.writeFileSync(full, res.bytes);
  return { image, name, cleanup: () => fs.rmSync(full, { force: true }) };
}
