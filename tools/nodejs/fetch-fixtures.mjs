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
//         (create-vite 9.3.4's template-vanilla), with Vite 8.4.0: rolldown's
//         WebAssembly binding (napi-rs, WASI, threads).
//   vite-react-ts, vite-vue-ts, vite-svelte-ts
//         The projects of create-vite 9.3.4's react-ts (plus `npm install -D
//         vitest`), vue-ts and svelte-ts templates; their vite raised from the
//         templates' ^8.3.6 to ^8.4.0, whose rolldown binding (1.3.4) no longer
//         panics when a lock parks (docs/rolldown-wasm-panic.md).
//   vite7-react-ts
//         create-vite 7.1.3's react-ts template: Vite 7, which runs esbuild
//         and Rollup 4 (native builds only, no wasm32 one).
//   tsx-tsup
//         tsx and tsup, which run esbuild (tsup Rollup too).
//   standins, standins-bundlers
//         What the box installs in place of native packages without a wasm32
//         build (src/nodejs/standins.cjs): lightningcss-wasm, TypeScript 6;
//         esbuild-wasm and @rollup/wasm-node of the versions the projects
//         above have, and esbuild itself (its install script). Tests serve
//         them from a registry in the box.
//   grpc  @grpc/grpc-js and @grpc/proto-loader (gRPC over node:http2).
//   addons
//         Packages with native addons that work in a box (docs/node-addons.md):
//         @parcel/watcher, @swc/core, oxc-parser, sass-embedded, sharp; and
//         better-sqlite3 (over node:sqlite in a box: its stand-in).
//   vite-tailwind
//         Tailwind CSS 4 with its Vite plugin and Vite 8 (oxide's and rolldown's
//         wasm32-wasi builds): tests serve them from a registry in the box and
//         install them into a new project there.
//   addons-standins
//         What the box installs for them (src/nodejs/standins.cjs):
//         @parcel/watcher-wasm, @swc/wasm, oxc-parser's wasm32-wasi build, with
//         what those depend on.
//   nextjs
//         Next.js 16 with React 19 and its WebAssembly SWC (which `next` would
//         download into next/wasm; the test copies it there): its server keeps
//         each request in an AsyncLocalStorage across awaits
//         (docs/node-async-context.md).
//   sqlite
//         better-sqlite3 (over node:sqlite in a box: its stand-in) with Drizzle
//         ORM and Kysely, and what better-sqlite3's own test suite runs with
//         (mocha, chai, fs-extra); the suite itself, which the package does not
//         publish, from the project's repository at the release's tag (git, the
//         commit checked), in .upstream/better-sqlite3.
//   data  Prisma 7 with @prisma/adapter-better-sqlite3, which depends on
//         better-sqlite3 12: its install script runs node-gyp, and it loads
//         its addon with `bindings` (both stood in for in a box).
//   pm, pm-wasm
//         What the package-manager tests serve from a registry in the box
//         (tests/integration/nodejs-pm.test.ts): pnpm 11, Yarn 1 and 4,
//         Corepack and a few small packages; pnpm 12 with @pnpm/wasm, its
//         stand-in.
//   tools, tools-standins
//         What the developer-tools tests run in a box
//         (tests/integration/nodejs-tools.test.ts): Jest 30, ts-jest,
//         @types/jest and TypeScript 6 (over 1024 subdirectories, exercising
//         shared inotify watching); @unrs/resolver-binding-wasm32-wasi served
//         from the in-box registry alongside addons-standins's @parcel/watcher-wasm.
//   playwright
//         @playwright/cli 0.1.25 and @playwright/test 1.66.0-alpha-2026-11-18
//         (with playwright and playwright-core): run unmodified in a box by
//         tests/e2e/steps/99-display-browser.mjs.
//   pywebview
//         Unmodified pywebview 6.2.1 (with bottle, typing_extensions, proxy_tools)
//         fetched by manifest.json SHA-256 into site-packages/ for
//         tests/integration/pywebview.test.ts and tests/e2e/steps/99-display-pywebview.mjs.
//   llama stories260K.gguf (1.1 MB, MIT), a model for llama.cpp's tests, by manifest.json SHA-256 into
//         dist/ from Hugging Face: tests/integration/llama.test.ts and tests/e2e/steps/74-llama.mjs. One
//         that cannot be fetched is a warning, not an error (OPTIONAL): its tests skip themselves.
//
// Usage: node tools/nodejs/fetch-fixtures.mjs [name...]
// (needs the npm registry, PyPI, GitHub for UPSTREAM and Hugging Face for llama)

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { entryData, readZip } from '../wheels.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sources = path.join(root, 'tests/fixtures');
export const FIXTURES_DIR = path.join(root, 'node_modules/.cache/h5box-fixtures');

/**
 * The package a fixture takes its files from besides its dependencies: npm
 * pack <spec>, copy <from> in, and name the project in index.html's title, as
 * create-vite does.
 */
const createVite = (template, spec = 'create-vite@9.3.4') => ({
  spec,
  from: `template-${template}`,
  rename: { _gitignore: '.gitignore', '_oxlintrc.json': '.oxlintrc.json' },
  title: 'app',
});
const TEMPLATES = {
  vite: { spec: 'create-vite@9.3.4', from: 'template-vanilla', rename: { _gitignore: '.gitignore' }, title: 'app' },
  'vite-react-ts': createVite('react-ts'),
  'vite-vue-ts': createVite('vue-ts'),
  'vite-svelte-ts': createVite('svelte-ts'),
  'vite7-react-ts': createVite('react-ts', 'create-vite@7.1.3'),
};

/** Sources a fixture also needs from a project's repository: [repository, tag, commit, directory in the fixture]. */
const UPSTREAM = {
  sqlite: [['https://github.com/WiseLibs/better-sqlite3', 'v13.2.0', 'e6f92bfec30f843d9b48f6e68dba9ab170361e7f', '.upstream/better-sqlite3']],
};

/** Fixtures from a host other than the registries, that may be out of reach: a warning when they cannot be fetched. */
const OPTIONAL = new Set(['llama']);

const isPythonFixture = (name) => fs.existsSync(path.join(sources, name, 'manifest.json'));

/** What a fixture is installed from: its stamp changes when any of it does. */
function digest(name) {
  const h = createHash('sha256');
  if (isPythonFixture(name)) {
    h.update(fs.readFileSync(path.join(sources, name, 'manifest.json')));
    return h.digest('hex').slice(0, 16);
  }
  for (const file of ['package.json', 'package-lock.json']) h.update(fs.readFileSync(path.join(sources, name, file)));
  h.update(JSON.stringify(TEMPLATES[name] ?? null));
  if (UPSTREAM[name]) h.update(JSON.stringify(UPSTREAM[name]));
  return h.digest('hex').slice(0, 16);
}

/** The installed fixture's directory, or null when it is missing or stale. */
export function fixtureDir(name) {
  const dir = path.join(FIXTURES_DIR, name);
  return fs.existsSync(path.join(dir, `.complete-${digest(name)}`)) ? dir : null;
}

function fetchPythonFixture(name, dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(sources, name, 'manifest.json'), 'utf8'));
  const distDir = path.join(dir, 'dist');
  const siteDir = path.join(dir, 'site-packages');
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(siteDir, { recursive: true });
  for (const pkg of manifest.packages) {
    const dest = path.join(distDir, pkg.filename);
    execFileSync('curl', ['-fsSL', '-o', dest, pkg.url], { stdio: ['ignore', 'ignore', 'inherit'] });
    const bytes = new Uint8Array(fs.readFileSync(dest));
    const got = createHash('sha256').update(bytes).digest('hex');
    if (got !== pkg.sha256) throw new Error(`${pkg.filename}: sha256 ${got}, expected ${pkg.sha256}`);
    if (pkg.filename.endsWith('.whl')) {
      for (const e of readZip(bytes)) {
        if (e.name.endsWith('/')) continue;
        const out = path.join(siteDir, e.name);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, entryData(e));
      }
    } else if (pkg.filename.endsWith('.tar.gz')) {
      const tmp = path.join(dir, '.sdist');
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      execFileSync('tar', ['-xzf', dest, '-C', tmp]);
      for (const [from, to] of pkg.copy ?? []) {
        fs.cpSync(path.join(tmp, from), path.join(siteDir, to), { recursive: true });
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  fs.writeFileSync(path.join(dir, `.complete-${digest(name)}`), '');
  return dir;
}

/** Installs fixture `name` unless it is there already; returns its directory. */
export function fetchFixture(name) {
  const done = fixtureDir(name);
  if (done) return done;
  const dir = path.join(FIXTURES_DIR, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (isPythonFixture(name)) return fetchPythonFixture(name, dir);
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
  for (const [repo, tag, commit, into] of UPSTREAM[name] ?? []) {
    const to = path.join(dir, into);
    execFileSync('git', ['clone', '--quiet', '--depth', '1', '--branch', tag, repo, to], { stdio: 'inherit' });
    const head = execFileSync('git', ['-C', to, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (head !== commit) throw new Error(`${repo} ${tag} is ${head}, expected ${commit}`);
    fs.rmSync(path.join(to, '.git'), { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(dir, `.complete-${digest(name)}`), '');
  return dir;
}

/**
 * npm's own cache (`npm --cache`) holding every package the `vite-react-ts` fixture's lockfile names, as npm downloads
 * them in a box: tests run `npm ci --offline` from it in a box (localdir.test.ts, the steps 76-localdir and
 * 77-volumes). Filled with the fixtures, and filled again from scratch when the lockfile changes.
 */
export const NPM_CACHE_DIR = path.join(root, 'node_modules/.cache/h5box-localdir-npm');
const NPM_CACHE_FIXTURE = 'vite-react-ts';
const npmCacheStamp = () => path.join(NPM_CACHE_DIR, `.complete-${NPM_CACHE_FIXTURE}-${digest(NPM_CACHE_FIXTURE)}`);

/** NPM_CACHE_DIR when it holds the fixture's lockfile as it is now, else null. */
export const npmCacheDir = () => (fs.existsSync(npmCacheStamp()) ? NPM_CACHE_DIR : null);

/** Fills NPM_CACHE_DIR unless it is there already (needs the npm registry); returns it. */
export function fetchNpmCache() {
  if (npmCacheDir()) return NPM_CACHE_DIR;
  fs.rmSync(NPM_CACHE_DIR, { recursive: true, force: true });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-npm-cache-'));
  try {
    for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(sources, NPM_CACHE_FIXTURE, file), path.join(work, file));
    execFileSync('npm', ['ci', '--cache', NPM_CACHE_DIR, '--cpu=wasm32', '--os=linux', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: work, stdio: ['ignore', 'ignore', 'inherit'] });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  fs.writeFileSync(npmCacheStamp(), '');
  return NPM_CACHE_DIR;
}

/**
 * Every package fixture `name` installed (its dependencies and theirs, each
 * name and version once), as npm tarballs for REGISTRY: [{ name, version, tgz,
 * json }] with host paths of the tarball and of its package.json. Packed
 * once, next to the fixture.
 */
export function packedFixture(name) {
  const dir = fixtureDir(name);
  if (!dir) return null;
  const out = new Map();
  const packed = path.join(dir, '.packed');
  fs.mkdirSync(packed, { recursive: true });
  const walk = (modules) => {
    if (!fs.existsSync(modules)) return;
    for (const entry of fs.readdirSync(modules).sort()) {
      if (entry.startsWith('.')) continue;
      const deps = entry.startsWith('@') ? fs.readdirSync(path.join(modules, entry)).sort().map((n) => `${entry}/${n}`) : [entry];
      for (const dep of deps) {
        const pkgDir = path.join(modules, dep);
        const json = path.join(pkgDir, 'package.json');
        if (!fs.existsSync(json)) continue;
        const { version } = JSON.parse(fs.readFileSync(json, 'utf8'));
        const tgz = path.join(packed, `${dep.replace('/', '__')}-${version}.tgz`);
        if (!out.has(`${dep}@${version}`)) {
          // npm strips the first path component, whatever its name.
          if (!fs.existsSync(tgz)) execFileSync('tar', ['-czf', tgz, '-C', path.dirname(pkgDir), path.basename(pkgDir)]);
          out.set(`${dep}@${version}`, { name: dep, version, tgz, json });
        }
        walk(path.join(pkgDir, 'node_modules'));
      }
    }
  };
  walk(path.join(dir, 'node_modules'));
  return [...out.values()];
}

/**
 * An npm registry to run in a box (CommonJS, plain HTTP): `node registry.cjs
 * <dir> <port>` serves the tarballs in <dir>, each `<x>.tgz` with its package.json
 * as `<x>.json` (packedFixture), and touches <dir>/ready when it listens.
 */
export const REGISTRY = String.raw`'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const [dir, port] = process.argv.slice(2);
const docs = new Map();
const files = new Map();
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.tgz'))) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, f.slice(0, -4) + '.json'), 'utf8'));
  const data = fs.readFileSync(path.join(dir, f));
  const doc = docs.get(pkg.name) ?? { name: pkg.name, 'dist-tags': {}, versions: {} };
  const url = 'http://localhost:' + port + '/' + pkg.name + '/-/' + f;
  doc.versions[pkg.version] = { ...pkg, dist: { tarball: url,
    shasum: crypto.createHash('sha1').update(data).digest('hex'),
    integrity: 'sha512-' + crypto.createHash('sha512').update(data).digest('base64') } };
  doc['dist-tags'].latest = pkg.version;
  docs.set(pkg.name, doc);
  files.set('/' + pkg.name + '/-/' + f, data);
}
http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const body = files.get(url) ?? (docs.has(url.slice(1)) ? JSON.stringify(docs.get(url.slice(1))) : null);
  if (body === null) res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
  else res.end(body);
}).listen(Number(port), () => fs.writeFileSync(path.join(dir, 'ready'), ''));
`;

if (import.meta.main) {
  const names = process.argv.slice(2);
  for (const name of names.length > 0 ? names : fs.readdirSync(sources)) {
    const t0 = Date.now();
    let dir;
    try {
      dir = fetchFixture(name);
    } catch (e) {
      if (!OPTIONAL.has(name)) throw e;
      console.warn(`warning: ${name}: not fetched, its tests will skip (${e.message.split('\n')[0]})`);
      continue;
    }
    console.log(`${name}: ${path.relative(root, dir)} (${Date.now() - t0} ms)`);
  }
  if (names.length === 0 || names.includes(NPM_CACHE_FIXTURE)) {
    const t0 = Date.now();
    console.log(`npm cache of ${NPM_CACHE_FIXTURE}: ${path.relative(root, fetchNpmCache())} (${Date.now() - t0} ms)`);
  }
}
