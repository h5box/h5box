// The sound's pure parts (docs/audio.md): the ring (writing, wrapping, two consumers handing over), the worklet's
// rendering (formats to floats, mono to every channel, underruns counted once, fades at the start, at an underrun
// and at the end, pause, drain and stop), the device's buffer layout, and the WALI adapter's ioctl encoding.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRing, DONE, DRAIN, KERNEL, OWNER, PAUSE, READ, Renderer, S16LE, sampleAt, STATE, STOP, U8, UNDERRUNS, WORKLET, WRITE } from '../../src/audio/ring.ts';
import { layout, MIN_BUFFER_MS } from '../../src/kernel/dsp.ts';
import { createOssAdapter } from '../../src/runtime/wali/oss.ts';
import { createWaliSyscalls } from '../../src/runtime/wali/syscalls.ts';
import { boxAudio } from '../../src/api/audio.ts';
import { Mem } from '../../src/runtime/mem.ts';
import { K } from '../../src/shared/kcalls.ts';
import { CH_DSP, type SyscallClient } from '../../src/shared/channel.ts';
import { AFMT_S16_LE, AFMT_U8, OSS_WRITE, SNDCTL } from '../../src/shared/oss.ts';

/** `frames` frames of S16LE with `channels`, each sample the value `f(frame, channel)`. */
function s16(frames: number, channels: number, f: (i: number, c: number) => number): Uint8Array {
  const out = new Uint8Array(frames * channels * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) dv.setInt16((i * channels + c) * 2, f(i, c), true);
  return out;
}

const quantum = (channels: number): Float32Array[] => Array.from({ length: channels }, () => new Float32Array(128));

describe('audio ring', () => {
  it('rounds its capacity up to a power of two and keeps format and channels in its header', () => {
    const r = createRing(3000, S16LE, 2);
    assert.equal(r.capacity, 4096);
    assert.equal(r.frameBytes, 4);
    assert.equal(r.sab.byteLength, 64 + 4096);
    assert.equal(r.queued(), 0);
  });

  it('wraps around its end and counts past 2^32 without losing what is queued', () => {
    const r = createRing(16, U8, 1);
    Atomics.store(r.h, WRITE, -6); // 2^32 - 6: the counters wrap as uint32
    Atomics.store(r.h, READ, -6);
    r.put(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    assert.equal(r.queued(), 10);
    // Written from offset 10 of 16: six bytes to the end, four from the start.
    assert.deepEqual([...r.data.subarray(10)], [1, 2, 3, 4, 5, 6]);
    assert.deepEqual([...r.data.subarray(0, 4)], [7, 8, 9, 10]);
    assert.equal(r.advance(r.taken(), 7), true);
    assert.equal(r.queued(), 3);
    // Someone else moved it: the stale advance changes nothing.
    assert.equal(r.advance(r.taken() - 1, 1), false);
    assert.equal(r.queued(), 3);
  });

  it('converts U8 and S16LE samples to floats, S16 across the end of the ring', () => {
    const data = Uint8Array.from([0, 128, 255, 0x00, 0x80, 0xff, 0x7f, 0x34]);
    assert.equal(sampleAt(data, 0, U8), -1);
    assert.equal(sampleAt(data, 1, U8), 0);
    assert.equal(sampleAt(data, 2, U8), 127 / 128);
    assert.equal(sampleAt(data, 3, S16LE), -1); // 0x8000
    assert.equal(sampleAt(data, 5, S16LE), 32767 / 32768); // 0x7fff
    // The low byte at the last index, the high one at the first.
    assert.equal(sampleAt(data, 7, S16LE), ((0x34 | (0x00 << 8)) << 16 >> 16) / 32768);
  });
});

describe('audio renderer', () => {
  it('plays mono to every channel, fades in at the start, then plays the samples as they are', () => {
    const r = createRing(4096, S16LE, 1);
    r.put(s16(512, 1, () => 16384));
    const out = quantum(2);
    const renderer = new Renderer(r, 48000);
    assert.equal(renderer.render(out, 1), true);
    assert.equal(Atomics.load(r.h, OWNER), WORKLET);
    // 4 ms at 48 kHz: 192 frames of fade, from (nearly) nothing.
    assert.ok(out[0][0] > 0 && out[0][0] < 0.01);
    assert.deepEqual(out[1], out[0]);
    assert.ok(out[0][127] < 0.5);
    renderer.render(out, 1);
    assert.equal(out[0][127], 0.5);
    assert.equal(r.queued(), 512 * 2 - 256 * 2);
  });

  it('counts an underrun once however long it lasts, and fades out holding the last sample', () => {
    const r = createRing(4096, S16LE, 2);
    const renderer = new Renderer(r, 48000);
    const out = quantum(2);
    // Empty before anything played: the start, not an underrun.
    renderer.render(out, 1);
    assert.equal(Atomics.load(r.h, UNDERRUNS), 0);
    r.put(s16(400, 2, (_i, c) => (c ? -8192 : 8192)));
    for (let i = 0; i < 3; i++) renderer.render(out, 1);
    // 400 frames: three quanta full, the fourth has 16 and then runs dry.
    renderer.render(out, 1);
    assert.equal(Atomics.load(r.h, UNDERRUNS), 1);
    assert.equal(out[0][15], 0.25);
    assert.equal(out[1][15], -0.25);
    // Then down from 0.25 a little each frame, never a step.
    for (let i = 16; i < 128; i++) assert.ok(out[0][i] < out[0][i - 1] && out[0][i] > 0);
    renderer.render(out, 1);
    renderer.render(out, 1);
    assert.equal(Atomics.load(r.h, UNDERRUNS), 1);
    assert.equal(out[0][127], 0);
    // Back, and dry again: a second underrun.
    r.put(s16(128, 2, () => 0));
    renderer.render(out, 1);
    renderer.render(out, 1);
    assert.equal(Atomics.load(r.h, UNDERRUNS), 2);
  });

  it('applies the gain per frame, and pauses without taking samples off', () => {
    const r = createRing(4096, U8, 1);
    r.put(new Uint8Array(1024).fill(192)); // 0.5
    const renderer = new Renderer(r, 8000); // a 32-frame fade
    const out = quantum(1);
    renderer.render(out, 1);
    const gain = new Float32Array(128).fill(0.5);
    renderer.render(out, gain);
    assert.equal(out[0][0], 0.25);
    Atomics.store(r.h, STATE, PAUSE);
    const queued = r.queued();
    renderer.render(out, 1);
    assert.equal(r.queued(), queued);
    assert.equal(out[0][127], 0);
    assert.equal(Atomics.load(r.h, UNDERRUNS), 0);
  });

  it('drains what is queued and then ends; a stop fades out at once and ends', () => {
    const r = createRing(4096, S16LE, 1);
    r.put(s16(300, 1, () => 16384));
    const renderer = new Renderer(r, 48000);
    Atomics.store(r.h, STATE, DRAIN);
    const out = quantum(1);
    let going = true;
    let quanta = 0;
    while (going && quanta < 20) {
      going = renderer.render(out, 1);
      quanta++;
    }
    assert.equal(going, false);
    assert.equal(r.queued(), 0);
    assert.equal(Atomics.load(r.h, DONE), 1);
    // A drain is no underrun.
    assert.equal(Atomics.load(r.h, UNDERRUNS), 0);

    const r2 = createRing(4096, S16LE, 1);
    r2.put(s16(1000, 1, () => 16384));
    const stopping = new Renderer(r2, 48000);
    stopping.render(out, 1);
    stopping.render(out, 1);
    Atomics.store(r2.h, STATE, STOP);
    for (quanta = 0; stopping.render(out, 1); quanta++);
    // The fade (192 frames) in two quanta, what was queued left behind.
    assert.equal(quanta, 1);
    assert.ok(r2.queued() > 0);
    assert.equal(out[0][127], 0);
  });

  it('takes over the ring from the kernel, which leaves it alone from then on', () => {
    const r = createRing(4096, S16LE, 1);
    assert.equal(Atomics.load(r.h, OWNER), KERNEL);
    r.put(s16(256, 1, () => 1));
    const renderer = new Renderer(r, 48000);
    renderer.render(quantum(1), 1);
    assert.equal(Atomics.load(r.h, OWNER), WORKLET);
  });
});

describe('/dev/dsp layout', () => {
  it('honours SNDCTL_DSP_SETFRAGMENT within bounds, and buffers at least MIN_BUFFER_MS', () => {
    // SDL3 at 48 kHz stereo asks for two fragments of 4096 bytes (42.7 ms): it gets four (85.3 ms).
    const sdl = layout(AFMT_S16_LE, 2, 48000, 0x2000c);
    assert.deepEqual([sdl.fragment, sdl.fragments], [4096, 4]);
    // Two of 256 bytes would be 2.7 ms: more fragments make up MIN_BUFFER_MS.
    const small = layout(AFMT_S16_LE, 2, 48000, 0x20008);
    assert.equal(small.fragment, 256);
    assert.equal(small.fragments, Math.ceil((MIN_BUFFER_MS * 192000) / 1000 / 256));
    // Fragments of 2^4 bytes are 256, of 2^20 are 32768.
    assert.equal(layout(AFMT_U8, 1, 8000, 0x40004).fragment, 256);
    assert.equal(layout(AFMT_U8, 1, 8000, 0x40014).fragment, 32768);
    // No limit on their number (0x7fff): about 200 ms.
    const unlimited = layout(AFMT_S16_LE, 2, 48000, 0x7fff000c);
    assert.equal(unlimited.fragments, Math.round(38400 / 4096));
  });

  it('without SNDCTL_DSP_SETFRAGMENT: fragments of about 20 ms, a buffer of about 200 ms', () => {
    const l = layout(AFMT_S16_LE, 2, 44100, 0);
    assert.equal(l.fragment, 4096);
    assert.equal(l.fragments, Math.round((0.2 * 176400) / 4096));
    assert.equal(layout(AFMT_U8, 1, 8000, 0).fragment, 256);
  });
});

describe('WALI adapter for OSS', () => {
  function adapter(answers: Map<number, unknown>) {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const mem = new Mem(memory);
    const calls: unknown[][] = [];
    const call = (nr: number, ...args: unknown[]): never => {
      calls.push([nr, ...args]);
      return (nr === K.ioctl ? (answers.get(args[1] as number) ?? -25) : -38) as never;
    };
    // The channel header's CH_DSP word, as the kernel sets it in a write to /dev/dsp.
    const hint = new Int32Array(16);
    /** A write through the channel: `count` bytes, to /dev/dsp or not. */
    const copy = (toDsp: boolean) => (): number => {
      calls.push(['copy']);
      if (toDsp) hint[CH_DSP] = 1;
      return 4096;
    };
    return { mem, calls, hint, copy, oss: createOssAdapter(mem, call as never, hint) };
  }

  it('passes an int in and writes the int that came back', () => {
    const { mem, calls, oss } = adapter(new Map([[SNDCTL.DSP_SPEED, 44100]]));
    mem.setI32(64, 48000);
    assert.equal(oss.ioctl(3, SNDCTL.DSP_SPEED, 64), 0);
    assert.deepEqual(calls[0], [K.ioctl, 3, SNDCTL.DSP_SPEED, 48000]);
    assert.equal(mem.i32at(64), 44100);
  });

  it('writes audio_buf_info and count_info field by field', () => {
    const { mem, oss } = adapter(
      new Map<number, unknown>([
        [SNDCTL.DSP_GETOSPACE, { fragments: 3, fragstotal: 4, fragsize: 4096, bytes: 13000 }],
        [SNDCTL.DSP_GETOPTR, { bytes: 99999, blocks: 2, ptr: 1234 }],
      ]),
    );
    assert.equal(oss.ioctl(3, SNDCTL.DSP_GETOSPACE, 128), 0);
    assert.deepEqual([0, 4, 8, 12].map((o) => mem.i32at(128 + o)), [3, 4, 4096, 13000]);
    assert.equal(oss.ioctl(3, SNDCTL.DSP_GETOPTR, 256), 0);
    assert.deepEqual([0, 4, 8].map((o) => mem.i32at(256 + o)), [99999, 2, 1234]);
  });

  it('gives back the errno, leaves other requests alone, and writes as any file until it knows the descriptor', () => {
    const { mem, calls, copy, oss } = adapter(new Map<number, unknown>([[SNDCTL.DSP_GETISPACE, -22], [OSS_WRITE, 4096]]));
    mem.setI32(64, 7);
    assert.equal(oss.ioctl(3, SNDCTL.DSP_GETISPACE, 64), -22);
    assert.equal(mem.i32at(64), 7);
    assert.equal(oss.ioctl(3, 0x5401, 64), null); // TCGETS
    // Neither an OSS ioctl nor a write that reached /dev/dsp: through the channel, every time.
    for (const fd of [4, 3, 3]) assert.equal(oss.write(fd, 1024, 4096, copy(false)), 4096);
    assert.equal(oss.ioctl(3, SNDCTL.DSP_GETFMTS, 64), -25);
    assert.equal(oss.write(3, 1024, 4096, copy(false)), 4096);
    assert.deepEqual(calls.filter((c) => c[0] === 'copy').length, 4);
    assert.equal(calls.some((c) => c[2] === OSS_WRITE), false);
  });

  it('writes from memory to a descriptor that took one, until the kernel says it is another file now', () => {
    const answers = new Map<number, unknown>([[SNDCTL.DSP_GETFMTS, 0x18], [OSS_WRITE, 4096]]);
    const { calls, copy, oss } = adapter(answers);
    assert.equal(oss.ioctl(5, SNDCTL.DSP_GETFMTS, 64), 0);
    assert.equal(oss.write(5, 1024, 4096, copy(false)), 4096);
    assert.deepEqual(calls.at(-1), [K.ioctl, 5, OSS_WRITE, [1024, 4096]]);
    // ENOTTY: another file now (the number reused); written through the channel, from then on too.
    answers.set(OSS_WRITE, -25);
    assert.equal(oss.write(5, 1024, 4096, copy(false)), 4096);
    assert.deepEqual(calls.slice(-2), [[K.ioctl, 5, OSS_WRITE, [1024, 4096]], ['copy']]);
    answers.set(OSS_WRITE, 4096);
    oss.write(5, 1024, 4096, copy(false));
    assert.deepEqual(calls.at(-1), ['copy']);
  });

  it('knows a descriptor from a write that reached /dev/dsp, as on a thread that never set the device up (FFmpeg)', () => {
    const { calls, copy, oss } = adapter(new Map<number, unknown>([[OSS_WRITE, 4096]]));
    // The first write goes through the channel; the kernel says it went to /dev/dsp.
    assert.equal(oss.write(7, 1024, 4096, copy(true)), 4096);
    assert.deepEqual(calls.at(-1), ['copy']);
    assert.equal(oss.write(7, 1024, 4096, copy(true)), 4096);
    assert.deepEqual(calls.at(-1), [K.ioctl, 7, OSS_WRITE, [1024, 4096]]);
    // A write to another file clears what an earlier one said.
    assert.equal(oss.write(8, 1024, 4096, copy(false)), 4096);
    oss.write(8, 1024, 4096, copy(false));
    assert.deepEqual(calls.at(-1), ['copy']);
  });

  it("writes as before through a client with no channel, as the Node.js runtime's native library makes the layer", () => {
    const mem = new Mem(new WebAssembly.Memory({ initial: 1 }));
    const calls: unknown[][] = [];
    // nodejs/bindings/native.ts hands createWaliSyscalls only these three of the client.
    const sys = {
      call: (nr: number, ...args: unknown[]) => (calls.push([nr, ...args]), nr === K.write ? (args[1] as Uint8Array).byteLength : -38),
      realtime: null,
      signalPending: () => false,
    };
    const no = (): never => {
      throw new Error('not here');
    };
    const wali = createWaliSyscalls({
      mem,
      sys: sys as unknown as SyscallClient,
      pid: 1,
      tid: 1,
      argv: [],
      envFile: '',
      bootTime: 0,
      cpuCount: 1,
      exit: no,
      exitThread: no,
      execUnwind: no,
      fork: no,
      setjmp: no,
      longjmp: no,
      log: () => {},
      hasFunction: () => false,
    });
    assert.equal(wali.SYS_write(3, 1024, 4096), 4096);
    assert.deepEqual(calls.map((c) => c[0]), [K.write]);
  });
});

describe('box.audio without a kernel (a lite box)', () => {
  it('is unavailable, and says so the same way: resume() and the volume change nothing, info() has no streams', async () => {
    const { audio } = boxAudio(null);
    const states: string[] = [];
    audio.onState((s) => states.push(s));
    await audio.resume();
    audio.volume = 0.25;
    audio.muted = true;
    assert.deepEqual(await audio.info(), { state: 'unavailable', volume: 0.25, muted: true, streams: [] });
    assert.deepEqual(states, ['unavailable']);
    assert.throws(() => (audio.volume = 2), { code: 'EINVAL' });
  });
});
