// The Node.js runtime's Brotli streams (src/nodejs/bindings/brotli.ts) as
// lib/zlib.js drives them, without a box: without the native library they
// refuse to be made; with it (demo/apps/node-native.wasmlib) they decode what
// this machine's Node encodes with the input split at every place and the
// output taken a byte at a time, reset and close as node_zlib.cc does, and
// give their memory back.

import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import * as zlib from 'node:zlib';
import type { Runtime } from '../../src/nodejs/runtime.ts';
import { createZlibBinding } from '../../src/nodejs/bindings/zlib.ts';
import { native } from '../../src/nodejs/bindings/native.ts';
import { loadLib } from '../../src/nodejs/lib.ts';
import { NATIVE_LIB, nativeEntry } from '../../tools/nodejs/build.mjs';

const C = zlib.constants;
const deferred: (() => void)[] = [];
/** What the binding takes from a node process; the loop's pending phase runs when the test says. */
const rt = {
  host: { getRandomValues: <T extends ArrayBufferView>(a: T) => crypto.getRandomValues(a as never) as T, now: () => performance.now() },
  sys: { realtime: { now: () => Date.now() } }, // wall clock: the box's realtime clock
  loop: { defer: (cb: () => void) => deferred.push(cb) },
} as unknown as Runtime;
const pending = (): void => {
  for (const cb of deferred.splice(0)) cb();
};

type Handle = Record<string, any>;
const binding = createZlibBinding(rt);
const params = (set: Record<number, number> = {}): Uint32Array => {
  const p = new Uint32Array(10).fill(0xffffffff);
  for (const [k, v] of Object.entries(set)) p[Number(k)] = v;
  return p;
};

/** A stream as lib/zlib.js makes it, with its errors collected. */
function open(encode: boolean, set?: Record<number, number>): { h: Handle; state: Uint32Array; errors: unknown[][] } {
  const h: Handle = new (encode ? binding.BrotliEncoder : binding.BrotliDecoder)(encode ? C.BROTLI_ENCODE : C.BROTLI_DECODE);
  const state = new Uint32Array(2);
  const errors: unknown[][] = [];
  h.init(params(set), state, () => {});
  h.onerror = (...e: unknown[]) => errors.push(e);
  return { h, state, errors };
}

/** Writes `chunks` as processChunkSync does, with an output buffer of `size`; returns the output. */
function pump(s: ReturnType<typeof open>, chunks: Uint8Array[], flush: number, size = 16384): Buffer {
  const out: Buffer[] = [];
  for (const [i, chunk] of chunks.entries()) {
    let inOff = 0;
    for (;;) {
      const buf = Buffer.alloc(size);
      s.h.writeSync(i === chunks.length - 1 ? flush : C.BROTLI_OPERATION_PROCESS, chunk, inOff, chunk.length - inOff, buf, 0, size);
      if (s.errors.length) return Buffer.concat(out);
      out.push(buf.subarray(0, size - s.state[0]));
      inOff = chunk.length - s.state[1];
      if (s.state[0] !== 0) break;
    }
  }
  return Buffer.concat(out);
}

describe('Node.js runtime: Brotli without the native library', () => {
  it('refuses to make a stream, with the code Node gives for what a platform lacks', () => {
    assert.throws(() => new binding.BrotliDecoder(C.BROTLI_DECODE), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', message: /native library/ });
  });
});

describe('Node.js runtime: Brotli streams', { skip: !existsSync(NATIVE_LIB) && 'needs demo/apps/node-native.wasmlib (tools/toolchain/build-node-native.sh)' }, () => {
  const plain = Buffer.from(Array.from({ length: 400 }, (_, i) => `line ${i}: ${'brotli '.repeat(i % 7)}\n`).join(''));
  const packed = zlib.brotliCompressSync(plain, { params: { [C.BROTLI_PARAM_QUALITY]: 7 } });

  it('decodes native Node\'s output with the input split at every place, and a byte of output at a time', () => {
    loadLib(nativeEntry(readFileSync(NATIVE_LIB)));
    for (let at = 0; at <= packed.length; at++) {
      const s = open(false);
      const out = pump(s, [packed.subarray(0, at), packed.subarray(at)], C.BROTLI_OPERATION_FINISH);
      assert.deepEqual([s.errors, out.equals(plain)], [[], true], `split at ${at}`);
      s.h.close();
    }
    const s = open(false);
    assert.ok(pump(s, [packed], C.BROTLI_OPERATION_FINISH, 1).equals(plain));
    s.h.close();
  });

  /** Whether `out` is `plain` encoded much as native Node does (not exactly: this machine's Brotli may be another version). */
  const encoded = (out: Buffer): boolean => zlib.brotliDecompressSync(out).equals(plain) && Math.abs(out.length - packed.length) <= packed.length / 100;

  it('encodes as native Node does, and what is cut short fails with Z_BUF_ERROR only when finishing', () => {
    const e = open(true, { [C.BROTLI_PARAM_QUALITY]: 7 });
    assert.ok(encoded(pump(e, [plain], C.BROTLI_OPERATION_FINISH)));
    e.h.close();
    const cut = packed.subarray(0, packed.length - 3);
    const flushed = open(false);
    assert.ok(plain.subarray(0, 100).equals(pump(flushed, [cut], C.BROTLI_OPERATION_FLUSH).subarray(0, 100)));
    assert.deepEqual(flushed.errors, []);
    const finished = open(false);
    pump(finished, [cut], C.BROTLI_OPERATION_FINISH);
    assert.deepEqual(finished.errors, [['unexpected end of file', -5, 'Z_BUF_ERROR']]);
  });

  it('reset() starts again with the same parameters; an error stays until then', () => {
    const s = open(true, { [C.BROTLI_PARAM_QUALITY]: 7 });
    pump(s, [plain.subarray(0, 1000)], C.BROTLI_OPERATION_FLUSH);
    s.h.reset();
    assert.ok(encoded(pump(s, [plain], C.BROTLI_OPERATION_FINISH)));
    const d = open(false);
    pump(d, [Buffer.from('not brotli')], C.BROTLI_OPERATION_PROCESS);
    pump(d, [packed], C.BROTLI_OPERATION_FINISH);
    assert.equal(d.errors.length, 2);
    assert.match(String(d.errors[0][2]), /^ERR__ERROR_FORMAT_/);
    d.errors.length = 0;
    d.h.reset();
    assert.ok(pump(d, [packed], C.BROTLI_OPERATION_FINISH).equals(plain));
    assert.deepEqual(d.errors, []);
  });

  it('write() reports in the pending phase; reset() then throws and close() waits for it', () => {
    const s = open(false);
    let called = 0;
    s.h.init(params(), s.state, () => called++);
    s.h.write(C.BROTLI_OPERATION_FINISH, packed, 0, packed.length, Buffer.alloc(plain.length + 10), 0, plain.length + 10);
    assert.throws(() => s.h.reset(), { message: 'Cannot reset zlib stream while a write is in progress' });
    s.h.close();
    assert.equal(called, 0);
    pending();
    assert.deepEqual([called, s.state[0], s.state[1]], [1, 10, 0]);
    assert.throws(() => s.h.writeSync(0, packed, 0, 1, Buffer.alloc(1), 0, 1), /after close/);
  });

  it('gives the library\'s memory back: a hundred streams of 1 MiB', () => {
    const big = zlib.brotliCompressSync(crypto.randomBytes(1 << 20), { params: { [C.BROTLI_PARAM_QUALITY]: 1 } });
    const lib = native(rt);
    const before = lib.u8().length;
    for (let i = 0; i < 100; i++) {
      const s = open(false);
      pump(s, [big], C.BROTLI_OPERATION_FINISH, 65536);
      s.h.close();
    }
    assert.ok(lib.u8().length - before < 8 << 20, `grew by ${lib.u8().length - before} bytes`);
  });
});
