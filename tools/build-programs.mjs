#!/usr/bin/env node
// Builds the C programs that ship with h5box:
//
//   userland/*.c        -> userland/bin/*.wasm        (the default shell and utilities)
//   tests/programs/*.c  -> tests/programs/bin/*.wasm  (syscall test programs)
//   tests/programs/addons/*.c -> tests/programs/addons/bin/*.node
//                       (Node-API addons built for WebAssembly, as emnapi builds them)
//
// The programs are freestanding (see userland/include/wali.h), so any clang
// with the wasm32 target and wasm-ld will do. Every program then goes
// through tools/prepare-wasm.mjs: Asyncify for those that fork or setjmp,
// the signal poll at loop headers for all. Addons are no programs: Node.js
// loads them into its process (process.dlopen), so they keep their own memory
// and get neither.
//
// Usage: node tools/build-programs.mjs [name...]

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareWasm } from './prepare-wasm.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const groups = [path.join(root, 'userland'), path.join(root, 'tests/programs'), path.join(root, 'tests/programs/addons')];
const isAddons = (dir) => dir.endsWith(`${path.sep}addons`);

function findClang() {
  const candidates = [process.env.CLANG, 'clang-21', 'clang-20', 'clang-19', 'clang-18', 'clang'].filter(Boolean);
  for (const c of candidates) {
    const r = spawnSync(c, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  throw new Error('clang with the wasm32 target was not found (set CLANG=/path/to/clang)');
}

const clang = findClang();
const flags = [
  '--target=wasm32-unknown-unknown',
  '-O2',
  '-g0',
  '-nostdlib',
  '-ffreestanding',
  '-fno-builtin',
  '-Wall',
  '-Wno-unused-function',
  '-Wno-unused-variable',
  // Keep the checkout's location out of the binaries (__FILE__ in CHECK()).
  `-ffile-prefix-map=${root}=.`,
  `-I${path.join(root, 'userland/include')}`,
  '-matomics',
  '-mbulk-memory',
  '-mmutable-globals',
  '-Wl,--shared-memory',
  '-Wl,--export-memory',
  '-Wl,--max-memory=2147483648',
  '-Wl,-z,stack-size=262144',
  '-Wl,--export-table',
];
const addonFlags = [
  ...flags.filter((f) => !f.startsWith('-I') && !f.startsWith('-Wl,') && !f.startsWith('-m')),
  '-Wl,--no-entry',
  '-Wl,-z,stack-size=65536',
  '-Wl,--export-table',
];

// clang runs wasm-opt after linking if it finds one. Always offer Binaryen's
// (a devDependency), so that the output does not depend on how this script
// was started (npm puts node_modules/.bin on PATH, plain node does not).
const env = { ...process.env, PATH: `${path.join(root, 'node_modules/.bin')}${path.delimiter}${process.env.PATH ?? ''}` };

const only = process.argv.slice(2);
for (const srcDir of groups) {
  const outDir = path.join(srcDir, 'bin');
  const sources = fs
    .readdirSync(srcDir)
    .filter((f) => f.endsWith('.c'))
    .filter((f) => only.length === 0 || only.includes(f.replace(/\.c$/, '')));
  if (sources.length) fs.mkdirSync(outDir, { recursive: true });
  for (const file of sources) {
    const name = file.replace(/\.c$/, '');
    if (isAddons(srcDir)) {
      const out = path.join(outDir, `${name}.node`);
      execFileSync(clang, [...addonFlags, path.join(srcDir, file), '-o', out], { stdio: 'inherit', env });
      console.log(`${path.relative(root, out)}  ${fs.statSync(out).size} bytes`);
      continue;
    }
    const out = path.join(outDir, `${name}.wasm`);
    execFileSync(clang, [...flags, path.join(srcDir, file), '-o', out], { stdio: 'inherit', env });
    const built = new Uint8Array(fs.readFileSync(out));
    const prepared = prepareWasm(built, { optimize: true });
    if (prepared.changed) fs.writeFileSync(out, prepared.bytes);
    console.log(
      `${path.relative(root, out)}  ${fs.statSync(out).size} bytes  (${prepared.reason})`,
    );
  }
}
