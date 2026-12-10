// A small WebAssembly binary reader and rewriter.
//
// The kernel needs to know a few things about an executable before it can run
// it (which ABI it targets, how much memory it wants), and it needs every
// program in a shape it can manage:
//
//  * linear memory is *imported* and *shared*, so the kernel creates and owns
//    it: that is what makes fork() (copy the memory), threads (several
//    instances on one memory) and mmap() (kernel-driven growth) possible;
//  * the function table and all mutable globals are exported, so signal
//    handlers can be invoked and a forked child can be given the parent's
//    stack pointer and TLS base.
//
// Only the module's interface sections are touched; code is never modified.

export const VAL_I32 = 0x7f;
export const VAL_I64 = 0x7e;
export const VAL_F32 = 0x7d;
export const VAL_F64 = 0x7c;

export type ImportKind = 'func' | 'table' | 'memory' | 'global' | 'tag';

export interface WasmImport {
  module: string;
  name: string;
  kind: ImportKind;
  /** For functions: index into `types`. */
  typeIndex?: number;
}

export interface WasmExport {
  name: string;
  kind: ImportKind;
  index: number;
}

export interface WasmFuncType {
  params: number[];
  results: number[];
}

export interface WasmMemory {
  initial: number;
  maximum: number | null;
  shared: boolean;
  imported: boolean;
  importModule?: string;
  importName?: string;
}

export interface WasmGlobal {
  index: number;
  valtype: number;
  mutable: boolean;
  imported: boolean;
}

export interface WasmInfo {
  types: WasmFuncType[];
  imports: WasmImport[];
  exports: WasmExport[];
  memory: WasmMemory | null;
  globals: WasmGlobal[];
  tableCount: number;
  hasStart: boolean;
  /** Active data segments are re-applied on every instantiation. */
  hasActiveData: boolean;
  /** Declares or imports exception tags: it may throw and catch WebAssembly exceptions. */
  exceptions: boolean;
}

interface Section {
  id: number;
  /** Payload range. */
  start: number;
  end: number;
  /** Start of the section header (the id byte). */
  headerStart: number;
}

export class WasmFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WasmFormatError';
  }
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

// V8's own WebAssembly module limits (v8/src/wasm/wasm-limits.h): reject oversize
// sections before decoding or rewriting on the kernel thread.
const MAX_TYPES = 1_000_000;
const MAX_PARAMS = 1_000;
const MAX_RESULTS = 1_000;
const MAX_IMPORTS = 100_000;
const MAX_FUNCTIONS = 1_000_000;
const MAX_TABLES = 100_000;
const MAX_GLOBALS = 1_000_000;
const MAX_EXPORTS = 100_000;
const MAX_ELEMENTS = 100_000;
const MAX_DATA_SEGMENTS = 100_000;
const MAX_TAGS = 1_000_000;

function checkLimit(kind: string, n: number, max: number): void {
  if (n > max) throw new WasmFormatError(`${kind} count ${n} exceeds limit ${max}`);
}

class Reader {
  readonly buf: Uint8Array;
  readonly end: number;
  pos: number;

  constructor(buf: Uint8Array, pos = 0, end = buf.length) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
  }

  byte(): number {
    if (this.pos >= this.end) throw new WasmFormatError('unexpected end of module');
    return this.buf[this.pos++];
  }

  u32(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = this.byte();
      result += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) break;
      shift += 7;
      if (shift > 28) throw new WasmFormatError('LEB128 too long');
    }
    return result;
  }

  /** Skips a signed LEB128 of any width. */
  skipLeb(): void {
    while (this.byte() & 0x80);
  }

  name(): string {
    const len = this.u32();
    const start = this.pos;
    this.pos += len;
    if (this.pos > this.end) throw new WasmFormatError('name out of bounds');
    if (len > 64) return textDecoder.decode(this.buf.slice(start, this.pos));
    let s = '';
    let ascii = true;
    for (let i = start; i < this.pos; i++) {
      const c = this.buf[i];
      if (c >= 0x80) {
        ascii = false;
        break;
      }
      s += String.fromCharCode(c);
    }
    return ascii ? s : textDecoder.decode(this.buf.slice(start, this.pos));
  }

  limits(): { flags: number; initial: number; maximum: number | null } {
    const flags = this.byte();
    const initial = this.u32();
    const maximum = flags & 1 ? this.u32() : null;
    return { flags, initial, maximum };
  }

  /** Skips a value type, including multi-byte reference types. */
  valtype(): number {
    const t = this.byte();
    if (t === 0x63 || t === 0x64) this.skipLeb(); // (ref null? heaptype)
    return t;
  }

  /** Skips a constant expression up to and including its `end`. */
  constExpr(): void {
    for (;;) {
      const op = this.byte();
      switch (op) {
        case 0x0b:
          return;
        case 0x41: // i32.const
        case 0x42: // i64.const
          this.skipLeb();
          break;
        case 0x43:
          this.pos += 4;
          break;
        case 0x44:
          this.pos += 8;
          break;
        case 0x23: // global.get
        case 0xd2: // ref.func
          this.u32();
          break;
        case 0xd0: // ref.null
          this.skipLeb();
          break;
        case 0x6a: case 0x6b: case 0x6c: // i32 add/sub/mul
        case 0x7c: case 0x7d: case 0x7e: // i64 add/sub/mul
          break;
        case 0xfd: {
          const sub = this.u32();
          if (sub === 0x0c) this.pos += 16; // v128.const
          break;
        }
        case 0xfb:
          this.u32();
          break;
        default:
          throw new WasmFormatError(`unsupported opcode 0x${op.toString(16)} in constant expression`);
      }
    }
  }
}

const KINDS: ImportKind[] = ['func', 'table', 'memory', 'global', 'tag'];

function readSections(buf: Uint8Array): Section[] {
  if (buf.length < 8 || buf[0] !== 0 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) {
    throw new WasmFormatError('not a WebAssembly module');
  }
  const out: Section[] = [];
  const r = new Reader(buf, 8);
  while (r.pos < buf.length) {
    const headerStart = r.pos;
    const id = r.byte();
    const size = r.u32();
    const start = r.pos;
    const end = start + size;
    if (end > buf.length) throw new WasmFormatError('section out of bounds');
    out.push({ id, start, end, headerStart });
    r.pos = end;
  }
  return out;
}

export function isWasm(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d;
}

/**
 * Import names that would reach an object's prototype where imports are kept by name (the runtime's import
 * objects are without one; a module that names them is refused all the same).
 */
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function parseWasm(buf: Uint8Array): WasmInfo {
  return parseWasmSections(buf).info;
}

function parseWasmSections(buf: Uint8Array): { info: WasmInfo; sections: Section[] } {
  const info: WasmInfo = {
    types: [],
    imports: [],
    exports: [],
    memory: null,
    globals: [],
    tableCount: 0,
    hasStart: false,
    hasActiveData: false,
    exceptions: false,
  };
  const sections = readSections(buf);
  const seen = new Set<number>();
  let importedGlobals = 0;
  for (const s of sections) {
    if (s.id !== 0) {
      if (seen.has(s.id)) throw new WasmFormatError(`duplicate section ${s.id}`);
      seen.add(s.id);
    }
    const r = new Reader(buf, s.start, s.end);
    switch (s.id) {
      case 1: {
        const n = r.u32();
        checkLimit('types', n, MAX_TYPES);
        for (let i = 0; i < n; i++) {
          const form = r.byte();
          if (form !== 0x60) {
            // GC-style type sections are not needed for our purposes.
            info.types.length = 0;
            break;
          }
          const np = r.u32();
          checkLimit('params', np, MAX_PARAMS);
          const params: number[] = [];
          for (let k = np; k > 0; k--) params.push(r.valtype());
          const nr = r.u32();
          checkLimit('results', nr, MAX_RESULTS);
          const results: number[] = [];
          for (let k = nr; k > 0; k--) results.push(r.valtype());
          info.types.push({ params, results });
        }
        break;
      }
      case 2: {
        const n = r.u32();
        checkLimit('imports', n, MAX_IMPORTS);
        for (let i = 0; i < n; i++) {
          const module = r.name();
          const name = r.name();
          if (PROTO_KEYS.has(module) || PROTO_KEYS.has(name)) throw new WasmFormatError(`import ${module}.${name}: not a name an import may have`);
          const kind = r.byte();
          const imp: WasmImport = { module, name, kind: KINDS[kind] };
          if (kind === 0) imp.typeIndex = r.u32();
          else if (kind === 1) {
            r.valtype();
            r.limits();
            info.tableCount++;
          } else if (kind === 2) {
            const l = r.limits();
            if (info.memory) throw new WasmFormatError('more than one memory');
            info.memory = {
              initial: l.initial,
              maximum: l.maximum,
              shared: (l.flags & 2) !== 0,
              imported: true,
              importModule: module,
              importName: name,
            };
          } else if (kind === 3) {
            const valtype = r.valtype();
            const mutable = r.byte() === 1;
            info.globals.push({ index: importedGlobals++, valtype, mutable, imported: true });
          } else if (kind === 4) {
            r.byte();
            r.u32();
            info.exceptions = true;
          } else throw new WasmFormatError(`unknown import kind ${kind}`);
          info.imports.push(imp);
        }
        break;
      }
      case 3:
        checkLimit('functions', r.u32(), MAX_FUNCTIONS);
        break;
      case 4: {
        const n = r.u32();
        checkLimit('tables', info.tableCount + n, MAX_TABLES);
        info.tableCount += n;
        break;
      }
      case 5: {
        const n = r.u32();
        if (n > 1 || (n > 0 && info.memory)) throw new WasmFormatError('more than one memory');
        if (n > 0) {
          const l = r.limits();
          info.memory = { initial: l.initial, maximum: l.maximum, shared: (l.flags & 2) !== 0, imported: false };
        }
        break;
      }
      case 6: {
        const n = r.u32();
        checkLimit('globals', importedGlobals + n, MAX_GLOBALS);
        for (let i = 0; i < n; i++) {
          const valtype = r.valtype();
          const mutable = r.byte() === 1;
          r.constExpr();
          info.globals.push({ index: importedGlobals + i, valtype, mutable, imported: false });
        }
        break;
      }
      case 7: {
        const n = r.u32();
        checkLimit('exports', n, MAX_EXPORTS);
        for (let i = 0; i < n; i++) {
          const name = r.name();
          const kind = r.byte();
          const index = r.u32();
          info.exports.push({ name, kind: KINDS[kind], index });
        }
        break;
      }
      case 8:
        info.hasStart = true;
        break;
      case 9:
        checkLimit('element segments', r.u32(), MAX_ELEMENTS);
        break;
      case 10:
        checkLimit('functions', r.u32(), MAX_FUNCTIONS);
        break;
      case 12:
        checkLimit('data segments', r.u32(), MAX_DATA_SEGMENTS);
        break;
      case 13:
        checkLimit('tags', r.u32(), MAX_TAGS);
        info.exceptions = true;
        break;
      case 11: {
        const n = r.u32();
        checkLimit('data segments', n, MAX_DATA_SEGMENTS);
        for (let i = 0; i < n; i++) {
          const flag = r.u32();
          if (flag === 1) {
            // passive
          } else {
            info.hasActiveData = true;
            break;
          }
          const len = r.u32();
          r.pos += len;
          if (r.pos > s.end) throw new WasmFormatError('data segment out of bounds');
        }
        break;
      }
      default:
        break;
    }
  }
  return { info, sections };
}

// --- rewriting ---------------------------------------------------------------

function leb(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
}

function nameBytes(s: string): number[] {
  const enc = textEncoder.encode(s);
  return [...leb(enc.length), ...enc];
}

function exportEntry(name: string, kind: number, index: number): Uint8Array {
  const enc = textEncoder.encode(name);
  const len = leb(enc.length);
  const idx = leb(index);
  const out = new Uint8Array(len.length + enc.length + 1 + idx.length);
  out.set(len, 0);
  out.set(enc, len.length);
  out[len.length + enc.length] = kind;
  out.set(idx, len.length + enc.length + 1);
  return out;
}

function section(id: number, payload: Uint8Array | number[]): Uint8Array {
  const body = payload instanceof Uint8Array ? payload : Uint8Array.from(payload);
  const head = [id, ...leb(body.length)];
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export const MEMORY_IMPORT_MODULE = 'env';
export const MEMORY_IMPORT_NAME = 'memory';
export const TABLE_EXPORT = '__indirect_function_table';
export const GLOBAL_EXPORT_PREFIX = '__h5box_global_';
// --- signal poll (begin) ---
/**
 * Imports that tools/prepare-wasm.mjs adds so that signals reach a thread
 * that makes no system calls: at every loop header the program atomically
 * loads the byte whose address is the immutable i32 global `signal_word`,
 * and calls `signal_poll` (no parameters, no results) only if it is non-zero.
 */
export const SIGNAL_POLL_MODULE = 'h5box';
export const SIGNAL_WORD_IMPORT = 'signal_word';
export const SIGNAL_POLL_IMPORT = 'signal_poll';
// --- signal poll (end) ---
/** The import modules of WASI preview1: a program that imports from one, and nothing from `wali`, is a WASI program. */
export const WASI_MODULES = ['wasi_snapshot_preview1'];
/**
 * wasi-threads: a WASI program starts a thread with the import `wasi`.`thread-spawn` (its argument; the thread's
 * id comes back, or a negative number), and each thread is an instance of the module on the same memory that
 * runs the export wasi_thread_start(tid, argument).
 */
export const WASI_THREADS_MODULE = 'wasi';
export const WASI_THREAD_SPAWN = 'thread-spawn';
export const WASI_THREAD_START = 'wasi_thread_start';
/**
 * What the threads of a WASI program share besides its memory (runtime/wasi.ts), which the kernel gives each WASI
 * image with every thread it starts: a word for the preopened directories, then two for each descriptor below
 * WASI_FDS, the rights taken from it.
 */
export const WASI_FDS = 4096;
export const WASI_SHARED_BYTES = 4 * (1 + 2 * WASI_FDS);
const DEFAULT_MAX_PAGES = 32768; // 2 GiB

export interface PreparedModule {
  bytes: Uint8Array;
  info: WasmInfo;
  /** Export name of every mutable global, indexed by global index. */
  globalExports: { index: number; name: string; valtype: number }[];
  /** Export name of the function table, if the module has one. */
  tableExport: string | null;
}

/** Bytes copied per chunk before checking the slice budget in concatAsync(). */
const COPY_SLICE_BYTES = 4 << 20;
const COPY_SLICE_MS = 6;

interface PreparedParts {
  parts: Uint8Array[];
  info: WasmInfo;
  globalExports: PreparedModule['globalExports'];
  tableExport: string | null;
}

function prepareModuleParts(input: Uint8Array): PreparedParts {
  const { info, sections } = parseWasmSections(input);
  if (!info.memory) throw new WasmFormatError('module has no linear memory');

  const mem = info.memory;
  if (!mem.imported) checkLimit('imports', info.imports.length + 1, MAX_IMPORTS);
  const maxPages = Math.min(mem.maximum ?? DEFAULT_MAX_PAGES, 65536);
  const limitBytes = [0x03, ...leb(mem.initial), ...leb(maxPages)]; // has-max | shared
  const memoryImport = [...nameBytes(MEMORY_IMPORT_MODULE), ...nameBytes(MEMORY_IMPORT_NAME), 0x02, ...limitBytes];

  // Index existing exports once so global lookup is O(1) instead of O(globals × exports).
  const have = new Set<string>();
  const exportedGlobals = new Map<number, string>();
  let tableExport: string | null = null;
  for (const e of info.exports) {
    have.add(e.name);
    if (e.kind === 'table' && e.index === 0 && tableExport === null) tableExport = e.name;
    else if (e.kind === 'global' && !exportedGlobals.has(e.index)) exportedGlobals.set(e.index, e.name);
  }
  const extraExports: Uint8Array[] = [];
  const addedExports: WasmExport[] = [];
  if (tableExport === null && info.tableCount > 0) {
    tableExport = TABLE_EXPORT;
    if (!have.has(tableExport)) {
      checkLimit('exports', info.exports.length + extraExports.length + 1, MAX_EXPORTS);
      extraExports.push(exportEntry(tableExport, 0x01, 0));
      addedExports.push({ name: tableExport, kind: 'table', index: 0 });
    }
  }
  const globalExports: PreparedModule['globalExports'] = [];
  for (const g of info.globals) {
    if (!g.mutable || g.imported) continue;
    const existing = exportedGlobals.get(g.index);
    if (existing !== undefined) {
      globalExports.push({ index: g.index, name: existing, valtype: g.valtype });
      continue;
    }
    checkLimit('exports', info.exports.length + extraExports.length + 1, MAX_EXPORTS);
    const name = GLOBAL_EXPORT_PREFIX + g.index;
    globalExports.push({ index: g.index, name, valtype: g.valtype });
    extraExports.push(exportEntry(name, 0x03, g.index));
    addedExports.push({ name, kind: 'global', index: g.index });
  }

  // Fast path: when input is backed by a plain (non-resizable) ArrayBuffer (WebIDL BufferSource rejects SharedArrayBuffer
  // and resizable ArrayBuffer in strict engines), memory is already a shared import within the 4 GiB cap (with no local
  // memory section), and the table and every mutable global are already exported, no binary rewrite or copy is needed.
  if (
    input.buffer instanceof ArrayBuffer &&
    !input.buffer.resizable &&
    mem.imported &&
    mem.shared &&
    mem.maximum !== null &&
    mem.maximum === maxPages &&
    extraExports.length === 0 &&
    !sections.some((s) => s.id === 5)
  ) {
    return { parts: [input], info, globalExports, tableExport };
  }

  const parts: Uint8Array[] = [input.subarray(0, 8)];
  const hasImportSection = sections.some((s) => s.id === 2);
  const hasExportSection = sections.some((s) => s.id === 7);
  let importDone = hasImportSection;
  let exportDone = hasExportSection;
  // Sections that must come after the import / export section respectively.
  const afterImport = new Set([3, 4, 5, 13, 6, 7, 8, 9, 12, 10, 11]);
  const afterExport = new Set([8, 9, 12, 10, 11]);

  for (const s of sections) {
    if (!importDone && afterImport.has(s.id)) {
      parts.push(section(2, mem.imported ? [0] : [...leb(1), ...memoryImport]));
      importDone = true;
    }
    if (!exportDone && afterExport.has(s.id)) {
      parts.push(section(7, concat([Uint8Array.from(leb(extraExports.length)), ...extraExports])));
      exportDone = true;
    }
    if (s.id === 2) {
      parts.push(rewriteImports(input, s, mem, memoryImport, limitBytes));
    } else if (s.id === 5 && !mem.imported) {
      // The memory definition moved to the import section.
      continue;
    } else if (s.id === 7) {
      const r = new Reader(input, s.start, s.end);
      const n = r.u32();
      const body = input.subarray(r.pos, s.end);
      const head = leb(n + extraExports.length);
      parts.push(section(7, concat([Uint8Array.from(head), body, ...extraExports])));
    } else {
      parts.push(input.subarray(s.headerStart, s.end));
    }
  }
  if (!importDone) parts.push(section(2, [...leb(1), ...memoryImport]));
  if (!exportDone) parts.push(section(7, concat([Uint8Array.from(leb(extraExports.length)), ...extraExports])));

  if (!mem.imported) info.imports.push({ module: MEMORY_IMPORT_MODULE, name: MEMORY_IMPORT_NAME, kind: 'memory' });
  info.memory = {
    initial: mem.initial,
    maximum: maxPages,
    shared: true,
    imported: true,
    importModule: mem.imported ? mem.importModule : MEMORY_IMPORT_MODULE,
    importName: mem.imported ? mem.importName : MEMORY_IMPORT_NAME,
  };
  for (const e of addedExports) info.exports.push(e);
  return { parts, info, globalExports, tableExport };
}

async function concatAsync(parts: Uint8Array[], yieldTurn: () => Promise<void>): Promise<Uint8Array> {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  let sliceStart = performance.now();
  for (const p of parts) {
    for (let pos = 0; pos < p.length; ) {
      const len = Math.min(COPY_SLICE_BYTES, p.length - pos);
      out.set(p.subarray(pos, pos + len), at);
      at += len;
      pos += len;
      if (at < total && performance.now() - sliceStart >= COPY_SLICE_MS) {
        await yieldTurn();
        sliceStart = performance.now();
      }
    }
  }
  return out;
}

/**
 * Normalises a module for execution: memory becomes a shared import, and the
 * table and mutable globals become reachable from the runtime. When `input` is
 * already normalised and backed by a non-resizable ArrayBuffer, `bytes` aliases
 * `input` without copying.
 */
export function prepareModule(input: Uint8Array): PreparedModule {
  const { parts, info, globalExports, tableExport } = prepareModuleParts(input);
  const bytes = parts.length === 1 && parts[0] === input ? input : concat(parts);
  return { bytes, info, globalExports, tableExport };
}

/**
 * Same as prepareModule(), but copies large section payloads in bounded slices,
 * yielding via `yieldTurn` between slices so the kernel thread stays responsive.
 * When already normalised and backed by a non-resizable ArrayBuffer, `bytes` aliases
 * `input` without copying. Caller must ensure `input` is not mutated while this promise is pending.
 */
export async function prepareModuleAsync(input: Uint8Array, yieldTurn: () => Promise<void>): Promise<PreparedModule> {
  const { parts, info, globalExports, tableExport } = prepareModuleParts(input);
  const bytes = parts.length === 1 && parts[0] === input ? input : await concatAsync(parts, yieldTurn);
  return { bytes, info, globalExports, tableExport };
}

function rewriteImports(
  input: Uint8Array,
  s: Section,
  mem: WasmMemory,
  memoryImport: number[],
  limitBytes: number[],
): Uint8Array {
  const r = new Reader(input, s.start, s.end);
  const n = r.u32();
  if (!mem.imported) {
    // Append the memory import; memory index 0 keeps its meaning.
    const body = input.subarray(r.pos, s.end);
    return section(2, concat([Uint8Array.from(leb(n + 1)), body, Uint8Array.from(memoryImport)]));
  }
  // The module already imports its memory: force the limits to shared + max.
  const chunks: Uint8Array[] = [Uint8Array.from(leb(n))];
  let copiedTo = r.pos;
  for (let i = 0; i < n; i++) {
    r.name();
    r.name();
    const kind = r.byte();
    if (kind === 0) r.u32();
    else if (kind === 1) {
      r.valtype();
      r.limits();
    } else if (kind === 2) {
      const limitsStart = r.pos;
      r.limits();
      chunks.push(input.subarray(copiedTo, limitsStart), Uint8Array.from(limitBytes));
      copiedTo = r.pos;
    } else if (kind === 3) {
      r.valtype();
      r.byte();
    } else if (kind === 4) {
      r.byte();
      r.u32();
    }
  }
  chunks.push(input.subarray(copiedTo, s.end));
  return section(2, concat(chunks));
}
