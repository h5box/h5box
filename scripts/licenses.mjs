// The licences of the npm packages a build bundles: THIRD-PARTY-LICENSES.txt of the release package
// (scripts/pack-dist.mjs, read off the source maps) and LICENSES.txt of each built-in application package
// (scripts/build.mjs, read off the build's metafile), which goes with it into every image
// (tools/mkrootfs.mjs --package) and into the release package.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * npm packages that a bundled package carries inside its own build, where neither source maps nor a metafile
 * see them (react-file-manager's build has its dependencies in it, the icons of react-icons among them).
 */
export const CARRIED = {
  'just-bash': ['re2js', 'ieee754'],
  '@cubone/react-file-manager': ['@babel/runtime', 'i18next', 'react-collapsed', 'react-icons', 'tiny-warning'],
};

/**
 * The icon sets of react-icons that react-file-manager's build carries (their SVG paths), by the licence each is
 * under: what CC BY 4.0 (its Section 3(a)) asks of whoever shares them is in LICENSES.txt, with the licence's text.
 */
const ICONS = `Icons. react-file-manager's build carries icons of these sets, as react-icons carries them: their SVG
paths taken as data and drawn by react-icons' code, otherwise unchanged (modified only in that way, and
minified with the rest of the bundle).

- Font Awesome Free 5 and 6, by Fonticons, Inc. (https://fontawesome.com), Copyright Fonticons, Inc.:
  icons licensed under the Creative Commons Attribution 4.0 International Public License (CC BY 4.0).
- IcoMoon Free, by Keyamoon (https://github.com/Keyamoon/IcoMoon-Free): licensed under
  CC BY 4.0 or GPL; used here under CC BY 4.0.
  CC BY 4.0: https://creativecommons.org/licenses/by/4.0/legalcode; its text is below. It disclaims
  warranties (its Section 5): the licensed material is offered as-is and as-available.
- Material Design icons, by Google (https://github.com/google/material-design-icons): Apache License 2.0,
  whose text is below.
- Bootstrap Icons, BoxIcons, Feather, Ionicons, Tabler Icons, Phosphor Icons and Ant Design Icons: MIT
  licence (as react-icons, whose licence is above, lists them).`;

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
 * `sources` (file -> the paths of what it bundles) as the npm packages in them: name -> the files they are in,
 * with what each carries (in its code, not in its stylesheet), in name order.
 */
export function packagesIn(sources) {
  const found = new Map();
  const add = (name, file) => found.set(name, new Set([...(found.get(name) ?? []), file]));
  for (const [file, paths] of sources) {
    for (const source of paths) {
      const pkg = packageOf(source);
      if (pkg === null) continue;
      for (const p of [pkg, ...(file.endsWith('.css') ? [] : (CARRIED[pkg] ?? []))]) add(p, file);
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

/**
 * LICENSES.txt of a built-in application package, whose built files bundle `packages` (packagesIn()): h5box's own
 * licence, each package's (thirdPartyLicenses()), the icons it carries with their attribution, and the texts of
 * CC BY 4.0 and the Apache License 2.0 (h5box's, the Material icons').
 */
export function appLicenses(id, packages) {
  const rule = '='.repeat(78);
  const carriesIcons = packages.has('react-icons');
  return [
    `The application package ${id} is part of h5box (https://github.com/h5box/h5box), Copyright 2026 The h5box`,
    'Authors, licensed under the Apache License, Version 2.0, whose text is at the end of this file.',
    '',
    thirdPartyLicenses(packages, 'Its files bundle the following npm packages.').trimEnd(),
    ...(carriesIcons ? ['', rule, '', ICONS, '', rule, 'Creative Commons Attribution 4.0 International Public License', rule, '', fs.readFileSync(path.join(root, 'LICENSES/CC-BY-4.0.txt'), 'utf8').trimEnd()] : []),
    '',
    rule,
    'Apache License, Version 2.0',
    rule,
    '',
    fs.readFileSync(path.join(root, 'LICENSE'), 'utf8').trimEnd(),
    '',
  ].join('\n');
}
