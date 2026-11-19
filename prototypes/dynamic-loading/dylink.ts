// The dylink.0 section of a WebAssembly shared library (tool-conventions,
// DynamicLinking.md): how much memory and table space the library wants,
// which libraries it needs, its run path, which of its exports are
// thread-local and which imports are weak. Everything is bounds-checked:
// the file comes from the box, so a broken one must fail with a message.

export class DylinkError extends Error {}

export interface Dylink {
  memorySize: number;
  memoryAlign: number; // as a power of two
  tableSize: number;
  tableAlign: number;
  needed: string[];
  runPath: string[];
  /** Exports that are thread-local (WASM_SYM_TLS): their value is an offset from the library's __tls_base. */
  tlsExports: Set<string>;
  /** Imports that are weak ("module.field"): missing is fine, their address is 0. */
  weakImports: Set<string>;
}

const SYM_BINDING_WEAK = 1;
const SYM_TLS = 0x100;
/** Reasonable bounds: a library asks for no more than this (the process memory is at most 4 GiB). */
export const MAX_LIB_MEMORY = 1 << 30;
export const MAX_LIB_TABLE = 1 << 20;

class R {
  readonly b: Uint8Array;
  readonly end: number;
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
  u32(): number {
    let r = 0;
    for (let shift = 0; ; shift += 7) {
      if (shift > 28) throw new DylinkError('bad LEB128 in dylink.0');
      const x = this.byte();
      r += (x & 0x7f) * 2 ** shift;
      if (!(x & 0x80)) return r;
    }
  }
  str(): string {
    const n = this.u32();
    if (this.pos + n > this.end) throw new DylinkError('string out of bounds in dylink.0');
    const s = new TextDecoder('utf-8', { fatal: true }).decode(this.b.subarray(this.pos, this.pos + n));
    this.pos += n;
    return s;
  }
}

/** Parses the first section of `bytes`, which must be the custom section dylink.0. */
export function parseDylink(bytes: Uint8Array): Dylink {
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new DylinkError('not a WebAssembly module');
  }
  if (bytes[4] !== 1 || bytes[5] || bytes[6] || bytes[7]) throw new DylinkError('unsupported WebAssembly version');
  const head = new R(bytes, 8, bytes.length);
  if (head.byte() !== 0) throw new DylinkError('not a shared library (no dylink.0 section)');
  const size = head.u32();
  const end = head.pos + size;
  if (end > bytes.length) throw new DylinkError('truncated dylink.0 section');
  const r = new R(bytes, head.pos, end);
  if (r.str() !== 'dylink.0') throw new DylinkError('not a shared library (no dylink.0 section)');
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
  while (r.pos < end) {
    const type = r.byte();
    const len = r.u32();
    const subEnd = r.pos + len;
    if (subEnd > end) throw new DylinkError('dylink.0 subsection out of bounds');
    const s = new R(bytes, r.pos, subEnd);
    switch (type) {
      case 1: // WASM_DYLINK_MEM_INFO
        d.memorySize = s.u32();
        d.memoryAlign = s.u32();
        d.tableSize = s.u32();
        d.tableAlign = s.u32();
        break;
      case 2: // WASM_DYLINK_NEEDED
        for (let n = s.u32(); n > 0; n--) d.needed.push(s.str());
        break;
      case 3: // WASM_DYLINK_EXPORT_INFO
        for (let n = s.u32(); n > 0; n--) {
          const name = s.str();
          if (s.u32() & SYM_TLS) d.tlsExports.add(name);
        }
        break;
      case 4: // WASM_DYLINK_IMPORT_INFO
        for (let n = s.u32(); n > 0; n--) {
          const module = s.str();
          const field = s.str();
          if (s.u32() & SYM_BINDING_WEAK) d.weakImports.add(`${module}.${field}`);
        }
        break;
      case 5: // WASM_DYLINK_RUNTIME_PATH
        for (let n = s.u32(); n > 0; n--) d.runPath.push(s.str());
        break;
      default: // unknown subsections are skipped, as the convention allows
        break;
    }
    r.pos = subEnd;
  }
  if (d.memorySize > MAX_LIB_MEMORY) throw new DylinkError(`asks for ${d.memorySize} bytes of memory`);
  if (d.tableSize > MAX_LIB_TABLE) throw new DylinkError(`asks for ${d.tableSize} table slots`);
  if (d.memoryAlign > 16 || d.tableAlign > 16) throw new DylinkError('alignment out of range');
  return d;
}
