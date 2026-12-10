import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isWasm, parseWasm, prepareModule, prepareModuleAsync, WasmFormatError } from '../../src/wasm/module.ts';
// --- signal poll (begin) ---
import { SIGNAL_POLL_IMPORT, SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT } from '../../src/wasm/module.ts';
// --- signal poll (end) ---
// --- ffmpeg (begin) ---
import binaryen from 'binaryen';
import { prepareWasm } from '../../tools/prepare-wasm.mjs';
// --- ffmpeg (end) ---

const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'programs', 'bin');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(bin, name)));

describe('wasm module preparation', () => {
  it('reads the interface of a program', () => {
    const info = parseWasm(load('hello.wasm'));
    assert.ok(info.imports.every((i) => i.module === 'wali' || i.module === SIGNAL_POLL_MODULE));
    // --- signal poll (begin) ---
    // tools/prepare-wasm.mjs adds the loop-header check to every program.
    const poll = info.imports.filter((i) => i.module === SIGNAL_POLL_MODULE).map((i) => `${i.kind} ${i.name}`);
    assert.deepEqual(poll, [`global ${SIGNAL_WORD_IMPORT}`, `func ${SIGNAL_POLL_IMPORT}`]);
    // --- signal poll (end) ---
    assert.ok(info.imports.some((i) => i.name === 'SYS_write'));
    assert.ok(info.exports.some((e) => e.name === '_start' && e.kind === 'func'));
    assert.deepEqual(info.memory, { initial: info.memory!.initial, maximum: 32768, shared: true, imported: false });
    const write = info.imports.find((i) => i.name === 'SYS_write')!;
    // (i32, i32, i32) -> i64
    assert.deepEqual(info.types[write.typeIndex!], { params: [0x7f, 0x7f, 0x7f], results: [0x7e] });
  });

  it('turns the memory into a shared import and exports table and globals', () => {
    for (const file of readdirSync(bin).filter((f) => f.endsWith('.wasm'))) {
      const original = load(file);
      const before = parseWasm(original);
      const prepared = prepareModule(original);
      assert.ok(WebAssembly.validate(prepared.bytes as BufferSource), `${file} must stay valid`);
      const mem = prepared.info.memory!;
      assert.equal(mem.imported, true, file);
      assert.equal(mem.shared, true, file);
      assert.equal(mem.initial, before.memory!.initial, file);
      assert.equal(mem.importModule + '.' + mem.importName, 'env.memory');
      assert.ok(prepared.tableExport, `${file} exports its function table`);
      assert.ok(prepared.globalExports.length >= 1, `${file} exports its stack pointer`);
      for (const g of prepared.globalExports) {
        assert.ok(prepared.info.exports.some((e) => e.kind === 'global' && e.name === g.name && e.index === g.index));
      }
      // Nothing else about the interface changes.
      assert.equal(prepared.info.imports.length, before.imports.length + 1);
      assert.ok(before.exports.every((e) => prepared.info.exports.some((p) => p.name === e.name && p.index === e.index)));
    }
  });

  it('is idempotent and zero-copy when already normalized', async () => {
    const once = prepareModule(load('procs.wasm'));
    const twice = prepareModule(once.bytes);
    assert.strictEqual(twice.bytes, once.bytes, 'prepareModule returns input without copying');
    let yields = 0;
    const asyncTwice = await prepareModuleAsync(once.bytes, async () => {
      yields++;
    });
    assert.strictEqual(asyncTwice.bytes, once.bytes, 'prepareModuleAsync returns input without copying');
    assert.equal(yields, 0);
    assert.deepEqual(asyncTwice.info, once.info);
    assert.deepEqual(asyncTwice.globalExports, once.globalExports);
    assert.equal(asyncTwice.tableExport, once.tableExport);

    // SharedArrayBuffer views must not be aliased on the fast path (WebIDL BufferSource rejects SAB in strict engines).
    const sab = new Uint8Array(new SharedArrayBuffer(once.bytes.byteLength));
    sab.set(once.bytes);
    const fromSab = prepareModule(sab);
    assert.notStrictEqual(fromSab.bytes, sab);
    assert.ok(fromSab.bytes.buffer instanceof ArrayBuffer);
    assert.deepEqual(fromSab.bytes, once.bytes);

    // Resizable ArrayBuffer views must not be aliased on the fast path either (can be shrunk later and rejected by strict WebIDL BufferSource).
    const rabBuf = new ArrayBuffer(once.bytes.byteLength, { maxByteLength: once.bytes.byteLength * 2 });
    const rab = new Uint8Array(rabBuf);
    rab.set(once.bytes);
    const fromRab = prepareModule(rab);
    assert.notStrictEqual(fromRab.bytes, rab);
    assert.ok(fromRab.bytes.buffer instanceof ArrayBuffer && !fromRab.bytes.buffer.resizable);
    assert.deepEqual(fromRab.bytes, once.bytes);
    const asyncFromRab = await prepareModuleAsync(rab, async () => {});
    assert.notStrictEqual(asyncFromRab.bytes, rab);
    assert.ok(asyncFromRab.bytes.buffer instanceof ArrayBuffer && !asyncFromRab.bytes.buffer.resizable);
    assert.deepEqual(asyncFromRab.bytes, once.bytes);
    rabBuf.resize(0);
    assert.equal(fromRab.bytes.byteLength, once.bytes.byteLength);
    assert.equal(asyncFromRab.bytes.byteLength, once.bytes.byteLength);
    assert.ok(WebAssembly.validate(fromRab.bytes as BufferSource));
    assert.ok(WebAssembly.validate(asyncFromRab.bytes as BufferSource));
  });

  it('instantiates with a memory supplied by the embedder', () => {
    const prepared = prepareModule(load('hello.wasm'));
    const memory = new WebAssembly.Memory({ initial: prepared.info.memory!.initial, maximum: 32768, shared: true });
    const stub = new Proxy({}, { get: () => () => 0n });
    const instance = new WebAssembly.Instance(new WebAssembly.Module(prepared.bytes as BufferSource), {
      env: { memory },
      wali: stub,
      [SIGNAL_POLL_MODULE]: { [SIGNAL_WORD_IMPORT]: 1024, [SIGNAL_POLL_IMPORT]: () => {} },
    });
    assert.equal(typeof instance.exports._start, 'function');
    assert.ok(instance.exports[prepared.tableExport!] instanceof WebAssembly.Table);
  });

  it('says a module may throw and catch WebAssembly exceptions when it imports a tag (a C++ library) or declares one', () => {
    const str = (s: string): number[] => [s.length, ...Buffer.from(s)];
    // type 0: (param i32); import env.__cpp_exception: tag of type 0
    const types = [1, 5, 1, 0x60, 1, 0x7f, 0];
    const imp = [...str('env'), ...str('__cpp_exception'), 4, 0, 0];
    const imports = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, 2, imp.length + 1, 1, ...imp]);
    const declares = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, 13, 3, 1, 0, 0]);
    new WebAssembly.Module(imports);
    new WebAssembly.Module(declares);
    assert.equal(parseWasm(imports).exceptions, true);
    assert.equal(parseWasm(declares).exceptions, true);
    assert.equal(parseWasm(load('hello.wasm')).exceptions, false);
  });

  it('rejects things that are not modules', () => {
    assert.equal(isWasm(new TextEncoder().encode('#!/bin/sh\n')), false);
    assert.throws(() => parseWasm(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), WasmFormatError);
  });

  it('prepareModuleAsync matches prepareModule byte-for-byte and yields across multi-slice payloads', async () => {
    const original = load('procs.wasm');
    const sync = prepareModule(original);
    const asyncSmall = await prepareModuleAsync(original, () => new Promise((resolve) => setImmediate(resolve)));
    assert.deepEqual(asyncSmall.bytes, sync.bytes);
    assert.deepEqual(asyncSmall.info, sync.info);
    assert.deepEqual(asyncSmall.globalExports, sync.globalExports);
    assert.equal(asyncSmall.tableExport, sync.tableExport);

    // Append a >4 MiB custom section so concatAsync splits copying across slices and invokes yieldTurn.
    const padLen = (5 << 20) + 13;
    const name = Buffer.from('pad');
    const secLen = 1 + name.length + padLen;
    const leb: number[] = [];
    for (let v = secLen; ; ) {
      let b = v & 0x7f;
      v >>>= 7;
      if (v) b |= 0x80;
      leb.push(b);
      if (!v) break;
    }
    const big = new Uint8Array(original.length + 1 + leb.length + secLen);
    big.set(original, 0);
    let at = original.length;
    big[at++] = 0x00; // custom section id
    big.set(leb, at);
    at += leb.length;
    big[at++] = name.length;
    big.set(name, at);
    at += name.length;
    // Mark slice boundaries so any off-by-one copy bug is caught.
    big[at] = 0x11;
    big[at + (4 << 20) - 1] = 0x22;
    big[at + (4 << 20)] = 0x33;
    big[big.length - 1] = 0x44;

    const syncBig = prepareModule(big);
    let yields = 0;
    const origNow = performance.now.bind(performance);
    let fakeNow = 0;
    performance.now = () => (fakeNow += 10);
    try {
      const asyncBig = await prepareModuleAsync(big, () => {
        yields++;
        return new Promise((resolve) => setImmediate(resolve));
      });
      assert.ok(yields > 0, `expected prepareModuleAsync to yield on >4 MiB module, got ${yields}`);
      assert.deepEqual(asyncBig.bytes, syncBig.bytes);
      assert.deepEqual(asyncBig.info, syncBig.info);
    } finally {
      performance.now = origNow;
    }
  });
});

// --- ffmpeg (begin) ---
// FFmpeg and its libraries are built with WebAssembly SIMD, and libvpx's
// setjmp/longjmp with (legacy) exception handling instead of Asyncify; the
// signal poll has to go into loops that use both.
describe('prepare-wasm on SIMD and exception-handling code', () => {
  const wat = `(module
    (import "env" "memory" (memory 1 1 shared))
    (tag $jump (param i32))
    (func (export "sum") (param $n i32) (result i32)
      (local $i i32) (local $acc v128)
      (loop $l
        (local.set $acc (i32x4.add (local.get $acc) (i32x4.splat (local.get $i))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $l (i32.lt_u (local.get $i) (local.get $n))))
      (i32.add (i32x4.extract_lane 0 (local.get $acc)) (i32x4.extract_lane 3 (local.get $acc))))
    (func (export "jump") (param $n i32) (result i32)
      (local $i i32)
      (try (result i32)
        (do
          (loop $l
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (if (i32.eq (local.get $i) (local.get $n)) (then (throw $jump (local.get $i))))
            (br $l))
          (unreachable))
        (catch $jump (i32.mul (pop i32) (i32.const 10))))))`;

  /** The module as clang emits it: with a target_features section, which is what prepare-wasm goes by. */
  function compile(): Uint8Array {
    const mod = binaryen.parseText(wat);
    try {
      const F = binaryen.Features;
      mod.setFeatures(F.SIMD128 | F.ExceptionHandling | F.Atomics | F.BulkMemory);
      assert.ok(mod.validate());
      const features = ['simd128', 'exception-handling', 'atomics', 'bulk-memory'].flatMap((f) => [0x2b, f.length, ...Buffer.from(f)]);
      const name = Buffer.from('target_features');
      const payload = [name.length, ...name, 4, ...features];
      return new Uint8Array([...mod.emitBinary(), 0, payload.length, ...payload]);
    } finally {
      mod.dispose();
    }
  }

  it('adds the poll to every loop, and the code still computes the same', () => {
    const r = prepareWasm(compile());
    assert.equal(r.reason, 'signal poll at 2 loops');
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const word = new Uint8Array(memory.buffer, 64, 1);
    let polls = 0;
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(r.bytes as BufferSource), {
      env: { memory },
      [SIGNAL_POLL_MODULE]: {
        [SIGNAL_WORD_IMPORT]: 64,
        [SIGNAL_POLL_IMPORT]: () => {
          polls++;
          word[0] = 0;
        },
      },
    }) as unknown as { exports: Record<'sum' | 'jump', (n: number) => number> };
    assert.equal(exports.sum(100), 9900);
    assert.equal(exports.jump(5), 50);
    assert.equal(polls, 0);
    // A pending signal is taken at the next loop header, once, in either loop.
    word[0] = 1;
    assert.equal(exports.sum(100), 9900);
    word[0] = 1;
    assert.equal(exports.jump(7), 70);
    assert.equal(polls, 2);
  });

  it('prepareWasm does not rewrite defined memory on host fixtures, while buildImage prepareWasm pre-normalizes packed executables', async () => {
    const raw = load('hello.wasm');
    assert.equal(parseWasm(raw).memory?.imported, false);
    const r = prepareWasm(raw);
    assert.equal(r.changed, false);
    assert.equal(parseWasm(r.bytes).memory?.imported, false);

    const { buildImage } = await import('../../tools/mkimage.mjs');
    const { BytesSource, openImage } = await import('../../src/kernel/fs/image.ts');
    const { image } = buildImage({
      entries: [{ path: '/bin/hello', data: raw, mode: 0o755, prepareWasm: true }],
    });
    const opened = await openImage(new BytesSource(image));
    const bin = opened.root.c!.find((e) => e.n === 'bin')!;
    const hello = bin.c!.find((e) => e.n === 'hello')!;
    const packed = await opened.reader.read(hello.o!, hello.s!);
    const prepared = prepareModule(packed);
    assert.strictEqual(prepared.bytes, packed, 'packed executable hits prepareModule zero-copy fast path');
  });
});
// --- ffmpeg (end) ---
