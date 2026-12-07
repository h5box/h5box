// /dev/dsp under Node.js with a sink that plays like the browser's worklet (audio-sink.ts): the ioctls and open
// modes, blocking and non-blocking writes and poll, GETODELAY as time goes, SYNC, a stream held for a gesture
// (taken off at its rate), close (plays out) and kill (stops at once), several at once, and box.audio.
// tests/programs/dsp.c is the program; in browsers it plays through an AudioWorklet (tests/e2e/steps/98-audio.mjs).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Kernel, bootH5Box, createNodePlatform, installFile, run } from '../../src/node/index.ts';
import { DONE, STATE, STOP } from '../../src/audio/ring.ts';
import { createSink, measure, type Sink } from './audio-sink.ts';
import { APPS_DIR, PROGRAMS_DIR, hasApp } from './helpers.ts';
import { SNDCTL } from '../../src/shared/oss.ts';

const quiet = (level: string, msg: string): unknown => level === 'error' && process.stderr.write(`${msg}\n`);

function withSink(sink: Sink | null): { kernel: Kernel; exec: (args: string[]) => ReturnType<typeof run> } {
  const kernel = new Kernel({ platform: createNodePlatform({ log: quiet, audio: sink?.request }) });
  kernel.start();
  installFile(kernel, join(PROGRAMS_DIR, 'dsp.wasm'), '/bin/dsp');
  return { kernel, exec: (args) => run(kernel, { path: '/bin/dsp', argv: ['dsp', ...args], timeoutMs: 30000 }) };
}

async function until(cond: () => boolean, what: string, ms = 20000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('/dev/dsp', () => {
  it('fails with ENODEV where the host plays no sound', async () => {
    const { kernel, exec } = withSink(null);
    try {
      const r = await exec(['probe']);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /\/dev\/dsp: errno 19\b/);
      assert.equal(kernel.audio.state(), 'unavailable');
    } finally {
      kernel.stop();
    }
  });

  it('answers the OSS ioctls as Linux does for a playback device', async () => {
    const sink = createSink();
    const { kernel, exec } = withSink(sink);
    try {
      const r = await exec(['probe']);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(
        r.stdout,
        [
          'open-rdonly -19',
          'open-rdwr 0',
          'read-rdwr -22',
          'chr 1 rdev e03',
          'defaults 8000 1 8',
          'getfmts 18',
          'setfmt-s16le 10',
          'setfmt-s16be 10',
          'setfmt-query 10',
          'channels-6 2',
          'stereo-0 0 channels 1',
          'stereo-1 1',
          'speed-3000 8000',
          'speed-200000 96000',
          'speed-44100 44100',
          'setfragment 1',
          'getblksize 4096',
          'getospace 4 4 4096 16384',
          'getcaps 1001',
          'gettrigger 2',
          'settrigger 0',
          'getodelay 0',
          'getoptr 0 0 0 0',
          'getispace -22',
          'getiptr -22',
          'setduplex -22',
          'post 0',
          'unknown -25',
          'filled 1 eagain 1',
          'full 1',
          'poll 1 revents 4 waited-ms-under-2000 1',
          'reset 0 odelay-after 0',
          'nonblock 0',
          '',
        ].join('\n'),
      );
      await until(() => kernel.audio.streams.size === 0, 'the stream to go');
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  for (const [rate, channels, bits, hz] of [
    [48000, 2, 16, 1000],
    [44100, 1, 16, 441],
    [8000, 1, 8, 500],
  ]) {
    it(`plays ${bits}-bit ${channels === 2 ? 'stereo' : 'mono'} at ${rate} Hz at that rate: a ${hz} Hz sine reaches the output`, async () => {
      const sink = createSink();
      const { kernel, exec } = withSink(sink);
      try {
        const t0 = performance.now();
        const r = await exec(['tone', String(rate), String(channels), String(bits), String(hz), '600']);
        assert.equal(r.code, 0, r.stderr);
        const m = /^tone (\d+) bytes in (\d+) ms, writes (\d+), eagain 0, write us avg (\d+) max (\d+), odelay (\d+) avg (\d+)\n$/.exec(r.stdout);
        assert.ok(m, r.stdout);
        assert.equal(Number(m[1]), (rate * channels * (bits / 8) * 600) / 1000);
        // Blocking writes keep the program to the stream's rate: 600 ms of sound less what the buffer holds.
        assert.ok(Number(m[2]) >= 300, r.stdout);
        await until(() => sink.streams[0]?.ended === true, 'the stream to play out and end');
        const s = sink.streams[0];
        assert.equal(s.rate, rate);
        assert.equal(s.out.length, channels);
        // All of it was taken off and played after close (it drains).
        assert.equal(s.ring.taken(), Number(m[1]));
        const x = s.out[0];
        const { hz: got, rms } = measure(x.slice(rate * 0.05, rate * 0.55), rate);
        assert.ok(Math.abs(got - hz) < hz * 0.002, `${got} Hz`);
        assert.ok(Math.abs(rms - 0.5 / Math.SQRT2) < 0.01, `rms ${rms}`);
        if (channels === 2) assert.deepEqual(s.out[1].slice(0, 2000), x.slice(0, 2000));
        console.log(`  ${rate} Hz: ${m[3]} writes in ${m[2]} ms (${Math.round(performance.now() - t0)} ms with the start), write() avg ${m[4]} us, max ${m[5]} us`);
      } finally {
        sink.close();
        kernel.stop();
      }
    });
  }

  it('writes without blocking: EAGAIN when full, poll() says when there is room again', async () => {
    const sink = createSink();
    const { kernel, exec } = withSink(sink);
    try {
      const r = await exec(['tone', '48000', '2', '16', '1000', '500', 'nonblock']);
      assert.equal(r.code, 0, r.stderr);
      const m = /^tone 96000 bytes in (\d+) ms, writes \d+, eagain (\d+),/.exec(r.stdout);
      assert.ok(m && Number(m[2]) > 0, r.stdout);
      await until(() => sink.streams[0]?.ended === true, 'the stream to end');
      assert.equal(sink.streams[0].ring.taken(), 96000);
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('reports GETODELAY and GETOPTR as the stream plays, with the latency after the ring; SYNC waits for it to play', async () => {
    const sink = createSink({ latency: 0.02 });
    const { kernel, exec } = withSink(sink);
    try {
      const r = await exec(['delay', '48000']);
      assert.equal(r.code, 0, r.stderr);
      const rows = [...r.stdout.matchAll(/^t (\d+) odelay (\d+) played (\d+)$/gm)].map((m) => m.slice(1).map(Number));
      assert.equal(rows.length, 5);
      // 200 ms written (38400 bytes, of which the buffer took 36864 at once) plus 20 ms after the ring (3840): it goes
      // down as the stream plays (about 9600 bytes each 50 ms on an idle machine), what has played goes up. Once the
      // ring is empty only the 20 ms after it is left while the stream runs (0 once it stops), and nothing more plays:
      // on a loaded machine that can be the case from 150 ms on.
      const tail = 0.02 * 48000 * 4;
      assert.ok(rows[0][1] <= 38400 + tail && rows[0][1] > 20000, r.stdout);
      for (let i = 1; i < 5; i++) {
        assert.ok(rows[i][1] <= tail || rows[i][1] < rows[i - 1][1], r.stdout);
        assert.ok(rows[i][2] > rows[i - 1][2] || rows[i][1] <= tail, r.stdout);
      }
      const s = await exec(['sync', '48000']);
      assert.equal(s.code, 0, s.stderr);
      const m = /^sync (\d+) ms odelay (\d+)\n$/.exec(s.stdout);
      // 300 ms written, the buffer (192 ms) played out at its rate.
      assert.ok(m && Number(m[1]) >= 150 && Number(m[1]) < 5000 && Number(m[2]) <= tail, s.stdout);
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('keeps a program to time while the sound is held for a gesture, and plays once resumed', async () => {
    const sink = createSink({ running: false });
    const { kernel, exec } = withSink(sink);
    try {
      const states: string[] = [];
      kernel.audio.onChange = (s) => states.push(s);
      const t0 = performance.now();
      const r = await exec(['tone', '48000', '2', '16', '1000', '800']);
      const ms = performance.now() - t0;
      assert.equal(r.code, 0, r.stderr);
      // Taken off at its rate (800 ms less the 192 ms of the buffer), not all at once, and not held up for ever.
      assert.ok(ms > 500 && ms < 6000, `${ms} ms`);
      assert.equal(states[0], 'waiting');
      await until(() => kernel.audio.state() === 'idle', 'the box to be idle again');
      assert.equal(sink.streams[0].out[0].length, 0);
      // Held again; the embedder asks for the sound: it plays.
      const held = run(kernel, { path: '/bin/dsp', argv: ['dsp', 'tone', '48000', '2', '16', '1000', '800'] });
      await until(() => kernel.audio.state() === 'waiting', 'the second stream to wait');
      kernel.audio.resume();
      await until(() => kernel.audio.state() === 'playing', 'the second stream to play');
      assert.equal((await held).code, 0);
      await until(() => sink.streams[1]?.ended === true, 'the second stream to end');
      assert.equal(sink.streams[1].resumes, 1);
      assert.ok(sink.streams[1].out[0].some((v) => Math.abs(v) > 0.3));
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('counts an underrun when the program stops writing for a while', async () => {
    const sink = createSink();
    const { kernel, exec } = withSink(sink);
    try {
      let most = 0;
      const gap = exec(['gap', '48000']);
      let done = false;
      void gap.finally(() => (done = true));
      while (!done) {
        most = Math.max(most, kernel.audio.info().streams[0]?.underruns ?? 0);
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal((await gap).stdout, 'gap done\n');
      // The gap is one; a loaded machine may add others.
      assert.ok(most >= 1, `${most} underruns`);
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('still says it plays after close, while what was written plays out', async () => {
    const sink = createSink();
    const { kernel, exec } = withSink(sink);
    try {
      // When the box goes idle, and when the host let go of the stream (all of it played).
      let idleAt = 0;
      kernel.audio.onChange = (state) => state === 'idle' && (idleAt = performance.now());
      assert.equal((await exec(['tone', '48000', '2', '16', '1000', '600'])).code, 0);
      await until(() => idleAt > 0, 'the box to be idle');
      assert.ok(sink.streams[0].endedAt > 0 && sink.streams[0].endedAt <= idleAt, 'idle before the tail had played');
      assert.equal(sink.streams[0].ring.taken(), 115200);
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('stops at once when its process is killed, and plays out after close', async () => {
    const sink = createSink();
    const { kernel } = withSink(sink);
    try {
      const out: string[] = [];
      const proc = await kernel.spawn({ path: '/bin/dsp', argv: ['dsp', 'hold', '48000'], stdout: (d) => out.push(Buffer.from(d).toString()) });
      await until(() => out.join('').includes('holding'), 'the program to play');
      const s = sink.streams[0];
      kernel.sendSignal(proc, 9);
      assert.equal(await kernel.waitExit(proc), 9);
      assert.equal(Atomics.load(s.ring.h, STATE), STOP);
      await until(() => s.ended, 'the sink to let go');
      assert.equal(Atomics.load(s.ring.h, DONE), 1);
      // It stopped, rather than playing out what was queued (a drain takes all of it).
      assert.ok(s.ring.queued() > 0, 'what was queued was played out');
      // It faded out: no step from a sample to silence.
      const x = s.out[0];
      let last = x.length - 1;
      while (last > 0 && x[last] === 0) last--;
      assert.ok(Math.abs(x[last]) < 0.02, `last sample ${x[last]}`);
      await until(() => kernel.audio.streams.size === 0 && kernel.audio.state() === 'idle', 'the kernel to forget it');
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('starts no stream again when the kernel stops under a program that waits to write', async () => {
    const sink = createSink();
    const { kernel } = withSink(sink);
    try {
      const out: string[] = [];
      await kernel.spawn({ path: '/bin/dsp', argv: ['dsp', 'hold', '48000'], stdout: (d) => out.push(Buffer.from(d).toString()) });
      await until(() => out.join('').includes('holding'), 'the program to play');
      kernel.stop();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(sink.streams.length, 1);
      assert.equal(kernel.audio.streams.size, 0);
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('plays several programs at once, as many streams; EBUSY past 8 open', async () => {
    const sink = createSink();
    const { kernel, exec } = withSink(sink);
    try {
      const [a, b] = await Promise.all([exec(['tone', '48000', '2', '16', '1000', '300']), exec(['tone', '22050', '1', '16', '300', '300'])]);
      assert.equal(a.code, 0, a.stderr);
      assert.equal(b.code, 0, b.stderr);
      await until(() => sink.streams.length === 2 && sink.streams.every((s) => s.ended), 'both to end');
      assert.deepEqual(sink.streams.map((s) => s.rate).sort(), [22050, 48000]);
      assert.equal((await exec(['busy', '9'])).stdout, 'opened 8 last -16\n');
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('counts a stream until the host lets go of it: closing a full one, or changing a setting under it, makes no ninth (K10)', async () => {
    const sink = createSink();
    const { kernel } = withSink(sink);
    const { vfs } = kernel;
    // As a program: 8 kHz u8 mono with the largest buffer (about 131 s of sound), filled.
    const open = async () => {
      const f = await vfs.open(kernel.hostCtx, kernel.hostCred, vfs.root, '/dev/dsp', 0o1 /* O_WRONLY */, 0, null);
      await f.ioctl(null, SNDCTL.DSP_SETFRAGMENT, (0x7ffe << 16) | 15);
      return f.ref();
    };
    const fill = (f: Awaited<ReturnType<typeof open>>) => f.write(null, new Uint8Array(1 << 20).fill(0x80));
    const code = (err: unknown) => String((err as Error).message).split(':')[0];
    try {
      for (let i = 0; i < 8; i++) {
        const f = await open();
        await fill(f);
        f.unref();
      }
      // Linux's OSS emulation allows one open of a device at a time (EBUSY); here 8, playing out or not.
      await assert.rejects(open(), (err) => code(err) === 'EBUSY');
      assert.equal(kernel.audio.streams.size, 8);
    } finally {
      sink.close();
      kernel.stop();
    }
    const sink2 = createSink();
    const again = withSink(sink2);
    try {
      const f = await again.kernel.vfs.open(again.kernel.hostCtx, again.kernel.hostCred, again.kernel.vfs.root, '/dev/dsp', 0o1, 0, null);
      let refused = '';
      for (let i = 0; i < 20 && !refused; i++) {
        await f.ioctl(null, SNDCTL.DSP_SETFMT, i % 2 ? 0x08 : 0x10);
        try {
          await f.write(null, new Uint8Array(1024));
        } catch (err) {
          refused = `${i} ${code(err)}`;
        }
      }
      assert.equal(refused, '8 EBUSY');
      assert.ok(again.kernel.audio.streams.size <= 8);
    } finally {
      sink2.close();
      again.kernel.stop();
    }
  });

  it('what a write() costs: to /dev/dsp as to /dev/null and a pipe', async () => {
    const sink = createSink({ running: false });
    const { kernel, exec } = withSink(sink);
    try {
      const r = await exec(['bench', '3000']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^bench \/dev\/null 1 B \d+ ns, 64 B \d+ ns, 4096 B \d+ ns; pipe 64 B \d+ ns; \/dev\/dsp 4096 B \d+ ns\n$/);
      console.log(`  ${r.stdout.trim()}`);
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('ffmpeg -f oss plays a sine: its ioctls are OSS requests, its samples go by write() (on another thread)', { skip: !hasApp('ffmpeg') && 'no ffmpeg in demo/apps' }, async () => {
    const sink = createSink();
    const lines: string[] = [];
    const kernel = new Kernel({ platform: createNodePlatform({ log: (_l, m) => void lines.push(m), audio: sink.request }), trace: true });
    kernel.start();
    try {
      installFile(kernel, join(APPS_DIR, 'ffmpeg.wasm'), '/bin/ffmpeg');
      const argv = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=22050:duration=1', '-f', 'oss', '/dev/dsp'];
      const r = await run(kernel, { path: '/bin/ffmpeg', argv, timeoutMs: 60000 });
      assert.equal(r.code, 0, r.stderr);
      await until(() => sink.streams[0]?.ended === true, 'the stream to end');
      const s = sink.streams[0];
      assert.equal(s.rate, 22050);
      const { hz } = measure(s.out[0].slice(2205, 19845), 22050);
      assert.ok(Math.abs(hz - 440) < 1, `${hz} Hz`);
      // FFmpeg sets the device up on its main thread and writes on its muxer's.
      const i = lines.findIndex((l) => /openat\(-100, "\/dev\/dsp"/.test(l));
      const [tid] = /^\[\d+\]/.exec(lines[i])!;
      const fd = /-> (\d+)/.exec(lines.slice(i).find((l) => l.startsWith(`${tid} openat ->`))!)![1];
      const writes = lines.filter((l) => l.includes(`] write(${fd},`));
      const ioctls = lines.map((l) => /\] ioctl\((\d+), (\d+),/.exec(l)).filter((m) => m?.[1] === fd).map((m) => Number(m![2]));
      assert.ok(ioctls.length > 0 && ioctls.every((req) => (Object.values(SNDCTL) as number[]).includes(req)), ioctls.join(', '));
      assert.ok(writes.length >= 5, `${writes.length} writes`);
      assert.notEqual(/^\[\d+\]/.exec(writes[0])![0], tid);
    } finally {
      sink.close();
      kernel.stop();
    }
  });

  it('box.audio: the state as it changes, the volume and mute to every stream, the streams', async () => {
    const sink = createSink({ running: false });
    const { box, kernel } = bootH5Box({ log: quiet, audio: sink.request });
    try {
      installFile(kernel, join(PROGRAMS_DIR, 'dsp.wasm'), '/bin/dsp');
      const states: string[] = [];
      box.audio.onState((s) => states.push(s));
      await until(() => states.length > 0, 'the first state');
      assert.equal(states[0], 'idle');
      box.audio.volume = 0.5;
      const p = box.exec(['/bin/dsp', 'tone', '44100', '2', '16', '440', '600']);
      await until(() => box.audio.state === 'waiting', 'waiting');
      const info = await box.audio.info();
      assert.equal(info.streams.length, 1);
      assert.deepEqual([info.streams[0].rate, info.streams[0].channels, info.streams[0].format, info.streams[0].running], [44100, 2, 's16le', false]);
      assert.equal(info.volume, 0.5);
      await box.audio.resume();
      await until(() => box.audio.state === 'playing', 'playing');
      box.audio.muted = true;
      assert.equal((await p).exitCode, 0);
      await until(() => box.audio.state === 'idle', 'idle again');
      assert.deepEqual(states, ['idle', 'waiting', 'playing', 'idle']);
      assert.deepEqual(sink.streams[0].gains, [0.5, 0]);
    } finally {
      sink.close();
      await box.shutdown();
    }
  });
});
