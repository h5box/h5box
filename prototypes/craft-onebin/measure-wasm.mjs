#!/usr/bin/env node
// Measure Wasm file size, gzip -6 size, section sizes (code, data, name), SHA-256, and SYS_fork imports.
// Usage: node prototypes/craft-onebin/measure-wasm.mjs [--json] FILE ...

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SECTION_NAMES = [
  null, 'type', 'import', 'function', 'table', 'memory', 'global',
  'export', 'start', 'element', 'code', 'data', 'data count', 'tag',
];

class Reader {
  constructor(bytes) { this.bytes = bytes; this.pos = 0; }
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
      if (!(b & 128)) return value;
    }
    throw new Error('overlong Wasm u32');
  }
  skipLeb() { while (this.byte() & 128) {} }
  string() { return this.take(this.uint()).toString('utf8'); }
  block() { return new Reader(this.take(this.uint())); }
  valueType() {
    const t = this.byte();
    if (t === 0x63 || t === 0x64) this.skipLeb();
  }
  limits() {
    const flags = this.uint();
    this.skipLeb();
    if (flags & 1) this.skipLeb();
    if (flags & 8) this.skipLeb();
  }
}

function parseWasm(bytes) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '0061736d01000000', 'expected Wasm core module');
  const mod = new Reader(bytes.subarray(8));
  const sections = new Map();
  const imports = [];
  while (mod.more) {
    const id = mod.byte();
    const sec = mod.block();
    const key = id === 0 ? 'custom ' + sec.string() : (SECTION_NAMES[id] ?? String(id));
    sections.set(key, (sections.get(key) ?? 0) + sec.bytes.length);
    if (id === 2) {
      for (let n = sec.uint(); n > 0; n--) {
        const modName = sec.string();
        const name = sec.string();
        switch (sec.byte()) {
          case 0: sec.uint(); imports.push(`${modName}.${name}`); break;
          case 1: sec.valueType(); sec.limits(); break;
          case 2: sec.limits(); break;
          case 3: sec.valueType(); sec.byte(); break;
          case 4: sec.byte(); sec.uint(); break;
          default: throw new Error('unsupported Wasm import kind');
        }
      }
    }
  }
  return { sections, imports };
}

function gzipSize(file, level) {
  return new Promise((resolve, reject) => {
    const child = spawn('gzip', ['-n', `-${level}`, '-c', '--', file], { stdio: ['ignore', 'pipe', 'inherit'] });
    let total = 0;
    child.stdout.on('data', (chunk) => { total += chunk.length; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(total) : reject(new Error(`gzip -${level} exited ${code}`)));
  });
}

const args = process.argv.slice(2);
const jsonOut = args.includes('--json');
const files = args.filter((a) => a !== '--json');
if (!files.length) {
  console.error('usage: measure-wasm.mjs [--json] FILE ...');
  process.exit(2);
}

const rows = [];
for (const file of files) {
  const bytes = fs.readFileSync(file);
  const { sections, imports } = parseWasm(bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const gzip6 = await gzipSize(file, 6);
  const forkImports = imports.filter((i) => i.includes('fork'));
  rows.push({
    file,
    name: path.basename(file),
    bytes: bytes.length,
    gzip6,
    code: sections.get('code') ?? 0,
    data: sections.get('data') ?? 0,
    customName: sections.get('custom name') ?? 0,
    importsCount: imports.length,
    hasSysFork: forkImports.length > 0,
    forkImports,
    sha256,
  });
}

if (jsonOut) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  const fmt = (n) => n.toLocaleString('en-US');
  for (const r of rows) {
    console.log(
      `${r.name}: bytes=${fmt(r.bytes)}  gzip6=${fmt(r.gzip6)}  code=${fmt(r.code)}  data=${fmt(r.data)}  name=${fmt(r.customName)}  imports=${r.importsCount}  SYS_fork=${r.hasSysFork ? r.forkImports.join(',') : 'no'}  sha256=${r.sha256.slice(0, 16)}`
    );
  }
}
