#!/usr/bin/env node
// Builds the core of the AArch64 translator (src/arm64/core, Rust) into src/arm64/core.wasm, which is committed:
//
//   node tools/arm64/build-core.mjs
//
// Needs the Rust toolchain that src/arm64/core/rust-toolchain.toml names, with the wasm32-unknown-unknown target
// (rustup installs both on the first build). The decode table is generated from src/arm64/decode.ts first.
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const crate = path.join(root, 'src', 'arm64', 'core');
const target = path.join(root, '.test-build', 'arm64-core');

// No state of its own in the memory: every thread of a process has an instance, and they share the memory.
for (const file of readdirSync(path.join(crate, 'src'))) {
  const text = readFileSync(path.join(crate, 'src', file), 'utf8');
  if (/\bstatic\s+mut\b|\bthread_local\b/.test(text)) throw new Error(`${file}: the core keeps no mutable statics (its state is in the thread's block)`);
}

execFileSync(process.execPath, [path.join(root, 'tools', 'arm64', 'gen-core-table.mjs')], { stdio: 'inherit' });
execFileSync('cargo', ['build', '--release', '--locked'], {
  cwd: crate,
  stdio: 'inherit',
  // The same bytes wherever the checkout is.
  env: { ...process.env, CARGO_TARGET_DIR: target, RUSTFLAGS: undefined, CARGO_ENCODED_RUSTFLAGS: undefined },
});
const built = path.join(target, 'wasm32-unknown-unknown', 'release', 'arm64core.wasm');
const bytes = readFileSync(built);

// Its constants must end below what the threads of a process share about its code (cpu.rs CODE_SHARED: 32 KiB),
// itself below 64 KiB, the lowest address a program is put at (elf.ts PIE_BASE), and nothing but constants may be
// there: __data_end is where its data (.rodata, .data, .bss) ends.
const module = new WebAssembly.Module(bytes);
const memory = new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true });
const instance = new WebAssembly.Instance(module, { env: { memory, now: () => 0 } });
const dataEnd = instance.exports.__data_end.value;
if (dataEnd > 0x8000) throw new Error(`the core's data ends at 0x${dataEnd.toString(16)}, above the 32 KiB it has`);
const imports = WebAssembly.Module.imports(module);
const imported = imports.map((i) => `${i.kind} ${i.module}.${i.name}`).sort().join(', ');
if (imported !== 'function env.now, memory env.memory') throw new Error(`the core imports other than the memory and the clock: ${imported}`);

copyFileSync(built, path.join(crate, '..', 'core.wasm'));
console.log(`src/arm64/core.wasm: ${bytes.length} bytes; data ends at 0x${dataEnd.toString(16)}`);
