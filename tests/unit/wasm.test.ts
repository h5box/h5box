import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isWasm, parseWasm, prepareModule, WasmFormatError } from '../../src/wasm/module.ts';
// --- signal poll (begin) ---
import { SIGNAL_POLL_IMPORT, SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT } from '../../src/wasm/module.ts';
// --- signal poll (end) ---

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

  it('is idempotent', () => {
    const once = prepareModule(load('procs.wasm'));
    const twice = prepareModule(once.bytes);
    assert.deepEqual(twice.bytes, once.bytes);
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

  it('rejects things that are not modules', () => {
    assert.equal(isWasm(new TextEncoder().encode('#!/bin/sh\n')), false);
    assert.throws(() => parseWasm(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), WasmFormatError);
  });
});
