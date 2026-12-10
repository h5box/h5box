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
// --- dynamic loading (begin) ---
//  * Shared libraries (side modules: the first section is dylink.0; see
//    docs/dynamic-loading.md). dylink.0 is kept. A library's own weak
//    definitions (C++ inline functions, operator new), which wasm-ld both
//    imports and exports, are bound in place. Its C++ exception tag, which
//    its own copy of libunwind defines, becomes an import: one tag for the
//    program and every library, or none catches what another throws. By
//    default the library does not
//    go through Asyncify: every function the program can enter it by (exports
//    and function-table entries) gets a wrapper that keeps the imported
//    global h5box.side_depth above zero while it runs, so that fork() and the
//    program's setjmp() refuse while the library is on the stack (its own
//    setjmp uses WebAssembly exceptions). With --side-asyncify it goes through
//    Asyncify instead, sharing the program's state (asyncify-import-globals):
//    fork() and setjmp() work across it. Then the signal poll, as for programs.
//  * A program that can load libraries (it exports __h5box_dl_registry:
//    wali-cc -rdynamic) exports its Asyncify state (asyncify-export-globals),
//    for libraries prepared with --side-asyncify.
// --- dynamic loading (end) ---
//
// Usage: node tools/prepare-wasm.mjs <in.wasm> <out.wasm> [--force] [-O] [--no-signal-poll] [--side-asyncify]
//   --force            run Asyncify even without fork/setjmp imports
//   -O                 optimize after Asyncify (before the signal poll is added)
//   --no-signal-poll   do not add the signal poll
//   --side-asyncify    a shared library goes through Asyncify instead of counting its frames

import fs from 'node:fs';
import binaryen from 'binaryen';
import { prepareModule, SIGNAL_POLL_IMPORT, SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT } from '../src/wasm/module.ts';

/** Imports that may unwind/rewind the stack (module.name). */
export const ASYNCIFY_IMPORTS = [
  'wali.SYS_fork',
  'wali.SYS_vfork',
  'wali.setjmp',
  'wali._setjmp',
  'wali.sigsetjmp',
  // --- dynamic loading (begin) ---
  // A call trampoline's way into a library (CPython's, docs/dynamic-loading.md 调用跳板、ABI 陷阱与构建坑): the runtime calls the
  // library's function from JavaScript, and one prepared with --side-asyncify may unwind through it (fork() in a
  // callback). Calling it again on the rewind calls the function again, which rewinds.
  'h5box.call_side',
  // --- dynamic loading (end) ---
];

/** Pre-normalizes an executable so runtime prepareModule() takes its zero-copy fast path. */
function normalizeExecutable(bytes) {
  try {
    return prepareModule(bytes).bytes;
  } catch {
    return bytes;
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {{force?: boolean, optimize?: boolean, signalPoll?: boolean, sideAsyncify?: boolean}} [opts]
 * @returns {{bytes: Uint8Array, changed: boolean, reason: string}}
 */
export function prepareWasm(bytes, opts = {}) {
  // --- dynamic loading (begin) ---
  if (isSideModule(bytes)) return prepareSide(bytes, opts);
  // --- dynamic loading (end) ---
  const imports = listFunctionImports(bytes);
  const needed = imports.filter((i) => ASYNCIFY_IMPORTS.includes(i));
  const asyncified = hasExport(bytes, 'asyncify_start_unwind');
  const asyncify = (needed.length > 0 || !!opts.force) && !asyncified;
  const poll = opts.signalPoll !== false && !imports.includes(`${SIGNAL_POLL_MODULE}.${SIGNAL_POLL_IMPORT}`);
  if (!asyncify && !poll) {
    const normalized = normalizeExecutable(bytes);
    if (normalized !== bytes) return { bytes: normalized, changed: true, reason: 'normalized shared memory and exports' };
    const reason = needed.length > 0 || asyncified ? 'already prepared' : 'no fork/setjmp imports';
    return { bytes, changed: false, reason };
  }
  const mod = readModule(bytes);
  try {
    binaryen.setOptimizeLevel(opts.optimize ? 2 : 1);
    binaryen.setShrinkLevel(0);
    binaryen.setDebugInfo(false);
    const done = [];
    if (asyncify) {
      binaryen.clearPassArguments();
      binaryen.setPassArgument('asyncify-imports', ASYNCIFY_IMPORTS.join(','));
      // --- dynamic loading (begin) ---
      const shared = hasExport(bytes, DL_REGISTRY);
      if (shared) binaryen.setPassArgument('asyncify-export-globals', '1');
      // --- dynamic loading (end) ---
      mod.runPasses(['asyncify']);
      binaryen.clearPassArguments();
      if (opts.optimize) mod.optimize();
      done.push('asyncified for ' + needed.join(', ') + (shared ? ' (state exported for shared libraries)' : ''));
    }
    if (poll) done.push(pollReport(addSignalPoll(mod)));
    if (!mod.validate()) throw new Error('prepare-wasm produced an invalid module');
    return { bytes: normalizeExecutable(mod.emitBinary()), changed: true, reason: done.join('; ') };
  } finally {
    mod.dispose();
  }
}

/**
 * Keeps the feature set the binary declares (plus the threads baseline that
 * every h5box program uses). Turning everything on would let Binaryen emit
 * encodings from proposals that engines do not ship yet.
 */
function readModule(bytes) {
  const mod = binaryen.readBinary(bytes);
  const F = binaryen.Features;
  mod.setFeatures(mod.getFeatures() | F.Atomics | F.MutableGlobals | F.BulkMemory | F.SignExt | F.NontrappingFPToInt);
  return mod;
}

// --- dynamic loading (begin) ---
/** The export by which the runtime finds a program's registry of loaded libraries (wali-musl-dlopen.patch). */
const DL_REGISTRY = '__h5box_dl_registry';
/** The per-thread count of library frames on the stack (src/runtime/dl.ts). */
export const SIDE_DEPTH_MODULE = 'h5box';
export const SIDE_DEPTH_IMPORT = 'side_depth';
const DEPTH = '__h5box_side_depth';

/** Whether `bytes` is a shared library: its first section is the custom section dylink.0. */
export function isSideModule(bytes) {
  if (bytes.length < 10 || bytes[8] !== 0) return false;
  const pos = { p: 9 };
  readU32(bytes, pos);
  const n = readU32(bytes, pos);
  return n === 8 && Buffer.from(bytes.buffer, bytes.byteOffset + pos.p, 8).toString('latin1') === 'dylink.0';
}

/** What prepareWasm does with a shared library (see the head of this file). */
function prepareSide(bytes, opts) {
  const imports = listImports(bytes);
  const counted = imports.includes(`${SIDE_DEPTH_MODULE}.${SIDE_DEPTH_IMPORT}`);
  const asyncified = imports.includes('env.__asyncify_state') || hasExport(bytes, 'asyncify_start_unwind');
  const poll = opts.signalPoll !== false && !imports.includes(`${SIGNAL_POLL_MODULE}.${SIGNAL_POLL_IMPORT}`);
  // Asyncify cannot unwind from a catch block (code there goes on, then it traps), and the runtime refuses fork()
  // and setjmp() in one by the program's libc++abi only, which knows nothing of a library's.
  if (opts.sideAsyncify && !counted && !asyncified && (imports.includes(`env.${CPP_TAG}`) || hasExport(bytes, CPP_TAG))) {
    throw new Error(`a library with C++ exceptions cannot go through Asyncify: prepare it without --side-asyncify`);
  }
  const mod = readModule(bytes);
  try {
    binaryen.setOptimizeLevel(opts.optimize ? 2 : 1);
    binaryen.setShrinkLevel(0);
    binaryen.setDebugInfo(false);
    const done = [];
    const bound = bindOwnWeak(mod);
    if (bound) done.push(`${bound} weak definitions bound in place`);
    if (importCppTag(mod)) done.push(`the tag ${CPP_TAG} imported`);
    if (!counted && !asyncified) {
      if (opts.sideAsyncify) {
        binaryen.clearPassArguments();
        binaryen.setPassArgument('asyncify-import-globals', '1');
        mod.runPasses(['asyncify']);
        binaryen.clearPassArguments();
        done.push('asyncified (state shared with the program)');
      } else {
        done.push(`frame count at ${countFrames(mod)} entries`);
      }
      if (opts.optimize) mod.optimize();
    }
    if (poll) done.push(pollReport(addSignalPoll(mod)));
    if (!done.length) return { bytes, changed: false, reason: 'already prepared' };
    if (!mod.validate()) throw new Error('prepare-wasm produced an invalid module');
    return { bytes: mod.emitBinary(), changed: true, reason: 'shared library: ' + done.join('; ') };
  } finally {
    mod.dispose();
  }
}

function exportsOf(mod) {
  const out = [];
  for (let i = 0; i < mod.getNumExports(); i++) out.push(binaryen.getExportInfo(mod.getExportByIndex(i)));
  return out;
}

/**
 * wasm-ld imports and exports every weak definition of a shared library, so
 * that another module's definition can win (lld/wasm/Writer.cpp, LLVM 23; even
 * with -Bsymbolic): C++ inline functions, libc++abi's operator new. Calls and
 * references to such an import go to the library's own definition instead,
 * and the import goes. Such a symbol can then not be overridden by another
 * module (on ELF the first definition wins); the libraries this is for do not
 * need that. Returns how many imports went.
 */
export function bindOwnWeak(mod) {
  const B = binaryen;
  const own = new Map(); // export name -> internal name of a defined function
  for (const e of exportsOf(mod)) {
    if (e.kind !== B.ExternalFunction) continue;
    const f = B.getFunctionInfo(mod.getFunction(e.value));
    if (!f.module) own.set(e.name, e.value);
  }
  const redirect = new Map(); // internal name of the import -> internal name of the definition
  for (let i = 0; i < mod.getNumFunctions(); i++) {
    const f = B.getFunctionInfo(mod.getFunctionByIndex(i));
    if (f.module === 'env' && own.has(f.base)) redirect.set(f.name, own.get(f.base));
  }
  if (!redirect.size) return 0;
  const visit = (expr) => {
    const id = B.getExpressionId(expr);
    const children = CHILDREN.get(id);
    if (!children) throw new Error(`prepare-wasm: cannot bind weak definitions in code with expression id ${id}`);
    if (id === B.CallId) {
      const t = redirect.get(B.Call.getTarget(expr));
      if (t) B.Call.setTarget(expr, t);
    } else if (id === B.RefFuncId) {
      const t = redirect.get(B.RefFunc.getFunc(expr));
      if (t) B.RefFunc.setFunc(expr, t);
    }
    for (const c of children.get(expr)) if (c) visit(c);
  };
  for (let i = 0; i < mod.getNumFunctions(); i++) {
    const f = B.getFunctionInfo(mod.getFunctionByIndex(i));
    if (!f.module) visit(f.body);
  }
  replaceElements(mod, (n) => redirect.get(n));
  for (const name of redirect.keys()) mod.removeFunction(name);
  return redirect.size;
}

/** The tag C++ exceptions are thrown with (libunwind's Unwind-wasm.c defines it). */
export const CPP_TAG = '__cpp_exception';

/**
 * A library with C++ exceptions defines and exports the tag they are thrown
 * with (its own libunwind does): an exception it throws would be foreign to
 * the program and to every other library, which catch with their own tags
 * (only cleanups run). The definition becomes an import of the same name
 * (env.__cpp_exception), which the loader gives every module of a thread
 * alike (src/runtime/dl.ts); the library still exports it. Returns whether
 * it did.
 */
export function importCppTag(mod) {
  const B = binaryen;
  const e = exportsOf(mod).find((x) => x.kind === B.ExternalTag && x.name === CPP_TAG);
  if (!e) return false;
  const tag = B.getTagInfo(mod.getTag(e.value));
  if (tag.module) return false;
  mod.removeTag(e.value);
  mod.addTagImport(e.value, 'env', CPP_TAG, tag.params, tag.results);
  return true;
}

/** Rewrites every element segment whose entries `map` changes (`map` gives the new name, or undefined). */
function replaceElements(mod, map) {
  const B = binaryen;
  const segs = [];
  for (let i = 0; i < mod.getNumElementSegments(); i++) segs.push(B.getElementSegmentInfo(mod.getElementSegmentByIndex(i)));
  for (const info of segs) {
    if (!info.data.some((n) => map(n) !== undefined)) continue;
    const offset = mod.copyExpression(info.offset);
    mod.removeElementSegment(info.name);
    mod.addActiveElementSegment(info.table, info.name, info.data.map((n) => map(n) ?? n), offset);
  }
}

/**
 * Every function the program can enter the library by (its exports and its
 * function-table entries) gets a wrapper that sets the imported global
 * h5box.side_depth one above what it found, calls it, and sets it back to
 * what it found. Setting back rather than counting down: an exception that
 * leaves a wrapper (a longjmp inside the library, which WebAssembly exceptions
 * carry) skips its exit, and the next wrapper to return above it puts the
 * count right again. Returns how many functions got one.
 */
function countFrames(mod) {
  const B = binaryen;
  mod.addGlobalImport(DEPTH, SIDE_DEPTH_MODULE, SIDE_DEPTH_IMPORT, B.i32, true);
  const targets = new Set();
  const exps = exportsOf(mod).filter((e) => e.kind === B.ExternalFunction);
  for (const e of exps) targets.add(e.value);
  for (let i = 0; i < mod.getNumElementSegments(); i++) {
    for (const n of B.getElementSegmentInfo(mod.getElementSegmentByIndex(i)).data) if (n) targets.add(n);
  }
  const wrapper = new Map();
  for (const name of targets) {
    const fn = B.getFunctionInfo(mod.getFunction(name));
    const params = B.expandType(fn.params);
    const results = fn.results;
    const old = params.length;
    const ret = params.length + 1;
    const set = (v) => mod.global.set(DEPTH, v);
    const call = mod.call(name, params.map((t, i) => mod.local.get(i, t)), results);
    const enter = [mod.local.set(old, mod.global.get(DEPTH, B.i32)), set(mod.i32.add(mod.local.get(old, B.i32), mod.i32.const(1)))];
    const leave = set(mod.local.get(old, B.i32));
    const body =
      results === B.none
        ? mod.block(null, [...enter, call, leave], B.none)
        : mod.block(null, [...enter, mod.local.set(ret, call), leave, mod.local.get(ret, results)], results);
    const w = `${name}$h5box_counted`;
    mod.addFunction(w, fn.params, results, results === B.none ? [B.i32] : [B.i32, results], body);
    wrapper.set(name, w);
  }
  for (const e of exps) {
    mod.removeExport(e.name);
    mod.addFunctionExport(wrapper.get(e.value), e.name);
  }
  replaceElements(mod, (n) => wrapper.get(n));
  return targets.size;
}
// --- dynamic loading (end) ---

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
 * nothing branches to run once and are left alone.
 *
 * --- dynamic loading (begin) ---
 * The word is checked after every wait instruction too (memory.atomic.wait32
 * and wait64, which a thread can make without a system call): a thread the
 * kernel asked to take new libraries while it waited there (kernel/dl.ts)
 * takes them before it can use one, even if it leaves the loop at once.
 * Not in the start function (it initialises the memory while the instance
 * is being made).
 * --- dynamic loading (end) ---
 *
 * Returns the loop count and the wait count.
 */
function addSignalPoll(mod) {
  const B = binaryen;
  mod.addGlobalImport(WORD, SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT, B.i32, false);
  mod.addFunctionImport(POLL, SIGNAL_POLL_MODULE, SIGNAL_POLL_IMPORT, B.none, B.none);
  let loops = 0;
  let waits = 0;
  const start = mod.getStart();
  let fn = 0;
  let tmp = -1;
  // (wait ...) becomes (block (result i32) (local.set $t (wait ...)) (if (word) (call $signal_poll)) (local.get $t)).
  const afterWait = (wait) => {
    waits++;
    if (tmp < 0) tmp = B._BinaryenFunctionAddVar(fn, B.i32);
    const poll = mod.if(mod.i32.atomic.load8_u(0, mod.global.get(WORD, B.i32)), mod.call(POLL, [], B.none));
    return mod.block(null, [mod.local.set(tmp, wait), poll, mod.local.get(tmp, B.i32)], B.i32);
  };
  const visit = (expr) => {
    const id = B.getExpressionId(expr);
    const shape = CHILDREN.get(id);
    if (!shape) throw new Error(`prepare-wasm: cannot add the signal poll to code with expression id ${id} (use --no-signal-poll)`);
    shape.get(expr).forEach((child, i) => {
      if (!child) return;
      visit(child);
      if (fn !== start && B.getExpressionId(child) === B.AtomicWaitId) shape.set(expr, i, afterWait(child));
    });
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
    fn = mod.getFunctionByIndex(i);
    const info = B.getFunctionInfo(fn);
    tmp = -1;
    if (info.module) continue;
    visit(info.body);
    if (fn !== start && B.getExpressionId(info.body) === B.AtomicWaitId) B.Function.setBody(fn, afterWait(info.body));
  }
  return { loops, waits };
}

function pollReport({ loops, waits }) {
  return `signal poll at ${loops} loops` + (waits ? ` and after ${waits} waits` : '');
}

/**
 * The child expressions of each expression id, for the instructions C and C++
 * compilers emit: `get` lists them, `set` replaces the i-th. Unknown ids are refused.
 */
const CHILDREN = (() => {
  const B = binaryen;
  const fields = (w, ...names) => ({
    get: (e) => names.map((n) => w[`get${n}`](e)),
    set: (e, i, c) => w[`set${names[i]}`](e, c),
  });
  const operands = (w, first = null) => ({
    get: (e) => [...(first ? [w[`get${first}`](e)] : []), ...Array.from({ length: w.getNumOperands(e) }, (_, i) => w.getOperandAt(e, i))],
    set: (e, i, c) => (first && i === 0 ? w[`set${first}`](e, c) : w.setOperandAt(e, first ? i - 1 : i, c)),
  });
  const none = { get: () => [], set: () => {} };
  return new Map([
    [B.BlockId, { get: (e) => Array.from({ length: B.Block.getNumChildren(e) }, (_, i) => B.Block.getChildAt(e, i)), set: (e, i, c) => B.Block.setChildAt(e, i, c) }],
    [B.IfId, fields(B.If, 'Condition', 'IfTrue', 'IfFalse')],
    [B.LoopId, fields(B.Loop, 'Body')],
    [B.BreakId, fields(B.Break, 'Condition', 'Value')],
    [B.SwitchId, fields(B.Switch, 'Condition', 'Value')],
    [B.CallId, operands(B.Call)],
    [B.CallIndirectId, operands(B.CallIndirect, 'Target')],
    [B.LocalSetId, fields(B.LocalSet, 'Value')],
    [B.GlobalSetId, fields(B.GlobalSet, 'Value')],
    [B.LoadId, fields(B.Load, 'Ptr')],
    [B.StoreId, fields(B.Store, 'Ptr', 'Value')],
    [B.UnaryId, fields(B.Unary, 'Value')],
    [B.BinaryId, fields(B.Binary, 'Left', 'Right')],
    [B.SelectId, fields(B.Select, 'IfTrue', 'IfFalse', 'Condition')],
    [B.DropId, fields(B.Drop, 'Value')],
    [B.ReturnId, fields(B.Return, 'Value')],
    [B.MemoryGrowId, fields(B.MemoryGrow, 'Delta')],
    [B.AtomicRMWId, fields(B.AtomicRMW, 'Ptr', 'Value')],
    [B.AtomicCmpxchgId, fields(B.AtomicCmpxchg, 'Ptr', 'Expected', 'Replacement')],
    [B.AtomicWaitId, fields(B.AtomicWait, 'Ptr', 'Expected', 'Timeout')],
    [B.AtomicNotifyId, fields(B.AtomicNotify, 'Ptr', 'NotifyCount')],
    [B.SIMDExtractId, fields(B.SIMDExtract, 'Vec')],
    [B.SIMDReplaceId, fields(B.SIMDReplace, 'Vec', 'Value')],
    [B.SIMDShuffleId, fields(B.SIMDShuffle, 'Left', 'Right')],
    [B.SIMDTernaryId, fields(B.SIMDTernary, 'A', 'B', 'C')],
    [B.SIMDShiftId, fields(B.SIMDShift, 'Vec', 'Shift')],
    [B.SIMDLoadId, fields(B.SIMDLoad, 'Ptr')],
    [B.SIMDLoadStoreLaneId, fields(B.SIMDLoadStoreLane, 'Ptr', 'Vec')],
    [B.MemoryInitId, fields(B.MemoryInit, 'Dest', 'Offset', 'Size')],
    [B.MemoryCopyId, fields(B.MemoryCopy, 'Dest', 'Source', 'Size')],
    [B.MemoryFillId, fields(B.MemoryFill, 'Dest', 'Value', 'Size')],
    [B.RefIsNullId, fields(B.RefIsNull, 'Value')],
    [B.RefEqId, fields(B.RefEq, 'Left', 'Right')],
    [B.TableGetId, fields(B.TableGet, 'Index')],
    [B.TableSetId, fields(B.TableSet, 'Index', 'Value')],
    [B.TableGrowId, fields(B.TableGrow, 'Value', 'Delta')],
    [B.TryId, { get: (e) => [B.Try.getBody(e), ...B.Try.getCatchBodies(e)], set: (e, i, c) => (i === 0 ? B.Try.setBody(e, c) : B.Try.setCatchBodyAt(e, i - 1, c)) }],
    [B.ThrowId, operands(B.Throw)],
    [B.TupleMakeId, operands(B.TupleMake)],
    [B.TupleExtractId, fields(B.TupleExtract, 'Tuple')],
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
  return listImports(buf, 0);
}
/** "module.name" of every import, or of those of one kind (0 functions, 3 globals). */
function listImports(buf, only = -1) {
  const out = [];
  for (const s of sections(buf)) {
    if (s.id !== 2) continue;
    const pos = { p: s.start };
    const n = readU32(buf, pos);
    for (let i = 0; i < n; i++) {
      const mod = readName(buf, pos);
      const name = readName(buf, pos);
      const kind = buf[pos.p++];
      if (kind === 0) readU32(buf, pos);
      else if (kind === 1) { pos.p++; skipLimits(buf, pos); }
      else if (kind === 2) skipLimits(buf, pos);
      else if (kind === 3) { pos.p += 2; }
      else if (kind === 4) { pos.p++; readU32(buf, pos); }
      if (only < 0 || kind === only) out.push(`${mod}.${name}`);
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

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('-')));
  const [inp, out] = args.filter((a) => !a.startsWith('-'));
  if (!inp || !out) {
    console.error('usage: prepare-wasm.mjs <in.wasm> <out.wasm> [--force] [-O] [--no-signal-poll] [--side-asyncify]');
    process.exit(2);
  }
  const t0 = Date.now();
  const input = new Uint8Array(fs.readFileSync(inp));
  const r = prepareWasm(input, {
    force: flags.has('--force'),
    optimize: flags.has('-O'),
    signalPoll: !flags.has('--no-signal-poll'),
    sideAsyncify: flags.has('--side-asyncify'),
  });
  fs.writeFileSync(out, r.bytes);
  console.log(
    `${inp}: ${r.reason} (${input.length} -> ${r.bytes.length} bytes, ${Date.now() - t0} ms)`,
  );
}
