// The licences of the npm packages a build bundles: THIRD-PARTY-LICENSES.txt of the release package
// (scripts/pack-dist.mjs, read off dist/'s source maps) and of the npm package (scripts/build-npm.mjs: those
// and node/'s, read off esbuild's metafile; node/ has no source maps).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** npm packages that a bundled package carries inside its own build, where source maps do not see them. */
export const CARRIED = {
  'just-bash': ['re2js', 'ieee754'],
};

/** Where package `name` is installed: node_modules/<name>, else in the node_modules of a package that carries it. */
function packageDir(name) {
  const carriers = Object.keys(CARRIED).filter((c) => CARRIED[c].includes(name));
  return [path.join(root, 'node_modules', name), ...carriers.map((c) => path.join(root, 'node_modules', c, 'node_modules', name))].find((d) => fs.existsSync(d)) ?? path.join(root, 'node_modules', name);
}

/** The npm package a bundled source's path is in ("node_modules/<name>/…", the last one), or null. */
export function packageOf(source) {
  const at = source.lastIndexOf('node_modules/');
  if (at < 0) return null;
  const [scope, name] = source.slice(at + 'node_modules/'.length).split('/');
  return scope.startsWith('@') ? `${scope}/${name}` : scope;
}

/**
 * What the source maps among `files` (paths under `dir`) say each built file is made of: [file, the paths of its
 * sources], each file named with `prefix` before it.
 */
export function mapSources(dir, files, prefix = '') {
  return files.filter((f) => f.endsWith('.map')).map((map) => [`${prefix}${map.slice(0, -'.map'.length)}`, JSON.parse(fs.readFileSync(path.join(dir, map), 'utf8')).sources]);
}

/** The same of an esbuild build's metafile: [each JavaScript file it wrote, the paths of the inputs it has code of]. */
export function metafileSources(metafile) {
  return Object.entries(metafile.outputs)
    .filter(([out]) => out.endsWith('.js'))
    .map(([out, o]) => [out, Object.keys(o.inputs).filter((i) => o.inputs[i].bytesInOutput > 0)]);
}

/**
 * `sources` (file -> the paths of what it bundles) as the npm packages in them: name -> the files they are in,
 * with what each carries, in name order.
 */
export function packagesIn(sources) {
  const found = new Map();
  const add = (name, file) => found.set(name, new Set([...(found.get(name) ?? []), file]));
  for (const [file, paths] of sources) {
    for (const source of paths) {
      const pkg = packageOf(source);
      if (pkg === null) continue;
      for (const p of [pkg, ...(CARRIED[pkg] ?? [])]) add(p, file);
    }
  }
  return new Map([...found].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * The licences of `packages` (packagesIn()): for each, its version, its licence, the files it is in and its licence
 * file as installed, after `intro`. Fails on a package without one, or one that NOTICE does not name.
 */
export function thirdPartyLicenses(packages, intro) {
  const notice = fs.readFileSync(path.join(root, 'NOTICE'), 'utf8');
  const parts = [intro, 'Each is under its own licence, whose text, as the package ships it, follows.'];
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
