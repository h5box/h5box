#!/usr/bin/env node
// Packs what a page needs to run boxes, as `npm run build` makes it, into a release file that comes out
// the same, byte for byte, from the same commit and the same dependencies:
//
//   h5box-dist-<version>.tar.gz   one directory, h5box-dist-<version>/: every file the build wrote to
//                                 dist/ (h5box.js, agent.js, agent.desktop.js, lite.js, kernel.worker.js,
//                                 process.worker.js, lite.worker.js, frame.html, frame.js, portal.sw.js,
//                                 portal.capture.js, display.js, screen.js, shell.js, desktop.js, webwin.js,
//                                 display.worker.js, gpu.worker.js, gpu.webgpu.js, audio.js, audio.worklet.js,
//                                 portal.app.js and their source maps; apps/<id>/, the built-in application
//                                 packages, as an image takes them), LICENSE, NOTICE, LICENSES/ (the licence texts
//                                 NOTICE points to, whole), THIRD-PARTY-LICENSES.txt (the licences of
//                                 the npm packages bundled in them, read off the source maps) and
//                                 MANIFEST.json (version, commit, each file's size and sha256)
//   SHA256SUMS                    the package's sha256 and each of its files' (h5box-dist-<version>/…),
//                                 as sha256sum writes them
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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * npm packages that a bundled package carries inside its own build, where the source maps cannot see them
 * (react-file-manager's build has its dependencies in it, the icons of react-icons among them).
 */
const CARRIED = {
  'just-bash': ['re2js', 'ieee754'],
  '@cubone/react-file-manager': ['@babel/runtime', 'i18next', 'react-collapsed', 'react-icons', 'tiny-warning'],
};

/** The files under `dir`, as paths relative to it with /, in name order. */
function filesUnder(dir, at = '') {
  return fs
    .readdirSync(path.join(dir, at), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? filesUnder(dir, `${at}${e.name}/`) : [`${at}${e.name}`]))
    .sort();
}

/** Where package `name` is installed: node_modules/<name>, else in the node_modules of a package that carries it. */
function packageDir(name) {
  const carriers = Object.keys(CARRIED).filter((c) => CARRIED[c].includes(name));
  return [path.join(root, 'node_modules', name), ...carriers.map((c) => path.join(root, 'node_modules', c, 'node_modules', name))].find((d) => fs.existsSync(d)) ?? path.join(root, 'node_modules', name);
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
  const found = new Map();
  const add = (name, file) => found.set(name, new Set([...(found.get(name) ?? []), file]));
  for (const map of files.filter((f) => f.endsWith('.map'))) {
    for (const source of JSON.parse(fs.readFileSync(path.join(dist, map), 'utf8')).sources) {
      const at = source.lastIndexOf('node_modules/');
      if (at < 0) continue;
      const [scope, name] = source.slice(at + 'node_modules/'.length).split('/');
      const pkg = scope.startsWith('@') ? `${scope}/${name}` : scope;
      // What a package carries is in its code, not in its stylesheet.
      for (const p of [pkg, ...(map.endsWith('.css.map') ? [] : (CARRIED[pkg] ?? []))]) add(p, map.slice(0, -'.map'.length));
    }
  }
  return new Map([...found].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * THIRD-PARTY-LICENSES.txt: for each bundled package, its version, its licence, the files it is in and its
 * licence file as installed. Fails on a package without one, or one that NOTICE does not name.
 */
function thirdPartyLicenses(packages) {
  const notice = fs.readFileSync(path.join(root, 'NOTICE'), 'utf8');
  const parts = [
    'The files of this package bundle the following npm packages (NOTICE says how each is used).',
    'Each is under its own licence, whose text, as the package ships it, follows.',
  ];
  for (const [name, files] of packages) {
    const dir = packageDir(name);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const file = fs.readdirSync(dir).sort().find((f) => /^(licen[cs]e|copying)/i.test(f));
    if (!file) throw new Error(`${name} has no licence file in node_modules/${name}`);
    if (!notice.includes(name)) throw new Error(`NOTICE does not name ${name}, which ${[...files].join(', ')} bundle(s): add it there`);
    parts.push(
      '',
      '-'.repeat(78),
      `${name} ${meta.version} (${meta.license}), in ${[...files].join(', ')}`,
      '-'.repeat(78),
      '',
      fs.readFileSync(path.join(dir, file), 'utf8').trimEnd(),
    );
  }
  return `${parts.join('\n')}\n`;
}

/** Writes the package and SHA256SUMS into `out`; returns their paths and the package's figures. */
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
  const files = new Map(built.map((f) => [f, fs.readFileSync(path.join(dist, f))]));
  for (const f of ['LICENSE', 'NOTICE']) files.set(f, fs.readFileSync(path.join(root, f)));
  for (const f of fs.readdirSync(path.join(root, 'LICENSES')).sort()) {
    files.set(`LICENSES/${f}`, fs.readFileSync(path.join(root, 'LICENSES', f)));
  }
  files.set('THIRD-PARTY-LICENSES.txt', Buffer.from(thirdPartyLicenses(bundledPackages(dist, built))));
  const listed = [...files.keys()].sort().map((p) => ({ path: p, bytes: files.get(p).length, sha256: sha256(files.get(p)) }));
  files.set('MANIFEST.json', Buffer.from(`${JSON.stringify({ name: 'h5box-dist', version, commit: id, files: listed }, null, 2)}\n`));
  const names = [...files.keys()].sort();

  const archive = tar([{ path: top }, ...names.map((p) => ({ path: `${top}/${p}`, data: files.get(p) }))], { mtime });
  const gz = gzipSync(archive, { level: 9 });
  gz[9] = 3; // The OS byte of the gzip header: Unix, whichever system packed it.
  fs.mkdirSync(out, { recursive: true });
  const pkg = path.join(out, `${top}.tar.gz`);
  fs.writeFileSync(pkg, gz);
  const sums = [`${sha256(gz)}  ${top}.tar.gz`, ...names.map((p) => `${sha256(files.get(p))}  ${top}/${p}`)];
  const sumsFile = path.join(out, 'SHA256SUMS');
  fs.writeFileSync(sumsFile, `${sums.join('\n')}\n`);
  return { package: pkg, sums: sumsFile, files: names.length, bytes: gz.length, sha256: sha256(gz), commit: id };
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
  } catch (err) {
    console.error(`pack-dist: ${err.message}`);
    process.exit(1);
  }
}
