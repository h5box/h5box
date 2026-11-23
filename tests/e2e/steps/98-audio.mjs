// Sound in the browser (docs/audio.md): tests/programs/dsp.c plays a sine through /dev/dsp, and what reaches the
// output is checked where it goes, not just that nothing failed. A browser context of its own, where each document
// has a tap (TAP, an init script): every node connected to a context's destination is also connected to an
// analyser, whose last 0.68 s give the frequency and level.
//
//   page: the sine at its rate and level; held (the browsers under Playwright let a page play without a gesture, so the
//         context is suspended as a page without one would be) until a click on the page; volume and mute;
//         an underrun counted; the context closed when the program ends, when it is killed and when the box shuts down
//   frame, without allow: ['autoplay']: held until a click in the frame (its display attached, so there is one)
//   frame, with it: what a hidden frame does with no click, and after box.audio.resume() in a click on the page
//   programs: sdl3-demo --beep (a key, a tone) and ffmpeg -f oss, where the program package has them
//
// A browser whose AudioContext never runs, click or not (Firefox in a container without a sound server), plays
// nothing anywhere: then the steps check that programs keep time and the box cleans up, and say why the rest is skipped.

import { createRequire } from 'node:module';
import { serveEmbedders } from '../embedders.mjs';

const DSP = '/opt/tests/dsp';
/** A hidden frame with allow: ['autoplay']: its state with no click, and after box.audio.resume() in a click on the page. */
const AUTOPLAY = { chromium: ['playing', 'playing'], firefox: ['playing', 'playing'], webkit: ['playing', 'playing'] };

/** In every document of the context: AudioContexts and taps on what goes to their destinations. */
function TAP() {
  const audio = (window.__audio = { contexts: [], taps: [] });
  const Context = window.AudioContext;
  window.AudioContext = class extends Context {
    constructor(options) {
      super(options);
      audio.contexts.push(this);
    }
  };
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (destination, ...rest) {
    if (destination instanceof AudioDestinationNode) {
      const analyser = new AnalyserNode(this.context, { fftSize: 32768 });
      connect.call(this, analyser);
      audio.taps.push(analyser);
    }
    return connect.call(this, destination, ...rest);
  };
  /** The frequency (rising zero crossings) and RMS level of what the last tap has heard lately. */
  audio.heard = () => {
    const tap = audio.taps.at(-1);
    if (!tap) return null;
    const x = new Float32Array(tap.fftSize);
    tap.getFloatTimeDomainData(x);
    const crossings = [];
    let sum = 0;
    for (let i = 1; i < x.length; i++) {
      sum += x[i] * x[i];
      if (x[i - 1] < 0 && x[i] >= 0) crossings.push(i - x[i] / (x[i] - x[i - 1]));
    }
    const rate = tap.context.sampleRate;
    const hz = crossings.length > 1 ? ((crossings.length - 1) * rate) / (crossings.at(-1) - crossings[0]) : 0;
    return { hz: Math.round(hz * 10) / 10, rms: Math.round(Math.sqrt(sum / x.length) * 1000) / 1000, rate };
  };
  audio.states = () => audio.contexts.map((c) => c.state);
}

/** Whether a bare AudioContext can run in this page after a click (no: no sound device here, or none allowed). */
async function contextRuns() {
  const c = new AudioContext();
  const ran = await Promise.race([c.resume().then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
  await c.close().catch(() => {});
  return ran;
}

export default async function ({ step, skip, assert, root, browserName }) {
  const playwright = createRequire(import.meta.url)('playwright');
  const browser = await playwright[browserName].launch();
  const server = await serveEmbedders(root);
  const frameOrigin = `http://localhost:${server.port}`;
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  await context.addInitScript(TAP);
  const errors = [];
  const newPage = async () => {
    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(String(err)));
    await page.goto(server.pageAt());
    // In the page: boot (in a frame for `frame`), and the box's states as they come.
    await page.evaluate(async () => {
      const { boot } = await import('/dist/h5box.js');
      window.bootBox = async (options) => {
        const box = await boot(options);
        box.states = [];
        box.audio.onState((s) => box.states.push(s));
        return box;
      };
      window.until = async (cond, what, ms = 20000) => {
        for (const end = performance.now() + ms; !cond(); ) {
          if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      window.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    });
    return page;
  };
  let silent = false;
  try {
    await step('audio (page): the sine at its rate and level; held, then a click on the page resumes it; volume, mute, an underrun; closed at the end, on kill and at shutdown', async () => {
      const page = await newPage();
      await page.evaluate(async (dsp) => {
        const box = (window.box = await window.bootBox({ rootfs: '/demo/rootfs.h5img' }));
        window.t0 = performance.now();
        window.tone = box.exec([dsp, 'tone', '48000', '2', '16', '1000', '6000']);
        await window.until(() => box.audio.state !== 'idle', 'the stream to start');
      }, DSP);
      const first = await page.evaluate(() => window.box.audio.state);
      // Under Playwright the three let a page play without a gesture (Firefox by its profile's preferences); a held one gets a click.
      if (first === 'waiting') {
        await page.mouse.click(400, 300);
        await page.evaluate(() => window.until(() => window.box.audio.state !== 'waiting', 'a click to resume it', 3000)).catch(() => {});
      }
      const r = await page.evaluate(async () => {
        const box = window.box;
        const out = { first: box.states.at(-1), state: box.audio.state, rate: window.__audio.contexts[0]?.sampleRate };
        if (box.audio.state === 'playing') {
          await window.sleep(1000);
          out.full = window.__audio.heard();
          out.info = (await box.audio.info()).streams[0];
          // Held as a page without a gesture would hold it: the box waits, a click resumes it (the listener is on the
          // document only meanwhile).
          await window.__audio.contexts[0].suspend();
          await window.until(() => box.audio.state === 'waiting', 'the box to say it waits');
        }
        return out;
      });
      if (r.state === 'playing') {
        await page.mouse.click(400, 300);
        r.resumed = await page.evaluate(async () => {
          await window.until(() => window.box.audio.state === 'playing', 'a click to resume it', 3000).catch(() => {});
          return window.box.audio.state;
        });
      }
      Object.assign(
        r,
        await page.evaluate(async () => {
          const box = window.box;
          const out = {};
          if (box.audio.state === 'playing') {
            // What the tap heard once the change has gone through the kernel to the page (WebKit's kernel can be slow to
            // pass it on), or after 3 s.
            const settled = async (ok) => {
              const end = performance.now() + 3000;
              let h;
              while (!ok((h = window.__audio.heard())) && performance.now() < end) await window.sleep(100);
              return h;
            };
            box.audio.volume = 0.5;
            await window.sleep(700);
            out.half = await settled((h) => Math.abs(h.rms - 0.177) < 0.02);
            box.audio.muted = true;
            await window.sleep(700);
            out.muted = await settled((h) => h.rms < 0.005);
          }
          const t = await window.tone;
          out.toneMs = Math.round(performance.now() - window.t0);
          out.tone = t.stdout.trim();
          await window.until(() => box.audio.state === 'idle', 'idle after the program');
          await window.until(() => window.__audio.states().every((s) => s === 'closed'), 'the context to close', 3000).catch(() => {});
          out.after = window.__audio.states();
          out.states = box.states;
          return out;
        }),
      );
      assert.equal(r.rate, 48000, 'the context runs at the stream rate');
      assert.match(r.tone, /^tone 1152000 bytes in \d+ ms/);
      // Taken off at its rate, playing or held: 6 s of sound.
      assert.ok(r.toneMs > 5000 && r.toneMs < 10000, `${r.toneMs} ms`);
      assert.deepEqual(r.after, ['closed']);
      if (!r.full) {
        silent = !(await page.evaluate(contextRuns));
        assert.ok(silent, `held after a click, though a context can run here: ${JSON.stringify(r)}`);
        assert.deepEqual(r.states, ['idle', 'waiting', 'idle']);
        skip('audio (page): what reaches the output', `${browserName} ${browser.version()} has no sound output here: an AudioContext never runs, a click or not`);
      } else {
        assert.ok(Math.abs(r.full.hz - 1000) < 5, JSON.stringify(r));
        assert.ok(Math.abs(r.full.rms - 0.354) < 0.03, JSON.stringify(r));
        assert.equal(r.resumed, 'playing', JSON.stringify(r));
        assert.ok(Math.abs(r.half.rms - 0.177) < 0.02, JSON.stringify(r));
        assert.ok(r.muted.rms < 0.005, JSON.stringify(r));
        assert.deepEqual(r.states.slice(-4), ['playing', 'waiting', 'playing', 'idle'], JSON.stringify(r));
        console.log(
          `  page: ${r.full.hz} Hz at ${r.full.rms} RMS (first ${r.first}), half ${r.half.rms}, muted ${r.muted.rms}; buffer ${r.info.bufferBytes} bytes,` +
            ` latency after the ring ${r.info.latencyMs} ms, ${r.info.underruns} underruns; states ${r.states.join(' > ')}`,
        );
      }
      // An underrun: 300 ms of sound, nothing for 500 ms while the stream stays open, 300 ms more.
      const u = await page.evaluate(async (dsp) => {
        const box = window.box;
        let done = false;
        const gap = box.exec([dsp, 'gap', '48000']).finally(() => (done = true));
        let underruns = 0;
        while (!done) {
          underruns = Math.max(underruns, (await box.audio.info()).streams[0]?.underruns ?? 0);
          await window.sleep(50);
        }
        await gap;
        // Killed: its sound stops, its context closes.
        const hold = box.run(dsp, ['hold', '48000']);
        await window.until(() => box.audio.state !== 'idle', 'the held stream to start');
        await window.sleep(500);
        const n = window.__audio.contexts.length;
        hold.kill(9);
        const t = performance.now();
        await window.until(() => window.__audio.contexts[n - 1]?.state === 'closed', 'the context of a killed program to close', 3000);
        const killedMs = Math.round(performance.now() - t);
        // Shut down while it plays: closed too.
        box.run(dsp, ['hold', '48000']);
        await window.until(() => window.__audio.contexts.length > n && box.audio.state !== 'idle', 'another stream');
        await window.sleep(300);
        await box.shutdown();
        await window.until(() => window.__audio.states().every((s) => s === 'closed'), 'every context to close after shutdown', 3000);
        return { underruns, killedMs, after: window.__audio.states() };
      }, DSP);
      if (!silent) assert.ok(u.underruns >= 1, JSON.stringify(u));
      assert.ok(u.after.every((s) => s === 'closed'), JSON.stringify(u));
      console.log(`  page: the context of a killed program closed in ${u.killedMs} ms; ${u.underruns} underrun in the gap`);
      await page.close();
    });

    await step('audio (frame, no autoplay): held until a click in the frame, then the sine', async () => {
      const page = await newPage();
      const r = await page.evaluate(
        async ({ origin, dsp }) => {
          const div = document.body.appendChild(document.createElement('div'));
          div.style.cssText = 'width: 640px; height: 480px';
          const box = (window.box = await window.bootBox({ frame: { url: `${origin}/dist/frame.html`, parent: div }, rootfs: `${origin}/demo/rootfs.h5img` }));
          await box.display.enable();
          await box.display.attach(div);
          window.tone = box.exec([dsp, 'tone', '44100', '1', '16', '441', '6000']);
          await window.until(() => box.audio.state !== 'idle', 'the stream to start');
          await window.sleep(1000);
          return { state: box.audio.state };
        },
        { origin: frameOrigin, dsp: DSP },
      );
      // A click on the page beside the frame is not one in the frame.
      await page.mouse.click(700, 550);
      await page.waitForTimeout(800);
      const beside = await page.evaluate(() => window.box.audio.state);
      await page.mouse.click(320, 240);
      const after = await page.evaluate(async () => {
        await window.until(() => window.box.audio.state === 'playing', 'a click in the frame to resume it', 3000).catch(() => {});
        return window.box.audio.state;
      });
      await page.waitForTimeout(1000);
      const frame = page.frames().find((f) => f.url().startsWith(frameOrigin));
      const heard = after === 'playing' && frame ? await frame.evaluate(() => window.__audio.heard()) : null;
      const info = await page.evaluate(() => window.box.audio.info());
      await page.evaluate(async () => {
        await window.tone;
        await window.box.shutdown();
      });
      console.log(`  frame: before ${r.state}, after a click beside it ${beside}, in it ${after}; heard ${JSON.stringify(heard)}; quanta ${info.streams[0]?.quanta}`);
      if (silent) {
        assert.equal(after, 'waiting');
        return skip('audio (frame): what reaches the output', 'no sound output in this browser (above)');
      }
      if (browserName !== 'webkit') assert.deepEqual([r.state, beside], ['waiting', 'waiting']);
      assert.equal(after, 'playing');
      assert.ok(info.streams[0].quanta > 0, JSON.stringify(info));
      // Playwright reaches the cross-origin frame in Chromium and WebKit, not Firefox: there the worklet's quanta tell.
      if (frame) assert.ok(Math.abs(heard.hz - 441) < 3 && Math.abs(heard.rms - 0.354) < 0.03, JSON.stringify(heard));
    });

    await step('audio (frame, allow autoplay): a hidden frame with no click, then box.audio.resume() in a click on the page', async () => {
      const page = await newPage();
      await page.evaluate(
        async ({ origin, dsp }) => {
          const box = (window.box = await window.bootBox({ frame: { url: `${origin}/dist/frame.html`, allow: ['autoplay'] }, rootfs: `${origin}/demo/rootfs.h5img` }));
          const button = document.body.appendChild(document.createElement('button'));
          button.textContent = 'sound';
          button.style.cssText = 'width: 200px; height: 100px';
          button.onclick = () => box.audio.resume();
          window.tone = box.exec([dsp, 'tone', '22050', '2', '8', '300', '5000']);
          await window.until(() => box.audio.state !== 'idle', 'the stream to start');
          await window.sleep(1500);
        },
        { origin: frameOrigin, dsp: DSP },
      );
      const noClick = await page.evaluate(() => window.box.audio.state);
      await page.click('button');
      const afterResume = await page.evaluate(async () => {
        await window.until(() => window.box.audio.state === 'playing', 'resume() to let it play', 3000).catch(() => {});
        return window.box.audio.state;
      });
      const info = await page.evaluate(() => window.box.audio.info());
      await page.evaluate(async () => {
        await window.tone;
        await window.box.shutdown();
      });
      console.log(`  frame with autoplay: hidden, no click: ${noClick}; after resume() in a click on the page: ${afterResume}; quanta ${info.streams[0]?.quanta}`);
      if (silent) return assert.equal(afterResume, 'waiting');
      // What each browser does here, as measured (docs/audio.md, frame): the gesture on the page does not reach a frame.
      assert.deepEqual([noClick, afterResume], AUTOPLAY[browserName], 'the frame with autoplay behaves otherwise than measured');
    });

    await step('audio (programs): sdl3-demo --beep plays a tone at a key; ffmpeg -f oss plays a sine', async () => {
      const page = await newPage();
      const r = await page.evaluate(async () => {
        const box = (window.box = await window.bootBox({ rootfs: '/demo/rootfs.h5img' }));
        const has = { sdl: await box.exists('/usr/bin/sdl3-demo'), ffmpeg: await box.exists('/usr/bin/ffmpeg') };
        const out = { has };
        if (has.ffmpeg) {
          const devices = await box.exec(['ffmpeg', '-hide_banner', '-devices']);
          has.oss = /\bE\s+oss\b/.test(devices.stdout);
        }
        return out;
      });
      if (!r.has.ffmpeg || !r.has.oss) skip('audio (programs): ffmpeg -f oss', r.has.ffmpeg ? 'this ffmpeg has no oss output (an older program package)' : 'no ffmpeg in demo/apps');
      if (silent) {
        await page.evaluate(() => window.box.shutdown());
        return skip('audio (programs): what they play', 'no sound output in this browser (above)');
      }
      await page.mouse.click(10, 10); // the user has clicked: contexts made later may start
      if (r.has.oss) {
        const f = await page.evaluate(async () => {
          const box = window.box;
          const run = box.exec(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3', '-f', 'oss', '/dev/dsp']);
          await window.until(() => box.audio.state === 'playing', 'ffmpeg to play');
          await window.sleep(1500);
          const heard = window.__audio.heard();
          const ff = await run;
          return { heard, code: ff.exitCode, err: ff.stderr };
        });
        assert.equal(f.code, 0, f.err);
        assert.equal(f.heard.rate, 44100);
        // lavfi's sine is at 1/8 of full scale.
        assert.ok(Math.abs(f.heard.hz - 440) < 3 && Math.abs(f.heard.rms - 0.125 / Math.SQRT2) < 0.01, JSON.stringify(f));
        console.log(`  ffmpeg -f oss: ${JSON.stringify(f.heard)}`);
      }
      if (r.has.sdl) {
        const s = await page.evaluate(async () => {
          const box = window.box;
          await box.display.enable();
          const div = document.body.appendChild(document.createElement('div'));
          div.style.cssText = 'position: fixed; left: 0; top: 0; width: 640px; height: 480px';
          await box.display.attach(div, { shell: false });
          let out = '';
          const p = (window.sdl = box.run('/usr/bin/sdl3-demo', ['--beep'], { env: box.env, onStdout: (d) => (out += new TextDecoder().decode(d)) }));
          await window.until(() => out.includes('presented'), 'the window');
          // An older sdl3-demo has no --beep (nor SDL audio): it says nothing of audio.
          await window.until(() => /\baudio \w+ \d+/.test(out), 'SDL to open its audio', 2000).catch(() => {});
          return { pid: await p.started, audio: /\baudio (\w+) (\d+)/.exec(out)?.slice(1) ?? null };
        });
        if (!s.audio) {
          await page.evaluate(() => window.box.shutdown());
          return skip('audio (programs): sdl3-demo --beep', 'this sdl3-demo has no --beep (an older program package)');
        }
        assert.equal(s.audio[0], 'dsp');
        await page.mouse.click(80, 60);
        await page.keyboard.press('a');
        const heard = await page.evaluate(async () => {
          await window.until(() => window.box.audio.state === 'playing', 'SDL to play');
          await window.sleep(150);
          return window.__audio.heard();
        });
        console.log(`  sdl3-demo --beep: SDL's ${s.audio[0]} driver at ${s.audio[1]} Hz, heard ${JSON.stringify(heard)}`);
        assert.ok(heard && heard.rms > 0.05, JSON.stringify(heard));
      } else skip('audio (programs): sdl3-demo --beep', 'no sdl3-demo in demo/apps');
      await page.evaluate(() => window.box.shutdown());
    });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
    await server.close();
  }
}
