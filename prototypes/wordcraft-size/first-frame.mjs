#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { writeImage } from '../../tools/mkimage.mjs';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';

const [mode, ...args] = process.argv.slice(2);
const guestDocument = '/tmp/wordcraft-size.docx';
const imagesDir = 'demo/e2e-wordcraft-size';
if (mode === 'images') {
  const [appsDir, doc, ...wasms] = args;
  assert.ok(appsDir && doc && wasms.length, 'usage: first-frame.mjs images APPS DOCX NAME=PREPARED.wasm ...');
  const entries = await rootfsEntries({ appsDir, programs: ['busybox', 'wordcraft'] });
  assert.ok(entries.some((e) => e.path === '/etc/fonts/fonts.conf'), 'missing CJK font layer');
  assert.ok(entries.some((e) => e.path === '/etc/fonts/conf.d/65-office-fonts.conf'), 'missing office font layer');
  const program = entries.find((e) => e.path === '/usr/bin/wordcraft');
  assert.ok(program, 'missing WordCraft program');
  entries.push({ path: guestDocument, source: doc, mode: 0o644 });
  fs.mkdirSync(imagesDir, { recursive: true });
  for (const spec of wasms) {
    const split = spec.indexOf('=');
    const name = spec.slice(0, split);
    assert.ok(split > 0 && /^[\w-]+$/.test(name), spec);
    program.source = spec.slice(split + 1);
    writeImage(`${imagesDir}/${name}.h5img`, { entries, level: 0 });
  }
} else {
  const [name, out, ...variants] = args;
  assert.ok(mode === 'browser' && ['chromium', 'firefox'].includes(name) && out && variants.length,
    'usage: first-frame.mjs browser chromium|firefox OUTPUT_DIR VARIANT ...');
  const { chromium } = createRequire(import.meta.url)('playwright');
  const { serveEmbedders } = await import('../../tests/e2e/embedders.mjs');
  const { firefoxWithGl, startEgui, hasWorkerGl, waitFor } = await import('../../tests/e2e/steps/99-display-egui.mjs');
  const holder = name === 'firefox' ? await firefoxWithGl() : {
    browser: await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] }),
  };
  const sites = await serveEmbedders(process.cwd());
  const { browser } = holder;
  fs.mkdirSync(out, { recursive: true });
  console.log(JSON.stringify({ browser: name, version: browser.version() }));
  try {
    // A fresh browser context and box each time, with the order reversed on the second pass.
    for (const [run, order] of [variants, [...variants].reverse()].entries()) {
      for (const variant of order) {
        assert.match(variant, /^[\w-]+$/);
        const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
        try {
          const page = await context.newPage();
          await page.goto(sites.pageAt());
          assert.ok(await hasWorkerGl(page), 'expected Worker WebGL 2');
          await page.evaluate(startEgui, { image: `${imagesDir}/${variant}.h5img`, frameUrl: null });
          await page.evaluate((guestDocument) => {
            const state = window.craftBench = { start: performance.now(), stderr: '' };
            window.box.exec(['/usr/bin/wordcraft', guestDocument], {
              env: { WORDCRAFT_FILE_DIALOG: 'builtin', LANG: 'zh_CN.UTF-8' },
              onStderr: (bytes) => { state.stderr += new TextDecoder().decode(bytes); },
              timeoutMs: 120000,
            }).then((result) => { state.result = result; }, (error) => { state.error = String(error); });
          }, guestDocument);
          const frame = await waitFor(() => page.evaluate(async (stem) => {
            const state = window.craftBench;
            if (state.error || state.result) throw Error(JSON.stringify(state));
            const windowInfo = (await window.box.display.windows()).find((w) =>
              w.title.includes(stem) && w.width >= 200 && w.height >= 200);
            if (!windowInfo) return null;
            const png = await window.box.display.screenshot({ window: windowInfo.id });
            if (!png?.length) return null;
            const canvas = new OffscreenCanvas(100, 100);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
            ctx.drawImage(bitmap, 0, 0, 100, 100);
            bitmap.close();
            const { data } = ctx.getImageData(0, 0, 100, 100);
            const colors = new Set();
            for (let i = 0; i < data.length; i += 16) {
              if (data[i + 3]) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
            }
            if (colors.size <= 8) return null;
            return { ms: Math.round(performance.now() - state.start), colors: colors.size,
              window: windowInfo.title, png: Array.from(png) };
          }, path.parse(guestDocument).name), Boolean, 'WordCraft document frame', 90000, 30);
          const { png, ...result } = frame;
          fs.writeFileSync(path.join(out, `${name}-${variant}-${run + 1}.png`), Buffer.from(png));
          console.log(JSON.stringify({ variant, run: run + 1, ...result }));
          await page.evaluate(() => window.box.shutdown());
        } catch (error) {
          console.log(JSON.stringify({ variant, run: run + 1, error: String(error) }));
          process.exitCode = 1;
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    if (holder.close) await holder.close();
    else await browser.close();
    await sites.close();
  }
}
