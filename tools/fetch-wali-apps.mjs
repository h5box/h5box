#!/usr/bin/env node
// Fetches real-world programs to try in the demo.
//
// The WALI project (https://github.com/arjunr2/WALI) publishes a few
// applications compiled, unmodified, against the Linux syscall interface for
// WebAssembly: bash, lua, sqlite3 and vim. h5box runs such binaries as
// they are; this tool downloads them and applies the asyncify preparation
// step (needed for fork and setjmp) so that they are ready to use. Not their
// sqlite3: h5box builds its own (tools/toolchain/build-sqlite3.sh), with the
// SQLite of its Python and Node.js and the box's default VFS.
//
// The binaries are placed in demo/apps/ (not committed); `npm run build`
// then adds them to the demo's root filesystem under /usr/bin.
//
// Usage: node tools/fetch-wali-apps.mjs [--from <path to a WALI checkout>] [name...]

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareWasm } from './prepare-wasm.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'demo/apps');

const APPS = {
  lua: 'examples/precompiled/lua/lua.wasm',
  vim: 'examples/precompiled/vim.wasm',
  bash: 'examples/precompiled/bash/bash.wasm',
};

const args = process.argv.slice(2);
const fromIndex = args.indexOf('--from');
let checkout = fromIndex >= 0 ? path.resolve(args[fromIndex + 1]) : null;
const names = args.filter((a, i) => !a.startsWith('--') && i !== fromIndex + 1);
const wanted = names.length ? names : Object.keys(APPS);

if (!checkout) {
  checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'wali-'));
  console.log(`cloning https://github.com/arjunr2/WALI into ${checkout} ...`);
  execFileSync('git', ['clone', '--depth', '1', 'https://github.com/arjunr2/WALI', checkout], {
    stdio: 'inherit',
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' },
  });
}

fs.mkdirSync(outDir, { recursive: true });
for (const name of wanted) {
  const rel = APPS[name];
  if (!rel) {
    console.error(`unknown app "${name}" (available: ${Object.keys(APPS).join(', ')})`);
    process.exitCode = 1;
    continue;
  }
  const src = path.join(checkout, rel);
  if (!fs.existsSync(src)) {
    console.error(`${name}: ${rel} not found in ${checkout}`);
    process.exitCode = 1;
    continue;
  }
  const t0 = Date.now();
  process.stdout.write(`${name}: preparing ... `);
  const input = new Uint8Array(fs.readFileSync(src));
  const prepared = prepareWasm(input);
  fs.writeFileSync(path.join(outDir, `${name}.wasm`), prepared.bytes);
  console.log(`${prepared.reason} (${(prepared.bytes.length / 1024).toFixed(0)} KiB, ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}
console.log(`\nDone. Run "npm run build" to add them to the demo's /usr/bin.`);
