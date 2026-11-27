#!/usr/bin/env node
// Benchmarks @yowasp/clang and prepare-wasm (binaryen) on host native Node vs
// h5box's /usr/bin/node: cold/warm C & C++ compile times, preload breakdown,
// single-file & multi-file scaling, and optional Asyncify scaling on demo/apps.
//
// Usage:
//   node prototypes/inbox-cc/bench.mjs --clang /path/to/@yowasp/clang [--asyncify]

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { SIGNAL_POLL_IMPORT, SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT } = await import(path.join(root, 'src/wasm/module.ts'));

const idx = process.argv.indexOf('--clang');
const clangDir = idx >= 0 ? path.resolve(process.argv[idx + 1]) : process.env.YOWASP_CLANG;
const runAsyncify = process.argv.includes('--asyncify');
const rootfs = path.join(root, 'demo/rootfs.h5img');
if (!clangDir || !fs.existsSync(path.join(clangDir, 'gen/bundle.js'))) {
  console.error('usage: node prototypes/inbox-cc/bench.mjs --clang <@yowasp/clang dir> [--asyncify]');
  process.exit(2);
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-inbox-cc-bench-'));

// Child script executed both on host Node and inside h5box's /usr/bin/node.
const WORKER_SCRIPT = `
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

const mode = process.argv[2];
const clangDir = process.argv[3];
const t0 = performance.now();
const { runClang } = await import(clangDir + '/gen/bundle.js');
const helloC = '#include <stdio.h>\\nint main(void){printf("hello\\\\n");return 0;}\\n';
const out1 = await runClang(['clang', 'hello.c', '-o', 'hello.wasm'], { 'hello.c': helloC }, { fetchProgress: () => {}, decodeASCII: false, stdout: () => {}, stderr: () => {} });
const t1 = performance.now();
const out2 = await runClang(['clang', 'hello.c', '-o', 'hello.wasm'], { 'hello.c': helloC }, { fetchProgress: () => {}, decodeASCII: false, stdout: () => {}, stderr: () => {} });
const t2 = performance.now();

const cpp = '#include <iostream>\\n#include <vector>\\n#include <algorithm>\\nint main(){std::vector<int> v{3,1,4,1,5}; std::sort(v.begin(),v.end()); for(int x:v) std::cout<<x<<" "; std::cout<<"\\\\n";}\\n';
const tCpp0 = performance.now();
const outCpp = await runClang(['clang++', '-O2', '-fno-exceptions', 'a.cpp', '-o', 'a.wasm'], { 'a.cpp': cpp }, { decodeASCII: false, stdout: () => {}, stderr: () => {} });
const tCpp1 = performance.now();

const tM0 = performance.now();
const objs = {};
for (let i = 0; i < 10; i++) {
  const src = \`int f\${i}(int x){ int s=x; for(int k=0;k<32;k++) s=(s*31+k+\${i}); return s; }\\n\`;
  const r = await runClang(['clang', '--target=wasm32-unknown-unknown', '-O2', '-c', \`m\${i}.c\`, '-o', \`m\${i}.o\`], { [\`m\${i}.c\`]: src }, { decodeASCII: false, stdout: () => {}, stderr: () => {} });
  objs[\`m\${i}.o\`] = r[\`m\${i}.o\`];
}
const mainSrc = Array.from({ length: 10 }, (_, i) => \`int f\${i}(int);\`).join('\\n') + '\\nint _start(void){ return ' + Array.from({ length: 10 }, (_, i) => \`f\${i}(\${i})\`).join('+') + '; }\\n';
objs['main.o'] = (await runClang(['clang', '--target=wasm32-unknown-unknown', '-O2', '-c', 'main.c', '-o', 'main.o'], { 'main.c': mainSrc }, { decodeASCII: false, stdout: () => {}, stderr: () => {} }))['main.o'];
const linked = await runClang(['clang', '--target=wasm32-unknown-unknown', '-nostdlib', '-Wl,--no-entry', ...Object.keys(objs), '-o', 'app.wasm'], objs, { decodeASCII: false, stdout: () => {}, stderr: () => {} });
const tM1 = performance.now();

console.log(JSON.stringify({
  mode,
  cColdMs: +(t1 - t0).toFixed(1),
  cWarmMs: +(t2 - t1).toFixed(1),
  cOutBytes: out2['hello.wasm'].length,
  cppWarmMs: +(tCpp1 - tCpp0).toFixed(1),
  cppOutBytes: outCpp['a.wasm'].length,
  multi11WarmMs: +(tM1 - tM0).toFixed(1),
  multiOutBytes: linked['app.wasm'].length,
}));
`;

const ASYNCIFY_SCRIPT = `
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

const mode = process.argv[2];
const prepMod = process.argv[3];
const file = process.argv[4];
const opt = process.argv[5] === '1';
const t0 = performance.now();
const { prepareWasm } = await import(prepMod);
const tLoad = performance.now();
const bytes = new Uint8Array(fs.readFileSync(file));
const t1 = performance.now();
const res = prepareWasm(bytes, { force: true, optimize: opt });
const t2 = performance.now();
console.log(JSON.stringify({
  mode, file: file.split('/').pop(), opt,
  loadMs: +(tLoad - t0).toFixed(1),
  asyncifyMs: +(t2 - t1).toFixed(1),
  inKiB: +(bytes.length / 1024).toFixed(1),
  outKiB: +(res.bytes.length / 1024).toFixed(1),
}));
`;

function runTimed(label, cmd) {
  const t0 = performance.now();
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', cwd: root });
  const wallMs = +(performance.now() - t0).toFixed(1);
  if (r.status !== 0) {
    console.error(`[${label}] FAILED (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
    process.exit(1);
  }
  const lastLine = r.stdout.trim().split('\n').pop();
  console.log(`${label.padEnd(32)} wall=${String(wallMs).padStart(8)} ms | ${lastLine}`);
}

try {
  fs.writeFileSync(path.join(stage, 'worker.mjs'), WORKER_SCRIPT);
  fs.writeFileSync(path.join(stage, 'asyncify.mjs'), ASYNCIFY_SCRIPT);
  fs.mkdirSync(path.join(stage, 'node_modules/binaryen'), { recursive: true });
  fs.writeFileSync(
    path.join(stage, 'wasm-constants.mjs'),
    `export const SIGNAL_POLL_MODULE = ${JSON.stringify(SIGNAL_POLL_MODULE)};\n` +
    `export const SIGNAL_WORD_IMPORT = ${JSON.stringify(SIGNAL_WORD_IMPORT)};\n` +
    `export const SIGNAL_POLL_IMPORT = ${JSON.stringify(SIGNAL_POLL_IMPORT)};\n`,
  );
  fs.writeFileSync(
    path.join(stage, 'prepare-wasm.mjs'),
    fs.readFileSync(path.join(root, 'tools/prepare-wasm.mjs'), 'utf8')
      .replace("from '../src/wasm/module.ts'", "from './wasm-constants.mjs'"),
  );

  const boxBase = [
    process.execPath, 'bin/h5box.mjs', '--rootfs', rootfs, '--js-executables',
    '--mount', `${clangDir}:/opt/yowasp-clang:ro`,
    '--mount', `${stage}:/work`,
    '--mount', `${path.join(root, 'node_modules/binaryen')}:/work/node_modules/binaryen:ro`,
  ];

  console.log('=== Compile benchmark (host native Node vs h5box Node) ===');
  runTimed('host clang', [process.execPath, path.join(stage, 'worker.mjs'), 'host', clangDir]);
  runTimed('h5box clang (--mount ro)', [...boxBase, '/usr/bin/node', '/work/worker.mjs', 'box', '/opt/yowasp-clang']);

  if (runAsyncify) {
    console.log('\n=== Asyncify benchmark (prepare-wasm --force on demo/apps) ===');
    const appsDir = path.join(root, 'demo/apps');
    const boxAsync = [...boxBase, '--mount', `${appsDir}:/apps:ro`];
    for (const [name, opt] of [['envsubst.wasm', false], ['column.wasm', false], ['curl.wasm', false]]) {
      const p = path.join(appsDir, name);
      if (!fs.existsSync(p)) continue;
      const flag = opt ? '1' : '0';
      runTimed(`host ${name}`, [process.execPath, path.join(stage, 'asyncify.mjs'), 'host', path.join(root, 'tools/prepare-wasm.mjs'), p, flag]);
      runTimed(`box  ${name}`, [...boxAsync, '/usr/bin/node', '/work/asyncify.mjs', 'box', '/work/prepare-wasm.mjs', `/apps/${name}`, flag]);
    }
  }
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
