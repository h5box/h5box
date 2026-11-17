import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Channel, SyscallServer } from '../../src/shared/channel.ts';
import { CodecOverflow, Decoder, Encoder, type KValue } from '../../src/shared/codec.ts';
import { packStat, unpackStat, type KStat } from '../../src/shared/kcalls.ts';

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
