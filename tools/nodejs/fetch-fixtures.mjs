#!/usr/bin/env node
// Fetches the npm packages that some tests of the Node.js runtime run in a
// box: third-party code, never committed. Each fixture is a directory of
// tests/fixtures/ holding a package.json and the package-lock.json that pins
// every version; this installs it as npm does in a box (`process.arch` is
// wasm32 there, so npm picks the WebAssembly builds of native packages) into
// node_modules/.cache/h5box-fixtures/<name>/. Tests that need a fixture skip
// themselves when it is missing (fixtureDir() returns null).
//
// Fixtures:
//   vite  The project `npm create vite@latest app -- --template vanilla` makes
//         (create-vite 9.3.4's template-vanilla), with Vite 8.3.8: rolldown's
//         WebAssembly binding (napi-rs, WASI, threads).
//
// Usage: node tools/nodejs/fetch-fixtures.mjs [name...]   (needs the npm registry)

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sources = path.join(root, 'tests/fixtures');
export const FIXTURES_DIR = path.join(root, 'node_modules/.cache/h5box-fixtures');

/**
 * The package a fixture takes its files from besides its dependencies: npm
 * pack <spec>, copy <from> in, and name the project in index.html's title, as
 * create-vite does.
 */
const TEMPLATES = {
  vite: { spec: 'create-vite@9.3.4', from: 'template-vanilla', rename: { _gitignore: '.gitignore' }, title: 'app' },
};

/** What a fixture is installed from: its stamp changes when any of it does. */
function digest(name) {
  const h = createHash('sha256');
  for (const file of ['package.json', 'package-lock.json']) h.update(fs.readFileSync(path.join(sources, name, file)));
  h.update(JSON.stringify(TEMPLATES[name] ?? null));
  return h.digest('hex').slice(0, 16);
}

/** The installed fixture's directory, or null when it is missing or stale. */
export function fixtureDir(name) {
  const dir = path.join(FIXTURES_DIR, name);
  return fs.existsSync(path.join(dir, `.complete-${digest(name)}`)) ? dir : null;
}

/** Installs fixture `name` unless it is there already; returns its directory. */
export function fetchFixture(name) {
  const done = fixtureDir(name);
  if (done) return done;
  const dir = path.join(FIXTURES_DIR, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const npm = (...args) => execFileSync('npm', args, { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
  const template = TEMPLATES[name];
  if (template) {
    const tgz = npm('pack', template.spec, '--silent').trim().split('\n').pop();
    const unpacked = path.join(dir, '.template');
    fs.mkdirSync(unpacked);
    execFileSync('tar', ['-xzf', path.join(dir, tgz), '-C', unpacked]);
    const from = path.join(unpacked, 'package', template.from);
    for (const entry of fs.readdirSync(from)) {
      if (entry === 'package.json') continue;
      fs.cpSync(path.join(from, entry), path.join(dir, template.rename[entry] ?? entry), { recursive: true });
    }
    fs.rmSync(unpacked, { recursive: true });
    const html = path.join(dir, 'index.html');
    if (template.title && fs.existsSync(html)) {
      fs.writeFileSync(html, fs.readFileSync(html, 'utf8').replace(/<title>[^<]*<\/title>/, `<title>${template.title}</title>`));
    }
    fs.rmSync(path.join(dir, tgz));
  }
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(sources, name, file), path.join(dir, file));
  // As in the box: process.platform is linux and process.arch wasm32.
  npm('ci', '--cpu=wasm32', '--os=linux', '--ignore-scripts', '--no-audit', '--no-fund');
  fs.writeFileSync(path.join(dir, `.complete-${digest(name)}`), '');
  return dir;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const names = process.argv.slice(2);
  for (const name of names.length > 0 ? names : fs.readdirSync(sources)) {
    const t0 = Date.now();
    const dir = fetchFixture(name);
    console.log(`${name}: ${path.relative(root, dir)} (${Date.now() - t0} ms)`);
  }
}
