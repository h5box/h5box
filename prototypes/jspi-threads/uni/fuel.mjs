// Time slices for a thread nobody can interrupt.
//
// tools/prepare-wasm.mjs puts a check at the head of every loop: it loads the
// thread's signal word, which the kernel sets from its own thread when the
// thread has a signal to take. With every thread on the kernel's thread, the
// kernel does not run while a loop does: nothing sets the word, a loop that
// makes no system call never ends, and nothing else in the box runs meanwhile.
//
// fuelize() turns each of those checks into a counter: a global that the loop
// head decrements, calling the same import (h5box.signal_poll) when it runs
// out. The runtime (uni.mjs) refills it there, takes signals, and, when the
// thread's slice is over, lets the others run.
//
// For the experiment it rewrites prepared binaries through Binaryen's text
// format (the check is one expression, the same everywhere); a real version
// would be a mode of prepare-wasm's addSignalPoll.

import binaryen from 'binaryen';

export const FUEL_GLOBAL = '__h5box_fuel';

/** Whether `bytes` is a shared library: its first section is the custom section dylink.0 (tools/prepare-wasm.mjs). */
function isSideModule(bytes) {
  return bytes.length > 20 && bytes[8] === 0 && new TextDecoder('latin1').decode(bytes.subarray(9, 24)).includes('dylink.0');
}

/**
 * The bytes of a prepared program with its loop-head checks counting instead; `bytes` itself if it has none, or
 * is a shared library (the text format would lose its dylink.0 section: libraries keep the check they have).
 */
export function fuelize(bytes) {
  if (isSideModule(bytes)) return bytes;
  const mod = binaryen.readBinary(bytes);
  let text;
  let features;
  try {
    const F = binaryen.Features;
    features = mod.getFeatures() | F.Atomics | F.MutableGlobals | F.BulkMemory | F.SignExt | F.NontrappingFPToInt;
    mod.setFeatures(features);
    let word = null;
    for (let i = 0; i < mod.getNumGlobals(); i++) {
      const g = binaryen.getGlobalInfo(mod.getGlobalByIndex(i));
      if (g.module === 'h5box' && g.base === 'signal_word') word = g.name;
    }
    if (word === null) return bytes;
    text = mod.emitText();
    const check = new RegExp(`\\(i32\\.atomic\\.load8_u\\s*\\(global\\.get \\$${word.replace(/[$]/g, '\\$')}\\)\\s*\\)`, 'g');
    const counted =
      `(block (result i32) (global.set $${FUEL_GLOBAL} (i32.sub (global.get $${FUEL_GLOBAL}) (i32.const 1)))` +
      ` (i32.le_s (global.get $${FUEL_GLOBAL}) (i32.const 0)))`;
    let checks = 0;
    text = text.replace(check, () => (checks++, counted));
    if (checks === 0) return bytes;
    const end = text.lastIndexOf(')');
    text =
      text.slice(0, end) +
      ` (global $${FUEL_GLOBAL} (mut i32) (i32.const 65536))\n (export "${FUEL_GLOBAL}" (global $${FUEL_GLOBAL}))\n` +
      text.slice(end);
  } finally {
    mod.dispose();
  }
  const out = binaryen.parseText(text);
  try {
    out.setFeatures(features);
    if (!out.validate()) throw new Error('fuelize produced an invalid module');
    return out.emitBinary();
  } finally {
    out.dispose();
  }
}
