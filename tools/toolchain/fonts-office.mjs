#!/usr/bin/env node
// Build the optional document fonts from the pinned craft-fonts tree.
// Usage: node tools/toolchain/fonts-office.mjs <build-foot output> <apps-dir> [--git <craft-fonts repo>]
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CACHE_DIR, fontCaches } from './font-caches.mjs';

const REPO = 'https://github.com/storytold/craft-fonts.git';
const REV = '26a79230872f9b2acd3dd68500677e294350ab94';
const FONT_DIR = '/usr/share/fonts/office';
const CONF = '/etc/fonts/conf.d/65-office-fonts.conf';
const FAMILIES = {
  carlito: 'Carlito',
  caladea: 'Caladea',
  'liberation-sans': 'LiberationSans',
  'liberation-serif': 'LiberationSerif',
  'liberation-mono': 'LiberationMono',
};
const STYLES = ['Regular', 'Bold', 'Italic', 'BoldItalic'];

const { positionals, values } = parseArgs({ allowPositionals: true, options: { git: { type: 'string' } } });
if (positionals.length !== 2) {
  console.error('usage: node tools/toolchain/fonts-office.mjs <build-foot output> <apps-dir> [--git <craft-fonts repo>]');
  process.exit(2);
}
const [build, apps] = positionals;
const cache = values.git ?? path.join(build, 'craft-fonts.git');
const here = path.dirname(fileURLToPath(import.meta.url));
const fcCache = fs.readFileSync(path.join(build, 'fc-cache.wasm'));
const config = fs.readFileSync(path.join(here, 'fonts/65-office-fonts.conf'));
const baseConfig = fs.readFileSync(path.join(here, 'foot/fonts.conf'));
if (!values.git && !fs.existsSync(cache)) execFileSync('git', ['init', '--bare', cache]);
const git = ['-c', 'core.autocrlf=false', '-C', cache];
if (spawnSync('git', [...git, 'cat-file', '-e', `${REV}^{commit}`]).status !== 0) {
  execFileSync('git', [...git, 'fetch', '--quiet', '--depth', '1', REPO, REV], { stdio: 'inherit' });
}

const withLicenses = Object.entries(FAMILIES).flatMap(([dir, name]) => [
  ...STYLES.map((style) => `${dir}/${name}-${style}.ttf`),
  `${dir}/OFL.txt`,
]);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fonts-office-'));
try {
  // Git hands tar the pinned blobs. Do not use a checkout with newline conversion.
  const archive = execFileSync('git', [...git, 'archive', REV, ...withLicenses.map((name) => `fonts/${name}`)], {
    maxBuffer: 32 * 1024 * 1024,
  });
  const input = path.join(scratch, 'source');
  fs.mkdirSync(input);
  execFileSync('tar', ['-xf', '-', '-C', input], { input: archive });
  const files = withLicenses.map((name) => [`${FONT_DIR}/${name}`, fs.readFileSync(path.join(input, 'fonts', name))]);
  const dirs = [FONT_DIR, ...Object.keys(FAMILIES).map((dir) => `${FONT_DIR}/${dir}`)];
  const caches = await fontCaches(fcCache, [['/etc/fonts/fonts.conf', baseConfig], [CONF, config], ...files], dirs);

  const tree = path.join(scratch, 'layer');
  for (const [guest, data] of [...files, [CONF, config], ...Array.from(caches.values(), ([name, bytes]) => [`${CACHE_DIR}/${name}`, bytes])]) {
    const file = path.join(tree, guest);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  execFileSync('chmod', ['-R', 'u=rwX,go=rX', tree]);
  const tar = execFileSync('tar', [
    '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-C', tree, '-cf', '-', 'etc', 'usr', 'var',
  ], { maxBuffer: 32 * 1024 * 1024 });
  const tgz = execFileSync('gzip', ['-n9'], { input: tar, maxBuffer: tar.byteLength });
  const out = path.join(apps, 'fonts-office.tar.gz');
  fs.writeFileSync(out, tgz);
  console.log(`${out}: ${tgz.byteLength} bytes, sha256 ${createHash('sha256').update(tgz).digest('hex')}, ${caches.size} font caches`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
