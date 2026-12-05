#!/usr/bin/env node
// Inspects the binary shape of a WebAssembly module (Part B4):
// imports, exports, memory declaration, globals, data segments (active/passive),
// function count, top-5 largest functions (with names if present),
// custom sections `target_features` and `producers`.
//
// Usage: node prototypes/go-wasm/inspect-wasm.mjs <file.wasm> [--json]

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const file = args.find((a) => !a.startsWith('-'));
if (!file) {
  console.error('usage: inspect-wasm.mjs <file.wasm> [--json]');
  process.exit(2);
}

const buf = new Uint8Array(fs.readFileSync(file));
const td = new TextDecoder();

class Reader {
  constructor(b, pos = 0, end = b.length) {
    this.b = b;
    this.pos = pos;
    this.end = end;
  }
  byte() {
    if (this.pos >= this.end) throw new Error(`EOF at ${this.pos}`);
    return this.b[this.pos++];
  }
  u32() {
    let res = 0;
    let shift = 0;
    for (;;) {
      const x = this.byte();
      res += (x & 0x7f) * 2 ** shift;
      if (!(x & 0x80)) return res;
      shift += 7;
    }
  }
  skipLeb() {
    while (this.byte() & 0x80);
  }
  bytes(n) {
    const out = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  str() {
    const n = this.u32();
    return td.decode(this.bytes(n));
  }
  limits() {
    const flags = this.byte();
    const initial = this.u32();
    const hasMax = (flags & 1) !== 0;
    const shared = (flags & 2) !== 0;
    const memory64 = (flags & 4) !== 0;
    const maximum = hasMax ? this.u32() : null;
    return { flags, initial, maximum, shared, memory64 };
  }
  skipValtype() {
    const t = this.byte();
    if (t === 0x63 || t === 0x64) this.skipLeb();
  }
  skipConstExpr() {
    for (;;) {
      const op = this.byte();
      if (op === 0x0b) return;
      if (op === 0x41 || op === 0x42) this.skipLeb();
      else if (op === 0x43) this.pos += 4;
      else if (op === 0x44) this.pos += 8;
      else if (op === 0x23 || op === 0xd2) this.u32();
      else if (op === 0xd0) this.skipLeb();
      else if (op === 0xfd) {
        const sub = this.u32();
        if (sub === 0x0c) this.pos += 16;
      } else if (op === 0xfb) {
        this.u32();
      }
    }
  }
}

if (buf.length < 8 || buf[0] !== 0 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) {
  throw new Error('not a wasm binary');
}

const KINDS = ['func', 'table', 'memory', 'global', 'tag'];
const info = {
  file: path.basename(file),
  bytes: buf.length,
  sections: [],
  imports: [],
  importsByModule: {},
  exports: [],
  memory: null,
  globals: { imported: 0, defined: 0, mutableDefined: 0, total: 0 },
  functions: { imported: 0, defined: 0, total: 0 },
  dataSegments: { total: 0, active: 0, passive: 0, totalPayloadBytes: 0 },
  top5Functions: [],
  customSections: [],
  targetFeatures: [],
  producers: {},
};

const funcSizes = [];
const funcNames = new Map();

const top = new Reader(buf, 8);
while (top.pos < buf.length) {
  const id = top.byte();
  const size = top.u32();
  const start = top.pos;
  const end = start + size;
  top.pos = end;
  const r = new Reader(buf, start, end);

  if (id === 0) {
    const name = r.str();
    info.customSections.push({ name, bytes: size });
    if (name === 'target_features') {
      const n = r.u32();
      for (let i = 0; i < n; i++) {
        const prefix = String.fromCharCode(r.byte());
        const feat = r.str();
        info.targetFeatures.push(`${prefix}${feat}`);
      }
    } else if (name === 'producers') {
      const fields = r.u32();
      for (let i = 0; i < fields; i++) {
        const fname = r.str();
        const cnt = r.u32();
        const vals = [];
        for (let j = 0; j < cnt; j++) {
          const vname = r.str();
          const vver = r.str();
          vals.push(vver ? `${vname} ${vver}` : vname);
        }
        info.producers[fname] = vals;
      }
    } else if (name === 'name') {
      while (r.pos < r.end) {
        const subId = r.byte();
        const subSize = r.u32();
        const subEnd = r.pos + subSize;
        if (subId === 1) {
          const sr = new Reader(buf, r.pos, subEnd);
          const n = sr.u32();
          for (let i = 0; i < n; i++) {
            const idx = sr.u32();
            const fn = sr.str();
            funcNames.set(idx, fn);
          }
        }
        r.pos = subEnd;
      }
    }
    continue;
  }

  info.sections.push({ id, bytes: size });
  switch (id) {
    case 2: {
      // Import
      const n = r.u32();
      for (let i = 0; i < n; i++) {
        const mod = r.str();
        const name = r.str();
        const kindId = r.byte();
        const kind = KINDS[kindId] ?? `kind_${kindId}`;
        if (kindId === 0) {
          r.u32();
          info.functions.imported++;
        } else if (kindId === 1) {
          r.skipValtype();
          r.limits();
        } else if (kindId === 2) {
          const lim = r.limits();
          info.memory = { ...lim, imported: true, importModule: mod, importName: name };
        } else if (kindId === 3) {
          r.skipValtype();
          r.byte();
          info.globals.imported++;
        } else if (kindId === 4) {
          r.byte();
          r.u32();
        }
        info.imports.push({ module: mod, name, kind });
        (info.importsByModule[mod] ??= []).push({ name, kind });
      }
      break;
    }
    case 3: {
      // Function
      const n = r.u32();
      info.functions.defined = n;
      break;
    }
    case 5: {
      // Memory
      const n = r.u32();
      if (n > 0) {
        const lim = r.limits();
        info.memory = { ...lim, imported: false, count: n };
      }
      break;
    }
    case 6: {
      // Global
      const n = r.u32();
      info.globals.defined = n;
      for (let i = 0; i < n; i++) {
        r.skipValtype();
        const mut = r.byte();
        if (mut) info.globals.mutableDefined++;
        r.skipConstExpr();
      }
      break;
    }
    case 7: {
      // Export
      const n = r.u32();
      for (let i = 0; i < n; i++) {
        const name = r.str();
        const kindId = r.byte();
        const index = r.u32();
        info.exports.push({ name, kind: KINDS[kindId] ?? `kind_${kindId}`, index });
      }
      break;
    }
    case 10: {
      // Code
      const n = r.u32();
      for (let i = 0; i < n; i++) {
        const bodySize = r.u32();
        funcSizes.push({ defIndex: i, funcIndex: info.functions.imported + i, bytes: bodySize });
        r.pos += bodySize;
      }
      break;
    }
    case 11: {
      // Data
      const n = r.u32();
      info.dataSegments.total = n;
      for (let i = 0; i < n; i++) {
        const flags = r.u32();
        if (flags === 0) {
          info.dataSegments.active++;
          r.skipConstExpr();
        } else if (flags === 1) {
          info.dataSegments.passive++;
        } else if (flags === 2) {
          info.dataSegments.active++;
          r.u32(); // memidx
          r.skipConstExpr();
        } else {
          throw new Error(`unknown data segment flags ${flags}`);
        }
        const len = r.u32();
        info.dataSegments.totalPayloadBytes += len;
        r.pos += len;
      }
      break;
    }
  }
}

info.globals.total = info.globals.imported + info.globals.defined;
info.functions.total = info.functions.imported + info.functions.defined;

funcSizes.sort((a, b) => b.bytes - a.bytes);
info.top5Functions = funcSizes.slice(0, 5).map((f) => ({
  funcIndex: f.funcIndex,
  name: funcNames.get(f.funcIndex) ?? '(unnamed)',
  bytes: f.bytes,
}));

// Cross-check with WebAssembly.Module API
const wm = new WebAssembly.Module(buf);
const apiImports = WebAssembly.Module.imports(wm);
const apiExports = WebAssembly.Module.exports(wm);
info.apiCheck = {
  importsMatch: apiImports.length === info.imports.length,
  exportsMatch: apiExports.length === info.exports.length,
};

if (asJson) {
  console.log(JSON.stringify(info, null, 2));
} else {
  console.log(`=== ${info.file} (${info.bytes.toLocaleString()} bytes) ===`);
  console.log(`Imports (${info.imports.length}, apiMatch=${info.apiCheck.importsMatch}):`);
  for (const [mod, items] of Object.entries(info.importsByModule)) {
    console.log(`  module "${mod}" (${items.length}): ${items.map((x) => `${x.name}[${x.kind}]`).join(', ')}`);
  }
  console.log(`Exports (${info.exports.length}, apiMatch=${info.apiCheck.exportsMatch}):`);
  console.log(`  ${info.exports.map((x) => `${x.name}[${x.kind}#${x.index}]`).join(', ')}`);
  console.log(`Memory:`, info.memory);
  console.log(`Globals:`, info.globals);
  console.log(`Functions:`, info.functions);
  console.log(`Data segments:`, info.dataSegments);
  console.log(`Top 5 largest functions:`);
  for (const f of info.top5Functions) {
    console.log(`  #${f.funcIndex} ${f.bytes} B  ${f.name}`);
  }
  console.log(`target_features (${info.targetFeatures.length}): ${info.targetFeatures.join(', ') || '(none)'}`);
  console.log(`producers:`, info.producers);
  console.log(`Custom sections:`, info.customSections.map((c) => `${c.name}(${c.bytes}B)`).join(', '));
}
