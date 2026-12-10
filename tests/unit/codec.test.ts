import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Channel, DEFAULT_CHANNEL_BYTES, MAX_IO_BYTES, SyscallServer } from '../../src/shared/channel.ts';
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

  it('decodes byte arrays as 8-byte-aligned views into the buffer (no copy)', () => {
    const buf = new Uint8Array(new SharedArrayBuffer(64));
    new Encoder(buf).value(new Uint8Array([9, 8, 7]));
    const view = new Decoder(buf).value() as Uint8Array;
    assert.equal(view.buffer, buf.buffer);
    assert.equal(view.byteOffset & 7, 0);
    assert.deepEqual([...view], [9, 8, 7]);
  });

  it('aligns T_BYTES payloads to 8 bytes across all prefix phases, view offsets and nested payloads', () => {
    const sab = new SharedArrayBuffer(1024);
    // K.write-shaped request [fd, bytes] and K.read-shaped reply bytes on a real Channel.
    const ch = new Channel(new SharedArrayBuffer(4096));
    const sample = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90]);
    new Encoder(ch.data).value([3, sample]);
    const writeReq = new Decoder(ch.data).value() as [number, Uint8Array];
    assert.equal(writeReq[0], 3);
    assert.equal(writeReq[1].byteOffset & 7, 0);
    assert.deepEqual([...writeReq[1]], [...sample]);

    new Encoder(ch.data).value(sample);
    const readRep = new Decoder(ch.data).value() as Uint8Array;
    assert.equal(readRep.byteOffset & 7, 0);
    assert.deepEqual([...readRep], [...sample]);

    // Every possible view byteOffset mod 8 and every preceding prefix phase mod 8.
    for (let baseOff = 0; baseOff < 8; baseOff++) {
      const view = new Uint8Array(sab, baseOff, 512);
      for (let prefixLen = 0; prefixLen < 8; prefixLen++) {
        const prefix = 'a'.repeat(prefixLen);
        const a = new Uint8Array(prefixLen + 1).map((_, i) => (i + baseOff) & 0xff);
        const b = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01]);
        const empty = new Uint8Array(0);
        const payload = [prefix, a, { b, empty, tail: 42 }];
        new Encoder(view).value(payload);
        const out = new Decoder(view).value() as [string, Uint8Array, { b: Uint8Array; empty: Uint8Array; tail: number }];
        assert.equal(out[0], prefix);
        assert.equal(out[1].byteOffset & 7, 0, `baseOff=${baseOff} prefixLen=${prefixLen} a`);
        assert.equal(out[2].b.byteOffset & 7, 0, `baseOff=${baseOff} prefixLen=${prefixLen} b`);
        assert.equal(out[2].empty.byteOffset & 7, 0, `baseOff=${baseOff} prefixLen=${prefixLen} empty`);
        assert.deepEqual([...out[1]], [...a]);
        assert.deepEqual([...out[2].b], [...b]);
        assert.equal(out[2].empty.byteLength, 0);
        assert.equal(out[2].tail, 42);
      }
    }

    // Overflow accounting includes alignment padding (offset 0: 5 header + 3 pad + 8 data = 16).
    const exact = new Uint8Array(new SharedArrayBuffer(16));
    new Encoder(exact).value(new Uint8Array(8));
    assert.throws(() => new Encoder(new Uint8Array(new SharedArrayBuffer(15))).value(new Uint8Array(8)), CodecOverflow);
  });

  it('retires legacy unaligned tag 7 and uses tag 11 so mismatched peers fail fast instead of shifting bytes', () => {
    const ch = new Channel(new SharedArrayBuffer(4096));
    const dv = new DataView(ch.data.buffer, ch.data.byteOffset, ch.data.byteLength);

    // New Encoder writes tag 11 (not legacy tag 7), so an old Decoder rejects it instead of reading padding bytes.
    new Encoder(ch.data).value(new TextEncoder().encode('ABCDEF'));
    assert.equal(ch.data[0], 11);

    // Legacy unaligned tag-7 K.write request [fd=3, "hello\n"] must throw on the new Decoder instead of dropping byte 0.
    let p = 0;
    ch.data[p++] = 8; // T_ARRAY
    dv.setUint32(p, 2, true);
    p += 4;
    ch.data[p++] = 4; // T_INT
    dv.setInt32(p, 3, true);
    p += 4;
    ch.data[p++] = 7; // retired legacy unaligned T_BYTES
    const hello = new TextEncoder().encode('hello\n');
    dv.setUint32(p, hello.byteLength, true);
    p += 4;
    ch.data.set(hello, p);
    assert.throws(() => new Decoder(ch.data).value(), /corrupt syscall message \(tag 7 at 10\)/);

    // Legacy unaligned top-level tag-7 K.read reply must also throw instead of shifting bytes.
    ch.data[0] = 7;
    dv.setUint32(1, hello.byteLength, true);
    ch.data.set(hello, 5);
    assert.throws(() => new Decoder(ch.data).value(), /corrupt syscall message \(tag 7 at 0\)/);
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

  it('fits a full 1 MiB (MAX_IO_BYTES) request and reply with 8-byte alignment in a default Channel', () => {
    assert.equal(MAX_IO_BYTES, 1 << 20);
    assert.equal(DEFAULT_CHANNEL_BYTES, (1 << 20) + 8192);
    const channel = new Channel();
    const payload = new Uint8Array(MAX_IO_BYTES);
    payload[0] = 0x5a;
    payload[MAX_IO_BYTES - 1] = 0xa5;

    // K.write-shaped request [fd, 1 MiB].
    new Encoder(channel.data).value([3, payload]);
    const req = new Decoder(channel.data).value() as [number, Uint8Array];
    assert.equal(req[0], 3);
    assert.equal(req[1].byteOffset & 7, 0);
    assert.equal(req[1].byteLength, MAX_IO_BYTES);
    assert.equal(req[1][0], 0x5a);
    assert.equal(req[1][MAX_IO_BYTES - 1], 0xa5);

    // K.recvfrom-shaped reply with 1 MiB data + addr + rights + cred metadata.
    const server = new SyscallServer(channel);
    server.respond({
      data: payload,
      addr: { family: 2, addr: '127.0.0.1', port: 8080 },
      rights: Array.from({ length: 64 }, (_, i) => i + 10),
      cred: { pid: 1, uid: 0, gid: 0 },
    });
    const recv = new Decoder(channel.data).value() as { data: Uint8Array; rights: number[] };
    assert.equal(recv.data.byteOffset & 7, 0);
    assert.equal(recv.data.byteLength, MAX_IO_BYTES);
    assert.equal(recv.rights.length, 64);

    // Direct prepareBytesReply for 1 MiB K.read.
    const off = server.prepareBytesReply(MAX_IO_BYTES);
    assert.equal((channel.data.byteOffset + off) & 7, 0);
    channel.data.set(payload, off);
    assert.equal(server.encodedBytesLen(), MAX_IO_BYTES);
    const readRep = new Decoder(channel.data).value() as Uint8Array;
    assert.equal(readRep.byteOffset & 7, 0);
    assert.equal(readRep.byteLength, MAX_IO_BYTES);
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
