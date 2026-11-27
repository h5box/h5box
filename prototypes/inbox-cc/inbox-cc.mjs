#!/usr/bin/env node
// Minimal in-box freestanding C compiler + prepare-wasm runner using @yowasp/clang
// and binaryen. Designed to run inside h5box's /usr/bin/node (and also works on
// native Node). Produces ready-to-run WALI WebAssembly binaries (no libc/sysroot).
//
// Single-file usage:
//   node inbox-cc.mjs --clang /opt/yowasp-clang --prepare-wasm /work/prepare-wasm.mjs \
//     -I /work/include -O -o /usr/bin/hello /work/hello.c
//
// Batch usage (reuses one loaded clang + binaryen instance across multiple programs):
//   node inbox-cc.mjs --clang /opt/yowasp-clang --prepare-wasm /work/prepare-wasm.mjs \
//     --batch /work/jobs.json

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

/** Freestanding WALI flags, matching tools/build-programs.mjs. */
export const FREESTANDING_FLAGS = [
  '--target=wasm32-unknown-unknown',
  '-O2',
  '-g0',
  '-nostdlib',
  '-ffreestanding',
  '-fno-builtin',
  '-Wall',
  '-Wno-unused-function',
  '-Wno-unused-variable',
  '-matomics',
  '-mbulk-memory',
  '-mmutable-globals',
  '-Wl,--shared-memory',
  '-Wl,--export-memory',
  '-Wl,--max-memory=2147483648',
  '-Wl,-z,stack-size=262144',
  '-Wl,--export-table',
];

function readDirTree(dir) {
  const tree = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) tree[entry.name] = readDirTree(full);
    else if (entry.isFile()) tree[entry.name] = new Uint8Array(fs.readFileSync(full));
  }
  return tree;
}

function parseArgs(argv) {
  const opts = {
    clangDir: '/opt/yowasp-clang',
    prepareWasmPath: null,
    prepare: true,
    optimize: false,
    signalPoll: true,
    forceAsyncify: false,
    includeDirs: [],
    extraFlags: [],
    inputs: [],
    output: null,
    rawOut: null,
    batch: null,
    optLevel: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--clang') opts.clangDir = argv[++i];
    else if (a === '--prepare-wasm') opts.prepareWasmPath = argv[++i];
    else if (a === '--no-prepare') opts.prepare = false;
    else if (a === '--optimize' || a === '-O') opts.optimize = true;
    else if (a === '--no-signal-poll') opts.signalPoll = false;
    else if (a === '--force-asyncify') opts.forceAsyncify = true;
    else if (a === '--raw-out') opts.rawOut = argv[++i];
    else if (a === '--batch') opts.batch = argv[++i];
    else if (a === '-I') opts.includeDirs.push(argv[++i]);
    else if (a.startsWith('-I') && a.length > 2) opts.includeDirs.push(a.slice(2));
    else if (a === '-o') opts.output = argv[++i];
    else if (/^-O[0123sz]$/.test(a)) opts.optLevel = a;
    else if (a.startsWith('-')) opts.extraFlags.push(a);
    else opts.inputs.push(a);
  }
  return opts;
}

async function compileOne(runClang, prepareWasm, job) {
  const vfs = {};
  const incFlags = [];
  for (let i = 0; i < job.includeDirs.length; i++) {
    const mountName = `inc${i}`;
    vfs[mountName] = readDirTree(job.includeDirs[i]);
    incFlags.push(`-I${mountName}`);
  }
  const vfsInputs = [];
  for (const file of job.inputs) {
    const base = path.basename(file);
    vfs[base] = new Uint8Array(fs.readFileSync(file));
    vfsInputs.push(base);
  }
  const baseFlags = job.optLevel
    ? FREESTANDING_FLAGS.map((f) => (f === '-O2' ? job.optLevel : f))
    : FREESTANDING_FLAGS;
  const args = ['clang', ...baseFlags, ...incFlags, ...(job.extraFlags || []), ...vfsInputs, '-o', 'out.wasm'];

  let stderr = '';
  const dec = new TextDecoder();
  const tc0 = performance.now();
  const outFiles = await runClang(args, vfs, {
    stdout: (b) => { if (b) process.stdout.write(b); },
    stderr: (b) => { if (b) stderr += dec.decode(b, { stream: true }); },
    fetchProgress: () => {},
    decodeASCII: false,
  });
  const tc1 = performance.now();
  const raw = outFiles['out.wasm'];
  if (!raw) throw new Error(`clang did not produce out.wasm\n${stderr}`);
  if (job.rawOut) {
    fs.mkdirSync(path.dirname(job.rawOut), { recursive: true });
    fs.writeFileSync(job.rawOut, raw);
  }

  let finalBytes = raw;
  let prepareMs = 0;
  let reason = 'skipped (--no-prepare)';
  if (job.prepare) {
    const tp0 = performance.now();
    const prep = prepareWasm(raw, {
      optimize: !!job.optimize,
      signalPoll: job.signalPoll !== false,
      force: !!job.forceAsyncify,
    });
    const tp1 = performance.now();
    prepareMs = tp1 - tp0;
    finalBytes = prep.bytes;
    reason = prep.reason;
  }

  fs.mkdirSync(path.dirname(job.output), { recursive: true });
  fs.writeFileSync(job.output, finalBytes);
  fs.chmodSync(job.output, 0o755);

  return {
    name: job.name || path.basename(job.output),
    output: job.output,
    compileMs: +(tc1 - tc0).toFixed(1),
    prepareMs: +prepareMs.toFixed(1),
    rawBytes: raw.length,
    finalBytes: finalBytes.length,
    reason,
    stderr: stderr.trim(),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.batch && (!opts.inputs.length || !opts.output)) {
    console.error(
      'usage: node inbox-cc.mjs [--clang DIR] [--prepare-wasm FILE] [--no-prepare] [-O] [-I DIR]... [-o OUT] INPUT.c...\n' +
      '       node inbox-cc.mjs [--clang DIR] [--prepare-wasm FILE] --batch JOBS.json',
    );
    process.exit(2);
  }

  const t0 = performance.now();
  const bundlePath = path.join(opts.clangDir, 'gen/bundle.js');
  const { runClang, version } = await import(bundlePath);
  await runClang(null, {}, { fetchProgress: () => {} });
  const clangPreloadMs = +(performance.now() - t0).toFixed(1);

  let prepareWasm = null;
  let prepareLoadMs = 0;
  const needPrepare = opts.batch
    ? JSON.parse(fs.readFileSync(opts.batch, 'utf8')).some((j) => j.prepare !== false)
    : opts.prepare;
  if (needPrepare) {
    const prepPath = opts.prepareWasmPath || path.join(path.dirname(new URL(import.meta.url).pathname), 'prepare-wasm.mjs');
    const tp0 = performance.now();
    ({ prepareWasm } = await import(prepPath));
    prepareLoadMs = +(performance.now() - tp0).toFixed(1);
  }

  const jobs = opts.batch
    ? JSON.parse(fs.readFileSync(opts.batch, 'utf8')).map((j) => ({
        includeDirs: opts.includeDirs,
        prepare: opts.prepare,
        optimize: opts.optimize,
        signalPoll: opts.signalPoll,
        forceAsyncify: opts.forceAsyncify,
        ...j,
      }))
    : [opts];

  const results = [];
  for (const job of jobs) {
    results.push(await compileOne(runClang, prepareWasm, job));
  }

  console.log(JSON.stringify({ clangVersion: version, clangPreloadMs, prepareLoadMs, results }, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
