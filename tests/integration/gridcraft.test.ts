import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';
import { buildImage } from '../../tools/mkimage.mjs';
import { APPS_DIR, hasApp } from './helpers.ts';
import {
  CHINESE_LABEL,
  FORMULA_TEXT,
  FORMULA_VALUE,
  GRIDCRAFT,
  GRIDCRAFT_CLI,
  GRIDCRAFT_ENV,
  NO_GRIDCRAFT_GPU,
  SAMPLE_CSV,
  SAMPLE_PDF,
  SAMPLE_XLSX,
  WORKBOOK_PATH,
} from './gridcraft-cases.ts';

it(
  'gridcraft-cli generates a sample workbook, exports CSV and PDF, checks formulas and round-trips UTF-8 XLSX',
  { skip: !hasApp(GRIDCRAFT_CLI) && 'demo/apps has no gridcraft-cli.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      const entries = await rootfsEntries({ appsDir: APPS_DIR, programs: [GRIDCRAFT_CLI] });
      await box.mountImage(buildImage({ entries, level: 0 }).image);
      const cli = (...args: string[]) => box.exec(['/usr/bin/gridcraft-cli', ...args], { env: GRIDCRAFT_ENV, timeoutMs: 30000 });

      const sample = await cli('run', '--sample', 'sales', '--out', SAMPLE_XLSX);
      assert.equal(sample.exitCode, 0, JSON.stringify(sample));
      assert.deepEqual((await box.readFile(SAMPLE_XLSX)).slice(0, 4), Uint8Array.of(0x50, 0x4b, 3, 4));

      const csv = await cli('convert', SAMPLE_XLSX, SAMPLE_CSV);
      assert.equal(csv.exitCode, 0, JSON.stringify(csv));
      const csvText = new TextDecoder().decode(await box.readFile(SAMPLE_CSV));
      assert.ok(csvText.includes('Quarterly Sales Dashboard'), csvText);

      const pdf = await cli('convert', SAMPLE_XLSX, SAMPLE_PDF);
      assert.equal(pdf.exitCode, 0, JSON.stringify(pdf));
      const pdfHead = new TextDecoder().decode((await box.readFile(SAMPLE_PDF)).slice(0, 5));
      assert.equal(pdfHead, '%PDF-');

      const sampleCheck = await cli('check', SAMPLE_XLSX, '--json');
      assert.equal(sampleCheck.exitCode, 0, JSON.stringify(sampleCheck));

      const built = await cli(
        'run',
        '--cmd', `cell.set=${JSON.stringify({ cell: 'A1', input: CHINESE_LABEL })}`,
        '--cmd', 'cell.set={"cell":"B1","input":"12"}',
        '--cmd', 'cell.set={"cell":"B2","input":"30"}',
        '--cmd', `cell.set=${JSON.stringify({ cell: 'B3', input: FORMULA_TEXT })}`,
        '--out', WORKBOOK_PATH,
      );
      assert.equal(built.exitCode, 0, JSON.stringify(built));
      assert.deepEqual((await box.readFile(WORKBOOK_PATH)).slice(0, 4), Uint8Array.of(0x50, 0x4b, 3, 4));

      const values = await cli('cat', WORKBOOK_PATH, '--range', 'A1:B3');
      assert.equal(values.exitCode, 0, JSON.stringify(values));
      assert.ok(values.stdout.includes(CHINESE_LABEL), values.stdout);
      assert.ok(values.stdout.includes(FORMULA_VALUE), values.stdout);

      const formulas = await cli('cat', WORKBOOK_PATH, '--range', 'B3:B3', '--formulas');
      assert.equal(formulas.exitCode, 0, JSON.stringify(formulas));
      assert.ok(formulas.stdout.includes(FORMULA_TEXT), formulas.stdout);

      const evaluated = await cli('eval', '=SUM(B1:B2)*2', '--in', WORKBOOK_PATH);
      assert.equal(evaluated.exitCode, 0, JSON.stringify(evaluated));
      assert.equal(evaluated.stdout.trim(), '84');

      const check = await cli('check', WORKBOOK_PATH, '--json');
      assert.equal(check.exitCode, 0, JSON.stringify(check));
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'gridcraft reports the missing GPU and exits under Node',
  { skip: !hasApp(GRIDCRAFT) && 'demo/apps has no gridcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      const entries = await rootfsEntries({ appsDir: APPS_DIR, programs: [GRIDCRAFT] });
      await box.mountImage(buildImage({ entries, level: 0 }).image);
      await box.display.enable();
      const result = await box.exec(['/usr/bin/gridcraft'], { env: GRIDCRAFT_ENV, timeoutMs: 30000 });
      const output = result.stdout + result.stderr;
      assert.equal(result.timedOut, false, output);
      assert.equal(result.signal, null, output);
      assert.ok(result.exitCode !== null && result.exitCode > 0, output);
      assert.match(output, NO_GRIDCRAFT_GPU);
    } finally {
      await box.shutdown();
    }
  },
);
