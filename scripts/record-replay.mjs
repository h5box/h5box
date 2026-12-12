#!/usr/bin/env node
// Records a replay of the desktop page (demo/replay, ?record=<id>) as a video: serves demo/ (after `npm run build`, with the
// program package in demo/apps), opens the page at 1920×1080 in Chromium (Playwright), waits while it warms the box up, presses its
// "ready" button, and keeps every frame the page paints from then until the end card has stood a few seconds. The frames come from
// the DevTools screencast (JPEG with their times), made into an H.264 MP4 by ffmpeg at a steady frame rate: sharper text than
// Playwright's own video (VP8 at 1 Mbit/s). PNG key frames: the title card, each tool call 0.6 s after it came back, the end card.
//
// Usage: node scripts/record-replay.mjs --id report --lang zh [--out recordings] [--url http://host/] [--fps 30] [--crf 18]
//   --url: record the page there (a GPU machine's browser is not this; this records with Chromium's own rendering)
// Writes <out>/<id>-<lang>.mp4, <out>/<id>-<lang>/NN-*.png and frames.txt (each key frame's time in the video and step).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from './serve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: opt } = parseArgs({
  options: {
    id: { type: 'string', default: 'report' },
    lang: { type: 'string', default: 'zh' },
    out: { type: 'string', default: 'recordings' },
    url: { type: 'string' },
    fps: { type: 'string', default: '30' },
    crf: { type: 'string', default: '18' },
  },
});
// Playwright is not a dependency of this package: whichever installation is there (a local one, or a global one on NODE_PATH).
const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = createRequire(path.join(spawnSync('npm', ['root', '-g'], { encoding: 'utf8' }).stdout.trim(), '/'))('playwright');
}

const name = `${opt.id}-${opt.lang}`;
const out = path.resolve(opt.out);
const shots = path.join(out, name);
const frames = path.join(out, `.${name}-frames`);
fs.rmSync(shots, { recursive: true, force: true });
fs.rmSync(frames, { recursive: true, force: true });
fs.mkdirSync(shots, { recursive: true });
fs.mkdirSync(frames, { recursive: true });

let server = null;
let base = opt.url;
if (!base) {
  server = createServer(path.join(root, 'demo'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
}
const url = new URL(base);
url.searchParams.set('record', opt.id);
url.searchParams.set('lang', opt.lang);

const browser = await playwright.chromium.launch();
const errors = [];
try {
  // Dark: the replay column follows the system's scheme, and the videos show its dark look.
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, colorScheme: 'dark' });
  page.on('pageerror', (e) => errors.push(String(e)));
  // Not the 502 of the page's one question whether this browser keeps the box's pages apart (demo/desktop.ts keptApart).
  page.on('console', (m) => m.type() === 'error' && !/\/__portal__\/[^/]+\/1\/$/.test(m.location().url) && errors.push(m.text()));
  await page.goto(url.href);
  const phase = () => page.evaluate(() => document.documentElement.dataset.replay ?? '');
  await page.waitForFunction(() => ['ready', 'failed'].includes(document.documentElement.dataset.replay ?? ''), null, { timeout: 300_000, polling: 200 });
  if ((await phase()) !== 'ready') throw new Error('the page did not get ready (data-replay=failed): see its console');

  // The screencast: each frame painted, with its time.
  const cdp = await page.context().newCDPSession(page);
  const got = [];
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = path.join(frames, `${String(got.length).padStart(5, '0')}.jpg`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    got.push({ file, t: metadata.timestamp, got: performance.now() / 1000 });
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 95, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  await page.waitForTimeout(500);
  const t0 = performance.now() / 1000;
  const at = () => (performance.now() / 1000 - t0).toFixed(2);
  const index = [];
  const shot = async (label) => {
    const file = `${String(index.length).padStart(2, '0')}-${label}.png`;
    index.push(`${at()}\t${file}`);
    await page.screenshot({ path: path.join(shots, file) });
  };
  await page.evaluate(() => document.getElementById('replay').shadowRoot.querySelector('.ready').click());
  await page.waitForFunction(() => document.documentElement.dataset.replay === 'title', null, { timeout: 10_000 });
  await page.waitForTimeout(1200);
  await shot('title');
  // Each tool call, 0.6 s after it came back; until the play ends.
  let done = 0;
  for (;;) {
    const s = await page.evaluate(() => [document.documentElement.dataset.replay, Number(document.documentElement.dataset.replayDone ?? 0)]);
    if (s[0] === 'failed') throw new Error(`step ${s[1] + 1} failed: see ${path.join(shots, '')}`);
    if (s[1] > done) {
      done = s[1];
      await page.waitForTimeout(600);
      await shot(`step${done}`);
      continue;
    }
    if (s[0] === 'end') break;
    await page.waitForTimeout(100);
  }
  await page.waitForFunction(() => document.getElementById('replay').shadowRoot.querySelector('.curtain.end'), null, { timeout: 15_000 });
  await page.waitForTimeout(1500);
  await shot('end');
  await page.waitForTimeout(2000);
  const end = performance.now() / 1000;
  await cdp.send('Page.stopScreencast');
  fs.writeFileSync(path.join(shots, 'frames.txt'), `# seconds after "ready" was pressed (the video starts 0.5 s before)\n${index.join('\n')}\n`);

  // The frames at their times, as a video of a steady frame rate.
  // Between frames, their own times; the last one stands until the end.
  const list = got.map((f, i) => `file '${f.file}'\nduration ${(i + 1 < got.length ? got[i + 1].t - f.t : end - f.got).toFixed(4)}`);
  list.push(`file '${got[got.length - 1].file}'`);
  fs.writeFileSync(path.join(frames, 'list.txt'), `${list.join('\n')}\n`);
  const mp4 = path.join(out, `${name}.mp4`);
  const ff = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(frames, 'list.txt'), '-vf', `fps=${opt.fps},format=yuv420p`, '-c:v', 'libx264', '-preset', 'slow', '-crf', opt.crf, '-movflags', '+faststart', mp4], { stdio: 'inherit' });
  if (ff.status !== 0) throw new Error(`ffmpeg failed (${ff.status})`);
  console.log(`${mp4}: ${got.length} frames painted in ${(end - got[0].got).toFixed(1)} s; key frames in ${shots}`);
  if (errors.length) console.log(`page errors:\n  ${errors.join('\n  ')}`);
} finally {
  await browser.close();
  server?.close();
  fs.rmSync(frames, { recursive: true, force: true });
}
