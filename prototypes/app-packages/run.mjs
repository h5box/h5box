// Runs the prototype (README.md) in Playwright's browsers: for each browser, mode (page; frame with h5box's frame
// policy; frame with that policy relaxed) and kind of window (www/host.js VARIANTS), it opens the package's page and
// records what it says, then, where the page's standard script ran, its picture, its synthetic input, and with a real
// mouse and keyboard: the user's input in the page told to the host, the keyboard handed in and out, a page taking the
// keyboard itself, a cover over it, the host's pointer capture across it. Timings from more opens. One JSON file.
//
// Usage: node prototypes/app-packages/run.mjs [--browsers chromium,firefox,webkit] [--modes page,frame,frame-relaxed]
//          [--variants a,b,…] [--rounds 3] [--out results.json]
//   (Playwright from the tree's node_modules; its browsers as PLAYWRIGHT_BROWSERS_PATH has them.)

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { start } from './server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const playwright = createRequire(path.join(here, '../../package.json'))('playwright');
const { values } = parseArgs({ options: { browsers: { type: 'string', default: 'chromium,firefox,webkit' }, modes: { type: 'string' }, variants: { type: 'string' }, rounds: { type: 'string', default: '3' }, out: { type: 'string', default: 'results.json' } } });
const rounds = Number(values.rounds);
const { server, port } = await start(0);
const MODES = [
  { mode: 'page', query: 'mode=page' },
  { mode: 'frame', query: 'mode=frame' },
  { mode: 'frame-relaxed', query: 'mode=frame&csp=relaxed' },
];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { port, started: new Date().toISOString(), browsers: {} }; // wall clock: when the run was, for people to read

for (const name of values.browsers.split(',')) {
  const browser = await playwright[name].launch();
  const out = (results.browsers[name] = { version: browser.version(), modes: {} });
  for (const { mode, query } of MODES.filter((x) => !values.modes || values.modes.split(',').includes(x.mode))) {
    const m = (out.modes[mode] = { variants: {}, timings: {} });
    /** A fresh context and embedding page (what one window kind does to focus and capture stays out of the next). */
    const fresh = async () => {
      const context = await browser.newContext({ viewport: { width: 600, height: 500 } });
      const page = await context.newPage();
      // A window the page's window.open() made (the synthetic input's try): closed.
      context.on('page', (p) => p !== page && p.close().catch(() => {}));
      page.on('pageerror', (e) => console.log(`  ${name} ${mode} page error: ${e.message}`));
      const lines = [];
      page.on('console', (l) => lines.push(l.text().slice(0, 200)));
      await page.goto(`http://127.0.0.1:${port}/embed.html?${query}`);
      const ready = await page.waitForFunction(() => window.said.find((x) => x.ready), null, { timeout: 20000 }).then((h) => h.jsonValue());
      const call = (op, arg) => page.evaluate(([op, arg]) => window.call(op, arg), [op, arg]);
      return { context, page, call, ready, lines };
    };
    const first = await fresh();
    const variants = (await first.call('variants')).filter((x) => !values.variants || values.variants.split(',').includes(x));
    m.ready = first.ready;
    if (mode === 'page') out.inflate = await first.call('inflate', 1 << 20);
    await first.context.close();
    for (const v of variants) {
      const { context, page, call, lines } = await fresh();
      const r = await call('open', v);
      const ran = !!r.probes && !r.probes.error;
      const x = (m.variants[v] = { ...r, ran });
      if (ran) {
        x.capture = await call('std', 'capture');
        x.input = await call('std', 'input');
        x.real = await real(page, call);
      }
      console.log(`${name} ${mode} ${v}: ${ran ? 'ran' : 'did not run'} ${JSON.stringify(r.t)}`);
      // Timings: more opens, the first included.
      const ts = [r.t];
      for (let i = 1; i < rounds; i++) ts.push((await call('open', v)).t);
      m.timings[v] = ts;
      x.console = lines.slice(0, 12);
      await context.close();
    }
  }
  await browser.close();
}
fs.writeFileSync(values.out, `${JSON.stringify(results, null, 1)}\n`);
server.close();
console.log(`wrote ${values.out}`);

/** The keys the page's standard script got since the last ask (or why there is no answer). */
async function keysOf(call) {
  const k = await call('std', 'keys');
  return Array.isArray(k) ? k.map((x) => x.key) : k;
}

/** With Playwright's real mouse and keyboard, on the window at (0, 0, 400 × 300) and the host's screen below it. */
async function real(page, call) {
  const r = {};
  await call('log');
  /** A cover over the iframe: does the host get the press (the page nothing)? */
  const covered = async (kind) => {
    await call('cover', kind);
    await wait(100);
    await page.mouse.click(200, 150);
    await wait(100);
    const l = await call('log');
    await call('cover', false);
    return { presses: l.coverPresses, downs: l.downs, pageUser: l.user };
  };
  /** The host's pointer capture: pressed on the screen, dragged up across the iframe (13 moves, the last 10 over it). */
  const dragged = async (guarded = false) => {
    await call('guard', guarded);
    await page.mouse.move(200, 360);
    await page.mouse.down();
    await wait(32);
    for (let y = 340; y >= 100; y -= 20) {
      await page.mouse.move(200, y);
      await wait(16);
    }
    await page.mouse.up();
    await wait(50);
    const l = await call('log');
    await call('guard', false);
    return { moves: l.moves, captured: l.capturedMoves, downs: l.downs, pageUser: l.user };
  };
  // The page takes the keyboard itself before any press went into it (no user activation of its own): the screen has the
  // keyboard (a press on it, not on the page), a key; then the page's focus(), a key.
  await page.mouse.click(200, 360);
  await call('focus', 'screen');
  await page.keyboard.type('k');
  await wait(100);
  const g0 = await call('log');
  r.grabFresh = { before: g0.keys, grab: await call('std', 'grab') };
  await wait(100);
  await page.keyboard.type('q');
  await wait(150);
  r.grabFresh.after = { host: (await call('log')).keys, page: await keysOf(call) };
  await call('focus', 'screen');
  // Before anything went into the page, and again after.
  r.coverFirst = await covered('clear');
  r.captureFirst = await dragged();
  // The user's press and key in the page: does the host hear of them (the standard script), do the keys get there?
  await page.mouse.click(200, 150);
  await wait(100);
  await page.keyboard.type('x');
  await wait(150);
  r.inPage = { host: await call('log'), pageKeys: await keysOf(call) };
  // The keyboard handed: to the screen, into the iframe (frame.focus()), back.
  await page.mouse.click(200, 360);
  r.screenPress = (await call('log')).downs;
  await call('focus', 'screen');
  await page.keyboard.type('k');
  await wait(100);
  r.toScreen = (await call('log')).keys;
  r.focusFrame = await call('focus', 'frame');
  await wait(50);
  await page.keyboard.type('m');
  await wait(150);
  r.toFrame = { host: (await call('log')).keys, page: await keysOf(call) };
  r.focusBack = await call('focus', 'screen');
  await page.keyboard.type('n');
  await wait(100);
  r.back = { host: (await call('log')).keys, page: await keysOf(call) };
  // The page takes the keyboard itself again, now that a press went into it: where do the next keys go?
  r.grab = await call('std', 'grab');
  await wait(100);
  await page.keyboard.type('q');
  await wait(150);
  r.afterGrab = { host: (await call('log')).keys, page: await keysOf(call) };
  await call('focus', 'screen');
  r.cover = await covered('clear');
  r.coverPainted = await covered('painted');
  r.iframeNoPointer = await covered('none');
  r.capture = await dragged();
  r.captureGuarded = await dragged(true);
  return r;
}
