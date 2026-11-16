#!/usr/bin/env node
// Ahead-of-time preparation of a Linux/WALI WebAssembly binary for h5box.
//
// Two transformations, each applied once (running the tool again, or on a
// binary prepared by an older version, only adds what is missing):
//
//  * Asyncify, for binaries that import fork(), vfork() or setjmp():
//    WebAssembly cannot clone a call stack or resume a function in the
//    middle, so Binaryen's Asyncify pass lets the h5box runtime unwind and
//    rewind the call stack around exactly those imports.
//
//  * The signal poll, for every binary unless --no-signal-poll: a check at
//    each loop header so that a thread that makes no system calls still
//    takes signals (handlers, ^Z, interval timers). It atomically loads the
//    thread's signal word, whose address the runtime passes as an imported
//    immutable global, and calls an import only when the word is set; see
//    src/kernel/sigpoll.ts. It is added after Asyncify, which therefore never
//    instruments it; while the stack is being rewound the runtime clears the
//    word instead of taking signals.
//
// Usage: node tools/prepare-wasm.mjs <in.wasm> <out.wasm> [--force] [-O] [--no-signal-poll]
//   --force            run Asyncify even without fork/setjmp imports
//   -O                 optimize after Asyncify (before the signal poll is added)
//   --no-signal-poll   do not add the signal poll

import fs from 'node:fs';
import binaryen from 'binaryen';
import { SIGNAL_POLL_IMPORT, SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT } from '../src/wasm/module.ts';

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
 * @param {{force?: boolean, optimize?: boolean, signalPoll?: boolean}} [opts]
 * @returns {{bytes: Uint8Array, changed: boolean, reason: string}}
 */
export function prepareWasm(bytes, opts = {}) {
  const imports = listFunctionImports(bytes);
  const needed = imports.filter((i) => ASYNCIFY_IMPORTS.includes(i));
  const asyncified = hasExport(bytes, 'asyncify_start_unwind');
  const asyncify = (needed.length > 0 || !!opts.force) && !asyncified;
  const poll = opts.signalPoll !== false && !imports.includes(`${SIGNAL_POLL_MODULE}.${SIGNAL_POLL_IMPORT}`);
  if (!asyncify && !poll) {
    const reason = needed.length > 0 || asyncified ? 'already prepared' : 'no fork/setjmp imports';
    return { bytes, changed: false, reason };
  }
  const mod = binaryen.readBinary(bytes);
  try {
    // Keep the feature set the binary declares (plus the threads baseline that
    // every h5box program uses). Turning everything on would let Binaryen
    // emit encodings from proposals that engines do not ship yet.
    const F = binaryen.Features;
    mod.setFeatures(
      mod.getFeatures() | F.Atomics | F.MutableGlobals | F.BulkMemory | F.SignExt | F.NontrappingFPToInt,
    );
    binaryen.setOptimizeLevel(opts.optimize ? 2 : 1);
    binaryen.setShrinkLevel(0);
    binaryen.setDebugInfo(false);
    const done = [];
    if (asyncify) {
      binaryen.setPassArgument('asyncify-imports', ASYNCIFY_IMPORTS.join(','));
      mod.runPasses(['asyncify']);
      if (opts.optimize) mod.optimize();
      done.push('asyncified for ' + needed.join(', '));
    }
    if (poll) done.push(`signal poll at ${addSignalPoll(mod)} loops`);
    if (!mod.validate()) throw new Error('prepare-wasm produced an invalid module');
    return { bytes: mod.emitBinary(), changed: true, reason: done.join('; ') };
  } finally {
    mod.dispose();
  }
}

// --- the signal poll -------------------------------------------------------

const WORD = '__h5box_signal_word';
const POLL = '__h5box_signal_poll';

/**
 * Gives every loop a check of the signal word at its head. The call that
 * takes the signals is kept out of the loop itself, which would otherwise
 * contain a call and make V8 keep fewer of its values in registers (13-45%
 * slower in the loops measured, see docs/architecture.md). A loop
 * `(loop $L body)` becomes
 *
 *   (loop $outer                                   ;; the original node
 *     (block $done (result T)
 *       (block $poll
 *         (br $done (loop $L                       ;; body's branches still target $L
 *           (br_if $poll (i32.atomic.load8_u (global.get $word)))
 *           body)))
 *       (call $signal_poll)
 *       (br $outer)))                              ;; back to the head of $L
 *
 * The byte load is the cheapest atomic load (no alignment check). Loops that
 * nothing branches to run once and are left alone. Returns the loop count.
 */
function addSignalPoll(mod) {
  const B = binaryen;
  mod.addGlobalImport(WORD, SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT, B.i32, false);
  mod.addFunctionImport(POLL, SIGNAL_POLL_MODULE, SIGNAL_POLL_IMPORT, B.none, B.none);
  let loops = 0;
  const visit = (expr) => {
    const id = B.getExpressionId(expr);
    const children = CHILDREN.get(id);
    if (!children) throw new Error(`prepare-wasm: cannot add the signal poll to code with expression id ${id} (use --no-signal-poll)`);
    for (const child of children(expr)) if (child) visit(child);
    const name = id === B.LoopId ? B.Loop.getName(expr) : null;
    if (!name) return;
    const n = loops++;
    const outer = `__h5box_poll_outer${n}`;
    const done = `__h5box_poll_done${n}`;
    const poll = `__h5box_poll${n}`;
    const type = B.getExpressionType(expr);
    const check = mod.br(poll, mod.i32.atomic.load8_u(0, mod.global.get(WORD, B.i32)));
    const inner = mod.loop(name, mod.block(null, [check, B.Loop.getBody(expr)], B.auto));
    const leave =
      type === B.unreachable ? inner : type === B.none ? mod.block(null, [inner, mod.br(done)], B.auto) : mod.br(done, 0, inner);
    B.Loop.setName(expr, outer);
    B.Loop.setBody(expr, mod.block(done, [mod.block(poll, [leave], B.none), mod.call(POLL, [], B.none), mod.br(outer)], B.auto));
  };
  for (let i = 0; i < mod.getNumFunctions(); i++) {
    const fn = B.getFunctionInfo(mod.getFunctionByIndex(i));
    if (!fn.module) visit(fn.body);
  }
  return loops;
}

/** Child expressions by expression id, for the instructions C compilers emit. Unknown ids are refused. */
const CHILDREN = (() => {
  const B = binaryen;
  const get = (w, ...names) => (e) => names.map((n) => w[n](e));
  const operands = (w) => (e) => Array.from({ length: w.getNumOperands(e) }, (_, i) => w.getOperandAt(e, i));
  const none = () => [];
  return new Map([
    [B.BlockId, (e) => Array.from({ length: B.Block.getNumChildren(e) }, (_, i) => B.Block.getChildAt(e, i))],
    [B.IfId, get(B.If, 'getCondition', 'getIfTrue', 'getIfFalse')],
    [B.LoopId, get(B.Loop, 'getBody')],
    [B.BreakId, get(B.Break, 'getCondition', 'getValue')],
    [B.SwitchId, get(B.Switch, 'getCondition', 'getValue')],
    [B.CallId, operands(B.Call)],
    [B.CallIndirectId, (e) => [B.CallIndirect.getTarget(e), ...operands(B.CallIndirect)(e)]],
    [B.LocalSetId, get(B.LocalSet, 'getValue')],
    [B.GlobalSetId, get(B.GlobalSet, 'getValue')],
    [B.LoadId, get(B.Load, 'getPtr')],
    [B.StoreId, get(B.Store, 'getPtr', 'getValue')],
    [B.UnaryId, get(B.Unary, 'getValue')],
    [B.BinaryId, get(B.Binary, 'getLeft', 'getRight')],
    [B.SelectId, get(B.Select, 'getIfTrue', 'getIfFalse', 'getCondition')],
    [B.DropId, get(B.Drop, 'getValue')],
    [B.ReturnId, get(B.Return, 'getValue')],
    [B.MemoryGrowId, get(B.MemoryGrow, 'getDelta')],
    [B.AtomicRMWId, get(B.AtomicRMW, 'getPtr', 'getValue')],
    [B.AtomicCmpxchgId, get(B.AtomicCmpxchg, 'getPtr', 'getExpected', 'getReplacement')],
    [B.AtomicWaitId, get(B.AtomicWait, 'getPtr', 'getExpected', 'getTimeout')],
    [B.AtomicNotifyId, get(B.AtomicNotify, 'getPtr', 'getNotifyCount')],
    [B.SIMDExtractId, get(B.SIMDExtract, 'getVec')],
    [B.SIMDReplaceId, get(B.SIMDReplace, 'getVec', 'getValue')],
    [B.SIMDShuffleId, get(B.SIMDShuffle, 'getLeft', 'getRight')],
    [B.SIMDTernaryId, get(B.SIMDTernary, 'getA', 'getB', 'getC')],
    [B.SIMDShiftId, get(B.SIMDShift, 'getVec', 'getShift')],
    [B.SIMDLoadId, get(B.SIMDLoad, 'getPtr')],
    [B.SIMDLoadStoreLaneId, get(B.SIMDLoadStoreLane, 'getPtr', 'getVec')],
    [B.MemoryInitId, get(B.MemoryInit, 'getDest', 'getOffset', 'getSize')],
    [B.MemoryCopyId, get(B.MemoryCopy, 'getDest', 'getSource', 'getSize')],
    [B.MemoryFillId, get(B.MemoryFill, 'getDest', 'getValue', 'getSize')],
    [B.RefIsNullId, get(B.RefIsNull, 'getValue')],
    [B.RefEqId, get(B.RefEq, 'getLeft', 'getRight')],
    [B.TableGetId, get(B.TableGet, 'getIndex')],
    [B.TableSetId, get(B.TableSet, 'getIndex', 'getValue')],
    [B.TableGrowId, get(B.TableGrow, 'getValue', 'getDelta')],
    [B.TryId, (e) => [B.Try.getBody(e), ...B.Try.getCatchBodies(e)]],
    [B.ThrowId, operands(B.Throw)],
    [B.TupleMakeId, operands(B.TupleMake)],
    [B.TupleExtractId, get(B.TupleExtract, 'getTuple')],
    ...[
      B.LocalGetId, B.GlobalGetId, B.ConstId, B.MemorySizeId, B.NopId, B.UnreachableId, B.AtomicFenceId,
      B.DataDropId, B.RefNullId, B.RefFuncId, B.TableSizeId, B.RethrowId, B.PopId,
    ].map((id) => [id, none]),
  ]);
})();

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
    console.error('usage: prepare-wasm.mjs <in.wasm> <out.wasm> [--force] [-O] [--no-signal-poll]');
    process.exit(2);
  }
  const t0 = Date.now();
  const input = new Uint8Array(fs.readFileSync(inp));
  const r = prepareWasm(input, {
    force: flags.has('--force'),
    optimize: flags.has('-O'),
    signalPoll: !flags.has('--no-signal-poll'),
  });
  fs.writeFileSync(out, r.bytes);
  console.log(
    `${inp}: ${r.reason} (${input.length} -> ${r.bytes.length} bytes, ${Date.now() - t0} ms)`,
  );
}
