import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';
import { cachedRootfsImage } from './image-cache.ts';
import { NO_EGL_GPU } from './display-cases.ts';
import {
  CHINESE_BODY,
  CHINESE_TITLE,
  DECKCRAFT,
  DECKCRAFT_CLI,
  DECKCRAFT_ENV,
  DECK_PATH,
  SAMPLE_MD,
  SAMPLE_PDF,
  SAMPLE_PNG,
  SAMPLE_PPTX,
} from './deckcraft-cases.ts';

it(
  'deckcraft-cli creates a UTF-8 PPTX, round-trips Chinese text, exports PDF/Markdown/PNG and lists no windows via ctl',
  { skip: !hasApp(DECKCRAFT) && 'demo/apps has no deckcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: DECKCRAFT_CLI, appsDir: APPS_DIR, programs: [DECKCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/deckcraft-cli', ...args], { env: DECKCRAFT_ENV, timeoutMs: 30000 });

      // Generate the built-in sample deck and export PDF + PNG.
      const sample = await cli('run', '--sample', '--save', SAMPLE_PPTX);
      assert.equal(sample.exitCode, 0, JSON.stringify(sample));
      assert.deepEqual((await box.readFile(SAMPLE_PPTX)).slice(0, 4), Uint8Array.of(0x50, 0x4b, 3, 4));

      const pdf = await cli('convert', SAMPLE_PPTX, SAMPLE_PDF);
      assert.equal(pdf.exitCode, 0, JSON.stringify(pdf));
      const pdfHead = new TextDecoder().decode((await box.readFile(SAMPLE_PDF)).slice(0, 5));
      assert.equal(pdfHead, '%PDF-');

      const png = await cli('render', SAMPLE_PPTX, '--slide', '0', '--scale', '1', SAMPLE_PNG);
      assert.equal(png.exitCode, 0, JSON.stringify(png));
      assert.deepEqual((await box.readFile(SAMPLE_PNG)).slice(0, 4), Uint8Array.of(0x89, 0x50, 0x4e, 0x47));

      // Create a new PPTX with Chinese title and body, then read it back via info and Markdown outline.
      const built = await cli(
        'run',
        '--cmd', `slide.new=${JSON.stringify({ layout: 'titleAndContent', title: CHINESE_TITLE, body: CHINESE_BODY })}`,
        '--cmd', 'slide.delete={"index":0}',
        '--save', DECK_PATH,
      );
      assert.equal(built.exitCode, 0, JSON.stringify(built));
      assert.deepEqual((await box.readFile(DECK_PATH)).slice(0, 4), Uint8Array.of(0x50, 0x4b, 3, 4));

      const info = await cli('info', DECK_PATH);
      assert.equal(info.exitCode, 0, JSON.stringify(info));
      const parsed = JSON.parse(info.stdout) as { slides: { title?: string }[] };
      assert.equal(parsed.slides.length, 1, info.stdout);
      assert.equal(parsed.slides[0]?.title, CHINESE_TITLE, info.stdout);

      const md = await cli('convert', DECK_PATH, SAMPLE_MD);
      assert.equal(md.exitCode, 0, JSON.stringify(md));
      const mdText = new TextDecoder().decode(await box.readFile(SAMPLE_MD));
      assert.ok(mdText.includes(CHINESE_TITLE), mdText);
      assert.ok(mdText.includes(CHINESE_BODY), mdText);

      // Direct subcommand dispatch via `/usr/bin/deckcraft` works identically to the `deckcraft-cli` symlink.
      const directInfo = await box.exec(['/usr/bin/deckcraft', 'info', DECK_PATH], { env: DECKCRAFT_ENV, timeoutMs: 30000 });
      assert.equal(directInfo.exitCode, 0, JSON.stringify(directInfo));
      assert.ok(directInfo.stdout.includes(CHINESE_TITLE), directInfo.stdout);

      const listed = await box.exec(['/usr/bin/deckcraft', 'ctl', '--list'], { env: DECKCRAFT_ENV, timeoutMs: 15000 });
      assert.equal(listed.exitCode, 0, JSON.stringify(listed));
      assert.equal(listed.stdout.trim(), '', listed.stdout);
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'deckcraft reports the missing GPU and exits under Node',
  { skip: !hasApp(DECKCRAFT) && 'demo/apps has no deckcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: DECKCRAFT, appsDir: APPS_DIR, programs: [DECKCRAFT], fontCache: false }));
      await box.display.enable();
      const result = await box.exec(['/usr/bin/deckcraft'], { env: DECKCRAFT_ENV, timeoutMs: 30000 });
      const output = result.stdout + result.stderr;
      assert.equal(result.timedOut, false, output);
      assert.equal(result.signal, null, output);
      assert.ok(result.exitCode !== null && result.exitCode > 0, output);
      assert.match(output, NO_EGL_GPU);
    } finally {
      await box.shutdown();
    }
  },
);
