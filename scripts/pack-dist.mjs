#!/usr/bin/env node
// Packs what a page needs to run boxes, as `npm run build` makes it, into two reproducible release
// archives that come out the same, byte for byte, from the same commit and the same dependencies:
//
//   h5box-dist-<version>.tar.gz       one directory, h5box-dist-<version>/: every runtime file the build
//                                     wrote to dist/ (no .map files; .js files keep their //# sourceMappingURL
//                                     comments for overlay debugging), LICENSE, NOTICE, LICENSES/ (the licence
//                                     texts NOTICE points to, whole), THIRD-PARTY-LICENSES.txt (the licences of
//                                     the npm packages bundled in them, read off dist/*.map before splitting)
//                                     and MANIFEST.json (version, commit, each file's size and sha256)
//   SHA256SUMS                        the main package's sha256 and each of its files' (h5box-dist-<version>/…),
//                                     as sha256sum writes them (passes `sha256sum -c` locally; on GitHub Release
//                                     where h5box-apps-* lines are appended, use `sha256sum -c --ignore-missing`
//                                     when verifying only the main package)
//   h5box-dist-<version>-maps.tar.gz  companion debug archive with the same top directory h5box-dist-<version>/:
//                                     all dist/*.map source maps, byte-identical LICENSE and NOTICE (Apache-2.0
//                                     standalone distribution) plus MANIFEST.maps.json (overlay-unpack into
//                                     the main directory for DevTools mapping without clobbering MANIFEST.json)
//   SHA256SUMS.maps                   the maps archive's sha256 and each of its files' (h5box-dist-<version>/…)
//
// Entries in name order, owned by 0:0, dated $SOURCE_DATE_EPOCH (else the commit's time); the gzip
// stream carries no time or name. docs/architecture.md (构建与发布件) says how to check a package.
//
// Usage: node scripts/pack-dist.mjs [--out <dir>] [--no-build]
//   --out <dir>    where to write (default release/)
//   --no-build     pack dist/ as it is instead of building it afresh (the browser tests do, after their build)

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { tar } from '../tools/tar.mjs';
import { packagesIn, thirdPartyLicenses } from './licenses.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The files under `dir`, as paths relative to it with /, in name order. */
function filesUnder(dir, at = '') {
  return fs
    .readdirSync(path.join(dir, at), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? filesUnder(dir, `${at}${e.name}/`) : [`${at}${e.name}`]))
    .sort();
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

/** The commit (with -dirty when tracked files differ from it) and its time, or nulls outside a git checkout. */
function commit() {
  try {
    const head = git('rev-parse', 'HEAD');
    return { id: git('status', '--porcelain', '--untracked-files=no') ? `${head}-dirty` : head, time: Number(git('log', '-1', '--format=%ct')) };
  } catch {
    return { id: null, time: 0 };
  }
}

/** The npm packages bundled in the files of `dist` (from their source maps): name -> the files they are in. */
function bundledPackages(dist, files) {
  const maps = files.filter((f) => f.endsWith('.map'));
  return packagesIn(maps.map((map) => [map.slice(0, -'.map'.length), JSON.parse(fs.readFileSync(path.join(dist, map), 'utf8')).sources]));
}

/** Writes one reproducible .tar.gz archive and its SHA256SUMS file into `out`. */
function writeArchive({ out, top, archiveName, sumsName, files, mtime }) {
  const names = [...files.keys()].sort();
  const archive = tar([{ path: top }, ...names.map((p) => ({ path: `${top}/${p}`, data: files.get(p) }))], { mtime });
  const gz = gzipSync(archive, { level: 9 });
  gz[9] = 3; // The OS byte of the gzip header: Unix, whichever system packed it.
  const pkg = path.join(out, archiveName);
  fs.writeFileSync(pkg, gz);
  const hash = sha256(gz);
  const sums = [`${hash}  ${archiveName}`, ...names.map((p) => `${sha256(files.get(p))}  ${top}/${p}`)];
  const sumsFile = path.join(out, sumsName);
  fs.writeFileSync(sumsFile, `${sums.join('\n')}\n`);
  return { package: pkg, sums: sumsFile, files: names.length, bytes: gz.length, sha256: hash };
}

/** Writes the runtime package, companion maps package and their SHA256SUMS into `out`. */
export function packDist({ out = path.join(root, 'release'), build = true } = {}) {
  const dist = path.join(root, 'dist');
  if (build) {
    // Afresh, so that dist/ holds what this build writes and nothing older.
    fs.rmSync(dist, { recursive: true, force: true });
    const r = spawnSync(process.execPath, [path.join(root, 'scripts/build.mjs')], { cwd: root, stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`the build failed (status ${r.status})`);
  }
  if (!fs.existsSync(path.join(dist, 'h5box.js'))) throw new Error('dist/ has no build in it: run npm run build');
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { id, time } = commit();
  const mtime = process.env.SOURCE_DATE_EPOCH !== undefined ? Number(process.env.SOURCE_DATE_EPOCH) : time;
  const top = `h5box-dist-${version}`;

  const built = filesUnder(dist);
  const runtimeBuilt = built.filter((f) => !f.endsWith('.map'));
  const mapBuilt = built.filter((f) => f.endsWith('.map'));
  if (!mapBuilt.length) throw new Error('dist/ has no source maps: licence scan and companion maps archive require them');
  const mapSet = new Set(mapBuilt);
  const missingMaps = runtimeBuilt.filter((f) => f.endsWith('.js') && !mapSet.has(`${f}.map`));
  if (missingMaps.length) throw new Error(`dist/ is missing source maps for: ${missingMaps.join(', ')}`);

  // Main runtime archive: runtime assets + licences + MANIFEST.json (no .map files).
  const files = new Map(runtimeBuilt.map((f) => [f, fs.readFileSync(path.join(dist, f))]));
  for (const f of ['LICENSE', 'NOTICE']) files.set(f, fs.readFileSync(path.join(root, f)));
  for (const f of fs.readdirSync(path.join(root, 'LICENSES')).sort()) {
    files.set(`LICENSES/${f}`, fs.readFileSync(path.join(root, 'LICENSES', f)));
  }
  // Licence gate still scans every dist/*.map before maps are routed to the companion archive.
  files.set('THIRD-PARTY-LICENSES.txt', Buffer.from(thirdPartyLicenses(bundledPackages(dist, built), 'The files of this package bundle the following npm packages (NOTICE says how each is used).')));
  const listed = [...files.keys()].sort().map((p) => ({ path: p, bytes: files.get(p).length, sha256: sha256(files.get(p)) }));
  files.set('MANIFEST.json', Buffer.from(`${JSON.stringify({ name: 'h5box-dist', version, commit: id, files: listed }, null, 2)}\n`));

  // Companion maps archive: all .map files + byte-identical LICENSE/NOTICE + MANIFEST.maps.json under the same top directory.
  const mapFiles = new Map(mapBuilt.map((f) => [f, fs.readFileSync(path.join(dist, f))]));
  for (const f of ['LICENSE', 'NOTICE']) mapFiles.set(f, files.get(f));
  const listedMaps = [...mapFiles.keys()].sort().map((p) => ({ path: p, bytes: mapFiles.get(p).length, sha256: sha256(mapFiles.get(p)) }));
  mapFiles.set('MANIFEST.maps.json', Buffer.from(`${JSON.stringify({ name: 'h5box-dist-maps', version, commit: id, files: listedMaps }, null, 2)}\n`));

  fs.mkdirSync(out, { recursive: true });
  const main = writeArchive({ out, top, archiveName: `${top}.tar.gz`, sumsName: 'SHA256SUMS', files, mtime });
  const maps = writeArchive({ out, top, archiveName: `${top}-maps.tar.gz`, sumsName: 'SHA256SUMS.maps', files: mapFiles, mtime });
  return { ...main, maps, commit: id };
}

if (import.meta.main) {
  let values;
  try {
    ({ values } = parseArgs({ options: { out: { type: 'string' }, 'no-build': { type: 'boolean' } } }));
  } catch (err) {
    console.error(`pack-dist: ${err.message}\nusage: node scripts/pack-dist.mjs [--out <dir>] [--no-build]`);
    process.exit(2);
  }
  try {
    const r = packDist({ out: values.out && path.resolve(values.out), build: !values['no-build'] });
    if (r.commit?.endsWith('-dirty')) console.error('pack-dist: warning: tracked files differ from the commit');
    const shown = (p) => (path.relative(process.cwd(), p).startsWith('..') ? p : path.relative(process.cwd(), p));
    console.log(`${shown(r.package)}: ${r.files} files, ${r.bytes} bytes, sha256 ${r.sha256}`);
    console.log(`${shown(r.sums)}: check with sha256sum -c (after unpacking it, for the files too)`);
    console.log(`${shown(r.maps.package)}: ${r.maps.files} files, ${r.maps.bytes} bytes, sha256 ${r.maps.sha256}`);
    console.log(`${shown(r.maps.sums)}: check with sha256sum -c (after unpacking it, for the files too)`);
  } catch (err) {
    console.error(`pack-dist: ${err.message}`);
    process.exit(1);
  }
}
