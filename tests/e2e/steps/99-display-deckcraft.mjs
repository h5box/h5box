// The real DeckCraft binary uses the same Wayland, GL, portal file chooser and per-PID Unix socket ctl paths as WordCraft and GridCraft.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import { NO_EGL_GPU } from '../../integration/display-cases.ts';
import {
  CHINESE_BODY,
  CHINESE_TITLE,
  DECKCRAFT,
  DECKCRAFT_ENV,
  DECK_PATH,
} from '../../integration/deckcraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { pointerReaches } from '../frame-focus.mjs';
import { officeChooser, setup as officeSetup, startDesktop } from '../office-chooser.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './99-display-egui.mjs';

const DECK_NAME = path.posix.basename(DECK_PATH).replace(/\.[^.]*$/, '');
const EDITED_SUFFIX = ' — 已编辑';

const keyEvent = (key, pressed) => ({ type: 'key', key, pressed });

/** Runs a single ctl request against `pid` and returns its `result` payload, or `null` if not yet ready. */
async function ctlJson(p, pid, method, params = {}) {
  const res = await runCtl(p, ['--pid', String(pid), method, JSON.stringify(params)]);
  if (res.exitCode !== 0) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    return parsed.ok ? parsed.result : null;
  } catch {
    return null;
  }
}

/** What officeChooser() (../office-chooser.mjs) needs of DeckCraft: slide 0 title is the text; Tab + F2 edits it. */
const OFFICE = {
  name: 'DeckCraft',
  desktop: 'deckcraft.desktop',
  cli: '/usr/bin/deckcraft-cli',
  env: DECKCRAFT_ENV,
  ext: 'deckcraft',
  saveName: 'saved.deckcraft',
  saveAsName: 'as-pptx.pptx',
  keys: { open: [['ControlLeft'], 'KeyO'], save: [['ControlLeft'], 'KeyS'], saveAs: [['ControlLeft', 'ShiftLeft'], 'KeyS'] },
  typed: 'x',
  title: (file) => file.split('/').pop().replace(/\.[^.]*$/, ''),
  async make({ exec, assert }, file, text) {
    const made = await exec([
      'run',
      '--cmd', `slide.new=${JSON.stringify({ layout: 'title', title: text })}`,
      '--cmd', 'slide.delete={"index":0}',
      '--save', file,
    ]);
    assert.equal(made.exitCode, 0, JSON.stringify(made));
  },
  async text({ exec, assert }, file) {
    const read = await exec(['info', file]);
    assert.equal(read.exitCode, 0, JSON.stringify(read));
    const parsed = JSON.parse(read.stdout);
    return parsed.slides?.[0]?.title ?? '';
  },
  async blank({ p, until, windowOf }, pid) {
    const res = await runCtl(p, ['--pid', String(pid), 'engine.execute', '{"command":"file.new","params":{}}']);
    if (res.exitCode !== 0) throw new Error(`deckcraft ctl file.new failed: ${JSON.stringify(res)}`);
    await until('blank presentation opens', () => windowOf(pid, 'Presentation1'), 15000);
    await until('blank presentation canvas lays out', async () => {
      const [ui, doc] = await Promise.all([ctlJson(p, pid, 'ui.inspect'), ctlJson(p, pid, 'document.inspect')]);
      return doc?.title === 'Presentation1' && Array.isArray(ui?.canvasRect) && Array.isArray(ui?.slideRect);
    }, 15000);
  },
  async type({ input, p, until }) {
    // Compute the empty canvas backdrop point from ui.inspect's canvasRect/slideRect (no hardcoded coordinates),
    // then wait on explicit ctl state after each key: shape 0 selected -> editing -> caret collapsed -> dirty + title ends with 'x' -> exited editing.
    const w = await p.evaluate(async () => {
      const wins = (await window.box.display.windows()).filter((x) => x.kind !== 'picker');
      return wins.find((x) => x.focused) ?? wins[0];
    });
    const pid = w.pid;
    const ui = await until('DeckCraft canvasRect and slideRect are ready', async () => {
      const s = await ctlJson(p, pid, 'ui.inspect');
      return Array.isArray(s?.canvasRect) && Array.isArray(s?.slideRect) ? s : null;
    }, 15000);
    const [cl, ct, cw, ch] = ui.canvasRect;
    const [sl, st, sw, sh] = ui.slideRect;
    let relX;
    let relY;
    if (sl > cl + 10) {
      relX = Math.round((cl + sl) / 2);
      relY = Math.round(ct + ch / 2);
    } else if (cl + cw > sl + sw + 10) {
      relX = Math.round((sl + sw + cl + cw) / 2);
      relY = Math.round(ct + ch / 2);
    } else if (st > ct + 10) {
      relX = Math.round(cl + cw / 2);
      relY = Math.round((ct + st) / 2);
    } else {
      relX = Math.round(cl + cw / 2);
      relY = Math.round((st + sh + ct + ch) / 2);
    }
    const slide = await ctlJson(p, pid, 'engine.execute', { command: 'slide.inspect', params: {} });
    const shape0Id = slide?.shapes?.[0]?.id;
    const cx = w.x + relX;
    const cy = w.y + relY;
    await input([{ type: 'pointer', x: cx, y: cy }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    await until('canvas backdrop click clears selection', async () => {
      const d = await ctlJson(p, pid, 'document.inspect');
      return d && d.selection?.shapes?.length === 0 && d.selection?.text == null;
    }, 15000);
    await input([keyEvent('Tab', true), keyEvent('Tab', false)]);
    await until('Tab selects shape 0', async () => {
      const d = await ctlJson(p, pid, 'document.inspect');
      return d && d.selection?.shapes?.length === 1 && (shape0Id == null || d.selection.shapes[0] === shape0Id);
    }, 15000);
    await input([keyEvent('F2', true), keyEvent('F2', false)]);
    await until('F2 enters text editing mode', async () => {
      const d = await ctlJson(p, pid, 'document.inspect');
      return d && d.selection?.text != null;
    }, 15000);
    await input([keyEvent('End', true), keyEvent('End', false)]);
    await until('End collapses selection at end of text', async () => {
      const t = (await ctlJson(p, pid, 'document.inspect'))?.selection?.text;
      return t && t.anchor?.[0] === t.caret?.[0] && t.anchor?.[1] === t.caret?.[1];
    }, 15000);
    await input([keyEvent('KeyX', true), keyEvent('KeyX', false)]);
    await until('KeyX edits title and marks active document dirty', async () => {
      const [u, d] = await Promise.all([ctlJson(p, pid, 'ui.inspect'), ctlJson(p, pid, 'document.inspect')]);
      const title = d?.slides?.[0]?.title ?? '';
      const activeUiDoc = u?.documents?.find((doc) => doc.title === d?.title && doc.path === d?.path);
      return d?.dirty === true && (activeUiDoc ? activeUiDoc.dirty === true : true) && title.endsWith('x');
    }, 15000);
    await input([keyEvent('Escape', true), keyEvent('Escape', false)]);
    await until('Escape exits text editing mode', async () => {
      const d = await ctlJson(p, pid, 'document.inspect');
      return d && d.selection?.text == null;
    }, 15000);
  },
  async saveInPlace({ p, chord, until }, file) {
    const mtime = () => p.evaluate(async (file) => (await window.box.stat(file)).mtimeMs, file);
    const before = await mtime();
    await chord(['ControlLeft'], 'KeyS');
    await until(`Ctrl+S writes ${file}`, async () => (await mtime()) !== before, 15000);
  },
  otherType: (names) => names.find((n) => /powerpoint|pptx/i.test(n)),
  savedAsText: /beta 乙x/,
  async opened({ p, until, windowOf }, pid, file) {
    await until(`${file} is open`, () => windowOf(pid, OFFICE.title(file)), 20000).catch(async (error) => {
      throw new Error(`${error.message}: ${JSON.stringify((await p.evaluate(() => window.box.display.windows())).map((w) => [w.pid, w.kind, w.title]))}`);
    });
  },
};

function runCli(p, args) {
  return p.evaluate(([args, env]) => window.box.exec(['/usr/bin/deckcraft-cli', ...args], { env, timeoutMs: 30000 }), [args, DECKCRAFT_ENV]);
}

function runCtl(p, args) {
  return p.evaluate(([args, env]) => window.box.exec(['/usr/bin/deckcraft', 'ctl', ...args], { env, timeoutMs: 30000 }), [args, DECKCRAFT_ENV]);
}

async function createDeck(p, assert) {
  const result = await runCli(p, [
    'run',
    '--cmd', `slide.new=${JSON.stringify({ layout: 'titleAndContent', title: CHINESE_TITLE, body: CHINESE_BODY })}`,
    '--cmd', 'slide.delete={"index":0}',
    '--save', DECK_PATH,
  ]);
  assert.equal(result.exitCode, 0, JSON.stringify(result));
}

async function startDeckCraft(p, file, launch = false) {
  await p.evaluate(async ([file, env, launch]) => {
    const run = (window.deckCraftRun = {});
    if (launch) {
      const apps = await window.box.display.apps({ lang: 'zh_CN' });
      if (!apps.some((a) => a.id === 'deckcraft.desktop')) throw new Error('deckcraft.desktop is not registered');
      run.pid = await window.box.display.launch('deckcraft.desktop', { files: file ? [file] : [], env: { LANG: env.LANG } });
      return;
    }
    window.box.exec(['/usr/bin/deckcraft', ...(file ? [file] : [])], { env, timeoutMs: 180000 }).then(
      (result) => { run.result = result; },
      (error) => { run.error = String(error); },
    );
  }, [file, DECKCRAFT_ENV, launch]);
}

function deckCraftResult(p) {
  return waitFor(() => p.evaluate(() => {
    const { result, error } = window.deckCraftRun;
    if (error) throw new Error(error);
    return result;
  }), Boolean, 'DeckCraft exits', 30000);
}

function launchedDeckCraftGone(p) {
  return waitFor(() => p.evaluate(async () => {
    const { pid } = window.deckCraftRun;
    const running = (await window.box.processes()).some((proc) => proc.pid === pid);
    const windows = (await window.box.display.windows()).filter((w) => w.pid === pid);
    return { running, windows: windows.map((w) => w.title) };
  }), ({ running, windows }) => !running && !windows.length, 'launched DeckCraft closes', 30000);
}

async function paintedWindow(p, expectedTitle) {
  const windowInfo = await waitFor(() => p.evaluate(async (expectedTitle) => {
    const { result, error, pid } = window.deckCraftRun;
    if (result || error) throw new Error('DeckCraft stopped before painting: ' + JSON.stringify(window.deckCraftRun));
    const windows = await window.box.display.windows();
    const w = windows.find((win) => (expectedTitle ? win.title === expectedTitle : Boolean(win.title)));
    if (!w && pid && !(await window.box.processes()).some((proc) => proc.pid === pid)) throw new Error('deckcraft.desktop quit before painting');
    if (!w) return { titles: windows.map((win) => win.title), colors: 0 };
    const png = await window.box.display.screenshot({ window: w.id });
    if (!png?.length) return { window: w, colors: 0 };
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(100, 100);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, 100, 100);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, 100, 100);
    const colors = new Set();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
    }
    return { window: w, colors: colors.size };
  }, expectedTitle), (picture) => picture.colors > 8, 'DeckCraft paints the presentation', 60000, 150);
  // Started from a shell (as an agent does) or from its desktop entry, the box draws the frame: one set of window buttons.
  if (!windowInfo.window.decorated) throw new Error(`DeckCraft drew its own title bar: ${JSON.stringify(windowInfo.window)}`);
  return windowInfo.window;
}

const windowTitle = (p, id) => p.evaluate(async (id) => (await window.box.display.windows()).find((w) => w.id === id)?.title, id);

/**
 * Waits until GPU swaps stay completely quiet for `settleMs + idleMs` continuously (default 1.5 s + 2.5 s = 4 s)
 * with the final swap occurring within `settleCapMs` (default 12 s).
 *
 * DeckCraft triggers a one-shot zero-diff delayed redraw ~6.4 s after launch (or ~7.8-8 s under heavy load).
 * Requiring a continuous quiet stretch after settling rides out that one-shot redraw regardless of CPU load while
 * still catching continuous or periodic repaints (anything swapping more often than once per `settleMs + idleMs`
 * fails at the settle cap with the recorded `[elapsedMs, swaps]` timeline).
 */
async function assertIdleZeroSwaps(p, gpu, assert, {
  settleMs = 1500,
  idleMs = 2500,
  settleCapMs = 12000,
  pollMs = 200,
  label = 'DeckCraft must not swap frames while idle',
} = {}) {
  const swaps = () => gpu.evaluate(() => self.h5boxGpu.swaps);
  const quietMs = settleMs + idleMs;
  const t0 = performance.now();
  let last = await swaps();
  assert.equal(typeof last, 'number', `${label}: expected numeric h5boxGpu.swaps, got ${String(last)}`);
  let stableSince = performance.now();
  const timeline = [[0, last]];
  for (;;) {
    await p.waitForTimeout(pollMs);
    const sampledAt = performance.now();
    const cur = await swaps();
    if (cur !== last) {
      const now = performance.now();
      last = cur;
      stableSince = now;
      timeline.push([Math.round(now - t0), cur]);
      if (stableSince - t0 > settleCapMs) {
        assert.fail(`${label} (no ${quietMs} ms quiet window within ${settleCapMs} ms settle cap; swaps=${JSON.stringify(timeline)})`);
      }
    } else if (sampledAt - stableSince >= quietMs) {
      return timeline;
    }
  }
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('deckcraft.wasm')) return skip('DeckCraft', 'demo/apps needs deckcraft.wasm');
  const programs = [DECKCRAFT];
  const missing = ['deckcraft.desktop', 'deckcraft.svg'].filter((file) => !have(file));
  assert.deepEqual(missing, [], 'the DeckCraft program package includes its desktop entry and icon');
  const image = `demo/e2e-deckcraft-${randomBytes(4).toString('hex')}.h5img`;
  const entries = await rootfsEntries({ appsDir, programs });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  let extraFirefox;
  let browser = page.context().browser();
  const withPage = async (frame, run) => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(startEgui, { image, frameUrl: frame ? frameUrl : null });
      try {
        await run(p);
      } finally {
        await p.evaluate(() => window.box.shutdown());
      }
    } finally {
      await context.close();
    }
  };

  try {
    const gl = await hasWorkerGl(page);
    if (!gl && browserName === 'firefox') {
      extraFirefox = await firefoxWithGl();
      browser = extraFirefox.browser;
    } else if (!gl) {
      assert.equal(browserName, 'webkit', 'Chromium and Firefox must paint DeckCraft');
      await step('DeckCraft without worker WebGL 2 exits with an EGL error', () => withPage(false, async (p) => {
        await startDeckCraft(p);
        const result = await deckCraftResult(p);
        assert.equal(result.timedOut, false, JSON.stringify(result));
        assert.equal(result.signal, null, JSON.stringify(result));
        assert.ok(result.exitCode > 0, JSON.stringify(result));
        assert.match(result.stdout + result.stderr, NO_EGL_GPU);
      }));
      return;
    }

    for (const frame of [false, true]) {
      await step(`DeckCraft launches in Chinese, stays idle with 0 frame swaps, edits and saves PPTX on ${frame ? 'a frame' : 'the page'}`, () =>
        withPage(frame, async (p) => {
          await createDeck(p, assert);
          const launched = !frame;
          await startDeckCraft(p, DECK_PATH, launched);
          const w = await paintedWindow(p, DECK_NAME);

          // Confirm the UI language resolved to Simplified Chinese ("zh-hans") on first frame.
          const langRes = await runCtl(p, ['engine.execute', JSON.stringify({ command: 'app.language', params: {} })]);
          assert.equal(langRes.exitCode, 0, JSON.stringify(langRes));
          const langPayload = JSON.parse(langRes.stdout);
          assert.equal(langPayload.ok, true, langRes.stdout);
          assert.equal(langPayload.result?.current, 'zh-hans', langRes.stdout);

          // Wait until DeckCraft settles past startup + its one-shot delayed redraw, then confirm 0 swaps while idle.
          if (!frame) {
            const gpu = await waitFor(() => p.workers().find((wk) => wk.url().includes('gpu.worker.js')), Boolean, 'DeckCraft GPU worker', 15000);
            await assertIdleZeroSwaps(p, gpu, assert);
          }

          // Edit via ctl and verify localized Chinese edited title ("— 已编辑") + Chinese UI language ("zh-hans").
          const addedTitle = '新增中文页';
          const edit = await runCtl(p, ['engine.execute', JSON.stringify({ command: 'slide.new', params: { layout: 'title', title: addedTitle } })]);
          assert.equal(edit.exitCode, 0, JSON.stringify(edit));
          assert.equal(JSON.parse(edit.stdout).ok, true, edit.stdout);
          await waitFor(() => windowTitle(p, w.id), (title) => title === `${DECK_NAME}${EDITED_SUFFIX}`, 'DeckCraft marks the presentation as edited in Chinese', 15000);

          const saved = await runCtl(p, ['app.save', '{}']);
          assert.equal(saved.exitCode, 0, JSON.stringify(saved));
          await waitFor(() => windowTitle(p, w.id), (title) => title === DECK_NAME, 'Save clears the edited marker', 15000);

          const info = await runCli(p, ['info', DECK_PATH]);
          assert.equal(info.exitCode, 0, JSON.stringify(info));
          assert.ok(info.stdout.includes(CHINESE_TITLE) && info.stdout.includes(addedTitle), info.stdout);

          await p.evaluate((id) => window.box.display.close(id), w.id);
          if (launched) await launchedDeckCraftGone(p);
          else {
            const result = await deckCraftResult(p);
            assert.equal(result.exitCode, 0, JSON.stringify(result));
          }
          // Following LANG must keep language at "auto" in settings.json until explicitly changed.
          if (await p.evaluate(() => window.box.exists('/root/.config/deckcraft/settings.json'))) {
            const settings = await p.evaluate(async () => new TextDecoder().decode(await window.box.readFile('/root/.config/deckcraft/settings.json')));
            assert.equal(JSON.parse(settings).ui?.language ?? 'auto', 'auto', settings.slice(0, 300));
          }
        }));
    }

    await step('DeckCraft slideshow starts via toolbar and F5 (<1 s to requestFullscreen), stays idle with 0 swaps, advances via Space/ArrowRight/click, and restores window position & size on Escape', () =>
      withPage(false, async (p) => {
        const showDeck = '/tmp/deckcraft-slideshow.pptx';
        const mk = await runCli(p, [
          'run',
          '--cmd', `slide.new=${JSON.stringify({ layout: 'title', title: '放映首页' })}`,
          '--cmd', 'slide.delete={"index":0}',
          '--cmd', 'shape.insert={"preset":"rect","rect":[60,180,320,220],"fill":"#2563EB"}',
          '--cmd', `slide.new=${JSON.stringify({ layout: 'title', title: '放映第二页' })}`,
          '--cmd', 'shape.insert={"preset":"rect","rect":[520,180,320,220],"fill":"#16A34A"}',
          '--cmd', `slide.new=${JSON.stringify({ layout: 'title', title: '放映第三页' })}`,
          '--cmd', 'shape.insert={"preset":"rect","rect":[280,60,360,200],"fill":"#DC2626"}',
          '--cmd', `slide.new=${JSON.stringify({ layout: 'title', title: '放映第四页' })}`,
          '--cmd', 'shape.insert={"preset":"rect","rect":[280,290,360,200],"fill":"#D97706"}',
          '--cmd', 'slide.go={"index":0}',
          '--save', showDeck,
        ]);
        assert.equal(mk.exitCode, 0, JSON.stringify(mk));

        // Spy on browser fullscreen requests on the page with monotonic timestamps (same pattern as 97-display-lock.mjs).
        await p.evaluate(() => {
          const calls = (window.h5calls = []);
          const orig = Element.prototype.requestFullscreen;
          if (typeof orig === 'function') {
            Element.prototype.requestFullscreen = function (...args) {
              calls.push({ call: `requestFullscreen ${JSON.stringify(args[0] ?? null)}`, t: performance.now() });
              return orig.apply(this, args);
            };
          }
          window.h5screen = () => {
            const host = [...document.querySelectorAll('div')].find((d) => d.shadowRoot?.querySelector('.screen'));
            return { fullscreen: !!host && host.getRootNode().fullscreenElement === host };
          };
        });

        await startDeckCraft(p, showDeck, false);
        const w0 = await paintedWindow(p, 'deckcraft-slideshow');
        const pid = w0.pid;
        const gpu = await waitFor(() => p.workers().find((wk) => wk.url().includes('gpu.worker.js')), Boolean, 'DeckCraft GPU worker', 15000);
        const swaps = () => gpu.evaluate(() => self.h5boxGpu.swaps);

        const settleSwaps = async (stableMs, label, timeoutMs = 15000) => {
          let last = await swaps();
          let stableSince = performance.now();
          await waitFor(async () => {
            const cur = await swaps();
            if (cur !== last) {
              last = cur;
              stableSince = performance.now();
            }
            return performance.now() - stableSince >= stableMs;
          }, Boolean, label, timeoutMs, 150);
        };

        const takeWindowPng = (id) => p.evaluate(async (wid) => Array.from(await window.box.display.screenshot({ window: wid })), id);

        const waitPixelDiff = async (beforePng, label) => {
          const diff = await waitFor(() => p.evaluate(async ([id, before]) => {
            const after = await window.box.display.screenshot({ window: id });
            if (!after?.length) return 0;
            const decode = async (bytes) => {
              const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
              const c = new OffscreenCanvas(160, 90);
              const ctx = c.getContext('2d');
              ctx.drawImage(bmp, 0, 0, 160, 90);
              bmp.close();
              return ctx.getImageData(0, 0, 160, 90).data;
            };
            const a = await decode(new Uint8Array(before));
            const b = await decode(after);
            let changed = 0;
            for (let i = 0; i < a.length; i += 4) {
              if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 30) changed++;
            }
            return changed;
          }, [w0.id, beforePng]), (n) => n > 500, label, 10000, 150);
          assert.ok(diff > 500, `${label}: expected >500 changed pixels, got ${diff}`);
          return takeWindowPng(w0.id);
        };

        const assertFullscreenEntered = async (tPress, label) => {
          const entered = await waitFor(async () => {
            const [ui, state] = await Promise.all([
              ctlJson(p, pid, 'ui.inspect'),
              p.evaluate(async (id) => ({
                win: (await window.box.display.windows()).find((w) => w.id === id),
                screen: window.h5screen(),
                calls: window.h5calls.slice(),
              }), w0.id),
            ]);
            const fsCall = state.calls.find((c) => c.call.startsWith('requestFullscreen'));
            if (ui?.showing?.slide === 0 && state.win?.state === 'fullscreen' && state.screen.fullscreen === true && fsCall) {
              return { ui, state, reqFsMs: fsCall.t - tPress };
            }
            return null;
          }, Boolean, label, 15000, 150);
          assert.ok(entered.reqFsMs >= 0 && entered.reqFsMs < 1000, `${label}: press -> requestFullscreen took ${Math.round(entered.reqFsMs)} ms (must be < 1000 ms)`);
          return entered;
        };

        const exitAndVerifyRestore = async (beforeWin, label) => {
          await p.keyboard.press('Escape');
          await waitFor(async () => {
            const [ui, state] = await Promise.all([
              ctlJson(p, pid, 'ui.inspect'),
              p.evaluate(async (id) => ({
                win: (await window.box.display.windows()).find((w) => w.id === id),
                screen: window.h5screen(),
              }), w0.id),
            ]);
            return ui?.showing == null
              && state.screen.fullscreen === false
              && state.win?.state === beforeWin.state
              && state.win?.x === beforeWin.x
              && state.win?.y === beforeWin.y
              && state.win?.width === beforeWin.width
              && state.win?.height === beforeWin.height;
          }, Boolean, label, 15000, 150);
        };

        // Wait for startup swaps to settle before capturing the pre-slideshow window geometry.
        await settleSwaps(800, 'DeckCraft editor swaps settle before slideshow');

        const beforeWin = await p.evaluate(async (id) => (await window.box.display.windows()).find((w) => w.id === id), w0.id);
        assert.ok(beforeWin && beforeWin.state !== 'fullscreen', `expected non-fullscreen window before show: ${JSON.stringify(beforeWin)}`);

        // Path 1: Locate the orange primary "放映" toolbar button dynamically in the top-right title bar and click it.
        const presentBtn = await p.evaluate(async (id) => {
          const png = await window.box.display.screenshot({ window: id });
          const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));
          const bandH = Math.min(52, bmp.height);
          const c = new OffscreenCanvas(bmp.width, bandH);
          const ctx = c.getContext('2d');
          ctx.drawImage(bmp, 0, 0, bmp.width, bandH, 0, 0, bmp.width, bandH);
          const data = ctx.getImageData(0, 0, bmp.width, bandH).data;
          let sumX = 0, sumY = 0, count = 0;
          const halfX = Math.floor(bmp.width / 2);
          for (let y = 0; y < bandH; y++) {
            for (let x = halfX; x < bmp.width; x++) {
              const i = (y * bmp.width + x) * 4;
              const r = data[i], g = data[i + 1], b = data[i + 2];
              if (r > 170 && r - b > 60 && g < 150) {
                sumX += x;
                sumY += y;
                count++;
              }
            }
          }
          const scale = (await window.box.display.info()).scale || 1;
          bmp.close();
          return count ? { x: sumX / count, y: sumY / count, count, scale } : { count: 0, scale };
        }, w0.id);
        assert.ok(presentBtn.count >= 40, `could not locate orange toolbar Present button: ${JSON.stringify(presentBtn)}`);

        await p.evaluate(() => { window.h5calls.length = 0; });
        const tToolbarPress = await p.evaluate(() => performance.now());
        await p.mouse.click(
          Math.round((beforeWin.x + presentBtn.x) / presentBtn.scale),
          Math.round((beforeWin.y + presentBtn.y) / presentBtn.scale),
        );
        await assertFullscreenEntered(tToolbarPress, 'DeckCraft slideshow enters fullscreen via toolbar Present button');

        // Past the 2.5 s idle-cursor hide timer, slideshow swaps must settle to 0 (no infinite repaint loop).
        const remain = 2700 - (await p.evaluate((t0) => performance.now() - t0, tToolbarPress));
        if (remain > 0) await p.waitForTimeout(remain);
        await settleSwaps(1000, 'DeckCraft slideshow swaps settle to 0 while idle', 12000);
        const idleBefore = await swaps();
        await p.waitForTimeout(1500);
        const idleDelta = await swaps() - idleBefore;
        if (idleDelta > 0) {
          // A one-shot missing-fonts notice or cursor-hide timer may fire once; the next idle window must be 0.
          assert.ok(idleDelta <= 1, `DeckCraft slideshow kept swapping while idle (${idleDelta} swaps in 1.5 s)`);
          const idleBefore2 = await swaps();
          await p.waitForTimeout(1500);
          assert.equal(await swaps() - idleBefore2, 0, 'DeckCraft slideshow must not swap frames while idle');
        }

        let prevPng = await takeWindowPng(w0.id);
        assert.ok(prevPng.length > 0, 'slide 0 screenshot is non-empty');

        // Advance via Space (0 -> 1), ArrowRight (1 -> 2), and click (2 -> 3), checking slide index, pixels & fullscreen each time.
        for (const [label, targetSlide, action] of [
          ['Space', 1, () => p.keyboard.press('Space')],
          ['ArrowRight', 2, () => p.keyboard.press('ArrowRight')],
          ['click', 3, async () => {
            const [cx, cy] = await p.evaluate(() => [Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2)]);
            await p.mouse.click(cx, cy);
          }],
        ]) {
          await action();
          await waitFor(async () => {
            const ui = await ctlJson(p, pid, 'ui.inspect');
            return ui?.showing?.slide === targetSlide;
          }, Boolean, `${label} advances slideshow to slide ${targetSlide}`, 10000, 150);
          prevPng = await waitPixelDiff(prevPng, `slide ${targetSlide} (${label}) paints distinct pixels in fullscreen`);
          const st = await p.evaluate(async (id) => ({
            win: (await window.box.display.windows()).find((w) => w.id === id),
            screen: window.h5screen(),
          }), w0.id);
          assert.equal(st.win?.state, 'fullscreen', `${label}: ${JSON.stringify(st)}`);
          assert.equal(st.screen.fullscreen, true, `${label}: ${JSON.stringify(st)}`);
        }

        // Escape must exit slideshow, leave browser fullscreen, and restore original x, y, width, height, state.
        await exitAndVerifyRestore(beforeWin, 'Escape exits toolbar slideshow and restores original window position & size');

        // Path 2: Start via F5 keyboard gesture (after returning focus to window), verify <1 s requestFullscreen & Escape restore.
        await settleSwaps(600, 'DeckCraft editor settles after toolbar slideshow exit');
        await p.mouse.click(
          Math.round((beforeWin.x + beforeWin.width / 2) / presentBtn.scale),
          Math.round((beforeWin.y + beforeWin.height / 2) / presentBtn.scale),
        );
        await p.waitForTimeout(150);
        await p.evaluate(() => { window.h5calls.length = 0; });
        const tF5Press = await p.evaluate(() => performance.now());
        await p.keyboard.press('F5');
        await assertFullscreenEntered(tF5Press, 'DeckCraft slideshow enters fullscreen on F5 gesture');
        await exitAndVerifyRestore(beforeWin, 'Escape exits F5 slideshow and restores original window position & size');

        await p.evaluate((id) => window.box.display.close(id), w0.id);
        const result = await deckCraftResult(p);
        assert.equal(result.exitCode, 0, JSON.stringify(result));
      }));

    if (browserName !== 'webkit') {
      await step("DeckCraft's Open, Save and Save As are the desktop's chooser (the portal): the file it gives, format change, cancel; its own chooser once the page is gone or there is no bus", async () => {
        const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 1, locale: 'zh-CN' });
        try {
          const p = await context.newPage();
          p.on('pageerror', (e) => console.log(`    page error: ${e}`));
          await p.goto(pages.pageAt());
          await p.evaluate(officeSetup, image);
          await startDesktop(p, 'zh-CN');
          try {
            console.log('  ', JSON.stringify(await officeChooser({ p, assert, app: OFFICE })));
          } finally {
            await p.evaluate(() => window.box.shutdown());
          }
        } finally {
          await context.close();
        }
      });

      for (const frame of [false, true]) {
        await step('DeckCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on ' + (frame ? 'a frame' : 'the page'), async () => {
          const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' });
          try {
            const p = await context.newPage();
            await p.goto(pages.pageAt());
            await p.evaluate(async ({ image, frameUrl }) => {
              const { boot } = await import('/dist/h5box.js');
              const container = document.createElement('div');
              container.style.cssText = 'position:fixed; inset:0';
              document.body.append(container);
              window.box = await boot({
                rootfs: new URL('/' + image, frameUrl ?? location.href).href,
                ...(frameUrl && { frame: { url: frameUrl, parent: container } }),
              });
              window.ctlPortals = [];
              window.box.onPortal((info) => window.ctlPortals.push(info));
              await window.box.enablePortals(frameUrl ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
              await window.box.display.enable({ width: innerWidth, height: innerHeight });
              await window.box.display.attach(container, { desktop: { lang: 'zh-CN' } });
            }, { image, frameUrl: frame ? frameUrl : null });
            try {
              const deck1 = '/tmp/ctl-one.pptx';
              const deck2 = '/tmp/ctl-two.pptx';
              for (const [deck, title] of [[deck1, 'DeckOne'], [deck2, 'DeckTwo']]) {
                const mk = await runCli(p, [
                  'run',
                  '--cmd', `slide.new=${JSON.stringify({ layout: 'title', title })}`,
                  '--cmd', 'slide.delete={"index":0}',
                  '--save', deck,
                ]);
                assert.equal(mk.exitCode, 0, JSON.stringify(mk));
              }

              const launchDeck = (file) => p.evaluate(
                ([file, env]) => window.box.display.launch('deckcraft.desktop', { files: [file], env: { LANG: env.LANG } }),
                [file, DECKCRAFT_ENV],
              );
              const waitPainted = (pid, expectedTitle) => waitFor(() => p.evaluate(async ([pid, expectedTitle]) => {
                const wins = await window.box.display.windows();
                const w = wins.find((x) => x.pid === pid && x.title === expectedTitle);
                if (!w) return { titles: wins.map((x) => [x.pid, x.title]), colors: 0 };
                const sock = `/run/user/0/deckcraft/control-${pid}.sock`;
                if (!(await window.box.exists(sock))) return { window: w, sock: false, colors: 0 };
                const png = await window.box.display.screenshot({ window: w.id });
                if (!png?.length) return { window: w, sock: true, colors: 0 };
                const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
                const canvas = new OffscreenCanvas(100, 100);
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                ctx.drawImage(bitmap, 0, 0, 100, 100);
                bitmap.close();
                const { data } = ctx.getImageData(0, 0, 100, 100);
                const colors = new Set();
                for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
                return { window: w, sock: true, colors: colors.size };
              }, [pid, expectedTitle]), (r) => r.sock && r.colors > 8, `DeckCraft ${expectedTitle} ready`, 60000, 150).then((r) => r.window);

              const settledShot = async (id, what) => {
                let last = null;
                for (const end = performance.now() + 15000; performance.now() < end; ) {
                  const png = await p.evaluate(async (id) => Array.from(await window.box.display.screenshot({ window: id })), id);
                  if (png?.length && last && png.length === last.length && png.every((v, i) => v === last[i])) return png;
                  last = png;
                  await p.waitForTimeout(200);
                }
                throw new Error(`${what}: window did not settle`);
              };

              const closeButtonOf = (id) => {
                const root = [...document.querySelectorAll('div')]
                  .map((el) => el.shadowRoot)
                  .find((r) => r?.querySelector(`.frame[data-window="${id}"]`));
                const b = root?.querySelector(`.frame[data-window="${id}"] .bar button.close`);
                if (!b) return null;
                const r = b.getBoundingClientRect();
                const at = root.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return { x: r.left, y: r.top, width: r.width, height: r.height, hit: !!at && b.contains(at) };
              };

              const pid1 = await launchDeck(deck1);
              const w1 = await waitPainted(pid1, 'ctl-one');
              assert.equal(w1.decorated, true, `DeckCraft ctl-one must be framed by the box: ${JSON.stringify(w1)}`);
              const beforePng = await settledShot(w1.id, 'DeckCraft ctl-one before edit');

              const marker = 'CtlSlideOne 中文';
              const rAdd = await runCtl(p, ['engine.execute', JSON.stringify({ command: 'slide.new', params: { layout: 'title', title: marker } })]);
              assert.equal(rAdd.exitCode, 0, JSON.stringify(rAdd));
              assert.equal(JSON.parse(rAdd.stdout).ok, true, rAdd.stdout);

              const rInsp = await runCtl(p, ['document.inspect', '{}']);
              assert.equal(rInsp.exitCode, 0, JSON.stringify(rInsp));
              assert.ok(rInsp.stdout.includes(marker), rInsp.stdout);

              // Confirm the live window repainted for the edit.
              await waitFor(() => p.evaluate(async ([id, before]) => {
                const after = await window.box.display.screenshot({ window: id });
                if (!after?.length) return 0;
                const decode = async (bytes) => {
                  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
                  const c = new OffscreenCanvas(bmp.width, bmp.height);
                  const ctx = c.getContext('2d');
                  ctx.drawImage(bmp, 0, 0);
                  bmp.close();
                  return ctx.getImageData(0, 0, c.width, c.height).data;
                };
                const a = await decode(new Uint8Array(before));
                const b = await decode(after);
                let diff = 0;
                const n = Math.min(a.length, b.length);
                for (let i = 0; i < n; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) diff++;
                return diff;
              }, [w1.id, beforePng]), (diff) => diff > 0, 'DeckCraft settled window pixels change after ctl edit', 15000, 150);

              // Concurrency: 8 simultaneous ctl calls against the same window must all succeed and keep its socket intact.
              const burst = await Promise.all(
                Array.from({ length: 8 }, () => runCtl(p, ['--pid', String(pid1), 'document.inspect', '{}'])),
              );
              for (const r of burst) {
                assert.equal(r.exitCode, 0, JSON.stringify(r));
                assert.equal(JSON.parse(r.stdout).ok, true, r.stdout);
                assert.ok(r.stdout.includes(marker), r.stdout);
              }
              assert.equal(await p.evaluate((p1) => window.box.exists(`/run/user/0/deckcraft/control-${p1}.sock`), pid1), true, 'socket stays after concurrent ctl burst');

              // Launch a second Presentations window and verify --list and --pid targeting.
              const pid2 = await launchDeck(deck2);
              const w2 = await waitPainted(pid2, 'ctl-two');
              assert.equal(w2.decorated, true, `DeckCraft ctl-two must be framed by the box: ${JSON.stringify(w2)}`);
              const listed = await runCtl(p, ['--list']);
              assert.equal(listed.exitCode, 0, JSON.stringify(listed));
              const items = listed.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
              const entry1 = items.find((x) => x.pid === pid1);
              const entry2 = items.find((x) => x.pid === pid2);
              assert.ok(entry1 && JSON.stringify(entry1.documents).includes('ctl-one'), listed.stdout);
              assert.ok(entry2 && JSON.stringify(entry2.documents).includes('ctl-two'), listed.stdout);

              for (const [pid, tag] of [[pid1, 'ONLY_DECK_ONE'], [pid2, 'ONLY_DECK_TWO']]) {
                const r = await runCtl(p, ['--pid', String(pid), 'engine.execute', JSON.stringify({ command: 'slide.new', params: { layout: 'title', title: tag } })]);
                assert.equal(r.exitCode, 0, JSON.stringify(r));
              }
              const check1 = await runCtl(p, ['--pid', String(pid1), 'document.inspect', '{}']);
              const check2 = await runCtl(p, ['--pid', String(pid2), 'document.inspect', '{}']);
              assert.equal(check1.exitCode, 0, JSON.stringify(check1));
              assert.equal(check2.exitCode, 0, JSON.stringify(check2));
              assert.ok(check1.stdout.includes('ONLY_DECK_ONE') && !check1.stdout.includes('ONLY_DECK_TWO'), check1.stdout);
              assert.ok(check2.stdout.includes('ONLY_DECK_TWO') && !check2.stdout.includes('ONLY_DECK_ONE'), check2.stdout);

              // No TCP ports opened, and onPortal never fired.
              const net = await p.evaluate(async () => {
                const read = async (f) => (await window.box.exists(f)) ? new TextDecoder().decode(await window.box.readFile(f)).trim().split('\n').slice(1).filter(Boolean) : [];
                return { portals: window.ctlPortals, tcp: await read('/proc/net/tcp'), tcp6: await read('/proc/net/tcp6') };
              });
              assert.deepEqual(net.portals, [], 'onPortal must not fire for Unix control sockets');
              assert.deepEqual(net.tcp, [], '/proc/net/tcp must stay empty');
              assert.deepEqual(net.tcp6, [], '/proc/net/tcp6 must stay empty');

              // Close window 2 by clicking the shell's close button (save first so no unsaved prompt blocks close)
              // and verify its socket is removed; on Firefox cross-origin frame where Playwright cannot query the iframe, fall back to app.quit.
              const screen = frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p;
              if (screen) {
                const saved2 = await runCtl(p, ['--pid', String(pid2), 'app.save', '{}']);
                assert.equal(saved2.exitCode, 0, JSON.stringify(saved2));
                await p.evaluate((id) => window.box.display.update(id, { focused: true }), w2.id);
                const btn = await waitFor(
                  () => screen.evaluate(closeButtonOf, w2.id),
                  (b) => b && b.hit,
                  'DeckCraft window 2 close button reachable',
                  15000,
                  100,
                );
                const offset = frame ? await (await screen.frameElement()).boundingBox() : { x: 0, y: 0 };
                const cx = Math.round(offset.x + btn.x + btn.width / 2);
                const cy = Math.round(offset.y + btn.y + btn.height / 2);
                if (frame) await pointerReaches(p, screen, cx, cy);
                await p.mouse.click(cx, cy);
              } else {
                const quit2 = await runCtl(p, ['--pid', String(pid2), 'app.quit', '{"save":true}']);
                assert.equal(quit2.exitCode, 0, JSON.stringify(quit2));
              }
              await waitFor(() => p.evaluate(async (p2) => {
                const procs = await window.box.processes();
                const sock = await window.box.exists(`/run/user/0/deckcraft/control-${p2}.sock`);
                return { alive: procs.some((x) => x.pid === p2), sock };
              }, pid2), (s) => !s.alive && !s.sock, 'DeckCraft window 2 exits via close button and removes socket', 30000, 150);

              const quit1 = await runCtl(p, ['--pid', String(pid1), 'app.quit', '{"save":true}']);
              assert.equal(quit1.exitCode, 0, JSON.stringify(quit1));
              await waitFor(() => p.evaluate(async (p1) => {
                const procs = await window.box.processes();
                const sock = await window.box.exists(`/run/user/0/deckcraft/control-${p1}.sock`);
                return { alive: procs.some((x) => x.pid === p1), sock };
              }, pid1), (s) => !s.alive && !s.sock, 'DeckCraft window 1 exits via app.quit and removes socket', 30000, 150);
            } finally {
              await p.evaluate(() => window.box.shutdown());
            }
          } finally {
            await context.close();
          }
        });
      }
    }
  } finally {
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}
