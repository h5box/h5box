// The real WordCraft binaries use the same Wayland, GL and input paths as other desktop programs.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import {
  DOCUMENT_PATH, NO_WORDCRAFT_GPU, SOURCE_PATH, SOURCE_TEXT, WORDCRAFT, WORDCRAFT_CLI, WORDCRAFT_ENV,
} from '../../integration/wordcraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './99-display-egui.mjs';

const EGUI = 'egui-glow-demo';

async function startWordCraft(p, file) {
  await p.evaluate(([file, env]) => {
    const run = (window.wordCraftRun = {});
    window.box.exec(['/usr/bin/wordcraft', ...(file ? [file] : [])], { env, timeoutMs: 180000 }).then(
      (result) => { run.result = result; },
      (error) => { run.error = String(error); },
    );
  }, [file, WORDCRAFT_ENV]);
}

function wordCraftResult(p) {
  return waitFor(() => p.evaluate(() => {
    const { result, error } = window.wordCraftRun;
    if (error) throw new Error(error);
    return result;
  }), Boolean, 'WordCraft exits', 30000);
}

async function createDocument(p, assert) {
  const result = await p.evaluate(async ([source, text, file, env]) => {
    await window.box.writeFile(source, text + '\n');
    return window.box.exec(['/usr/bin/wordcraft-cli', 'convert', source, file], { env, timeoutMs: 30000 });
  }, [SOURCE_PATH, SOURCE_TEXT, DOCUMENT_PATH, WORDCRAFT_ENV]);
  assert.equal(result.exitCode, 0, JSON.stringify(result));
}

function paintedWindow(p) {
  return waitFor(() => p.evaluate(async () => {
    const { result, error } = window.wordCraftRun;
    if (result || error) throw new Error('WordCraft stopped before painting: ' + JSON.stringify(window.wordCraftRun));
    const windows = await window.box.display.windows();
    const w = windows.find((w) => w.title === 'wordcraft - WordCraft');
    if (!w) return { titles: windows.map((w) => w.title) };
    const png = await window.box.display.screenshot({ window: w.id });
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
  }), (picture) => picture.colors > 8, 'WordCraft paints the document', 60000, 150).then((picture) => picture.window);
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('wordcraft.wasm') || !have('wordcraft-cli.wasm')) return skip('WordCraft', 'demo/apps needs wordcraft and wordcraft-cli');
  const programs = [WORDCRAFT, WORDCRAFT_CLI, EGUI, 'fonts-noto-sans-sc', 'foot-data'];
  const image = 'demo/e2e-wordcraft-' + randomBytes(4).toString('hex') + '.h5img';
  // Build just the image this step needs. A fresh context and box for each embedder keep settings and selections apart.
  const entries = await rootfsEntries({ appsDir, programs });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  const frameUrl = 'http://localhost:' + pages.port + '/dist/frame.html';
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
      assert.equal(browserName, 'webkit', 'Chromium and Firefox must paint WordCraft');
      await step('WordCraft without worker WebGL 2 exits with an EGL error', () => withPage(false, async (p) => {
        await startWordCraft(p);
        const result = await wordCraftResult(p);
        assert.equal(result.timedOut, false, JSON.stringify(result));
        assert.equal(result.signal, null, JSON.stringify(result));
        assert.ok(result.exitCode > 0, JSON.stringify(result));
        assert.match(result.stdout + result.stderr, NO_WORDCRAFT_GPU);
      }));
      return;
    }

    for (const frame of [false, true]) {
      await step('WordCraft paints and opens a CLI-created DOCX on ' + (frame ? 'a frame' : 'the page'), () => withPage(frame, async (p) => {
        await createDocument(p, assert);
        await startWordCraft(p, DOCUMENT_PATH);
        const w = await paintedWindow(p);
        await p.evaluate((id) => window.box.display.close(id), w.id);
        const result = await wordCraftResult(p);
        assert.equal(result.exitCode, 0, JSON.stringify(result));
      }));
    }
  } finally {
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}
