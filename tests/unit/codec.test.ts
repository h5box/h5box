import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Channel, SyscallServer } from '../../src/shared/channel.ts';
import { CodecOverflow, Decoder, Encoder, decodeOsBytes, encodeOsBytes, osBytesLength, utf8Decode, type KValue } from '../../src/shared/codec.ts';
import { packStat, unpackStat, type KStat } from '../../src/shared/kcalls.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as A from '../../src/shared/abi.ts';
import { BytesSource, openImage } from '../../src/kernel/fs/image.ts';
import { InotifyGroup } from '../../src/kernel/inotify.ts';
import { Mem } from '../../src/runtime/mem.ts';
import { buildImage, entriesFromDirectory } from '../../tools/mkimage.mjs';

function roundTrip(value: KValue, shared = true): KValue {
  const buf = new Uint8Array(shared ? new SharedArrayBuffer(4096) : new ArrayBuffer(4096));
  new Encoder(buf).value(value);
  return new Decoder(buf).value();
}

describe('syscall message codec', () => {
  it('round-trips scalars', () => {
    for (const v of [null, undefined, true, false, 0, -1, 2 ** 31 - 1, -(2 ** 31), 2 ** 40, 1.5, -0.25, '', 'plain ascii']) {
      assert.deepEqual(roundTrip(v), v);
    }
    assert.equal(roundTrip(123n), 123n);
    assert.equal(roundTrip(-1n), -1n);
    assert.equal(roundTrip(0xffff_ffff_ffff_ffffn), -1n, 'bigints travel as signed 64-bit');
  });

  it('round-trips non-ASCII strings through shared memory', () => {
    const s = '路径/файл/αβγ/😀 — mixed with ascii';
    assert.equal(roundTrip(s), s);
    assert.equal(roundTrip('x'.repeat(300)), 'x'.repeat(300));
  });

  it('takes an ASCII string of any length: past the arguments V8 lets apply() take (K30)', () => {
    // Linux: execve takes an argument of up to 128 KiB (MAX_ARG_STRLEN); here 125 K and more failed with EIO.
    for (const n of [0x10000, 0x10001, 200_000]) {
      const s = 'a'.repeat(n);
      const buf = new Uint8Array(new SharedArrayBuffer(n + 64));
      new Encoder(buf).value(s);
      assert.equal(new Decoder(buf).value(), s);
      const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
      new Uint8Array(memory.buffer).fill(0x61, 8, 8 + n);
      assert.equal(new Mem(memory).cstr(8), s);
    }
  });

  it('round-trips arbitrary non-UTF-8 OS byte sequences with PEP 383 surrogateescape', () => {
    const samples = [
      new Uint8Array([0x61, 0xff, 0x62]),
      new Uint8Array([0x80, 0xfe, 0xff]),
      new Uint8Array([0xc0, 0x80]), // overlong NUL
      new Uint8Array([0xed, 0xa0, 0x80]), // UTF-8 encoded surrogate
      new Uint8Array([0xef, 0xbf, 0xbd, 0xff]), // real U+FFFD next to raw 0xff
      new Uint8Array([0xf0, 0x90, 0x82, 0x80, 0x80]), // U+10080 (\ud800\udc80) followed by raw 0x80
      new Uint8Array([0xe4, 0xb8, 0xad, 0xe4, 0xb8]), // valid CJK + truncated sequence
    ];
    for (const raw of samples) {
      const s = decodeOsBytes(raw);
      assert.equal(osBytesLength(s), raw.byteLength);
      assert.deepEqual(encodeOsBytes(s), raw);
      assert.equal(roundTrip(s), s);
    }
    // Distinct invalid bytes stay distinct and do not collide with U+FFFD.
    assert.notEqual(decodeOsBytes(new Uint8Array([0xfe])), decodeOsBytes(new Uint8Array([0xff])));
    assert.notEqual(decodeOsBytes(new Uint8Array([0xff])), '\ufffd');
  });

  it('keeps a leading byte-order mark: names, arguments and strings through the channel', () => {
    const raw = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    assert.equal(decodeOsBytes(raw), '\ufeffa');
    assert.equal(decodeOsBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0xff])), '\ufeff\udcff');
    assert.deepEqual(encodeOsBytes(decodeOsBytes(raw)), raw);
    assert.equal(utf8Decode(raw), '\ufeffa');
    assert.equal(roundTrip('\ufeffa'), '\ufeffa');
    assert.notEqual(roundTrip('\ufeffa'), roundTrip('a'));
  });

  it('round-trips nested structures and byte arrays', () => {
    const value = { fd: 3, name: 'a.txt', data: new Uint8Array([1, 2, 3]), list: [1, 'two', { three: 3n }], none: null };
    const out = roundTrip(value) as typeof value;
    assert.deepEqual([...out.data], [1, 2, 3]);
    assert.deepEqual({ ...out, data: null }, { ...value, data: null });
  });

  it('decodes byte arrays as views into the buffer (no copy)', () => {
    const buf = new Uint8Array(new SharedArrayBuffer(64));
    new Encoder(buf).value(new Uint8Array([9, 8, 7]));
    const view = new Decoder(buf).value() as Uint8Array;
    assert.equal(view.buffer, buf.buffer);
  });

  it('reports messages that do not fit', () => {
    const buf = new Uint8Array(new SharedArrayBuffer(32));
    assert.throws(() => new Encoder(buf).value('x'.repeat(100)), CodecOverflow);
    assert.throws(() => new Encoder(buf).value(new Uint8Array(100)), CodecOverflow);
  });

  it('carries a request and a response over a channel', () => {
    const channel = new Channel(new SharedArrayBuffer(4096));
    const server = new SyscallServer(channel);
    assert.equal(server.hasRequest(), false);
    server.respond({ ok: true, bytes: new Uint8Array([5]) });
    const reply = new Decoder(channel.data).value() as { ok: boolean; bytes: Uint8Array };
    assert.equal(reply.ok, true);
    assert.deepEqual([...reply.bytes], [5]);
  });
});

describe('fixed-order stat results (fstat_fixed, fstatat_fixed)', () => {
  it('round-trip through the channel', () => {
    const st: KStat = { dev: 2049, ino: 2 ** 40 + 3, mode: 0o100644, nlink: 2, uid: 1000, gid: 4294967294, rdev: 0x0501, size: 2 ** 50 + 1, blksize: 4096, blocks: 9, atime: 1731830400123.456, mtime: -1.5, ctime: 0 };
    const buf = new Uint8Array(new SharedArrayBuffer(4096));
    new Encoder(buf).value(packStat(st));
    assert.deepEqual(unpackStat(new Decoder(buf).value() as number[], {} as KStat), st);
  });
});

describe('names that are not UTF-8 leave the kernel as their bytes', () => {
  it('in inotify events', () => {
    const g = new InotifyGroup();
    g.enqueue(1, A.IN_CREATE, 0, 'a\udcff');
    const ev = g.read(64);
    assert.equal(new DataView(ev.buffer).getUint32(12, true), 16);
    assert.deepEqual([...ev.subarray(16, 19)], [0x61, 0xff, 0]);
  });

  it('in an image made from a host directory (tools/mkimage.mjs), symlink targets too', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-raw-'));
    try {
      const at = (...bytes: number[]): Buffer => Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(bytes)]);
      fs.writeFileSync(at(0x61, 0xff), 'ff');
      fs.writeFileSync(at(0x61, 0xfe), 'fe');
      fs.writeFileSync(at(0x61, 0xef, 0xbf, 0xbd), 'fffd');
      fs.symlinkSync(Buffer.from([0x74, 0x80]), at(0x6c));
      const entries = entriesFromDirectory(dir, '/x', { mtime: 0 });
      assert.deepEqual(entries.map((e) => e.path).sort(), ['/x', '/x/a\udcfe', '/x/a\udcff', '/x/a\ufffd', '/x/l']);
      const { root } = await openImage(new BytesSource(buildImage({ entries, mtime: 0 }).image));
      const x = root.c!.find((e) => e.n === 'x')!;
      assert.deepEqual(x.c!.map((e) => e.n).sort(), ['a\udcfe', 'a\udcff', 'a\ufffd', 'l']);
      assert.equal(x.c!.find((e) => e.n === 'l')!.l, 't\udc80');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
