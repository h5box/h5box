#!/usr/bin/env node
// Benchmark one prepare-wasm configuration, using the source and Binaryen of the supplied checkout.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout, input, output, mode, level] = process.argv.slice(2);
assert.ok(checkout && input && output && ['plain', 'opt', 'stages', 'rewrite'].includes(mode) && /^[012]$/.test(level),
  'usage: prepare-variant.mjs CHECKOUT IN.wasm OUT.wasm plain|opt|stages|rewrite 0|1|2');
const prepareFile = path.resolve(checkout, 'tools/prepare-wasm.mjs');
const binaryen = pathToFileURL(createRequire(prepareFile).resolve('binaryen')).href;
const source = fs.readFileSync(prepareFile, 'utf8');
const shrinkSetting = 'binaryen.setShrinkLevel(0);';
const afterAsyncify = "mod.runPasses(['asyncify']);";
assert.ok(source.includes(shrinkSetting) && source.includes(afterAsyncify), 'prepare-wasm changed');
const outputFile = path.resolve(output);
const code = source
  .replace("from 'binaryen'", `from ${JSON.stringify(binaryen)}`)
  .replace("'../src/wasm/module.ts'", JSON.stringify(pathToFileURL(path.resolve(checkout, 'src/wasm/module.ts')).href))
  .replaceAll(shrinkSetting, `binaryen.setShrinkLevel(${level});`)
  // Capture immediately after Asyncify at the normal shipping settings. Signal polling still runs below.
  .replace(afterAsyncify, mode === 'stages'
    ? `${afterAsyncify}\n      fs.writeFileSync(${JSON.stringify(outputFile + '.asyncify.wasm')}, mod.emitBinary());`
    : afterAsyncify)
  // Isolate Binaryen's re-encoding from Asyncify. The result is for size accounting only.
  .replace('    const done = [];', mode === 'rewrite'
    ? "    return { bytes: mod.emitBinary(), changed: true, reason: 're-encoded only' };"
    : '    const done = [];');
const { prepareWasm } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const bytes = fs.readFileSync(input);
const started = performance.now();
const result = prepareWasm(bytes, { optimize: mode === 'opt' });
assert.ok(result.changed && (mode === 'rewrite' ? result.reason === 're-encoded only' : result.reason.includes('asyncified')),
  result.reason);
fs.writeFileSync(outputFile, result.bytes);
console.log(JSON.stringify({ mode, shrink: Number(level), input: bytes.length, output: result.bytes.length,
  milliseconds: Math.round(performance.now() - started), reason: result.reason }));
