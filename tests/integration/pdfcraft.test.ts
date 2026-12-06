import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';
import { cachedRootfsImage } from './image-cache.ts';
import {
  ANNOTATED_PATH,
  CHINESE_NOTE,
  CHINESE_SECOND,
  CHINESE_TITLE,
  COMBINED_PATH,
  DOC_A_PATH,
  DOC_B_PATH,
  EXTRACTED_PATH,
  NO_PDFCRAFT_GPU,
  PDFCRAFT,
  PDFCRAFT_CLI,
  PDFCRAFT_ENV,
  RENDERED_PNG,
  SCRIPTED_FORM_PATH,
  SCRIPTED_FORM_SAVED,
  SPLIT_DIR,
  makeChinesePdf,
  makeScriptedFormPdf,
  parsePdfFormFields,
} from './pdfcraft-cases.ts';

it(
  'pdfcraft-cli inspects, extracts UTF-8 CJK text, renders non-embedded CID Chinese PDF, combines, splits and saves annotations',
  { skip: !hasApp(PDFCRAFT) && !hasApp(PDFCRAFT_CLI) && 'demo/apps has no pdfcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: PDFCRAFT_CLI, appsDir: APPS_DIR, programs: [PDFCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/pdfcraft-cli', ...args], { env: PDFCRAFT_ENV, timeoutMs: 30000 });

      await box.writeFile(DOC_A_PATH, makeChinesePdf([[CHINESE_TITLE, '第一页正文内容']]));
      await box.writeFile(DOC_B_PATH, makeChinesePdf([[CHINESE_SECOND, '第二份文档正文']]));

      const info = await cli('info', DOC_A_PATH);
      assert.equal(info.exitCode, 0, JSON.stringify(info));
      const parsed = JSON.parse(info.stdout) as { pages?: number };
      assert.equal(parsed.pages, 1, info.stdout);

      // Chinese text extraction round-trip (both via pdfcraft-cli symlink and `pdfcraft text` subcommand routing).
      const textA = await cli('text', DOC_A_PATH);
      assert.equal(textA.exitCode, 0, JSON.stringify(textA));
      assert.ok(textA.stdout.includes(CHINESE_TITLE), textA.stdout);

      const viaMain = await box.exec(['/usr/bin/pdfcraft', 'text', DOC_B_PATH], { env: PDFCRAFT_ENV, timeoutMs: 30000 });
      assert.equal(viaMain.exitCode, 0, JSON.stringify(viaMain));
      assert.ok(viaMain.stdout.includes(CHINESE_SECOND), viaMain.stdout);

      // Render non-embedded Chinese CID PDF headless using the box's Noto Sans SC font layer.
      const rendered = await cli('render', DOC_A_PATH, '--page', '1', '--dpi', '96', '--out', RENDERED_PNG);
      assert.equal(rendered.exitCode, 0, JSON.stringify(rendered));
      const png = await box.readFile(RENDERED_PNG);
      assert.deepEqual(png.slice(0, 8), Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a));
      assert.ok(png.byteLength > 2000, `rendered Chinese page PNG too small (${png.byteLength} B): glyphs may be blank`);

      // Combine two PDFs and verify both pages' Chinese text.
      const combined = await cli('combine', DOC_A_PATH, DOC_B_PATH, '--out', COMBINED_PATH);
      assert.equal(combined.exitCode, 0, JSON.stringify(combined));
      const combinedInfo = await cli('info', COMBINED_PATH);
      assert.equal(combinedInfo.exitCode, 0, JSON.stringify(combinedInfo));
      const combinedParsed = JSON.parse(combinedInfo.stdout) as { pages?: number };
      assert.equal(combinedParsed.pages, 2, combinedInfo.stdout);
      const combinedText = await cli('text', COMBINED_PATH);
      assert.equal(combinedText.exitCode, 0, JSON.stringify(combinedText));
      assert.ok(combinedText.stdout.includes(CHINESE_TITLE) && combinedText.stdout.includes(CHINESE_SECOND), combinedText.stdout);

      // Extract page 2 alone and split every 1 page.
      const extracted = await cli('extract', COMBINED_PATH, '--pages', '2', '--out', EXTRACTED_PATH);
      assert.equal(extracted.exitCode, 0, JSON.stringify(extracted));
      const extractedText = await cli('text', EXTRACTED_PATH);
      assert.equal(extractedText.exitCode, 0, JSON.stringify(extractedText));
      assert.ok(extractedText.stdout.includes(CHINESE_SECOND) && !extractedText.stdout.includes(CHINESE_TITLE), extractedText.stdout);

      const split = await cli('split', COMBINED_PATH, '--every', '1', '--out-dir', SPLIT_DIR);
      assert.equal(split.exitCode, 0, JSON.stringify(split));
      const splitFiles = (await box.readDirectory(SPLIT_DIR)).map((e) => e.name).filter((n) => n.endsWith('.pdf')).sort();
      assert.equal(splitFiles.length, 2, JSON.stringify(splitFiles));
      const part1Text = await cli('text', `${SPLIT_DIR}/${splitFiles[0]}`);
      const part2Text = await cli('text', `${SPLIT_DIR}/${splitFiles[1]}`);
      assert.ok(part1Text.stdout.includes(CHINESE_TITLE), part1Text.stdout);
      assert.ok(part2Text.stdout.includes(CHINESE_SECOND), part2Text.stdout);

      // Automation script: add a Chinese sticky-note annotation, save, and read it back.
      await box.writeFile('/tmp/annot.json', JSON.stringify([
        { tool: 'doc_open', args: { path: DOC_A_PATH } },
        { tool: 'comment_add', args: { doc: 1, page: 1, type: 'note', at: [300, 120], contents: CHINESE_NOTE, author: '审阅人' } },
        { tool: 'doc_save', args: { doc: 1, path: ANNOTATED_PATH } },
      ]));
      const added = await cli('run', '--script', '/tmp/annot.json');
      assert.equal(added.exitCode, 0, JSON.stringify(added));
      await box.writeFile('/tmp/read-annot.json', JSON.stringify([
        { tool: 'doc_open', args: { path: ANNOTATED_PATH } },
        { tool: 'comment_list', args: { doc: 1 } },
      ]));
      const readBack = await cli('run', '--script', '/tmp/read-annot.json');
      assert.equal(readBack.exitCode, 0, JSON.stringify(readBack));
      assert.ok(readBack.stdout.includes(CHINESE_NOTE), readBack.stdout);

      // TCP --control is refused in the box (Unix control socket only).
      const refused = await box.exec(['/usr/bin/pdfcraft', '--control', '18080'], { env: PDFCRAFT_ENV, timeoutMs: 15000 });
      assert.ok(refused.exitCode !== null && refused.exitCode > 0, JSON.stringify(refused));
      assert.match(refused.stdout + refused.stderr, /TCP --control is disabled/i);
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'pdfcraft-cli opens a scripted-calculation form PDF cleanly, skips JS silently, fills static fields and saves a valid PDF',
  { skip: !hasApp(PDFCRAFT) && !hasApp(PDFCRAFT_CLI) && 'demo/apps has no pdfcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: PDFCRAFT_CLI, appsDir: APPS_DIR, programs: [PDFCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/pdfcraft-cli', ...args], { env: PDFCRAFT_ENV, timeoutMs: 30000 });

      await box.writeFile(SCRIPTED_FORM_PATH, makeScriptedFormPdf());
      await box.writeFile('/tmp/scripted-form-run.json', JSON.stringify([
        { tool: 'doc_open', args: { path: SCRIPTED_FORM_PATH } },
        { tool: 'form_fields', args: { doc: 1 } },
        { tool: 'form_fill', args: { doc: 1, values: { qty: '7', note: 'approved-static' } } },
        { tool: 'form_fields', args: { doc: 1 } },
        { tool: 'doc_save', args: { doc: 1, path: SCRIPTED_FORM_SAVED } },
      ]));
      const run = await cli('run', '--script', '/tmp/scripted-form-run.json', '--report');
      assert.equal(run.exitCode, 0, JSON.stringify(run));
      const report = JSON.parse(run.stdout) as { ok: boolean; steps: { tool: string; status: string; result: unknown[] }[] };
      assert.equal(report.ok, true, run.stdout);
      assert.ok(report.steps.every((s) => s.status === 'ok'), run.stdout);

      const fillRes = report.steps[2].result[0] as { filled?: number; warnings?: unknown[] };
      assert.equal(fillRes.filled, 2, run.stdout);
      assert.equal(fillRes.warnings, undefined, `unexpected form_fill warnings: ${run.stdout}`);

      const afterFields = (report.steps[3].result[0] as { fields: { name: string; value: string; calculate?: { script?: string } }[] }).fields;
      const byName = new Map(afterFields.map((f) => [f.name, f]));
      assert.equal(byName.get('qty')?.value, '7', run.stdout);
      assert.equal(byName.get('price')?.value, '15', run.stdout);
      assert.equal(byName.get('note')?.value, 'approved-static', run.stdout);
      // Form scripting (boa_engine) is disabled: the calculation script is preserved in metadata and silently skipped.
      assert.ok(byName.get('total')?.calculate?.script?.includes('event.value'), run.stdout);
      assert.equal(byName.get('total')?.value, '30', `calculation JS should not run when boa_engine is disabled: ${run.stdout}`);

      // Saved PDF re-opens cleanly in pdfcraft-cli (no repairs/warnings) and renders to PNG.
      const info = await cli('info', SCRIPTED_FORM_SAVED);
      assert.equal(info.exitCode, 0, JSON.stringify(info));
      const parsed = JSON.parse(info.stdout) as { acroform_fields: number; javascript: boolean; repairs: unknown[]; warnings: unknown[] };
      assert.equal(parsed.acroform_fields, 4, info.stdout);
      assert.equal(parsed.javascript, true, info.stdout);
      assert.deepEqual(parsed.repairs, [], info.stdout);
      assert.deepEqual(parsed.warnings, [], info.stdout);
      const rendered = await cli('render', SCRIPTED_FORM_SAVED, '--page', '1', '--dpi', '96', '--out', '/tmp/scripted-form-saved.png');
      assert.equal(rendered.exitCode, 0, JSON.stringify(rendered));
      assert.ok((await box.readFile('/tmp/scripted-form-saved.png')).byteLength > 2000);

      // Independently parse the saved PDF's ISO 32000 objects/object-streams to confirm other readers see the static edits.
      const independent = parsePdfFormFields(await box.readFile(SCRIPTED_FORM_SAVED));
      assert.equal(independent.get('qty'), '7', JSON.stringify([...independent]));
      assert.equal(independent.get('price'), '15', JSON.stringify([...independent]));
      assert.equal(independent.get('total'), '30', JSON.stringify([...independent]));
      assert.equal(independent.get('note'), 'approved-static', JSON.stringify([...independent]));
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'pdfcraft reports the missing GPU and exits under Node',
  { skip: !hasApp(PDFCRAFT) && 'demo/apps has no pdfcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: PDFCRAFT, appsDir: APPS_DIR, programs: [PDFCRAFT], fontCache: false }));
      await box.display.enable();
      const result = await box.exec(['/usr/bin/pdfcraft'], { env: PDFCRAFT_ENV, timeoutMs: 30000 });
      const output = result.stdout + result.stderr;
      assert.equal(result.timedOut, false, output);
      assert.equal(result.signal, null, output);
      assert.ok(result.exitCode !== null && result.exitCode > 0, output);
      assert.match(output, NO_PDFCRAFT_GPU);
    } finally {
      await box.shutdown();
    }
  },
);
