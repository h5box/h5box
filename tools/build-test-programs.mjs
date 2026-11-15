#!/usr/bin/env node
// Builds tests/programs/*.c into tests/programs/bin/*.wasm.
//
// The programs are freestanding (see tests/programs/wali.h), so any clang
// with the wasm32 target and wasm-ld will do. Programs that fork or setjmp
// are then run through the asyncify preparation step.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareWasm } from './prepare-wasm.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'tests/programs');
const outDir = path.join(srcDir, 'bin');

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
  '-matomics',
  '-mbulk-memory',
  '-mmutable-globals',
  '-Wl,--shared-memory',
  '-Wl,--export-memory',
  '-Wl,--max-memory=2147483648',
  '-Wl,-z,stack-size=262144',
  // Keep the function table the way a libc-linked program has it.
  '-Wl,--export-table',
];

fs.mkdirSync(outDir, { recursive: true });
const only = process.argv.slice(2);
const sources = fs
  .readdirSync(srcDir)
  .filter((f) => f.endsWith('.c'))
  .filter((f) => only.length === 0 || only.includes(f.replace(/\.c$/, '')));

for (const file of sources) {
  const name = file.replace(/\.c$/, '');
  const out = path.join(outDir, `${name}.wasm`);
  execFileSync(clang, [...flags, path.join(srcDir, file), '-o', out], { stdio: 'inherit' });
  const built = new Uint8Array(fs.readFileSync(out));
  const prepared = prepareWasm(built);
  if (prepared.changed) fs.writeFileSync(out, prepared.bytes);
  console.log(`${name}.wasm  ${fs.statSync(out).size} bytes  (${prepared.reason})`);
}
