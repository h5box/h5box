#!/usr/bin/env node
// Builds the SPIR-V → WGSL translator (tools/toolchain/vulkan/naga-wasm, Rust + naga 31)
// into src/gpu/naga.wasm, which scripts/build.mjs copies to dist/gpu.naga.wasm.
//
//   node tools/toolchain/vulkan/build-naga.mjs

import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const crate = path.join(root, 'tools', 'toolchain', 'vulkan', 'naga-wasm');
const target = path.join(root, '.test-build', 'naga-wasm');

execFileSync('cargo', ['build', '--target', 'wasm32-unknown-unknown', '--release'], {
  cwd: crate,
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: target, RUSTFLAGS: undefined, CARGO_ENCODED_RUSTFLAGS: undefined },
});

const built = path.join(target, 'wasm32-unknown-unknown', 'release', 'h5box_naga_wasm.wasm');
const bytes = readFileSync(built);
const module = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(module);
if (imports.length !== 0) {
  throw new Error(`naga.wasm must have zero imports (got: ${imports.map((i) => `${i.module}.${i.name}`).join(', ')})`);
}
const exports = new Set(WebAssembly.Module.exports(module).map((e) => e.name));
for (const req of ['memory', 'naga_alloc', 'naga_free', 'naga_out_ptr', 'naga_out_len', 'naga_meta_ptr', 'naga_meta_len', 'spv_validate', 'spv_to_wgsl']) {
  if (!exports.has(req)) throw new Error(`naga.wasm missing required export ${req}`);
}

const dst = path.join(root, 'src', 'gpu', 'naga.wasm');
copyFileSync(built, dst);
const gz = gzipSync(bytes, { level: 9 }).length;
console.log(`src/gpu/naga.wasm: ${bytes.length} bytes (${(bytes.length / 1024).toFixed(1)} KiB), gzip -9: ${gz} bytes (${(gz / 1024).toFixed(1)} KiB)`);
