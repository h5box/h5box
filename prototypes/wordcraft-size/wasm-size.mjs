#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { rustSymbolOwner } from './contract-symbols.mjs';

const sectionNames = [null, 'type', 'import', 'function', 'table', 'memory', 'global',
  'export', 'start', 'element', 'code', 'data', 'data count', 'tag'];

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }
  get more() { return this.pos < this.bytes.length; }
  take(size) {
    const start = this.pos;
    this.pos += size;
    assert.ok(this.pos <= this.bytes.length, 'truncated Wasm field');
    return this.bytes.subarray(start, this.pos);
  }
  byte() {
    assert.ok(this.more, 'truncated Wasm byte');
    return this.bytes[this.pos++];
  }
  uint() {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.byte();
      value += (b & 127) * 2 ** (i * 7);
      if (!(b & 128)) {
        assert.ok(value <= 0xffffffff, 'Wasm u32 overflow');
        return value;
      }
    }
    throw Error('overlong Wasm u32');
  }
  skipLeb() { while (this.byte() & 128) { /* continuation */ } }
  string() { return this.take(this.uint()).toString('utf8'); }
  block() { return new Reader(this.take(this.uint())); }
  valueType() {
    const type = this.byte();
    if (type === 0x63 || type === 0x64) this.skipLeb(); // ref null / ref + heap type
  }
  limits() {
    const flags = this.uint();
    this.skipLeb();
    if (flags & 1) this.skipLeb();
    if (flags & 8) this.skipLeb(); // custom page size
  }
  offset() {
    for (;;) {
      switch (this.byte()) {
        case 0x0b: return; // end
        case 0x23: case 0x41: case 0x42: // global.get, i32.const, i64.const
          this.skipLeb();
          break;
        case 0x6a: case 0x6b: case 0x6c: case 0x7c: case 0x7d: case 0x7e: break;
        default: throw Error('unsupported Wasm data offset instruction');
      }
    }
  }
}

function measure(bytes) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '0061736d01000000', 'expected a Wasm core module');
  const module = new Reader(bytes.subarray(8));
  const sections = new Map();
  const names = new Map();
  const imports = [];
  const bodies = [];
  const segments = [];
  const withoutNames = createHash('sha256').update(bytes.subarray(0, 8));
  const sectionDigests = {};
  let functionNames = 0;
  let functionNameText = 0;
  while (module.more) {
    const start = module.pos;
    const id = module.byte();
    const section = module.block();
    const key = id === 0 ? 'custom ' + section.string() : (sectionNames[id] ?? String(id));
    sections.set(key, (sections.get(key) ?? 0) + section.bytes.length);
    if (key !== 'custom name') withoutNames.update(module.bytes.subarray(start, module.pos));
    if (id === 10 || id === 11) sectionDigests[key] = createHash('sha256').update(section.bytes).digest('hex');
    if (key === 'custom name') {
      while (section.more) {
        const start = section.pos;
        const kind = section.byte();
        const part = section.block();
        if (kind !== 1) continue;
        functionNames += section.pos - start;
        for (let n = part.uint(); n > 0; n--) {
          const index = part.uint();
          const name = part.take(part.uint());
          functionNameText += name.length;
          names.set(index, name.toString('utf8'));
        }
        assert.ok(!part.more, 'extra function name bytes');
      }
    } else if (id === 2) {
      for (let n = section.uint(); n > 0; n--) {
        const moduleName = section.string();
        const name = section.string();
        switch (section.byte()) {
          case 0: section.uint(); imports.push(moduleName + '.' + name); break;
          case 1: section.valueType(); section.limits(); break;
          case 2: section.limits(); break;
          case 3: section.valueType(); section.byte(); break;
          case 4: section.byte(); section.uint(); break;
          default: throw Error('unsupported Wasm import descriptor');
        }
      }
      assert.ok(!section.more, 'extra import bytes');
    } else if (id === 10) {
      for (let n = section.uint(); n > 0; n--) {
        const size = section.uint();
        bodies.push(size);
        section.take(size);
      }
      assert.ok(!section.more, 'extra code bytes');
    } else if (id === 11) {
      for (let n = section.uint(); n > 0; n--) {
        const mode = section.uint();
        assert.ok(mode <= 2, 'unsupported Wasm data segment');
        if (mode === 2) section.uint();
        if (mode !== 1) section.offset();
        const size = section.uint();
        segments.push({ offset: 8 + module.pos - section.bytes.length + section.pos, bytes: size, passive: mode === 1 });
        section.take(size);
      }
      assert.ok(!section.more, 'extra data bytes');
    }
  }
  const functions = bodies.map((size, ordinal) => {
    const index = imports.length + ordinal;
    return { index, bytes: size, symbol: names.get(index) ?? null };
  });
  return { sections, functions, segments, imports, functionNames, functionNameText, sectionDigests,
    withoutNamesSha256: withoutNames.digest('hex') };
}

async function gzipSize(file) {
  // Match the release measurement exactly, excluding mtime and filename.
  const gzip = spawn('gzip', ['-n', '-9', '-c', '--', file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const status = new Promise((resolve, reject) => {
    gzip.on('error', reject);
    gzip.on('close', (code) => code === 0 ? resolve() : reject(Error(`gzip exited ${code}`)));
  });
  let bytes = 0;
  gzip.stdout.on('data', (chunk) => { bytes += chunk.length; });
  await status;
  return bytes;
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  functions: { type: 'string' },
  gzip: { type: 'boolean' },
} });
assert.ok(positionals.length && (!values.functions || positionals.length === 1),
  'usage: wasm-size.mjs [--gzip] [--functions OUT.jsonl] WASM ...');
const reports = [];
for (const file of positionals) {
  const bytes = fs.readFileSync(file);
  const stat = measure(bytes);
  const counts = new Map();
  let unmapped = 0;
  let unnamed = 0;
  let bodyBytes = 0;
  let nNamed = 0;
  for (const fn of stat.functions) {
    bodyBytes += fn.bytes;
    if (fn.symbol === null) {
      unnamed += fn.bytes;
      continue;
    }
    nNamed++;
    const owner = rustSymbolOwner(fn.symbol)?.crate;
    if (!owner) {
      unmapped += fn.bytes;
      continue;
    }
    const row = counts.get(owner) ?? { crate: owner, bytes: 0, functions: 0 };
    row.bytes += fn.bytes;
    row.functions++;
    counts.set(owner, row);
  }
  const crates = [...counts.values()].sort((a, b) => b.bytes - a.bytes || a.crate.localeCompare(b.crate));
  if (values.functions) fs.writeFileSync(values.functions, stat.functions.map((fn) => JSON.stringify(fn) + '\n').join(''));
  const payload = [...stat.sections.values()].reduce((a, b) => a + b, 0);
  const code = stat.sections.get('code') ?? 0;
  const data = stat.sections.get('data') ?? 0;
  const name = stat.sections.get('custom name') ?? 0;
  reports.push({ file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(values.gzip ? { gzip9: await gzipSize(file) } : {}),
    code, data, name, other: bytes.length - code - data - name, sectionHeaders: bytes.length - payload,
    bodyBytes, dataBytes: stat.segments.reduce((sum, s) => sum + s.bytes, 0),
    functionNames: stat.functionNames, functionNameText: stat.functionNameText,
    functions: stat.functions.length, namedFunctions: nNamed, crateBytes: bodyBytes - unnamed - unmapped,
    unnamed, unmapped, crates, functionImports: stat.imports, segments: stat.segments,
    withoutNamesSha256: stat.withoutNamesSha256, sectionDigests: stat.sectionDigests,
    sections: Object.fromEntries(stat.sections) });
}
console.log(JSON.stringify(reports, null, 2));
