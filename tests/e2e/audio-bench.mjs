#!/usr/bin/env node
// What the sound costs and how steady it is in a browser (docs/audio.md, 数字): tests/programs/dsp.c plays a sine
// for --seconds with the device's default buffer (about 200 ms, as FFmpeg gets) and with SDL3's (two fragments of
// 4096 bytes, 43 ms), with the box idle and with a spinning program per core of the machine; for each, the underruns
// the worklet counted and GETODELAY after each write (what a sample written then waits: in the ring, and after it the
// latency the browser reports). Then what a write() costs (dsp bench: to /dev/dsp, /dev/null, a pipe) and what the worklet's
// rendering of a quantum costs (audio/ring.ts's Renderer, run in the page: the audio thread cannot be timed from inside).
//
// Usage: npm run build && [BROWSER=firefox|webkit] node tests/e2e/audio-bench.mjs [--seconds 60] [--only <regex>]
//          [--buffers default,0x2000c,...]   (SETFRAGMENT's arguments to try; 0x2000c is SDL3's at 48 kHz stereo)
// A browser that cannot play here (no sound device) waits for ever: Firefox needs a sound server in its container
// (docs/audio.md has the image used).

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as esbuild from 'esbuild';
import { serveEmbedders } from './embedders.mjs';

const { values: opts } = parseArgs({
  options: { seconds: { type: 'string', default: '60' }, only: { type: 'string' }, buffers: { type: 'string', default: 'default,0x2000c' } },
});
const seconds = Number(opts.seconds);
const only = opts.only ? new RegExp(opts.only) : null;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const playwright = createRequire(import.meta.url)('playwright');
const browserName = process.env.BROWSER || 'chromium';
const DSP = '/opt/tests/dsp';

// The renderer alone, as a script the page can run.
const renderer = (await esbuild.build({ entryPoints: [path.join(root, 'src/audio/ring.ts')], bundle: true, format: 'iife', globalName: 'Ring', footer: { js: 'globalThis.Ring = Ring;' }, write: false, minify: true })).outputFiles[0].text;

const server = await serveEmbedders(root);
const browser = await playwright[browserName].launch();
console.log(`${browserName} ${browser.version()}, ${seconds} s each`);
const page = await browser.newPage();
await page.goto(server.pageAt());

try {
  await page.evaluate(async () => {
    const { boot } = await import('/dist/h5box.js');
    window.box = await boot({ rootfs: '/demo/rootfs.h5img' });
  });
  // SNDCTL_DSP_SETFRAGMENT's argument of each (0xMMMMSSSS: MMMM fragments of 2^SSSS bytes), 'default' for none.
  for (const [name, frag] of opts.buffers.split(',').map((b) => (b === 'default' ? ['default buffer', ''] : [`buffer ${Number(b) >>> 16} x ${2 ** (Number(b) & 0xffff)}`, `frag=${b}`]))) {
    for (const busy of [false, true]) {
      const label = `${name}, ${busy ? 'a spinning program per core' : 'idle'}`;
      if (only && !only.test(label)) continue;
      const started = page.evaluate(
        async ([dsp, seconds, frag, busy]) => {
          const box = window.box;
          const spinners = busy ? Array.from({ length: navigator.hardwareConcurrency }, () => box.run(dsp.replace('dsp', 'spin'), ['until-int'])) : [];
          const args = [dsp, 'tone', '48000', '2', '16', '440', String(seconds * 1000), ...(frag ? [frag] : [])];
          let done = false;
          const tone = box.exec(args).finally(() => (done = true));
          let last = null;
          while (!done) {
            const s = (await box.audio.info()).streams[0];
            if (s) last = s;
            await new Promise((r) => setTimeout(r, 500));
          }
          for (const p of spinners) p.kill(9);
          const t = await tone;
          return { out: t.stdout.trim(), err: t.stderr, last };
        },
        [DSP, seconds, frag, busy],
      );
      // A browser that asks for a gesture gets one (a click on the page resumes the waiting context).
      await page.waitForTimeout(1500);
      await page.mouse.click(5, 5);
      const r = await started;
      const m = /odelay \d+ avg (\d+)/.exec(r.out);
      const queueMs = m ? Math.round((Number(m[1]) / 192000) * 10000) / 10 : null;
      console.log(
        `${label}: underruns ${r.last?.underruns}, buffer ${r.last?.bufferBytes} bytes; GETODELAY after a write ${queueMs} ms on average,` +
          ` of which ${r.last?.latencyMs} ms after the ring (the browser's); running ${r.last?.running} (${r.out}${r.err ? ` ${r.err}` : ''})`,
      );
    }
  }
  // SDL3 itself (sdl3-demo --beep, headless display): it asks for two fragments, waits for one free with GETOSPACE
  // every 10 ms and writes silence between beeps; its stream as the box reports it after --seconds.
  for (const busy of [false, true]) {
    const label = `sdl3-demo --beep, ${busy ? 'a spinning program per core' : 'idle'}`;
    if (only && !only.test(label)) continue;
    const started = page.evaluate(
      async ([dsp, seconds, busy]) => {
        const box = window.box;
        if (!(await box.exists('/usr/bin/sdl3-demo'))) return { missing: true };
        await box.display.enable();
        let out = '';
        const sdl = box.run('/usr/bin/sdl3-demo', ['--beep'], { env: box.env, onStdout: (d) => (out += new TextDecoder().decode(d)) });
        sdl.then(
          () => {},
          () => {},
        );
        const spinners = busy ? Array.from({ length: navigator.hardwareConcurrency }, () => box.run(dsp.replace('dsp', 'spin'), ['until-int'])) : [];
        for (const p of spinners) p.then(() => {}, () => {});
        await new Promise((r) => setTimeout(r, seconds * 1000));
        const s = (await box.audio.info()).streams[0];
        for (const p of [sdl, ...spinners]) await p.kill(9).catch(() => {});
        return { s, audio: /audio .*/.exec(out)?.[0] };
      },
      [DSP, seconds, busy],
    );
    await page.waitForTimeout(1500);
    await page.mouse.click(5, 5);
    const r = await started;
    if (r.missing) {
      console.log(`${label}: no sdl3-demo in demo/apps`);
      break;
    }
    console.log(`${label}: ${r.audio}; underruns ${r.s?.underruns}, buffer ${r.s?.bufferBytes} bytes, ${r.s?.quanta} quanta, ${r.s?.latencyMs} ms after the ring, running ${r.s?.running}`);
  }
  const w = await page.evaluate(async (dsp) => (await window.box.exec([dsp, 'bench', '30000'])).stdout.trim(), DSP);
  console.log(`what a write() costs: ${w}`);
  const q = await page.evaluate((code) => {
    // eslint-disable-next-line no-eval
    (0, eval)(code);
    const { createRing, Renderer, S16LE } = window.Ring;
    const out = [];
    for (const [channels, rate] of [
      [2, 48000],
      [1, 44100],
    ]) {
      const ring = createRing(1 << 20, S16LE, channels);
      const r = new Renderer(ring, rate);
      const chans = [new Float32Array(128), new Float32Array(128)];
      const fill = new Uint8Array(128 * 2 * channels).map((_, i) => i);
      let quanta = 0;
      const t0 = performance.now();
      while (performance.now() - t0 < 1000) {
        for (let i = 0; i < 100; i++) {
          ring.put(fill);
          r.render(chans, 1);
        }
        quanta += 100;
      }
      out.push(`${channels} ch S16LE: ${Math.round(((performance.now() - t0) / quanta) * 1e6) / 1000} us a quantum (of ${((128 / rate) * 1000).toFixed(2)} ms)`);
    }
    return out.join('; ');
  }, renderer);
  console.log(`worklet's rendering in the page: ${q}`);
  await page.evaluate(() => window.box.shutdown());
} finally {
  await browser.close();
  await server.close();
}
