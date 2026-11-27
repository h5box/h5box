#!/usr/bin/env node
// Probes @yowasp/clang for wasm32-unknown-linux-muslwali target support,
// driver defaults (compared against tools/toolchain/wali-cc and check-dl.py),
// exception encoding (legacy try/catch vs try_table), lrint builtin ABI,
// and package / llvm-resources.tar size breakdown.
//
// Usage:
//   node prototypes/inbox-cc/probe-target.mjs --clang /path/to/@yowasp/clang

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const idx = process.argv.indexOf('--clang');
const clangDir = idx >= 0 ? path.resolve(process.argv[idx + 1]) : process.env.YOWASP_CLANG;
if (!clangDir || !fs.existsSync(path.join(clangDir, 'gen/bundle.js'))) {
  console.error('usage: node prototypes/inbox-cc/probe-target.mjs --clang <@yowasp/clang dir>');
  process.exit(2);
}

const { runClang, runLLVM, version } = await import(path.join(clangDir, 'gen/bundle.js'));
const TARGET = 'wasm32-unknown-linux-muslwali';

async function run(fn, args, files = {}) {
  let out = '', err = '';
  const dec = new TextDecoder();
  try {
    const res = await fn(args, files, {
      stdout: (b) => { if (b) out += dec.decode(b, { stream: true }); },
      stderr: (b) => { if (b) err += dec.decode(b, { stream: true }); },
      fetchProgress: () => {},
      decodeASCII: false,
    });
    return { code: 0, out, err, files: res };
  } catch (e) {
    return { code: e.code ?? -1, out, err: err + (e.code === undefined ? `\n${e.stack}` : ''), files: e.files };
  }
}

function parseCustomSections(bytes) {
  let i = 8;
  const uleb = () => { let r = 0, s = 0; while (true) { const b = bytes[i++]; r |= (b & 0x7f) << s; if (!(b & 0x80)) return r; s += 7; } };
  const str = () => { const n = uleb(); const s = new TextDecoder().decode(bytes.subarray(i, i + n)); i += n; return s; };
  const out = {};
  while (i < bytes.length) {
    const id = bytes[i++];
    const size = uleb();
    const end = i + size;
    if (id === 0) {
      const name = str();
      if (name === 'target_features') {
        const count = uleb();
        out.target_features = [];
        for (let k = 0; k < count; k++) out.target_features.push(String.fromCharCode(bytes[i++]) + str());
      } else if (name === 'dylink.0') {
        out.hasDylink0 = true;
      }
    }
    i = end;
  }
  return out;
}

console.log(`=== @yowasp/clang ${version} ===`);
console.log((await run(runClang, ['clang', '--version'])).out.trim());
console.log('\n=== Registered targets (-print-targets) ===');
console.log((await run(runClang, ['clang', '-print-targets'])).err.trim());

console.log('\n=== Direct runLLVM queries for WALI ===');
for (const q of [['-dumpmachine'], ['-dumpversion'], ['-print-resource-dir'], ['-print-libgcc-file-name'], ['-print-search-dirs']]) {
  const r = await run(runLLVM, ['clang', `--target=${TARGET}`, '--sysroot=/sysroot', ...q]);
  console.log(`  ${q[0]}: ${r.out.trim().replace(/\n/g, ' | ')}`);
}

console.log('\n=== Key predefined macros (-pthread) ===');
const mac = await run(runClang, ['clang', `--target=${TARGET}`, '-pthread', '-dM', '-E', 'e.c'], { 'e.c': '' });
const wanted = [
  '__wali__', '__linux__', '__wasm32__', '__SIZEOF_LONG__', '__SIZEOF_POINTER__',
  '__SIZEOF_SIZE_T__', '__SIZEOF_LONG_DOUBLE__', '__LDBL_MANT_DIG__', '__SIZEOF_INT128__',
  '__wasm_atomics__', '__wasm_bulk_memory__', '__wasm_mutable_globals__', '__wasm_sign_ext__',
];
for (const m of wanted) {
  const line = mac.out.split('\n').find((l) => l.startsWith(`#define ${m} `));
  console.log(`  ${line || `(missing ${m})`}`);
}

const fakeSysroot = {
  sysroot: {
    include: { 'c++': { v1: {} }, 'wasm32-linux-muslwali': {} },
    lib: {
      'wasm32-linux-muslwali': {
        eh: { 'libc++.a': new Uint8Array(), 'libc++abi.a': new Uint8Array(), 'libunwind.a': new Uint8Array() },
        'crt1.o': new Uint8Array(),
        'libc.a': new Uint8Array(),
      },
    },
  },
  'a.c': 'int main(void){return 0;}\n',
  'a.cpp': 'extern "C" void ext_throw(); extern "C" int test_eh(int x){ try { if (x) ext_throw(); } catch (...) { return 42; } return 0; }\n',
};

console.log('\n=== Driver defaults vs tools/toolchain/check-dl.py (LLVM 23.1.4) ===');
const dCompile = (await run(runClang, ['clang', `--target=${TARGET}`, '--sysroot=/sysroot', '-###', '-c', 'a.c'], fakeSysroot)).err;
const dShared = (await run(runClang, ['clang', `--target=${TARGET}`, '--sysroot=/sysroot', '-###', '-shared', '-o', 'x.so', 'a.c'], fakeSysroot)).err;
const dCxxEh = (await run(runClang, ['clang++', `--target=${TARGET}`, '--sysroot=/sysroot', '-pthread', '-fwasm-exceptions', '-###', 'a.cpp', '-o', 'x.wasm'], fakeSysroot)).err;

const ehObj = await run(runClang, ['clang++', `--target=${TARGET}`, '-pthread', '-O2', '-fwasm-exceptions', '-c', 'a.cpp', '-o', 'a.o'], { 'a.cpp': fakeSysroot['a.cpp'] });
const ehDis = (await run(runLLVM, ['objdump', '-d', 'a.o'], { 'a.o': ehObj.files['a.o'] })).out;

const sideSrc = 'extern int ext_fn(int); int bss; __attribute__((constructor)) static void c(void){bss=1;} __attribute__((weak)) int w(void){return 9;} int f(int x){return ext_fn(x)+w()+bss;}\n';
const sideO = await run(runClang, ['clang', `--target=${TARGET}`, '-pthread', '-fPIC', '-fvisibility=default', '-O2', '-c', 's.c', '-o', 's.o'], { 's.c': sideSrc });
const linkUndef = await run(runClang, ['clang', `--target=${TARGET}`, '-shared', '-nostdlib', '-pthread', '-Wl,--no-entry', '-Wl,--shared-memory', '-Wl,--max-memory=4294967296', 's.o', '-o', 'u.so'], { 's.o': sideO.files['s.o'] });
const linkOk = await run(runClang, ['clang', `--target=${TARGET}`, '-shared', '-nostdlib', '-pthread', '-Wl,--no-entry', '-Wl,--unresolved-symbols=import-dynamic', '-Wl,-Bsymbolic', '-Wl,--shared-memory', '-Wl,--max-memory=4294967296', 's.o', '-o', 'ok.so'], { 's.o': sideO.files['s.o'] });
const okMod = new WebAssembly.Module(linkOk.files['ok.so']);
const okImports = WebAssembly.Module.imports(okMod).map((i) => `${i.module}.${i.name}`);
const okExports = WebAssembly.Module.exports(okMod).map((e) => e.name);

const checks = [
  ['driver compiles with -fvisibility=hidden', dCompile.includes('-fvisibility=hidden')],
  ['driver links -shared with crt1-reactor.o and --entry _initialize', dShared.includes('crt1-reactor.o') && dShared.includes('_initialize')],
  ['wasm-ld -shared refuses undefined symbols', linkUndef.code !== 0],
  ['wasm-ld -shared does not export __wasm_call_ctors', !okExports.includes('__wasm_call_ctors')],
  ['wasm-ld imports a library\'s own weak definitions', okImports.includes('env.w') && okExports.includes('w')],
  ['clang emits legacy EH (try/catch, not try_table)', /\btry\b/.test(ehDis) && !ehDis.includes('try_table')],
  ['driver auto-searches lib/wasm32-linux-muslwali/eh under -fwasm-exceptions', dCxxEh.includes('/sysroot/lib/wasm32-linux-muslwali/eh')],
];
for (const [label, ok] of checks) console.log(`  [${ok ? 'SAME' : 'DIFF'}] ${label}`);

console.log('\n=== target_features of WALI -pthread -fPIC object ===');
console.log(' ', parseCustomSections(sideO.files['s.o']).target_features);

console.log('\n=== Package size breakdown ===');
for (const rel of ['gen/llvm.core.wasm', 'gen/llvm-resources.tar', 'gen/bundle.js']) {
  const buf = fs.readFileSync(path.join(clangDir, rel));
  const gz = zlib.gzipSync(buf, { level: 9 });
  console.log(`  ${rel.padEnd(24)} raw=${(buf.length / 1048576).toFixed(2)} MiB  gzip-9=${(gz.length / 1048576).toFixed(2)} MiB`);
}
