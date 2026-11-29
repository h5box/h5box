// Shared by the reproduction scripts of docs/security/kernel-review.md: where the checkout is, and a work folder
// per script folder with that folder's C programs built in it (as tools/build-programs.mjs builds the test
// programs: freestanding, userland/include/wali.h, then tools/prepare-wasm.mjs). Nothing is written to the checkout.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The checkout (no trailing slash). */
export const ROOT = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');

function findClang(): string {
  for (const c of [process.env.CLANG, 'clang-21', 'clang-20', 'clang-19', 'clang-18', 'clang'].filter(Boolean) as string[]) {
    if (spawnSync(c, ['--version'], { encoding: 'utf8' }).status === 0) return c;
  }
  throw new Error('clang with the wasm32 target was not found (set CLANG=/path/to/clang)');
}

const made = new Map<string, Promise<string>>();

/**
 * A fresh folder (under the system's temporary folder) holding `<name>.wasm` for each `<name>.c` and `<name>.wat` in
 * `dir`; then `dir/build.mjs <folder>` runs, if there is one, for the steps a program needs after that.
 */
export function workdir(dir: string): Promise<string> {
  let p = made.get(dir);
  if (!p) {
    p = (async () => {
      const out = mkdtempSync(join(tmpdir(), 'h5box-kernel-repro-'));
      const env = { ...process.env, PATH: `${join(ROOT, 'node_modules/.bin')}:${process.env.PATH ?? ''}` };
      for (const w of readdirSync(dir).filter((f) => f.endsWith('.wat'))) {
        execFileSync('wasm-as', ['--enable-threads', '--enable-bulk-memory', '--enable-multimemory', join(dir, w), '-o', join(out, w.replace(/\.wat$/, '.wasm'))], { stdio: 'inherit', env });
      }
      const sources = readdirSync(dir).filter((f) => f.endsWith('.c'));
      const { prepareWasm } = await import(join(ROOT, 'tools/prepare-wasm.mjs'));
      const clang = sources.length ? findClang() : '';
      const flags = ['--target=wasm32-unknown-unknown', '-O2', '-g0', '-nostdlib', '-ffreestanding', '-fno-builtin', '-Wall',
        '-Wno-unused-function', '-Wno-unused-variable', `-I${join(ROOT, 'userland/include')}`, '-matomics', '-mbulk-memory',
        '-mmutable-globals', '-Wl,--shared-memory', '-Wl,--export-memory', '-Wl,--max-memory=2147483648', '-Wl,-z,stack-size=262144',
        '-Wl,--export-table'];
      for (const c of sources) {
        const wasm = join(out, c.replace(/\.c$/, '.wasm'));
        execFileSync(clang, [...flags, join(dir, c), '-o', wasm], { stdio: 'inherit', env });
        const prepared = prepareWasm(new Uint8Array(readFileSync(wasm)), { optimize: true });
        if (prepared.changed) writeFileSync(wasm, prepared.bytes);
      }
      if (existsSync(join(dir, 'build.mjs'))) execFileSync(process.execPath, [join(dir, 'build.mjs'), out], { stdio: 'inherit', env });
      return out;
    })();
    made.set(dir, p);
  }
  return p;
}
