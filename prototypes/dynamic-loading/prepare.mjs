#!/usr/bin/env node
// Prepares the prototype's programs and side modules (what tools/prepare-wasm.mjs
// would do with a flag for dynamic loading; docs/dynamic-loading.md):
//
//   node prepare.mjs main       <in.wasm> <out.wasm> [-O]
//       Asyncify as prepare-wasm does, but the unwind state (__asyncify_state,
//       __asyncify_data) is exported, so that side modules that went through
//       Asyncify share it; then the signal poll. Writes <out>.unwind: the
//       exported functions that can unwind (for side-async --unwind).
//   node prepare.mjs side-async <in.so> <out.so> [-O] [--unwind <file>]
//       Asyncify with the state imported from the main program. Every import
//       may unwind, or only the setjmp family and the exports named in
//       <file>; then the signal poll.
//   node prepare.mjs side-plain <in.so> <out.so> [-O]
//       No Asyncify: every function the main program can reach (exports and
//       table entries) counts itself in the imported global h5box.side_depth,
//       so that fork() and setjmp() in the main program refuse while one of
//       its frames is on the stack; then the signal poll.

import fs from 'node:fs';
import binaryen from 'binaryen';
import { ASYNCIFY_IMPORTS, prepareWasm } from '../../tools/prepare-wasm.mjs';

const B = binaryen;
const F = B.Features;

function read(bytes) {
  const mod = B.readBinary(bytes);
  mod.setFeatures(mod.getFeatures() | F.Atomics | F.MutableGlobals | F.BulkMemory | F.SignExt | F.NontrappingFPToInt);
  return mod;
}

/** Runs asyncify with the given pass arguments; returns the names of the functions it instruments. */
function asyncify(mod, args, optimize) {
  B.setOptimizeLevel(optimize ? 2 : 1);
  B.setShrinkLevel(0);
  B.setDebugInfo(false);
  B.clearPassArguments();
  for (const [k, v] of Object.entries(args)) B.setPassArgument(k, v);
  B.setPassArgument('asyncify-verbose', '1');
  // Binaryen prints its decisions to stdout (it holds on to console.log): read them off the stream.
  const changing = new Set();
  const write = process.stdout.write;
  let pending = '';
  process.stdout.write = (chunk, ...rest) => {
    pending += String(chunk);
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const m = /^\[asyncify\] (.+?) (can change the state|is an import that can change the state)/.exec(line);
      if (m) changing.add(m[1]);
      else if (line) write.call(process.stdout, line + '\n');
    }
    const cb = rest.find((r) => typeof r === 'function');
    if (cb) cb();
    return true;
  };
  try {
    mod.runPasses(['asyncify']);
  } finally {
    process.stdout.write = write;
  }
  B.clearPassArguments();
  if (optimize) mod.optimize();
  return changing;
}

function exportsOf(mod) {
  const out = [];
  for (let i = 0; i < mod.getNumExports(); i++) out.push(B.getExportInfo(mod.getExportByIndex(i)));
  return out;
}

export function prepareMain(bytes, optimize) {
  const mod = read(bytes);
  let unwinding;
  try {
    unwinding = asyncify(mod, { 'asyncify-imports': ASYNCIFY_IMPORTS.join(','), 'asyncify-export-globals': '1' }, optimize);
    if (!mod.validate()) throw new Error('invalid module after asyncify');
    const names = exportsOf(mod)
      .filter((e) => e.kind === B.ExternalFunction && unwinding.has(e.value))
      .map((e) => e.name)
      .sort();
    return { bytes: mod.emitBinary(), unwind: names, instrumented: unwinding.size };
  } finally {
    mod.dispose();
  }
}

// <setjmp.h> declares the setjmp family as imports of module wali.
const SJ = ['setjmp', '_setjmp', 'sigsetjmp'].flatMap((n) => [`wali.${n}`, `env.${n}`]);

export function prepareSideAsync(bytes, optimize, unwindList) {
  const mod = read(bytes);
  try {
    const args = { 'asyncify-import-globals': '1' };
    if (unwindList) args['asyncify-imports'] = [...SJ, ...unwindList.map((n) => `env.${n}`)].join(',');
    const changing = asyncify(mod, args, optimize);
    if (!mod.validate()) throw new Error('invalid module after asyncify');
    return { bytes: mod.emitBinary(), instrumented: changing.size };
  } finally {
    mod.dispose();
  }
}

export function prepareSidePlain(bytes, optimize) {
  const mod = read(bytes);
  try {
    const DEPTH = '__h5box_side_depth';
    mod.addGlobalImport(DEPTH, 'h5box', 'side_depth', B.i32, true);
    const targets = new Set();
    const exps = exportsOf(mod).filter((e) => e.kind === B.ExternalFunction);
    for (const e of exps) targets.add(e.value);
    const segs = [];
    for (let i = 0; i < mod.getNumElementSegments(); i++) {
      const info = B.getElementSegmentInfo(mod.getElementSegmentByIndex(i));
      segs.push(info);
      for (const n of info.data) targets.add(n);
    }
    const wrapper = new Map();
    for (const name of targets) {
      const fn = B.getFunctionInfo(mod.getFunction(name));
      const params = B.expandType(fn.params);
      const results = fn.results;
      const args = params.map((t, i) => mod.local.get(i, t));
      const inc = (d) => mod.global.set(DEPTH, mod.i32.add(mod.global.get(DEPTH, B.i32), mod.i32.const(d)));
      const w = `${name}$h5box_counted`;
      const call = mod.call(name, args, results);
      const body =
        results === B.none
          ? mod.block(null, [inc(1), call, inc(-1)], B.none)
          : mod.block(null, [inc(1), mod.local.set(params.length, call), inc(-1), mod.local.get(params.length, results)], results);
      mod.addFunction(w, fn.params, results, results === B.none ? [] : [results], body);
      wrapper.set(name, w);
    }
    for (const e of exps) {
      mod.removeExport(e.name);
      mod.addFunctionExport(wrapper.get(e.value), e.name);
    }
    for (const info of segs) {
      const seg = mod.getElementSegment(info.name);
      const offset = mod.copyExpression(B.getElementSegmentInfo(seg).offset);
      mod.removeElementSegment(info.name);
      mod.addActiveElementSegment(info.table, info.name, info.data.map((n) => wrapper.get(n) ?? n), offset);
    }
    if (optimize) {
      B.setOptimizeLevel(2);
      mod.optimize();
    }
    if (!mod.validate()) throw new Error('invalid module after adding the frame count');
    return { bytes: mod.emitBinary(), counted: targets.size };
  } finally {
    mod.dispose();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [mode, inp, out] = args;
  const optimize = args.includes('-O');
  const u = args.indexOf('--unwind');
  const unwindList = u >= 0 ? fs.readFileSync(args[u + 1], 'utf8').split('\n').filter(Boolean) : null;
  if (!mode || !inp || !out) {
    console.error('usage: prepare.mjs main|side-async|side-plain <in> <out> [-O] [--unwind <file>]');
    process.exit(2);
  }
  const t0 = Date.now();
  const input = new Uint8Array(fs.readFileSync(inp));
  let r;
  let note;
  if (mode === 'main') {
    r = prepareMain(input, optimize);
    fs.writeFileSync(`${out}.unwind`, r.unwind.join('\n') + '\n');
    note = `asyncify (state exported), ${r.instrumented} functions can unwind, ${r.unwind.length} of them exported`;
  } else if (mode === 'side-async') {
    r = prepareSideAsync(input, optimize, unwindList);
    note = `asyncify (state imported${unwindList ? `, ${unwindList.length} unwinding exports listed` : ', every import may unwind'}), ${r.instrumented} functions`;
  } else if (mode === 'side-plain') {
    r = prepareSidePlain(input, optimize);
    note = `frame count in ${r.counted} functions`;
  } else {
    console.error(`unknown mode ${mode}`);
    process.exit(2);
  }
  const polled = prepareWasm(r.bytes, { optimize: false });
  fs.writeFileSync(out, polled.bytes);
  console.log(`${inp}: ${mode}: ${note}; ${polled.reason} (${input.length} -> ${polled.bytes.length} bytes, ${Date.now() - t0} ms)`);
}
