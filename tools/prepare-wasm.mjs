#!/usr/bin/env node
// Ahead-of-time preparation of a Linux/WALI WebAssembly binary for linuxkit.
//
// WebAssembly cannot clone a call stack or resume a function in the middle,
// so fork(), vfork() and setjmp()/longjmp() need help from the toolchain.
// This tool runs Binaryen's Asyncify pass over the binary so that the
// linuxkit runtime can unwind and rewind the call stack around exactly
// those imports. Binaries that never fork or setjmp do not need it.
//
// Usage: node tools/prepare-wasm.mjs <in.wasm> <out.wasm> [--force] [-O]

import fs from 'node:fs';
import binaryen from 'binaryen';

/** Imports that may unwind/rewind the stack (module.name). */
export const ASYNCIFY_IMPORTS = [
  'wali.SYS_fork',
  'wali.SYS_vfork',
  'wali.setjmp',
  'wali._setjmp',
  'wali.sigsetjmp',
];

/**
 * @param {Uint8Array} bytes
 * @param {{force?: boolean, optimize?: boolean}} [opts]
 * @returns {{bytes: Uint8Array, changed: boolean, reason: string}}
 */
export function prepareWasm(bytes, opts = {}) {
  const imports = listFunctionImports(bytes);
  const needed = imports.filter((i) => ASYNCIFY_IMPORTS.includes(i));
  if (needed.length === 0 && !opts.force) {
    return { bytes, changed: false, reason: 'no fork/setjmp imports' };
  }
  if (hasExport(bytes, 'asyncify_start_unwind')) {
    return { bytes, changed: false, reason: 'already asyncified' };
  }
  const mod = binaryen.readBinary(bytes);
  try {
    // Keep the feature set the binary declares (plus the threads baseline that
    // every linuxkit program uses). Turning everything on would let Binaryen
    // emit encodings from proposals that engines do not ship yet.
    const F = binaryen.Features;
    mod.setFeatures(
      mod.getFeatures() | F.Atomics | F.MutableGlobals | F.BulkMemory | F.SignExt | F.NontrappingFPToInt,
    );
    binaryen.setPassArgument('asyncify-imports', ASYNCIFY_IMPORTS.join(','));
    binaryen.setOptimizeLevel(opts.optimize ? 2 : 1);
    binaryen.setShrinkLevel(0);
    binaryen.setDebugInfo(false);
    mod.runPasses(['asyncify']);
    if (opts.optimize) mod.optimize();
    const out = mod.emitBinary();
    return { bytes: out, changed: true, reason: 'asyncified for ' + needed.join(', ') };
  } finally {
    mod.dispose();
  }
}

// --- minimal wasm section scanning (enough to list imports/exports) -------

function readU32(buf, pos) {
  let result = 0, shift = 0, b;
  do {
    b = buf[pos.p++];
    result |= (b & 0x7f) << shift;
    shift += 7;
  } while (b & 0x80);
  return result >>> 0;
}
function readName(buf, pos) {
  const len = readU32(buf, pos);
  const s = Buffer.from(buf.buffer, buf.byteOffset + pos.p, len).toString('utf8');
  pos.p += len;
  return s;
}
function* sections(buf) {
  const pos = { p: 8 };
  while (pos.p < buf.length) {
    const id = buf[pos.p++];
    const size = readU32(buf, pos);
    yield { id, start: pos.p, end: pos.p + size };
    pos.p += size;
  }
}
function skipLimits(buf, pos) {
  const flags = buf[pos.p++];
  readU32(buf, pos);
  if (flags & 1) readU32(buf, pos);
}
function listFunctionImports(buf) {
  const out = [];
  for (const s of sections(buf)) {
    if (s.id !== 2) continue;
    const pos = { p: s.start };
    const n = readU32(buf, pos);
    for (let i = 0; i < n; i++) {
      const mod = readName(buf, pos);
      const name = readName(buf, pos);
      const kind = buf[pos.p++];
      if (kind === 0) { readU32(buf, pos); out.push(`${mod}.${name}`); }
      else if (kind === 1) { pos.p++; skipLimits(buf, pos); }
      else if (kind === 2) skipLimits(buf, pos);
      else if (kind === 3) { pos.p += 2; }
      else if (kind === 4) { pos.p++; readU32(buf, pos); }
    }
  }
  return out;
}
function hasExport(buf, wanted) {
  for (const s of sections(buf)) {
    if (s.id !== 7) continue;
    const pos = { p: s.start };
    const n = readU32(buf, pos);
    for (let i = 0; i < n; i++) {
      const name = readName(buf, pos);
      pos.p++;
      readU32(buf, pos);
      if (name === wanted) return true;
    }
  }
  return false;
}

// --- CLI -------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('-')));
  const [inp, out] = args.filter((a) => !a.startsWith('-'));
  if (!inp || !out) {
    console.error('usage: prepare-wasm.mjs <in.wasm> <out.wasm> [--force] [-O]');
    process.exit(2);
  }
  const t0 = Date.now();
  const input = new Uint8Array(fs.readFileSync(inp));
  const r = prepareWasm(input, { force: flags.has('--force'), optimize: flags.has('-O') });
  fs.writeFileSync(out, r.bytes);
  console.log(
    `${inp}: ${r.reason} (${input.length} -> ${r.bytes.length} bytes, ${Date.now() - t0} ms)`,
  );
}
