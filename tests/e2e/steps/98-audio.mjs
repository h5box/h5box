// Sound in the browser (docs/audio.md): tests/programs/dsp.c plays a sine through /dev/dsp, and what reaches the
// output is checked where it goes, not just that nothing failed. A browser context of its own, where each document
// has a tap (TAP, an init script): every node connected to a context's destination is also connected to an
// analyser, whose last 0.68 s give the frequency and level.
//
//   page: the sine at its rate and level; held (the browsers under Playwright let a page play without a gesture, so the
//         context is suspended as a page without one would be) until a click on the page; volume and mute;
//         an underrun counted; the context closed when the program ends, when it is killed and when the box shuts down
//   frame, without allow: ['autoplay']: held; what box.audio.resume() in the embedder's click does, then a click in the
//         frame (its display attached, so there is one)
//   frame, with it: what a hidden frame does with no click, and after box.audio.resume() in a click on the page
//   programs: sdl3-demo --beep (a key, a tone) and ffmpeg -f oss, where the program package has them
//
// A browser whose AudioContext never runs, click or not (Firefox in a container without a sound server), plays
// nothing anywhere: then the steps check that programs keep time and the box cleans up, and say why the rest is skipped.

import { serveEmbedders } from '../embedders.mjs';

const DSP = '/opt/tests/dsp';
/**
 * What a box in a frame does, as measured in each browser (docs/audio.md, frame): without allow: ['autoplay'], its
 * state before a click, after box.audio.resume() in a click on the embedder's button beside the frame, after a click in
 * the frame; with it and the frame hidden, with no click and after resume() in a click on that button.
 */
const FRAME = {
  chromium: { plain: ['waiting', 'waiting', 'playing'], autoplay: ['playing', 'playing'] },
  // Playwright's profile lets Firefox play without a gesture in a frame too: its rule for frames is not seen here.
  firefox: { plain: ['playing', 'playing', 'playing'], autoplay: ['playing', 'playing'] },
  // WebKit (Linux, headless) plays in a frame after a click there, but a hidden one with autoplay not at all.
  webkit: { plain: ['waiting', 'waiting', 'playing'], autoplay: ['waiting', 'waiting'] },
};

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
  /** The frequency (rising zero crossings) and RMS level of what the last tap of an open context has heard lately. */
  audio.heard = () => {
    // A closed context's analyser keeps what it last heard: not the stream playing now.
    const tap = audio.taps.filter((t) => t.context.state !== 'closed').at(-1);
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
  const within = (p, ms, value) => Promise.race([p, new Promise((r) => setTimeout(() => r(value), ms))]);
  const c = new AudioContext();
  const ran = await within(c.resume().then(() => true), 3000, false);
  await within(c.close().catch(() => {}), 1000);
  return ran;
}

export default async function ({ page: demo, step, skip, assert, root, browserName }) {
  const server = await serveEmbedders(root);
  const frameOrigin = `http://localhost:${server.port}`;
  const context = await demo.context().browser().newContext({ viewport: { width: 800, height: 600 } });
  await context.addInitScript(TAP);
  const errors = [];
  const newPage = async () => {
    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(String(err)));
    await page.goto(server.pageAt());
    // In the page: boot (in a frame for `frame`), the box's states as they come, and a program that plays a 440 Hz
    // sine (stereo, 48 kHz, half scale) until it is killed.
    await page.evaluate(async (dsp) => {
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
      window.hold = async (box) => {
        let out = '';
        const p = box.run(dsp, ['hold', '48000'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
        await window.until(() => out.includes('holding'), 'the program to play');
        // It ends killed or with the box (whose calls then fail): neither is an error here.
        p.then(
          () => {},
          () => {},
        );
        // Not the process itself: it is a thenable, which an await would wait out.
        return { pid: await p.started, kill: (signal = 9) => p.kill(signal).catch(() => {}) };
      };
    }, DSP);
    return page;
  };
  /** The tap's measure (in `frame`, the page's by default) once `ok` holds of it, or after 3 s: a change goes through the kernel first. */
  const settled = (page, ok, frame = page) =>
    frame.evaluate(async (ok) => {
      const test = new Function('h', `return ${ok}`);
      const end = performance.now() + 3000;
      let h;
      while (!test((h = window.__audio.heard())) && performance.now() < end) await new Promise((r) => setTimeout(r, 100));
      return h;
    }, ok);
  let silent = false;
  try {
    await step('audio (page): the sine at its rate and level; held, then a click on the page resumes it; volume, mute, an underrun; closed at the end, on kill and at shutdown', async () => {
      const page = await newPage();
      await page.evaluate(async () => {
        const box = (window.box = await window.bootBox({ rootfs: '/demo/rootfs.h5img' }));
        window.held = await window.hold(box);
      });
      const first = await page.evaluate(() => window.box.audio.state);
      // Under Playwright the three let a page play without a gesture (Firefox by its profile's preferences); a held one gets a click.
      if (first === 'waiting') {
        await page.mouse.click(400, 300);
        await page.evaluate(() => window.until(() => window.box.audio.state !== 'waiting', 'a click to resume it', 3000)).catch(() => {});
      }
      const r = await page.evaluate(() => ({ first: window.box.states.slice(), state: window.box.audio.state, rate: window.__audio.contexts[0]?.sampleRate }));
      if (r.state === 'playing') {
        r.full = await settled(page, 'Math.abs(h.rms - 0.354) < 0.03');
        r.info = await page.evaluate(async () => (await window.box.audio.info()).streams[0]);
        // Held as a page without a gesture would hold it: the box waits, a click resumes it (the listener is on the
        // document only meanwhile).
        await page.evaluate(async () => {
          await window.__audio.contexts[0].suspend();
          await window.until(() => window.box.audio.state === 'waiting', 'the box to say it waits');
        });
        await page.mouse.click(400, 300);
        r.resumed = await page.evaluate(async () => {
          await window.until(() => window.box.audio.state === 'playing', 'a click to resume it', 3000).catch(() => {});
          return window.box.audio.state;
        });
        await page.evaluate(() => (window.box.audio.volume = 0.5));
        r.half = await settled(page, 'Math.abs(h.rms - 0.177) < 0.02');
        await page.evaluate(() => (window.box.audio.muted = true));
        r.muted = await settled(page, 'h.rms < 0.005');
        await page.evaluate(() => (window.box.audio.muted = false));
      }
      // Killed: its sound stops, its context closes.
      Object.assign(
        r,
        await page.evaluate(async () => {
          const t = performance.now();
          window.held.kill();
          await window.until(() => window.__audio.contexts[0]?.state === 'closed', 'the context of a killed program to close', 3000).catch(() => {});
          return { killedMs: Math.round(performance.now() - t), afterKill: window.__audio.states() };
        }),
      );
      assert.equal(r.rate, 48000, `the context runs at the stream's rate: ${JSON.stringify(r)}`);
      assert.deepEqual(r.afterKill, ['closed'], JSON.stringify(r));
      if (!r.full) {
        silent = !(await page.evaluate(contextRuns));
        assert.ok(silent, `held after a click, though a context can run here: ${JSON.stringify(r)}`);
        skip('audio (page): what reaches the output', `${browserName} has no sound output here: an AudioContext never runs, a click or not`);
      } else {
        assert.ok(Math.abs(r.full.hz - 440) < 3 && Math.abs(r.full.rms - 0.354) < 0.03, JSON.stringify(r));
        assert.equal(r.resumed, 'playing', JSON.stringify(r));
        assert.ok(Math.abs(r.half.rms - 0.177) < 0.02, JSON.stringify(r));
        assert.ok(r.muted.rms < 0.005, JSON.stringify(r));
        console.log(
          `  page: ${r.full.hz} Hz at ${r.full.rms} RMS (states ${r.first.join(' > ')}), half ${r.half.rms}, muted ${r.muted.rms}; buffer ${r.info.bufferBytes} bytes,` +
            ` latency after the ring ${r.info.latencyMs} ms; the context closed ${r.killedMs} ms after the kill`,
        );
      }
      const u = await page.evaluate(async ({ dsp, silent }) => {
        const box = window.box;
        const stream = async (pid) => (await box.audio.info()).streams.find((s) => s.pid === pid);
        const out = {};
        // 2 s of sound: taken off at its rate, played or held; then the stream plays out and its context closes.
        const t0 = performance.now();
        const tone = await box.exec([dsp, 'tone', '48000', '2', '16', '1000', '2000']);
        out.toneMs = Math.round(performance.now() - t0);
        out.tone = tone.stdout.trim();
        await window.until(() => box.audio.state === 'idle', 'idle after the program');
        await window.until(() => window.__audio.contexts.at(-1).state === 'closed', 'its context to close', 3000).catch(() => {});
        out.afterTone = window.__audio.contexts.at(-1).state;
        // An underrun: a program whose sound runs (a new context may take a while to) stops for 500 ms, its stream
        // open, and goes on.
        const t1 = performance.now();
        const held = await window.hold(box);
        for (const end = performance.now() + 5000; !silent && !(await stream(held.pid))?.running && performance.now() < end; ) await window.sleep(50);
        out.runsMs = Math.round(performance.now() - t1);
        const before = (await stream(held.pid))?.underruns ?? 0;
        await held.kill(19); // SIGSTOP
        await window.sleep(500);
        await held.kill(18); // SIGCONT
        await window.sleep(300);
        out.underruns = ((await stream(held.pid))?.underruns ?? 0) - before;
        // Shut down while it plays: closed too.
        const n = window.__audio.contexts.length;
        await box.shutdown();
        await window.until(() => window.__audio.states().every((s) => s === 'closed'), 'every context to close after shutdown', 3000).catch(() => {});
        out.afterShutdown = window.__audio.states().slice(n - 1);
        return out;
      }, { dsp: DSP, silent });
      assert.match(u.tone, /^tone 384000 bytes in \d+ ms/);
      assert.ok(u.toneMs > 1500 && u.toneMs < 8000, `${u.toneMs} ms`);
      assert.equal(u.afterTone, 'closed');
      assert.deepEqual(u.afterShutdown, ['closed']);
      if (!silent) assert.ok(u.underruns >= 1, JSON.stringify(u));
      console.log(`  page: 2 s of sound written in ${u.toneMs} ms; ${u.underruns} underrun while the program was stopped; its sound ran ${u.runsMs} ms after it started`);
      await page.close();
    });

    for (const autoplay of [false, true]) {
      const name = autoplay
        ? 'audio (frame, allow autoplay): a hidden frame with no click, then box.audio.resume() in a click on the page'
        : 'audio (frame, no autoplay): held, box.audio.resume() in a click on the page, then a click in the frame';
      await step(name, async () => {
        const page = await newPage();
        await page.evaluate(
          async ({ origin, autoplay }) => {
            const div = document.body.appendChild(document.createElement('div'));
            div.style.cssText = 'width: 640px; height: 480px';
            const frame = { url: `${origin}/dist/frame.html`, parent: div, ...(autoplay ? { allow: ['autoplay'] } : {}) };
            const box = (window.box = await window.bootBox({ frame, rootfs: `${origin}/demo/rootfs.h5img` }));
            // The embedder's own control, beside the frame: box.audio.resume() in its click.
            const button = document.body.appendChild(document.createElement('button'));
            button.textContent = 'sound';
            button.style.cssText = 'position: fixed; right: 0; bottom: 0; width: 100px; height: 60px';
            button.onclick = () => box.audio.resume();
            if (!autoplay) {
              // Its display on the page, so that the frame is there to click in.
              await box.display.enable();
              await box.display.attach(div);
            }
            window.held = await window.hold(box);
            await window.until(() => box.audio.state !== 'idle', 'the stream to start');
            await window.sleep(1000);
          },
          { origin: frameOrigin, autoplay },
        );
        const seen = [await page.evaluate(() => window.box.audio.state)];
        const clickThen = async () => {
          await page.evaluate(() => window.until(() => window.box.audio.state === 'playing', 'the sound', 3000).catch(() => {}));
          seen.push(await page.evaluate(() => window.box.audio.state));
        };
        if (autoplay) {
          await page.click('button');
          await clickThen();
        } else {
          // The embedder's gesture is not the frame's: resume() there asks the frame's context, which has none.
          await page.click('button');
          await page.waitForTimeout(800);
          seen.push(await page.evaluate(() => window.box.audio.state));
          await page.mouse.click(320, 240);
          await clickThen();
        }
        // Playwright reaches the cross-origin frame in Chromium and WebKit, not Firefox: there the worklet's quanta tell.
        const frame = page.frames().find((f) => f.url().startsWith(frameOrigin));
        const heard = seen.at(-1) === 'playing' && frame ? await settled(page, 'Math.abs(h.rms - 0.354) < 0.03', frame) : null;
        const info = (await page.evaluate(() => window.box.audio.info())).streams[0];
        await page.evaluate(async () => {
          window.held.kill();
          await window.box.shutdown();
        });
        console.log(`  frame${autoplay ? ' with autoplay, hidden' : ''}: ${seen.join(' > ')}; heard ${JSON.stringify(heard)}; quanta ${info?.quanta}`);
        await page.close();
        if (silent) {
          assert.equal(seen.at(-1), 'waiting');
          return skip(`${name}: what reaches the output`, 'no sound output in this browser (above)');
        }
        assert.deepEqual(seen, FRAME[browserName][autoplay ? 'autoplay' : 'plain'], 'the frame behaves otherwise than measured');
        if (seen.at(-1) !== 'playing') return;
        assert.ok(info.quanta > 0, JSON.stringify(info));
        if (frame) assert.ok(Math.abs(heard.hz - 440) < 3 && Math.abs(heard.rms - 0.354) < 0.03, JSON.stringify(heard));
      });
    }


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
        // SDL plays silence from the start: once that runs (a new context may take a while to) and its node is on the
        // tap (a context says it runs before audio.js has added the worklet), a key beeps. The beep goes through SDL's
        // buffer and the ring: the loudest the tap hears in the next 3 s.
        const waitedMs = await page.evaluate(async (pid) => {
          const t = performance.now();
          for (const end = t + 10000; performance.now() < end; await window.sleep(50)) {
            const running = (await window.box.audio.info()).streams.find((x) => x.pid === pid)?.running;
            if (running && window.__audio.heard()?.rate === 48000) return Math.round(performance.now() - t);
          }
          throw new Error("SDL's sound never ran");
        }, s.pid);
        await page.mouse.click(80, 60);
        await page.keyboard.press('a');
        const heard = await page.evaluate(async () => {
          let best = null;
          for (const end = performance.now() + 3000; !(best?.rms > 0.05) && performance.now() < end; await window.sleep(50)) {
            const h = window.__audio.heard();
            if (h && (!best || h.rms > best.rms)) best = h;
          }
          return best;
        });
        console.log(`  sdl3-demo --beep: SDL's ${s.audio[0]} driver at ${s.audio[1]} Hz, its sound ran ${waitedMs} ms after it said so; heard ${JSON.stringify(heard)}`);
        assert.ok(heard && heard.rate === 48000 && Math.abs(heard.hz - 880) < 10 && heard.rms > 0.05, JSON.stringify(heard));
      } else skip('audio (programs): sdl3-demo --beep', 'no sdl3-demo in demo/apps');
      await page.evaluate(() => window.box.shutdown());
    });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await server.close();
  }
}
