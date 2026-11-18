#!/usr/bin/env node
// Fetches real-world programs to try in the demo.
//
// The WALI project (https://github.com/arjunr2/WALI) publishes a few
// applications compiled, unmodified, against the Linux syscall interface for
// WebAssembly. h5box runs such binaries as they are; this tool downloads two
// of them, lua and vim, from a pinned commit, checks their sha256, and
// applies the asyncify preparation step (needed for fork and setjmp) so that
// they are ready to use. Not WALI's bash and sqlite3: h5box builds its own
// (tools/toolchain/build-bash.sh, build-sqlite3.sh).
//
// The commit is the one the release's programs come from: lua.wasm changed
// last in it (Lua 5.4.6), vim.wasm in a77af44 (Vim 9.0) and is the same file
// here. Prepared without -O, as here, they are byte for byte the release's.
//
// The binaries are placed in demo/apps/ (not committed); `npm run build`
// then adds them to the demo's root filesystem under /usr/bin.
//
// Usage: node tools/fetch-wali-apps.mjs [--from <path to a WALI checkout of that commit>] [name...]

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareWasm } from './prepare-wasm.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'demo/apps');

const COMMIT = 'c8a7c99893b9f7df8c2a4ba30839cde130b5ac45';
const APPS = {
  lua: { file: 'examples/precompiled/lua/lua.wasm', sha256: '8e1398a1b653c1da225fa97733543a925a9e2fa898c596a3e9ffaedda5a7bc79' },
  vim: { file: 'examples/precompiled/vim.wasm', sha256: '9d67cc0ca497ebc0f2d1799c1299741ea0a8ef5f542e410057a8e583aab86a4e' },
};

const args = process.argv.slice(2);
const fromIndex = args.indexOf('--from');
const checkout = fromIndex >= 0 ? path.resolve(args[fromIndex + 1]) : null;
const names = args.filter((a, i) => !a.startsWith('--') && i !== fromIndex + 1);
const wanted = names.length ? names : Object.keys(APPS);

/** The file at the pinned commit: from the checkout, or from GitHub. */
async function read(file) {
  if (checkout) return fs.readFileSync(path.join(checkout, file));
  const url = `https://raw.githubusercontent.com/arjunr2/WALI/${COMMIT}/${file}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

fs.mkdirSync(outDir, { recursive: true });
for (const name of wanted) {
  const app = APPS[name];
  if (!app) {
    console.error(`unknown app "${name}" (available: ${Object.keys(APPS).join(', ')})`);
    process.exitCode = 1;
    continue;
  }
  const input = await read(app.file);
  const sha256 = createHash('sha256').update(input).digest('hex');
  // A Git LFS pointer, or a checkout of another commit, fails here.
  if (sha256 !== app.sha256) {
    console.error(`${name}: ${app.file} has sha256 ${sha256} (${input.length} bytes), not the pinned ${app.sha256}`);
    process.exitCode = 1;
    continue;
  }
  const t0 = Date.now();
  process.stdout.write(`${name}: preparing ... `);
  const prepared = prepareWasm(new Uint8Array(input));
  fs.writeFileSync(path.join(outDir, `${name}.wasm`), prepared.bytes);
  console.log(`${prepared.reason} (${(prepared.bytes.length / 1024).toFixed(0)} KiB, ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}
console.log(`\nDone. Run "npm run build" to add them to the demo's /usr/bin.`);
