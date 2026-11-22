// /dev/webcodecs under Node.js with a fake codec host (fake-codecs.ts):
// the protocol (blocking and poll, back-pressure, timestamps, draining,
// reset, errors), several sessions and processes at once, and what is left
// when a process is killed. tests/programs/codec.c is the program; in
// browsers it drives the real WebCodecs (tests/e2e/steps/72-webcodecs.mjs).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Kernel, createNodePlatform, installFile, run } from '../../src/node/index.ts';
import { createFakeCodecs, type FakeCodecs } from './fake-codecs.ts';
import { PROGRAMS_DIR, boot } from './helpers.ts';

function withCodecs(): { kernel: Kernel; fake: FakeCodecs; exec: (args: string[]) => ReturnType<typeof run> } {
  const fake = createFakeCodecs();
  const kernel = new Kernel({
    platform: { ...createNodePlatform({ log: (level, msg) => level === 'error' && process.stderr.write(`${msg}\n`) }), webcodecs: fake.host },
  });
  kernel.start();
  installFile(kernel, join(PROGRAMS_DIR, 'codec.wasm'), '/bin/codec');
  const exec = (args: string[]): ReturnType<typeof run> => run(kernel, { path: '/bin/codec', argv: ['codec', ...args], timeoutMs: 30000 });
  return { kernel, fake, exec };
}

/** Waits for `cond`, failing after a while instead of hanging the suite. */
async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 20000;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Every codec and output the device was given back is closed. */
function assertAllClosed(fake: FakeCodecs): void {
  assert.equal(fake.counts.closed, fake.counts.opened, 'codecs left open');
  assert.equal(fake.counts.outputs, 0, 'outputs left open');
}

describe('/dev/webcodecs', () => {
  it('is not there without a codec host (Node.js)', async () => {
    const t = boot();
    try {
      const r = await t.exec(['codec', 'query', '1', 'codec=vp8 width=64 height=48']);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /\/dev\/webcodecs: errno 2\b/);
    } finally {
      t.stop();
    }
  });

  it('keeps to its protocol: errors, poll, back-pressure, timestamps, drain, reset, key frames', async () => {
    const { kernel, fake, exec } = withCodecs();
    try {
      // holdflush: draining lasts until the program receives again, so the send it makes right after FLUSH meets
      // it (EBUSY) however long it takes to get there.
      const r = await exec(['protocol', 'fake+holdflush', 'slow']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.stdout, 'protocol ok\n');
      assert.equal((await exec(['query', '1', 'codec=fake width=64 height=48'])).stdout, 'supported\n');
      assert.equal((await exec(['query', '1', 'codec=vp8 width=64 height=48'])).stdout, 'unsupported\n');
      assert.equal((await exec(['query', '1', 'codec=fake'])).stdout, 'invalid\n'); // the host says width is required
      assertAllClosed(fake);
    } finally {
      kernel.stop();
    }
  });

  it('encodes and decodes video and audio losslessly, in presentation order when the codec reorders', async () => {
    const { kernel, fake, exec } = withCodecs();
    try {
      const plain = await exec(['video', 'fake', '320', '240', '30']);
      assert.equal(plain.code, 0, plain.stderr + plain.stdout);
      assert.match(plain.stdout, /^video fake 320x240: 30 packets, 30 frames, \d+ bytes, encode [\d.]+ fps, decode [\d.]+ fps, psnr 99\.0 dB\n$/);
      // B-frame order out of the encoder; the program checks that pictures come out in timestamp order.
      const reordered = await exec(['video', 'fake+reorder', '66', '50', '21']);
      assert.equal(reordered.code, 0, reordered.stderr + reordered.stdout);
      assert.match(reordered.stdout, /21 packets, 21 frames, .* psnr 99\.0 dB/);
      // Odd sizes: chroma planes round up.
      const odd = await exec(['video', 'fake+delay1', '65', '47', '5']);
      assert.equal(odd.code, 0, odd.stderr + odd.stdout);
      const audio = await exec(['audio', 'fake', '48000', '2', '1']);
      assert.equal(audio.code, 0, audio.stderr + audio.stdout);
      assert.match(audio.stdout, /^audio fake: 50 packets, \d+ bytes, 48000 samples in, 48000 out, .* level 100%\n$/);
      assertAllClosed(fake);
      // Every copy landed before its process went on: the memories went back to the pool.
      assert.equal(kernel.memoryPool.stats.unsafe, 0);
    } finally {
      kernel.stop();
    }
  });

  it('runs sessions of several processes at once', async () => {
    const { kernel, fake, exec } = withCodecs();
    try {
      const r = await exec(['concurrent', 'fake+delay2', '4']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.stdout, 'concurrent 4/4 ok\n');
      assert.equal(fake.counts.opened, 8);
      assertAllClosed(fake);
    } finally {
      kernel.stop();
    }
  });

  it('reports a failed codec as EIO, with the message from the codec', async () => {
    const { kernel, fake, exec } = withCodecs();
    try {
      const r = await exec(['video', 'fake+fail3', '64', '48', '10']);
      assert.equal(r.code, 4);
      assert.match(r.stderr, /errno 5 \(EncodingError: fake failure\)/);
      assertAllClosed(fake);
    } finally {
      kernel.stop();
    }
  });

  it('closes the codecs of a killed process, also while it waits', async () => {
    const { kernel, fake } = withCodecs();
    try {
      const out: string[] = [];
      const proc = await kernel.spawn({ path: '/bin/codec', argv: ['codec', 'hold', 'fake+stall'], stdout: (d) => out.push(Buffer.from(d).toString()) });
      await until(() => out.join('').includes('holding'), 'the program to hold its sessions');
      assert.equal(fake.counts.opened - fake.counts.closed, 2);
      kernel.sendSignal(proc, 9);
      assert.equal(await kernel.waitExit(proc), 9);
      assertAllClosed(fake);
    } finally {
      kernel.stop();
    }
  });

  it('holds the memory while a picture is copied into it, and leaves alone what the kernel says of reusing it meanwhile', async () => {
    const { kernel, fake } = withCodecs();
    try {
      const out: string[] = [];
      const proc = await kernel.spawn({ path: '/bin/codec', argv: ['codec', 'hold', 'fake+slowcopy', 'copy'], stdout: (d) => out.push(Buffer.from(d).toString()) });
      await until(() => out.join('').includes('holding') && fake.counts.copying > 0, 'a copy under way');
      const mm = proc.mm!;
      assert.equal(mm.held, true);
      // What the kernel does when it stops a thread that may be running the program's code (removeTask).
      mm.reusable = false;
      await until(() => fake.counts.copying === 0, 'the copy to land');
      assert.equal(mm.held, false);
      assert.equal(mm.reusable, false);
    } finally {
      kernel.stop();
    }
  });

  it('does not reuse the memory of a process killed while a picture is copied into it', async () => {
    const { kernel, fake } = withCodecs();
    try {
      const out: string[] = [];
      const proc = await kernel.spawn({ path: '/bin/codec', argv: ['codec', 'hold', 'fake+slowcopy', 'copy'], stdout: (d) => out.push(Buffer.from(d).toString()) });
      await until(() => out.join('').includes('holding') && fake.counts.copying > 0, 'a copy under way');
      const before = kernel.memoryPool.stats.unsafe;
      kernel.sendSignal(proc, 9);
      assert.equal(await kernel.waitExit(proc), 9);
      // The copy still writes into that memory later: it must not go to another process.
      assert.equal(kernel.memoryPool.stats.unsafe, before + 1);
      await until(() => fake.counts.copying === 0, 'the copy to land');
      assertAllClosed(fake);
    } finally {
      kernel.stop();
    }
  });
});
