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
    bindOwnWeak(mod);
    const args = { 'asyncify-import-globals': '1' };
    if (unwindList) args['asyncify-imports'] = [...SJ, ...unwindList.map((n) => `env.${n}`)].join(',');
    const changing = asyncify(mod, args, optimize);
    if (!mod.validate()) throw new Error('invalid module after asyncify');
    return { bytes: mod.emitBinary(), instrumented: changing.size };
  } finally {
    mod.dispose();
  }
}

// Child expressions by id, enough for what C and C++ compile to (as tools/prepare-wasm.mjs).
const CHILDREN = (() => {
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

/**
 * wasm-ld imports and exports every weak definition of a shared library, so
 * that another module's definition can win (lld/wasm/Writer.cpp, LLVM 23; even
 * with -Bsymbolic): C++ inline functions, libc++abi's operator new. Nothing else
 * defines them here, so the calls go to the library's own definition: the
 * import is dropped. Returns how many imports went.
 */
export function bindOwnWeak(mod) {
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
    if (!expr) return;
    const id = B.getExpressionId(expr);
    const children = CHILDREN.get(id);
    if (!children) throw new Error(`bindOwnWeak: expression id ${id}`);
    if (id === B.CallId) {
      const t = redirect.get(B.Call.getTarget(expr));
      if (t) B.Call.setTarget(expr, t);
    } else if (id === B.RefFuncId) {
      const t = redirect.get(B.RefFunc.getFunc(expr));
      if (t) B.RefFunc.setFunc(expr, t);
    }
    for (const c of children(expr)) visit(c);
  };
  for (let i = 0; i < mod.getNumFunctions(); i++) {
    const f = B.getFunctionInfo(mod.getFunctionByIndex(i));
    if (!f.module) visit(f.body);
  }
  for (let i = 0; i < mod.getNumElementSegments(); i++) {
    const info = B.getElementSegmentInfo(mod.getElementSegmentByIndex(i));
    if (!info.data.some((n) => redirect.has(n))) continue;
    const offset = mod.copyExpression(info.offset);
    mod.removeElementSegment(info.name);
    mod.addActiveElementSegment(info.table, info.name, info.data.map((n) => redirect.get(n) ?? n), offset);
    i = -1; // the segments were reordered: start over
  }
  for (const name of redirect.keys()) mod.removeFunction(name);
  return redirect.size;
}

export function prepareSidePlain(bytes, optimize) {
  const mod = read(bytes);
  try {
    bindOwnWeak(mod);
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
