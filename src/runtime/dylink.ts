// The dylink.0 section of a WebAssembly shared library (a side module; the
// WebAssembly tool-conventions, DynamicLinking.md): how much memory and table
// space the library wants, which libraries it needs, its run path, which of
// its exports are thread-local and which of its imports are weak.
//
// The file comes from the box: every length, count and LEB128 is checked
// against the section's end, so a broken file fails with a message instead
// of reading past it. Everything else in the module is the engine's to
// validate (WebAssembly.Module).

export class DylinkError extends Error {}

export interface Dylink {
  memorySize: number;
  /** As a power of two. */
  memoryAlign: number;
  tableSize: number;
  tableAlign: number;
  needed: string[];
  runPath: string[];
  /** Exports that are thread-local (WASM_SYM_TLS): their value is an offset from the library's __tls_base. */
  tlsExports: Set<string>;
  /** Imports that are weak ("module.field"): one nobody defines is 0. */
  weakImports: Set<string>;
}

const WASM_DYLINK_MEM_INFO = 1;
const WASM_DYLINK_NEEDED = 2;
const WASM_DYLINK_EXPORT_INFO = 3;
const WASM_DYLINK_IMPORT_INFO = 4;
const WASM_DYLINK_RUNTIME_PATH = 5;
const SYM_BINDING_WEAK = 1;
const SYM_TLS = 0x100;

/** At most this much memory for a library's data (a process has at most 4 GiB). */
export const MAX_LIB_MEMORY = 1 << 30;
/** At most this many function-table slots of its own. */
export const MAX_LIB_TABLE = 1 << 20;
/** Alignments up to 2^16. */
export const MAX_LIB_ALIGN = 16;
/** Libraries a library may name as needed (the registry has room for 15 per entry: h5box_dl.h). */
export const MAX_NEEDED = 15;
/** Run-path entries, and names: a library's strings are paths. */
const MAX_RUN_PATH = 64;
const MAX_STRING = 4096;

const DYLINK = 'dylink.0';

class Reader {
  private readonly b: Uint8Array;
  private readonly end: number;
  pos: number;
  constructor(b: Uint8Array, pos: number, end: number) {
    this.b = b;
    this.pos = pos;
    this.end = end;
  }
  byte(): number {
    if (this.pos >= this.end) throw new DylinkError('truncated dylink.0 section');
    return this.b[this.pos++];
  }
  /** An unsigned LEB128 of at most 32 bits. */
  u32(): number {
    let r = 0;
    for (let shift = 0; ; shift += 7) {
      const x = this.byte();
      if (shift === 28 && x > 0x0f) throw new DylinkError('bad LEB128 in dylink.0');
      r += (x & 0x7f) * 2 ** shift;
      if (!(x & 0x80)) return r;
    }
  }
  str(): string {
    const n = this.u32();
    if (n > MAX_STRING || n > this.end - this.pos) throw new DylinkError('string out of bounds in dylink.0');
    let s: string;
    try {
      s = new TextDecoder('utf-8', { fatal: true }).decode(this.b.subarray(this.pos, this.pos + n));
    } catch {
      throw new DylinkError('a name in dylink.0 is not UTF-8');
    }
    this.pos += n;
    return s;
  }
  count(max: number, what: string): number {
    const n = this.u32();
    if (n > max) throw new DylinkError(`dylink.0 lists ${n} ${what} (at most ${max})`);
    return n;
  }
}

/**
 * Parses the first section of a whole module, which a shared library must
 * begin with: the custom section dylink.0.
 */
export function parseDylink(bytes: Uint8Array): Dylink {
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new DylinkError('not a WebAssembly module');
  }
  if (bytes[4] !== 1 || bytes[5] || bytes[6] || bytes[7]) throw new DylinkError('unsupported WebAssembly version');
  const head = new Reader(bytes, 8, bytes.length);
  if (head.pos >= bytes.length || head.byte() !== 0) throw new DylinkError('not a shared library (no dylink.0 section)');
  let size: number;
  try {
    size = head.u32();
  } catch {
    throw new DylinkError('not a shared library (no dylink.0 section)');
  }
  if (size > bytes.length - head.pos) throw new DylinkError('truncated dylink.0 section');
  const end = head.pos + size;
  const name = new Reader(bytes, head.pos, end);
  let s: string;
  try {
    s = name.str();
  } catch {
    throw new DylinkError('not a shared library (no dylink.0 section)');
  }
  if (s !== DYLINK) throw new DylinkError('not a shared library (no dylink.0 section)');
  return parseSubsections(bytes, name.pos, end);
}

/** Parses the content of a dylink.0 section (after its name), as WebAssembly.Module.customSections gives it. */
export function parseDylinkSection(payload: Uint8Array): Dylink {
  return parseSubsections(payload, 0, payload.length);
}

function parseSubsections(bytes: Uint8Array, start: number, end: number): Dylink {
  const d: Dylink = {
    memorySize: 0,
    memoryAlign: 0,
    tableSize: 0,
    tableAlign: 0,
    needed: [],
    runPath: [],
    tlsExports: new Set(),
    weakImports: new Set(),
  };
  const r = new Reader(bytes, start, end);
  while (r.pos < end) {
    const type = r.byte();
    const len = r.u32();
    if (len > end - r.pos) throw new DylinkError('dylink.0 subsection out of bounds');
    const subEnd = r.pos + len;
    const s = new Reader(bytes, r.pos, subEnd);
    switch (type) {
      case WASM_DYLINK_MEM_INFO:
        d.memorySize = s.u32();
        d.memoryAlign = s.u32();
        d.tableSize = s.u32();
        d.tableAlign = s.u32();
        break;
      case WASM_DYLINK_NEEDED:
        for (let n = s.count(MAX_NEEDED, 'needed libraries'); n > 0; n--) d.needed.push(s.str());
        break;
      case WASM_DYLINK_EXPORT_INFO:
        for (let n = s.u32(); n > 0; n--) {
          const name = s.str();
          if (s.u32() & SYM_TLS) d.tlsExports.add(name);
        }
        break;
      case WASM_DYLINK_IMPORT_INFO:
        for (let n = s.u32(); n > 0; n--) {
          const module = s.str();
          const field = s.str();
          if (s.u32() & SYM_BINDING_WEAK) d.weakImports.add(`${module}.${field}`);
        }
        break;
      case WASM_DYLINK_RUNTIME_PATH:
        for (let n = s.count(MAX_RUN_PATH, 'run-path entries'); n > 0; n--) d.runPath.push(s.str());
        break;
      default: // unknown subsections are skipped, as the convention allows
        break;
    }
    r.pos = subEnd;
  }
  if (d.memorySize > MAX_LIB_MEMORY) throw new DylinkError(`asks for ${d.memorySize} bytes of memory`);
  if (d.tableSize > MAX_LIB_TABLE) throw new DylinkError(`asks for ${d.tableSize} table slots`);
  if (d.memoryAlign > MAX_LIB_ALIGN || d.tableAlign > MAX_LIB_ALIGN) throw new DylinkError('alignment out of range');
  return d;
}
