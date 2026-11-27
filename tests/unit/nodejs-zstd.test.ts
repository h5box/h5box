// The Node.js runtime's Zstandard streams (src/nodejs/bindings/zstd.ts) as
// lib/zlib.js drives them, without a box: without the native library they
// refuse to be made; with it (demo/apps/node-native.wasmlib) they decode what
// this machine's Node encodes with the input split at every place and the
// output taken a byte at a time, encode the same bytes, keep Node's rules for
// frames, resets and pledged sizes, and give their memory back.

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

/** A stream as lib/zlib.js makes it, with its errors collected. */
function open(compress: boolean, set: Record<number, number> = {}, pledged?: number): { h: Handle; state: Uint32Array; errors: unknown[][] } {
  const h: Handle = new (compress ? binding.ZstdCompress : binding.ZstdDecompress)();
  const state = new Uint32Array(2);
  const errors: unknown[][] = [];
  const p = new Uint32Array(1000).fill(0xffffffff);
  for (const [k, v] of Object.entries(set)) p[Number(k)] = v;
  h.onerror = (...e: unknown[]) => errors.push(e);
  h.init(p, pledged, state, () => {});
  return { h, state, errors };
}

/** Writes `chunks` as processChunkSync does, with an output buffer of `size`; returns the output. */
function pump(s: ReturnType<typeof open>, chunks: Uint8Array[], flush: number, size = 16384): Buffer {
  const out: Buffer[] = [];
  for (const [i, chunk] of chunks.entries()) {
    let inOff = 0;
    for (;;) {
      const buf = Buffer.alloc(size);
      s.h.writeSync(i === chunks.length - 1 ? flush : C.ZSTD_e_continue, chunk, inOff, chunk.length - inOff, buf, 0, size);
      if (s.errors.length) return Buffer.concat(out);
      out.push(buf.subarray(0, size - s.state[0]));
      inOff = chunk.length - s.state[1];
      if (s.state[0] !== 0) break;
    }
  }
  return Buffer.concat(out);
}

describe('Node.js runtime: Zstandard without the native library', () => {
  it('refuses to make a stream, with the code Node gives for what a platform lacks', () => {
    assert.throws(() => new binding.ZstdDecompress(), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', message: /native library/ });
  });
});

const skip = !existsSync(NATIVE_LIB)
  ? 'needs demo/apps/node-native.wasmlib (tools/toolchain/build-node-native.sh)'
  : typeof zlib.zstdCompressSync !== 'function' && 'needs a Node with zlib.zstd* to check against (22.15 or later)';

describe('Node.js runtime: Zstandard streams', { skip }, () => {
  const plain = Buffer.from(Array.from({ length: 400 }, (_, i) => `line ${i}: ${'zstd '.repeat(i % 7)}\n`).join(''));
  const packed = skip ? Buffer.alloc(0) : zlib.zstdCompressSync(plain, { params: { [C.ZSTD_c_checksumFlag]: 1 } });

  it('decodes native Node\'s output with the input split at every place, and a byte of output at a time', () => {
    loadLib(nativeEntry(readFileSync(NATIVE_LIB)));
    for (let at = 0; at <= packed.length; at++) {
      const s = open(false);
      const out = pump(s, [packed.subarray(0, at), packed.subarray(at)], C.ZSTD_e_end);
      assert.deepEqual([s.errors, out.equals(plain)], [[], true], `split at ${at}`);
      s.h.close();
    }
    const s = open(false);
    assert.ok(pump(s, [packed], C.ZSTD_e_end, 1).equals(plain));
    s.h.close();
  });

  it('encodes what native Node encodes, whole or streamed, and a frame ends only when asked', () => {
    const e = open(true, { [C.ZSTD_c_checksumFlag]: 1 });
    assert.ok(pump(e, [plain], C.ZSTD_e_end).equals(packed));
    // Streamed with a pledged size: native Node's stream gives the same.
    const p = open(true, {}, plain.length);
    const streamed = pump(p, [plain.subarray(0, 5000), plain.subarray(5000)], C.ZSTD_e_end);
    assert.ok(zlib.zstdDecompressSync(streamed).equals(plain));
    const flushed = open(true);
    const part = pump(flushed, [plain.subarray(0, 1000)], C.ZSTD_e_flush);
    const d = open(false);
    assert.ok(pump(d, [part], C.ZSTD_e_continue).equals(plain.subarray(0, 1000)));
    assert.deepEqual(d.errors, []);
    const ended = open(false);
    pump(ended, [part], C.ZSTD_e_end);
    // The frame never ended: as zlib does.
    assert.deepEqual(ended.errors, [['unexpected end of file', -5, 'Z_BUF_ERROR']]);
  });

  it('reset(): refused once an unfinished frame has written output, otherwise a new frame; a decoder\'s error stays until then', () => {
    const e = open(true);
    pump(e, [plain.subarray(0, 1000)], C.ZSTD_e_flush);
    e.h.reset();
    assert.deepEqual(e.errors, [['Cannot reset a zstd stream with an incomplete frame; end the frame or discard the output produced so far', 60, 'ERR_ZLIB_INCOMPLETE_FRAME']]);
    const f = open(true);
    pump(f, [plain.subarray(0, 1000)], C.ZSTD_e_continue);
    f.h.reset();
    assert.deepEqual(f.errors, []);
    assert.ok(zlib.zstdDecompressSync(pump(f, [plain], C.ZSTD_e_end)).equals(plain));
    const d = open(false);
    pump(d, [Buffer.from('not zstd at all')], C.ZSTD_e_continue);
    assert.deepEqual(d.errors, [['Unknown frame descriptor', 10, 'ZSTD_error_prefix_unknown']]);
    d.errors.length = 0;
    d.h.reset();
    assert.ok(pump(d, [packed], C.ZSTD_e_end).equals(plain));
    assert.deepEqual(d.errors, []);
  });

  it('write() reports in the pending phase; reset() then throws and close() waits for it', () => {
    const s = open(false);
    let called = 0;
    s.h.init(new Uint32Array(1).fill(0xffffffff), undefined, s.state, () => called++);
    s.h.write(C.ZSTD_e_end, packed, 0, packed.length, Buffer.alloc(plain.length + 10), 0, plain.length + 10);
    assert.throws(() => s.h.reset(), { message: 'Cannot reset zlib stream while a write is in progress' });
    s.h.close();
    assert.equal(called, 0);
    pending();
    assert.deepEqual([called, s.state[0], s.state[1]], [1, 10, 0]);
    assert.throws(() => s.h.writeSync(0, packed, 0, 1, Buffer.alloc(1), 0, 1), /after close/);
  });

  it('gives the library\'s memory back: a hundred streams of 1 MiB each way', () => {
    const data = crypto.randomBytes(1 << 20);
    const big = zlib.zstdCompressSync(data);
    const lib = native(rt);
    const before = lib.u8().length;
    for (let i = 0; i < 100; i++) {
      const s = open(i % 2 === 0);
      pump(s, [i % 2 === 0 ? data : big], C.ZSTD_e_end, 65536);
      s.h.close();
    }
    assert.ok(lib.u8().length - before < 16 << 20, `grew by ${lib.u8().length - before} bytes`);
  });
});
