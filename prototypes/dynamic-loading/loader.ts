// A minimal dynamic loader for WebAssembly side modules (prototype, not on
// any product path): it loads a library built with `-fPIC -shared` (its
// dylink.0 section) into a running h5box process, the way the libc's
// dlopen() asks it to (h5box_dl.c in tools/toolchain/patches/wali-musl-dlopen.patch), and keeps every thread's instance and every
// forked child in step. docs/dynamic-loading.md has the design; worker.ts
// installs it into the process runtime.
//
// What it does for one library, in the thread that calls dlopen():
//   read the file (kernel calls), check dylink.0, load what it needs first,
//   get its memory from mmap (so it counts as the process's memory), give it
//   slots at the end of the function table, resolve its imports (the main
//   program's exports, libraries opened RTLD_GLOBAL, its own dependencies;
//   GOT.mem / GOT.func as globals), instantiate it (its start function
//   copies the data in, once per process: the segments are passive, guarded
//   by a flag in memory), set up this thread's TLS block, give every
//   exported function a table slot, write the entry into the registry, and
//   wait until every other thread of the process has the library too or is
//   inside a system call (it then loads it on the way out).
//
// Other threads, threads created later and forked children replay the
// registry: same file (size and hash checked), same memory and table base,
// the same deterministic table layout; no constructors, and for a forked
// child no data initialisation and no new TLS (the memory is a copy, the
// globals come from the parent).

import * as A from '../../src/shared/abi.ts';
import { MAX_IO_BYTES } from '../../src/shared/channel.ts';
import { E } from '../../src/shared/errno.ts';
import { K } from '../../src/shared/kcalls.ts';
import { createWaliSyscalls } from '../../src/runtime/wali/syscalls.ts';
import { VAL_I32, parseWasm, prepareModule, type WasmInfo } from '../../src/wasm/module.ts';
import { DylinkError, parseDylink, type Dylink } from './dylink.ts';

// --- the registry's layout (h5box_dl.h in wali-musl-dlopen.patch) -----------------------
const MAGIC = 0x6c643568;
const VERSION = 1;
const R_GEN = 8;
const R_ACK = 12;
const R_MAX_LIBS = 16;
const R_MAX_THREADS = 20;
/** pad[0]: the longest any thread's table has been (a failed load may have grown one): new libraries start past it. */
const R_TABLE_TOP = 24;
const R_THREADS = 32;
const T_SIZE = 16;
const T_TID = 0;
const T_IN_CALL = 4;
const T_GEN = 8;
const T_WORD = 12;
const MAX_THREADS = 64;
const MAX_LIBS = 64;
const R_LIBS = R_THREADS + T_SIZE * MAX_THREADS;
const L_SIZE = 112 + 256;
const L_KIND = 0;
const L_MODE = 4;
const L_SIZE_FIELD = 8;
const L_HASH = 12;
const L_MEMORY_BASE = 16;
const L_MEMORY_SIZE = 20;
const L_TABLE_BASE = 24;
const L_TABLE_END = 28;
const L_CTORS = 32;
const L_REFCOUNT = 40;
const L_NDEPS = 44;
const L_DEPS = 48;
const L_PATH = 112;
const MAX_DEPS = 15;
const PATH_MAX = 256;
const REGISTRY_BYTES = R_LIBS + L_SIZE * MAX_LIBS;
const KIND_MAIN = 1;
/** The runtime's setjmp/longjmp family (imports of module wali, or env when a toolchain renames them). */
const JMP = /^(_|sig)?setjmp$|^(_|sig)?longjmp$/;
const KIND_LIB = 2;
const RTLD_GLOBAL = 0x100;
/** The largest library file it reads. */
const MAX_FILE = 256 << 20;
/** How long dlopen() waits for the other threads before it gives up on them (ms). */
const SYNC_TIMEOUT_MS = 5000;

/** What the loader needs of the process runtime (src/runtime/process.ts; private members included). */
export interface Rt {
  mem: { memory: WebAssembly.Memory; u8: Uint8Array; i32: Int32Array; refresh(): void; cstr(p: number): string };
  sys: { call(n: number, ...args: unknown[]): unknown };
  tid: number;
  exports: Record<string, any>;
  table: WebAssembly.Table | null;
  spGlobal: WebAssembly.Global | null;
  asy: { get_state(): number } | null;
  image: { globalExports: { name: string }[] };
  signalWord: number;
  log(message: string): void;
  wrap(name: string, impl: (...a: number[]) => number, results: number[]): (...a: any[]) => unknown;
  setjmp(env: number, saveMask: boolean): number;
  longjmp(env: number, value: number): never;
  signalPoll(): void;
  tryMmap(len: number): number;
}

class LoadError extends Error {}

interface Lib {
  index: number;
  path: string;
  mode: number;
  dylink: Dylink;
  memoryBase: number;
  tableBase: number;
  tableEnd: number;
  exports: Record<string, any>;
  /** Mutable globals of the instance, in a fixed order: what fork carries over. */
  globals: WebAssembly.Global[];
  funcSlot: Map<string, number>;
  data: Map<string, number>;
  tls: Map<string, number>;
  tlsBase: number;
  deps: number[];
  /** Went through Asyncify (shares the main program's unwind state). */
  asyncify: boolean;
  /** Counts its frames in side_depth (no Asyncify: fork/setjmp must refuse while it is on the stack). */
  counted: boolean;
}

interface Compiled {
  module: WebAssembly.Module;
  dylink: Dylink;
  imports: WebAssembly.ModuleImportDescriptor[];
  exports: WebAssembly.ModuleExportDescriptor[];
  mutableGlobals: string[];
  /** Result types of the function imports ("module.name"), which the JS API does not tell. */
  results: Map<string, number[]>;
}

/** Compiled libraries of this worker, by size and hash: a thread or child that loads one again does not recompile. */
const compiled = new Map<string, Compiled>();

/** Names a library or the main program exports that are not symbols. */
function internal(name: string): boolean {
  return (
    name.startsWith('__h5box_') ||
    name.startsWith('asyncify_') ||
    name.startsWith('__asyncify_') ||
    name.startsWith('__wasm_') ||
    name === '__stack_pointer' ||
    name === '__tls_base' ||
    name === '__tls_size' ||
    name === '__tls_align' ||
    name === '__indirect_function_table' ||
    name === 'memory' ||
    name === '_start'
  );
}

function fnv1a(b: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193);
  return h >>> 0;
}

function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

export interface ForkDl {
  gen: number;
  globals: (number | bigint)[][];
  tls: number[];
}

export class Linker {
  readonly rt: Rt;
  /** Address of the registry, 0 if the program has none (it does not use dlopen). */
  reg = 0;
  /** Registry entries [0, gen) are loaded in this thread's instance. */
  gen = 0;
  /** Per-thread counter of frames of libraries without Asyncify (h5box.side_depth). */
  readonly sideDepth = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
  private slot = -1;
  private libs: Lib[] = [];
  private mainFn = new Map<unknown, number>();
  private mainExtra = new Map<string, number>();
  private mainData = new Map<string, number>();
  private mainFuncs: string[] = [];
  private err = '';
  private syncing = false;
  private wali: Record<string, unknown> | null = null;

  constructor(rt: Rt) {
    this.rt = rt;
  }

  // --- attaching to an instance ---------------------------------------------------------

  /**
   * Called when the main instance is ready: a new process ('start', 'exec'),
   * a new thread, or (after the memory copy) a forked child. Returns false
   * if the program has no registry (it cannot dlopen; nothing to do).
   */
  attach(kind: 'start' | 'thread' | 'fork', fork?: ForkDl): boolean {
    const g = this.rt.exports.__h5box_dl_registry;
    if (!(g instanceof WebAssembly.Global)) return false;
    const reg = g.value as number;
    const m = this.rt.mem;
    m.refresh();
    if (reg <= 0 || reg % 4 || reg + REGISTRY_BYTES > m.u8.length) return false;
    if (m.i32[reg >> 2] !== MAGIC || m.i32[(reg >> 2) + 1] !== VERSION) return false;
    if (m.i32[(reg + R_MAX_LIBS) >> 2] !== MAX_LIBS || m.i32[(reg + R_MAX_THREADS) >> 2] !== MAX_THREADS) return false;
    this.reg = reg;
    this.scanMain();
    if (kind === 'fork') {
      // Only the forking thread lives on in the child.
      for (let i = 0; i < MAX_THREADS; i++) Atomics.store(m.i32, this.t(i, T_TID), 0);
    }
    this.register();
    const target = this.committed();
    for (let i = 0; i < target; i++) this.replay(i, kind === 'fork' ? 'fork' : 'thread', fork);
    this.caughtUp(target);
    return true;
  }

  /** The main program's own table entries (before any library grows the table) and its data symbols. */
  private scanMain(): void {
    const t = this.rt.table;
    if (!t) throw new LoadError('the program has no function table');
    for (let i = 0; i < t.length; i++) {
      const f = t.get(i);
      if (f && !this.mainFn.has(f)) this.mainFn.set(f, i);
    }
    const mutable = new Set(this.rt.image.globalExports.map((g) => g.name));
    const funcs: string[] = [];
    for (const [name, v] of Object.entries(this.rt.exports)) {
      if (internal(name)) continue;
      if (typeof v === 'function') funcs.push(name);
      else if (v instanceof WebAssembly.Global && !mutable.has(name)) this.mainData.set(name, v.value as number);
    }
    this.mainFuncs = funcs.sort();
  }

  private register(): void {
    const m = this.rt.mem;
    for (let i = 0; i < MAX_THREADS; i++) {
      if (Atomics.compareExchange(m.i32, this.t(i, T_TID), 0, this.rt.tid) === 0) {
        this.slot = i;
        Atomics.store(m.i32, this.t(i, T_IN_CALL), 0);
        Atomics.store(m.i32, this.t(i, T_GEN), 0);
        Atomics.store(m.i32, this.t(i, T_WORD), this.rt.signalWord);
        return;
      }
    }
    throw new LoadError('more threads than the registry has room for');
  }

  /** The thread ends: its slot is free again. */
  detach(): void {
    if (this.reg && this.slot >= 0) Atomics.store(this.rt.mem.i32, this.t(this.slot, T_TID), 0);
    this.slot = -1;
  }

  private t(i: number, field: number): number {
    return (this.reg + R_THREADS + i * T_SIZE + field) >> 2;
  }
  private l(i: number, field: number): number {
    return (this.reg + R_LIBS + i * L_SIZE + field) >> 2;
  }
  private committed(): number {
    const n = Atomics.load(this.rt.mem.i32, (this.reg + R_GEN) >> 2);
    if (n < 0 || n > MAX_LIBS) throw new LoadError(`registry is corrupt (gen ${n})`);
    return n;
  }

  // --- the system-call boundary and the signal poll -----------------------------------

  /** Around every import: other threads' dlopen() count this thread as safe while it is inside one. */
  enterCall(): void {
    if (this.slot >= 0) Atomics.store(this.rt.mem.i32, this.t(this.slot, T_IN_CALL), 1);
  }

  leaveCall(): void {
    if (this.slot < 0) return;
    Atomics.store(this.rt.mem.i32, this.t(this.slot, T_IN_CALL), 0);
    this.catchUp();
  }

  /**
   * Leaving an import without returning to the program now (an exception
   * goes through, or Asyncify unwinds): the import that ends the rewind, or
   * the next one, catches up.
   */
  leaveCallQuietly(): void {
    if (this.slot >= 0) Atomics.store(this.rt.mem.i32, this.t(this.slot, T_IN_CALL), 0);
  }

  /** Loads what other threads have loaded since this one last looked. */
  catchUp(): void {
    if (this.slot < 0 || this.syncing) return;
    const asy = this.rt.asy;
    if (asy && asy.get_state() !== 0) return;
    const target = this.committed();
    if (target === this.gen) return;
    this.syncing = true;
    try {
      for (let i = this.gen; i < target; i++) this.replay(i, 'thread');
    } finally {
      this.syncing = false;
    }
    this.caughtUp(target);
  }

  private caughtUp(target: number): void {
    this.gen = target;
    const m = this.rt.mem;
    Atomics.store(m.i32, this.t(this.slot, T_GEN), target);
    Atomics.add(m.i32, (this.reg + R_ACK) >> 2, 1);
    Atomics.notify(m.i32, (this.reg + R_ACK) >> 2);
  }

  /**
   * After committing entries up to `target`: until every other thread has
   * them or is inside an import (it catches up before it returns to the
   * program), poke their signal words so that a thread that only computes
   * catches up at its next loop header.
   */
  private waitForThreads(target: number): void {
    const m = this.rt.mem;
    const deadline = performance.now() + SYNC_TIMEOUT_MS;
    for (;;) {
      const ack = Atomics.load(m.i32, (this.reg + R_ACK) >> 2);
      let behind = 0;
      for (let i = 0; i < MAX_THREADS; i++) {
        if (i === this.slot) continue;
        const tid = Atomics.load(m.i32, this.t(i, T_TID));
        if (!tid) continue;
        if (Atomics.load(m.i32, this.t(i, T_GEN)) >= target) continue;
        if (Atomics.load(m.i32, this.t(i, T_IN_CALL))) continue;
        behind++;
        const word = Atomics.load(m.i32, this.t(i, T_WORD));
        if (word > 0 && word < m.u8.length) Atomics.store(m.u8, word, 1);
      }
      if (!behind) return;
      if (performance.now() > deadline) {
        this.rt.log(`dlopen: ${behind} thread(s) did not take the new library within ${SYNC_TIMEOUT_MS} ms`);
        return;
      }
      Atomics.wait(m.i32, (this.reg + R_ACK) >> 2, ack, 2);
    }
  }

  // --- the imports h5box_dl.c calls -----------------------------------------------------

  dlopen(file: number, mode: number, search: number, reg: number): number {
    this.err = '';
    try {
      if (!this.reg || reg !== this.reg) throw new LoadError('dynamic loading is not set up in this program');
      const m = this.rt.mem;
      m.refresh();
      const name = m.cstr(file);
      const dirs = search ? m.cstr(search).split(':').filter(Boolean) : [];
      const before = this.committed();
      if (before !== this.gen) this.catchUp();
      if (before === 0) this.commitMain();
      const index = this.open(name, mode, dirs, [], 0);
      const after = this.committed();
      if (after > before) this.waitForThreads(after);
      return index;
    } catch (err) {
      this.err = err instanceof LoadError || err instanceof DylinkError ? err.message : `dlopen: ${String((err as Error)?.message ?? err)}`;
      return -1;
    }
  }

  dlsym(index: number, namePtr: number, out: number): number {
    this.err = '';
    const m = this.rt.mem;
    m.refresh();
    const name = m.cstr(namePtr);
    let v: number | null = null;
    if (index === -1) {
      v = this.mainSymbol(name);
      for (const lib of this.libs) if (v === null && lib && lib.mode & RTLD_GLOBAL) v = this.libSymbol(lib, name);
    } else if (index >= 0 && index < this.libs.length && this.libs[index]) {
      for (const lib of this.scope(this.libs[index])) if (v === null) v = this.libSymbol(lib, name);
    } else {
      this.err = 'invalid library handle';
      return -1;
    }
    if (v === null) {
      this.err = `undefined symbol: ${name}`;
      return -1;
    }
    m.refresh();
    new DataView(m.memory.buffer).setUint32(out >>> 0, v >>> 0, true);
    return 0;
  }

  dlerror(buf: number, cap: number): number {
    if (!this.err) return 0;
    const bytes = new TextEncoder().encode(this.err);
    const n = Math.min(bytes.length, cap - 1);
    const m = this.rt.mem;
    m.refresh();
    m.u8.set(bytes.subarray(0, n), buf >>> 0);
    m.u8[(buf >>> 0) + n] = 0;
    this.err = '';
    return n;
  }

  dlclose(index: number): number {
    const m = this.rt.mem;
    if (index < 0 || index >= this.committed()) return -1;
    Atomics.sub(m.i32, this.l(index, L_REFCOUNT), 1);
    return 0;
  }

  // --- loading ---------------------------------------------------------------------------

  /** Entry 0: table slots for every function the main program exports that is not in its table yet. */
  private commitMain(): void {
    const t = this.rt.table!;
    const base = t.length;
    const missing = this.mainFuncs.filter((n) => !this.mainFn.has(this.rt.exports[n]));
    t.grow(missing.length);
    missing.forEach((n, k) => {
      t.set(base + k, this.rt.exports[n]);
      this.mainExtra.set(n, base + k);
    });
    const m = this.rt.mem.i32;
    m.fill(0, this.l(0, 0), this.l(0, 0) + L_SIZE / 4);
    m[this.l(0, L_KIND)] = KIND_MAIN;
    m[this.l(0, L_TABLE_BASE)] = base;
    m[this.l(0, L_TABLE_END)] = t.length;
    m[(this.reg + R_TABLE_TOP) >> 2] = t.length;
    // From here on table slots belong to libraries (h5box_dl.c: __h5box_dl_side_start).
    const side = this.rt.exports.__h5box_dl_side_start;
    if (side instanceof WebAssembly.Global) Atomics.store(m, (side.value as number) >> 2, t.length);
    this.libs[0] = null as unknown as Lib;
    Atomics.store(m, (this.reg + R_GEN) >> 2, 1);
    this.gen = 1;
    Atomics.store(m, this.t(this.slot, T_GEN), 1);
  }

  private replayMain(fork: boolean): void {
    void fork;
    const t = this.rt.table!;
    const m = this.rt.mem.i32;
    const base = m[this.l(0, L_TABLE_BASE)];
    const end = m[this.l(0, L_TABLE_END)];
    if (t.length !== base) throw new LoadError(`table is ${t.length} long, the registry says ${base}`);
    const missing = this.mainFuncs.filter((n) => !this.mainFn.has(this.rt.exports[n]));
    if (base + missing.length !== end) throw new LoadError('the main program exports differ from the registry');
    t.grow(missing.length);
    missing.forEach((n, k) => {
      t.set(base + k, this.rt.exports[n]);
      this.mainExtra.set(n, base + k);
    });
    this.libs[0] = null as unknown as Lib;
  }

  private findLoaded(path: string): number {
    const n = this.committed();
    const m = this.rt.mem;
    for (let i = 1; i < n; i++) {
      if (m.i32[this.l(i, L_KIND)] === KIND_LIB && this.entryPath(i) === path) return i;
    }
    return -1;
  }

  private entryPath(i: number): string {
    const m = this.rt.mem;
    const p = this.reg + R_LIBS + i * L_SIZE + L_PATH;
    const end = m.u8.indexOf(0, p);
    return new TextDecoder().decode(m.u8.subarray(p, end < 0 || end > p + PATH_MAX ? p + PATH_MAX : end));
  }

  private open(name: string, mode: number, search: string[], runPath: string[], depth: number): number {
    if (depth > 16) throw new LoadError(`${name}: libraries need each other too deeply`);
    const path = this.locate(name, search, runPath);
    const known = this.findLoaded(path);
    if (known >= 0) {
      const m = this.rt.mem.i32;
      Atomics.add(m, this.l(known, L_REFCOUNT), 1);
      if (mode & RTLD_GLOBAL && !(m[this.l(known, L_MODE)] & RTLD_GLOBAL)) {
        m[this.l(known, L_MODE)] |= RTLD_GLOBAL;
        this.libs[known].mode |= RTLD_GLOBAL;
      }
      return known;
    }
    const bytes = this.read(path);
    const c = this.compile(path, bytes);
    const dir = path.slice(0, path.lastIndexOf('/')) || '/';
    const ownRunPath = c.dylink.runPath.map((p) => p.replace(/\$\{?ORIGIN\}?/g, dir));
    const deps: number[] = [];
    for (const need of c.dylink.needed) deps.push(this.open(need, mode, search, ownRunPath, depth + 1));
    if (deps.length > MAX_DEPS) throw new LoadError(`${path}: needs more than ${MAX_DEPS} libraries`);
    const index = this.committed();
    if (index >= MAX_LIBS) throw new LoadError(`more than ${MAX_LIBS - 1} libraries`);
    if (new TextEncoder().encode(path).length >= PATH_MAX) throw new LoadError(`${path}: path too long`);
    // Memory: its own anonymous mapping (zeroed, counted, copied by fork).
    let memoryBase = 0;
    const align = 2 ** c.dylink.memoryAlign;
    if (c.dylink.memorySize > 0) {
      const len = c.dylink.memorySize + (align > 4096 ? align : 0);
      const r = this.rt.tryMmap(len);
      if (r < 0) throw new LoadError(`${path}: no memory for its data (${c.dylink.memorySize} bytes, errno ${-r})`);
      memoryBase = (r + align - 1) & ~(align - 1);
    }
    const m = this.rt.mem.i32;
    const e = (f: number): number => this.l(index, f);
    m.fill(0, e(0), e(0) + L_SIZE / 4);
    m[e(L_KIND)] = KIND_LIB;
    m[e(L_MODE)] = mode;
    m[e(L_SIZE_FIELD)] = bytes.length;
    m[e(L_HASH)] = fnv1a(bytes) | 0;
    m[e(L_MEMORY_BASE)] = memoryBase;
    m[e(L_MEMORY_SIZE)] = c.dylink.memorySize;
    m[e(L_REFCOUNT)] = 1;
    m[e(L_NDEPS)] = deps.length;
    deps.forEach((d, k) => (m[e(L_DEPS) + k] = d));
    const enc = new TextEncoder().encode(path);
    this.rt.mem.u8.set(enc, this.reg + R_LIBS + index * L_SIZE + L_PATH);
    let lib: Lib;
    try {
      lib = this.instantiate(index, path, c, mode, memoryBase, deps, 'new');
    } catch (err) {
      if (memoryBase) this.rt.sys.call(K.munmap, memoryBase, c.dylink.memorySize);
      throw err;
    } finally {
      const top = (this.reg + R_TABLE_TOP) >> 2;
      if (this.rt.table!.length > m[top]) m[top] = this.rt.table!.length;
    }
    m[e(L_TABLE_BASE)] = lib.tableBase;
    m[e(L_TABLE_END)] = lib.tableEnd;
    m[e(L_CTORS)] = lib.funcSlot.get('__wasm_call_ctors') ?? 0;
    Atomics.store(m, (this.reg + R_GEN) >> 2, index + 1);
    this.gen = index + 1;
    Atomics.store(m, this.t(this.slot, T_GEN), this.gen);
    return index;
  }

  /** Another thread, a later thread or a forked child: the same library at the same place. */
  private replay(i: number, mode: 'thread' | 'fork', fork?: ForkDl): void {
    const m = this.rt.mem.i32;
    const kind = m[this.l(i, L_KIND)];
    if (kind === KIND_MAIN) {
      if (i !== 0) throw new LoadError('registry is corrupt');
      this.replayMain(mode === 'fork');
      return;
    }
    if (kind !== KIND_LIB) throw new LoadError(`registry is corrupt (entry ${i})`);
    const path = this.entryPath(i);
    const bytes = this.read(path);
    if (bytes.length !== m[this.l(i, L_SIZE_FIELD)] >>> 0 || fnv1a(bytes) !== m[this.l(i, L_HASH)] >>> 0) {
      throw new LoadError(`${path} changed after it was loaded`);
    }
    const c = this.compile(path, bytes);
    const ndeps = m[this.l(i, L_NDEPS)];
    if (ndeps < 0 || ndeps > MAX_DEPS) throw new LoadError('registry is corrupt');
    const deps = Array.from({ length: ndeps }, (_, k) => m[this.l(i, L_DEPS) + k]);
    const lib = this.instantiate(i, path, c, m[this.l(i, L_MODE)], m[this.l(i, L_MEMORY_BASE)] >>> 0, deps, mode, fork);
    if (lib.tableBase !== m[this.l(i, L_TABLE_BASE)] || lib.tableEnd !== m[this.l(i, L_TABLE_END)]) {
      throw new LoadError(`${path}: table layout differs between threads`);
    }
  }

  private locate(name: string, search: string[], runPath: string[]): string {
    const cwd = (): string => {
      const r = this.rt.sys.call(K.getcwd);
      return typeof r === 'string' ? r : '/';
    };
    if (name.includes('/')) return normalize(name.startsWith('/') ? name : `${cwd()}/${name}`);
    for (const dir of [...search, ...runPath, '/lib', '/usr/lib']) {
      const p = normalize(dir.startsWith('/') ? `${dir}/${name}` : `${cwd()}/${dir}/${name}`);
      const fd = this.rt.sys.call(K.openat, A.AT_FDCWD, p, A.O_RDONLY | A.O_CLOEXEC, 0) as number;
      if (fd >= 0) {
        this.rt.sys.call(K.close, fd);
        return p;
      }
    }
    throw new LoadError(`${name}: cannot open shared object file: No such file or directory`);
  }

  private read(path: string): Uint8Array {
    const fd = this.rt.sys.call(K.openat, A.AT_FDCWD, path, A.O_RDONLY | A.O_CLOEXEC, 0) as number;
    if (typeof fd !== 'number' || fd < 0) throw new LoadError(`${path}: cannot open shared object file (errno ${-fd})`);
    try {
      const st = this.rt.sys.call(K.fstat_fixed, fd);
      if (!Array.isArray(st)) throw new LoadError(`${path}: cannot stat`);
      const size = st[7] as number;
      if ((st[2] & 0o170000) !== 0o100000) throw new LoadError(`${path}: not a regular file`);
      if (size > MAX_FILE) throw new LoadError(`${path}: file too large (${size} bytes)`);
      const out = new Uint8Array(size);
      let done = 0;
      while (done < size) {
        const r = this.rt.sys.call(K.pread, fd, Math.min(size - done, MAX_IO_BYTES), done);
        if (!(r instanceof Uint8Array)) throw new LoadError(`${path}: read failed (errno ${-(r as number)})`);
        if (r.length === 0) break;
        out.set(r, done);
        done += r.length;
      }
      if (done !== size) throw new LoadError(`${path}: short read`);
      return out;
    } finally {
      this.rt.sys.call(K.close, fd);
    }
  }

  private compile(path: string, bytes: Uint8Array): Compiled {
    const key = `${bytes.length}:${fnv1a(bytes)}`;
    const hit = compiled.get(key);
    if (hit) return hit;
    const dylink = parseDylink(bytes);
    let prepared: { bytes: Uint8Array; info: WasmInfo; globalExports: { name: string }[] };
    try {
      const info = parseWasm(bytes);
      // A library that touches no memory imports none (and has no data, TLS or globals to carry over).
      prepared = info.memory ? prepareModule(bytes) : { bytes, info, globalExports: [] };
    } catch (err) {
      throw new LoadError(`${path}: invalid module: ${(err as Error).message}`);
    }
    if (prepared.info.hasActiveData) throw new LoadError(`${path}: has active data segments (not linked with --shared-memory)`);
    if (prepared.info.hasStart === false && dylink.memorySize > 0) {
      // Passive segments are copied in by the start function; without one the data would stay zero.
      throw new LoadError(`${path}: no start function to initialise its data`);
    }
    const mem = prepared.info.memory;
    if (mem && (!mem.imported || !mem.shared)) throw new LoadError(`${path}: does not import a shared memory`);
    let module: WebAssembly.Module;
    try {
      module = new WebAssembly.Module(prepared.bytes as BufferSource);
    } catch (err) {
      throw new LoadError(`${path}: invalid module: ${(err as Error).message}`);
    }
    const c: Compiled = {
      module,
      dylink,
      imports: WebAssembly.Module.imports(module),
      exports: WebAssembly.Module.exports(module),
      mutableGlobals: prepared.globalExports.map((g) => g.name),
      results: new Map(
        prepared.info.imports
          .filter((i) => i.kind === 'func')
          .map((i) => [`${i.module}.${i.name}`, prepared.info.types[i.typeIndex ?? -1]?.results ?? []]),
      ),
    };
    compiled.set(key, c);
    return c;
  }

  /** The libraries whose symbols lib's imports see, in lookup order (after the main program). */
  private scope(lib: Lib | null, deps?: number[]): Lib[] {
    const out: Lib[] = [];
    const seen = new Set<number>();
    const add = (l: Lib | undefined): void => {
      if (!l || seen.has(l.index)) return;
      seen.add(l.index);
      out.push(l);
    };
    for (const l of this.libs) if (l && l.mode & RTLD_GLOBAL) add(l);
    if (lib) add(lib);
    const queue = [...(deps ?? lib?.deps ?? [])];
    while (queue.length) {
      const d = this.libs[queue.shift()!];
      if (d && !seen.has(d.index)) {
        add(d);
        queue.push(...d.deps);
      }
    }
    return out;
  }

  private mainSymbol(name: string): number | null {
    const f = this.rt.exports[name];
    if (typeof f === 'function' && !internal(name)) return this.mainFn.get(f) ?? this.mainExtra.get(name) ?? null;
    return this.mainData.get(name) ?? null;
  }

  private libSymbol(lib: Lib, name: string): number | null {
    if (lib.funcSlot.has(name)) return lib.funcSlot.get(name)!;
    if (lib.data.has(name)) return lib.data.get(name)!;
    if (lib.tls.has(name)) return lib.tlsBase + lib.tls.get(name)!;
    return null;
  }

  private findFunc(name: string, scope: Lib[]): unknown {
    const f = this.rt.exports[name];
    if (typeof f === 'function' && !internal(name)) return f;
    for (const l of scope) if (typeof l.exports[name] === 'function' && !internal(name)) return l.exports[name];
    return undefined;
  }

  private instantiate(
    index: number,
    path: string,
    c: Compiled,
    mode: number,
    memoryBase: number,
    deps: number[],
    how: 'new' | 'thread' | 'fork',
    fork?: ForkDl,
  ): Lib {
    const rt = this.rt;
    const t = rt.table!;
    const d = c.dylink;
    const scope = this.scope(null, deps);
    const tAlign = 2 ** d.tableAlign;
    let tableBase: number;
    if (how === 'new') {
      const top = Math.max(t.length, this.rt.mem.i32[(this.reg + R_TABLE_TOP) >> 2]);
      tableBase = (top + tAlign - 1) & ~(tAlign - 1);
    } else {
      tableBase = this.rt.mem.i32[this.l(index, L_TABLE_BASE)];
      if (t.length > tableBase) throw new LoadError(`${path}: table is ${t.length} long, the library starts at ${tableBase}`);
    }
    t.grow(tableBase + d.tableSize - t.length);
    const glob = (v: number, mutable = false): WebAssembly.Global => new WebAssembly.Global({ value: 'i32', mutable }, v);
    const env: Record<string, unknown> = {};
    const got: Record<string, Record<string, unknown>> = { 'GOT.mem': {}, 'GOT.func': {} };
    const h5box: Record<string, unknown> = {};
    const imports = { env, ...got, h5box, wali: {} as Record<string, unknown> };
    const created: WebAssembly.Global[] = [];
    let asyncify = false;
    let counted = false;
    const undefinedSyms: string[] = [];
    for (const imp of c.imports) {
      // import-info names the symbol as env.<name>, whether it is imported as a function or through the GOT.
      const weak = d.weakImports.has(`${imp.module}.${imp.name}`) || d.weakImports.has(`env.${imp.name}`);
      if (imp.module === 'env') {
        const n = imp.name;
        if (imp.kind === 'memory' && n === 'memory') env[n] = rt.mem.memory;
        else if (imp.kind === 'table' && n === '__indirect_function_table') env[n] = t;
        else if (n === '__stack_pointer') env[n] = rt.spGlobal;
        else if (n === '__memory_base') env[n] = glob(memoryBase);
        else if (n === '__table_base') env[n] = glob(tableBase);
        else if (n === '__tls_base') {
          const g = glob(0, true);
          created.push(g);
          env[n] = g;
        } else if (n === '__asyncify_state' || n === '__asyncify_data') {
          if (!(rt.exports[n] instanceof WebAssembly.Global)) {
            throw new LoadError(`${path} went through Asyncify, but the program does not share its Asyncify state`);
          }
          env[n] = rt.exports[n];
          asyncify = true;
        } else if (imp.kind === 'function' && JMP.test(n)) {
          env[n] = this.jmpImport(n);
        } else if (imp.kind === 'function') {
          const f = this.findFunc(n, scope);
          if (f) env[n] = f;
          else if (weak) env[n] = () => {
            throw new Error(`${path}: called the undefined weak function ${n}`);
          };
          else undefinedSyms.push(n);
        } else undefinedSyms.push(`${n} (${imp.kind})`);
      } else if (imp.module === 'GOT.mem' || imp.module === 'GOT.func') {
        let v: number | null = null;
        if (imp.module === 'GOT.func') {
          const f = this.findFunc(imp.name, scope);
          if (f) {
            v = this.rt.exports[imp.name] === f ? this.mainSymbol(imp.name) : null;
            for (const l of scope) if (v === null && l.exports[imp.name] === f) v = l.funcSlot.get(imp.name) ?? null;
          }
        } else {
          v = this.mainData.get(imp.name) ?? null;
          for (const l of scope) if (v === null) v = l.data.get(imp.name) ?? (l.tls.has(imp.name) ? l.tlsBase + l.tls.get(imp.name)! : null);
        }
        if (v === null && !weak) {
          // A symbol of the library itself (taken by address inside it): set after instantiation.
          if (!c.exports.some((e) => e.name === imp.name)) undefinedSyms.push(imp.name);
        }
        got[imp.module][imp.name] = glob(v ?? 0, true);
      } else if (imp.module === 'h5box') {
        if (imp.name === 'signal_word') h5box[imp.name] = rt.signalWord;
        else if (imp.name === 'signal_poll') h5box[imp.name] = () => rt.signalPoll();
        else if (imp.name === 'side_depth') {
          h5box[imp.name] = this.sideDepth;
          counted = true;
        } else undefinedSyms.push(`h5box.${imp.name}`);
      } else if (imp.module === 'wali' && JMP.test(imp.name)) {
        // <setjmp.h> declares these as imports of the runtime: as in the main program.
        imports.wali[imp.name] = this.jmpImport(imp.name);
      } else if (imp.module === 'wali') {
        // System calls straight from the library (Rust's std gets argv this way): the runtime's own.
        imports.wali[imp.name] = this.waliImport(imp.name, c.results.get(`wali.${imp.name}`) ?? []);
      } else {
        undefinedSyms.push(`${imp.module}.${imp.name}`);
      }
    }
    if (undefinedSyms.length) throw new LoadError(`${path}: undefined symbol: ${undefinedSyms.slice(0, 5).join(', ')}`);
    const usesJmp = c.imports.some((i) => (i.module === 'env' || i.module === 'wali') && /setjmp$/.test(i.name));
    if (usesJmp && !asyncify) throw new LoadError(`${path}: uses setjmp() but did not go through Asyncify`);
    let instance: WebAssembly.Instance;
    try {
      instance = new WebAssembly.Instance(c.module, imports as WebAssembly.Imports);
    } catch (err) {
      throw new LoadError(`${path}: ${(err as Error).message}`);
    }
    const ex = instance.exports as Record<string, any>;
    rt.mem.refresh();
    // Table slots for every exported function: its own entry if it has one, else one after its range.
    const own = new Map<unknown, number>();
    for (let i = tableBase; i < tableBase + d.tableSize; i++) {
      const f = t.get(i);
      if (f && !own.has(f)) own.set(f, i);
    }
    const funcSlot = new Map<string, number>();
    const names = Object.keys(ex)
      .filter((n) => typeof ex[n] === 'function')
      .sort();
    const extra = names.filter((n) => !own.has(ex[n]));
    const extraBase = t.length;
    t.grow(extra.length);
    extra.forEach((n, k) => t.set(extraBase + k, ex[n]));
    for (const n of names) funcSlot.set(n, own.get(ex[n]) ?? extraBase + extra.indexOf(n));
    // GOT entries for its own symbols.
    const data = new Map<string, number>();
    const tls = new Map<string, number>();
    for (const e of c.exports) {
      if (e.kind !== 'global' || internal(e.name) || c.mutableGlobals.includes(e.name)) continue;
      const v = (ex[e.name] as WebAssembly.Global).value as number;
      if (d.tlsExports.has(e.name)) tls.set(e.name, v);
      else data.set(e.name, memoryBase + v);
    }
    for (const [name, g] of Object.entries(got['GOT.func'])) {
      if ((g as WebAssembly.Global).value === 0 && funcSlot.has(name)) (g as WebAssembly.Global).value = funcSlot.get(name)!;
    }
    for (const [name, g] of Object.entries(got['GOT.mem'])) {
      if ((g as WebAssembly.Global).value === 0 && data.has(name)) (g as WebAssembly.Global).value = data.get(name)!;
    }
    // Data that holds addresses: once per process (the memory is shared, and a forked child has it relocated).
    if (how === 'new' && typeof ex.__wasm_apply_data_relocs === 'function') ex.__wasm_apply_data_relocs();
    // This thread's TLS block.
    let tlsBase = 0;
    const globals = [...c.mutableGlobals.map((n) => ex[n] as WebAssembly.Global), ...created];
    if (how === 'fork') {
      const saved = fork?.globals[index];
      if (!saved || saved.length !== globals.length) throw new LoadError(`${path}: fork state does not match`);
      globals.forEach((g, k) => (g.value = saved[k]));
      tlsBase = fork!.tls[index] ?? 0;
    } else if (how === 'new' && ex.__tls_base instanceof WebAssembly.Global && ex.__tls_base.value) {
      // The first instance's start function gave it the block in the library's own data.
      tlsBase = ex.__tls_base.value as number;
    } else if (typeof ex.__wasm_init_tls === 'function') {
      const size = (ex.__tls_size?.value as number) ?? 0;
      const align = Math.max(16, (ex.__tls_align?.value as number) ?? 16);
      if (size > 0) {
        const p = this.tlsAlloc(size + align);
        tlsBase = (p + align - 1) & ~(align - 1);
        ex.__wasm_init_tls(tlsBase);
      }
    }
    const lib: Lib = {
      index,
      path,
      mode,
      dylink: d,
      memoryBase,
      tableBase,
      tableEnd: t.length,
      exports: ex,
      globals,
      funcSlot,
      data,
      tls,
      tlsBase,
      deps,
      asyncify,
      counted,
    };
    this.libs[index] = lib;
    return lib;
  }

  private tlsAlloc(len: number): number {
    const r = this.rt.tryMmap((len + 4095) & ~4095);
    if (r < 0) throw new LoadError(`no memory for a TLS block (errno ${-r})`);
    return r;
  }

  private waliImport(name: string, results: number[]): unknown {
    const rt = this.rt;
    this.wali ??= createWaliSyscalls(rt as never);
    const impl = this.wali[name] ?? ((): number => -E.NOSYS);
    return rt.wrap(name, impl as (...a: number[]) => number, results);
  }

  private jmpImport(name: string): unknown {
    const rt = this.rt;
    const impl =
      name === 'sigsetjmp'
        ? (env: number, save: number) => rt.setjmp(env >>> 0, save !== 0)
        : name.endsWith('setjmp')
          ? (env: number) => rt.setjmp(env >>> 0, false)
          : (env: number, val: number) => rt.longjmp(env >>> 0, val);
    return rt.wrap(name, impl as (...a: number[]) => number, name.endsWith('setjmp') ? [VAL_I32] : []);
  }

  // --- fork --------------------------------------------------------------------------------

  /** What a forked child needs to rebuild this thread's libraries (ProcessRuntime.captureForkState). */
  capture(): ForkDl | undefined {
    if (!this.reg) return undefined;
    const globals: (number | bigint)[][] = [];
    const tls: number[] = [];
    for (const lib of this.libs) {
      if (!lib) continue;
      globals[lib.index] = lib.globals.map((g) => g.value as number | bigint);
      tls[lib.index] = lib.tlsBase;
    }
    return { gen: this.gen, globals, tls };
  }
}
