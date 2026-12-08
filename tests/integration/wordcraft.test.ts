import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';
import { cachedRootfsImage } from './image-cache.ts';
import { NO_EGL_GPU } from './display-cases.ts';
import {
  DOCUMENT_PATH, LATEX_HEADER, LATEX_PATH, SOURCE_PATH, SOURCE_TEXT, WORDCRAFT, WORDCRAFT_CLI, WORDCRAFT_ENV,
} from './wordcraft-cases.ts';

it('wordcraft-cli converts UTF-8 text to DOCX and reads back both lines, and exports LaTeX naming Documents', { skip: !hasApp(WORDCRAFT) && !hasApp(WORDCRAFT_CLI) && 'demo/apps has no wordcraft.wasm' }, async () => {
  const { box } = bootH5Box();
  try {
    await box.mountImage(await cachedRootfsImage({ label: WORDCRAFT_CLI, appsDir: APPS_DIR, programs: [WORDCRAFT_CLI], fontCache: false }));
    await box.writeFile(SOURCE_PATH, SOURCE_TEXT + '\n');
    const cli = (...args: string[]) => box.exec(['/usr/bin/wordcraft-cli', ...args], { env: WORDCRAFT_ENV, timeoutMs: 30000 });
    const converted = await cli('convert', SOURCE_PATH, DOCUMENT_PATH);
    assert.equal(converted.exitCode, 0, JSON.stringify(converted));
    assert.deepEqual((await box.readFile(DOCUMENT_PATH)).slice(0, 4), Uint8Array.of(0x50, 0x4b, 3, 4));
    const read = await cli('text', DOCUMENT_PATH);
    assert.equal(read.exitCode, 0, JSON.stringify(read));
    assert.equal(read.stdout.trimEnd(), SOURCE_TEXT);
    const exported = await cli('convert', DOCUMENT_PATH, LATEX_PATH);
    assert.equal(exported.exitCode, 0, JSON.stringify(exported));
    const latex = new TextDecoder().decode(await box.readFile(LATEX_PATH));
    assert.equal(latex.split('\n')[0], LATEX_HEADER);
    assert.ok(!latex.includes('getartcraft'), latex);
  } finally {
    await box.shutdown();
  }
});

it('wordcraft reports the missing GPU and exits under Node', { skip: !hasApp(WORDCRAFT) && 'demo/apps has no wordcraft.wasm' }, async () => {
  const { box } = bootH5Box();
  try {
    await box.mountImage(await cachedRootfsImage({ label: WORDCRAFT, appsDir: APPS_DIR, programs: [WORDCRAFT], fontCache: false }));
    await box.display.enable();
    const result = await box.exec(['/usr/bin/wordcraft'], { env: WORDCRAFT_ENV, timeoutMs: 30000 });
    const output = result.stdout + result.stderr;
    assert.equal(result.timedOut, false, output);
    assert.equal(result.signal, null, output);
    assert.ok(result.exitCode !== null && result.exitCode > 0, output);
    assert.match(output, NO_EGL_GPU);
  } finally {
    await box.shutdown();
  }
});
