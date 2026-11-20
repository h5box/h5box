// tools/prepare-wasm.mjs on shared libraries (side modules) and on programs
// that load them (docs/dynamic-loading.md): each step on a small library made
// here, what it does when the library runs, and that running it again changes
// nothing.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import binaryen from 'binaryen';
import { parseDylink } from '../../src/runtime/dylink.ts';
import { parseWasm } from '../../src/wasm/module.ts';
import { isSideModule, prepareWasm } from '../../tools/prepare-wasm.mjs';

const B = binaryen;

/** dylink.0 asking for nothing, first, then the module Binaryen wrote. */
function withDylink(bytes: Uint8Array): Uint8Array {
  const name = [...new TextEncoder().encode('dylink.0')];
  const payload = [name.length, ...name, 1, 4, 0, 0, 3, 0]; // mem-info: no memory, 3 table slots
  return new Uint8Array([...bytes.subarray(0, 8), 0, payload.length, ...payload, ...bytes.subarray(8)]);
}

/**
 * A library as wasm-ld writes one: memory, table and table base imported;
 * `f` exported, `g` and `h` in its table range; a weak definition `wk` both
 * imported and exported (f calls the import); a loop; a wait instruction;
 * `obs` imported, which f and g call to see the frame count.
 */
function library(): Uint8Array {
  const mod = new B.Module();
  mod.setFeatures(B.Features.MVP | B.Features.Atomics | B.Features.MutableGlobals | B.Features.BulkMemory);
  mod.setMemory(1, 65536, null, [], true);
  mod.addMemoryImport('0', 'env', 'memory', true);
  mod.addTableImport('0', 'env', '__indirect_function_table');
  mod.addGlobalImport('tb', 'env', '__table_base', B.i32, false);
  mod.addFunctionImport('obs', 'env', 'obs', B.none, B.i32);
  mod.addFunctionImport('wk_import', 'env', 'wk', B.none, B.i32);
  mod.addFunction('wk', B.none, B.i32, [], mod.i32.const(5));
  mod.addFunction('g', B.none, B.i32, [], mod.call('obs', [], B.i32));
  // h(n): waits on address 0 for at most n ns (nothing notifies it).
  mod.addFunction('h', B.createType([B.i32]), B.i32, [], mod.memory.atomic.wait32(mod.i32.const(0), mod.i32.const(0), mod.i64.extend_s(mod.local.get(0, B.i32))));
  // f(n): obs() inside, g() through the table, wk() through its import, and a loop of n rounds.
  mod.addFunction(
    'f',
    B.createType([B.i32]),
    B.i32,
    [B.i32],
    mod.block(null, [
      mod.local.set(1, mod.i32.add(mod.call('obs', [], B.i32), mod.call('wk_import', [], B.i32))),
      mod.local.set(1, mod.i32.add(mod.local.get(1, B.i32), mod.call_indirect('0', mod.global.get('tb', B.i32), [], B.none, B.i32))),
      mod.loop('L', mod.br('L', mod.i32.lt_u(mod.local.tee(0, mod.i32.sub(mod.local.get(0, B.i32), mod.i32.const(1)), B.i32), mod.i32.const(1000)))),
      mod.local.get(1, B.i32),
    ], B.i32),
  );
  mod.addFunctionExport('f', 'f');
  mod.addFunctionExport('h', 'h');
  mod.addFunctionExport('wk', 'wk');
  mod.addActiveElementSegment('0', 'seg', ['g', 'h'], mod.global.get('tb', B.i32));
  assert.ok(mod.validate());
  const out = withDylink(mod.emitBinary());
  mod.dispose();
  return out;
}

function importsOf(bytes: Uint8Array): string[] {
  return parseWasm(bytes).imports.map((i) => `${i.module}.${i.name}`);
}

describe('prepare-wasm on shared libraries', () => {
  const raw = library();

  it('tells a shared library from a program', () => {
    assert.equal(isSideModule(raw), true);
    assert.equal(isSideModule(raw.subarray(0, 9)), false);
    const program = new B.Module();
    program.addFunction('_start', B.none, B.none, [], mod0(program));
    program.addFunctionExport('_start', '_start');
    assert.equal(isSideModule(program.emitBinary()), false);
    program.dispose();
  });

  const prepared = prepareWasm(raw, {});
  const bytes = prepared.bytes as Uint8Array;

  it('keeps dylink.0 first and as it was', () => {
    assert.equal(prepared.changed, true);
    assert.match(prepared.reason, /^shared library: 1 weak definitions bound in place; frame count at 4 entries; signal poll at 1 loops and after 1 waits$/);
    assert.equal(isSideModule(bytes), true);
    assert.deepEqual(parseDylink(bytes), parseDylink(raw));
    assert.ok(WebAssembly.validate(bytes as BufferSource));
  });

  it("binds the library's own weak definition in place: the import goes", () => {
    assert.ok(importsOf(raw).includes('env.wk'));
    assert.ok(!importsOf(bytes).includes('env.wk'));
    assert.ok(importsOf(bytes).includes('h5box.side_depth'));
    assert.ok(importsOf(bytes).includes('h5box.signal_word') && importsOf(bytes).includes('h5box.signal_poll'));
  });

  /** Instantiates the prepared library; `obs` reports the frame count. */
  function run() {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true });
    const table = new WebAssembly.Table({ initial: 3, element: 'anyfunc' });
    const depth = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
    const seen: number[] = [];
    let polls = 0;
    // As the runtime does, the poll clears the word (it takes the signals).
    const poll = (): void => {
      polls++;
      new Uint8Array(memory.buffer)[64] = 0;
    };
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource), {
      env: { memory, __indirect_function_table: table, __table_base: 0, obs: () => (seen.push(depth.value), 0) },
      h5box: { side_depth: depth, signal_word: 64, signal_poll: poll },
    });
    return { ex: instance.exports as Record<string, (...a: number[]) => number>, table, depth, seen, memory, polls: () => polls };
  }

  it('counts its frames on the stack: entered by an export or by a table entry', () => {
    const r = run();
    assert.equal(r.ex.f(3), 5);
    // obs() from f (one frame), then from g through the table (two).
    assert.deepEqual(r.seen, [1, 2]);
    assert.equal(r.depth.value, 0);
    // From outside, a table entry is counted too.
    (r.table.get(0) as () => number)();
    assert.deepEqual(r.seen, [1, 2, 1]);
    assert.equal(r.depth.value, 0);
  });

  it('puts the count back as it found it, not one down (an exception may have skipped an exit)', () => {
    const r = run();
    r.depth.value = 7; // as if a frame left without its exit
    r.ex.f(3);
    assert.equal(r.depth.value, 7);
  });

  it('checks the signal word at the loop head and after a wait', () => {
    const r = run();
    new Uint8Array(r.memory.buffer)[64] = 1;
    r.ex.f(3);
    assert.equal(r.polls(), 1);
    // The wait times out at once (nothing notifies address 0); the word is set, so it polls.
    new Uint8Array(r.memory.buffer)[64] = 1;
    assert.equal(r.ex.h(1), 2);
    assert.equal(r.polls(), 2);
    assert.equal(r.ex.h(1), 2);
    assert.equal(r.polls(), 2);
  });

  it('changes nothing when run again', () => {
    const again = prepareWasm(bytes, {});
    assert.equal(again.changed, false);
    assert.equal(again.reason, 'already prepared');
    assert.equal(prepareWasm(bytes, { sideAsyncify: true }).changed, false);
  });

  it('makes the C++ exception tag a library defines an import: the program and every library share one', () => {
    const mod = B.parseText(`(module
      (import "env" "memory" (memory 1 65536 shared))
      (import "env" "imp" (func $imp))
      (tag $t (export "__cpp_exception") (param i32))
      (func (export "raise") (param i32) (throw $t (local.get 0)))
      (func (export "catches") (result i32)
        (try (result i32)
          (do (call $imp) (i32.const 0))
          (catch $t (pop i32)))))`);
    mod.setFeatures(B.Features.ExceptionHandling | B.Features.Atomics | B.Features.BulkMemory | B.Features.MutableGlobals);
    assert.ok(mod.validate());
    // With the target_features section clang writes, which is what prepare-wasm goes by.
    const features = ['exception-handling', 'atomics', 'bulk-memory', 'mutable-globals'].flatMap((f) => [0x2b, f.length, ...Buffer.from(f)]);
    const name = Buffer.from('target_features');
    const payload = [name.length, ...name, 4, ...features];
    const own = withDylink(new Uint8Array([...mod.emitBinary(), 0, payload.length, ...payload]));
    mod.dispose();
    const r = prepareWasm(own, {});
    assert.match(r.reason, /the tag __cpp_exception imported/);
    const out = r.bytes as Uint8Array;
    assert.ok(parseWasm(out).imports.some((i) => i.module === 'env' && i.name === '__cpp_exception' && i.kind === 'tag'));
    const tag = new WebAssembly.Tag({ parameters: ['i32'] });
    const ex = new WebAssembly.Instance(new WebAssembly.Module(out as BufferSource), {
      env: {
        memory: new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true }),
        __cpp_exception: tag as unknown as WebAssembly.ImportValue,
        imp: () => {
          throw new WebAssembly.Exception(tag, [41]);
        },
      },
      h5box: { side_depth: new WebAssembly.Global({ value: 'i32', mutable: true }, 0), signal_word: 64, signal_poll: () => {} },
    }).exports as Record<string, (...a: number[]) => number>;
    assert.equal(ex.catches(), 41);
    assert.throws(() => ex.raise(7), (e: unknown) => e instanceof WebAssembly.Exception && e.is(tag) && e.getArg(tag, 0) === 7);
    assert.equal(prepareWasm(out, {}).changed, false);
    // Asyncify cannot unwind from its catch blocks, and the runtime cannot see a library's: refused.
    assert.throws(() => prepareWasm(own, { sideAsyncify: true }), /C\+\+ exceptions .* --side-asyncify/);
  });

  it('--side-asyncify: through Asyncify, sharing the program state, no frame count', () => {
    const r = prepareWasm(raw, { sideAsyncify: true });
    const imps = importsOf(r.bytes as Uint8Array);
    assert.match(r.reason, /asyncified \(state shared with the program\)/);
    assert.ok(imps.includes('env.__asyncify_state') && imps.includes('env.__asyncify_data'));
    assert.ok(!imps.includes('h5box.side_depth'));
    assert.deepEqual(parseDylink(r.bytes as Uint8Array), parseDylink(raw));
    assert.equal(prepareWasm(r.bytes as Uint8Array, {}).changed, false);
  });
});

/** An empty body for a program's _start. */
function mod0(m: binaryen.Module): binaryen.ExpressionRef {
  return m.nop();
}

describe('prepare-wasm on programs that load libraries', () => {
  function program(withRegistry: boolean): Uint8Array {
    const mod = new B.Module();
    mod.setFeatures(B.Features.MVP | B.Features.Atomics | B.Features.MutableGlobals | B.Features.BulkMemory);
    mod.setMemory(1, 256, 'memory', [], true);
    mod.addFunctionImport('fork', 'wali', 'SYS_fork', B.none, B.i64);
    mod.addFunction('_start', B.none, B.none, [], mod.drop(mod.call('fork', [], B.i64)));
    mod.addFunctionExport('_start', '_start');
    if (withRegistry) {
      mod.addGlobal('reg', B.i32, false, mod.i32.const(1024));
      mod.addGlobalExport('reg', '__h5box_dl_registry');
    }
    const out = mod.emitBinary();
    mod.dispose();
    return out;
  }
  const exportsOf = (b: Uint8Array): string[] => parseWasm(b).exports.map((e) => e.name);

  it('exports the Asyncify state of a program with the registry (for --side-asyncify libraries)', () => {
    const r = prepareWasm(program(true), {});
    assert.match(r.reason, /state exported for shared libraries/);
    assert.ok(exportsOf(r.bytes as Uint8Array).includes('__asyncify_state'));
    assert.ok(exportsOf(r.bytes as Uint8Array).includes('__asyncify_data'));
  });

  it('not that of other programs', () => {
    const r = prepareWasm(program(false), {});
    assert.ok(!exportsOf(r.bytes as Uint8Array).includes('__asyncify_state'));
  });
});
