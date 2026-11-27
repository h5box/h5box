// Shared uncompressed (level 0) test rootfs image cache, keyed by a SHA-256 digest of the
// resolved image entries (from rootfsEntries + extraEntries), the text of every repository file
// tools/mkimage.mjs and tools/mkrootfs.mjs import statically (keyInputs: the image format among
// them) and the cache schema version. Stored under node_modules/.cache/h5box-test-images/ so
// Node integration processes and browser lanes (including parallel containers under
// regress:docker) reuse the same prebuilt images without hand-listing inputs or repeating zlib-9
// compression and matplotlib font scans.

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

/** Removes stale cache files for `label` older than 24 h relative to `freshFile`. */
function pruneOld(cacheDir: string, label: string, freshFile: string): void {
  try {
    const freshMtime = fs.statSync(freshFile).mtimeMs;
    const prefix = `${label}-`;
    for (const name of fs.readdirSync(cacheDir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.h5img')) continue;
      const full = path.join(cacheDir, name);
      if (full === freshFile) continue;
      const st = fs.statSync(full, { throwIfNoEntry: false });
      if (st && freshMtime - st.mtimeMs > STALE_MS) fs.rmSync(full, { force: true });
    }
  } catch {}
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
    extra: opts.extra,
    onWarning: opts.onWarning,
  });
  if (opts.extraEntries?.length) entries.push(...opts.extraEntries);

  const key = `${opts.label}-${entriesDigest(entries, mtime, wantFontCache, await keyInputs())}`;
  const cacheFile = path.join(cacheDir, `${key}.h5img`);
  if (fs.existsSync(cacheFile)) return { cached: true, file: cacheFile };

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
        fs.renameSync(tmp, cacheFile);
        pruneOld(cacheDir, opts.label, cacheFile);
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
