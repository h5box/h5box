// The dynamic loader: loads WebAssembly shared libraries (side modules, built
// with wali-cc -shared and prepared with tools/prepare-wasm.mjs) into a
// running process, the way the libc's dlopen() asks it to (h5box_dl.c of
// tools/toolchain/patches/wali-musl-dlopen.patch), and keeps every thread's
// instance and every forked child in step. docs/dynamic-loading.md has the
// design; this is its "运行时一侧".
//
// One DynamicLinker per thread (per instance of the main program). The state
// all threads share is the registry, __h5box_dl_registry, in the process's
// memory (h5box_dl.h: version 1): the libc keeps it, this writes its entries.
// Entry 0 gives the main program's exported functions table slots; each
// further entry is a library: where its data is, which table slots it has,
// which entries it needs, the path it was loaded from. Entries [0, gen) are
// committed; a thread that has fewer loads the rest (check()) before it runs
// any more of the program: on its way back from every import, before every
// signal handler, at the loop-header check the kernel sets its signal word
// for (kcall dl_sync, kernel/dl.ts), and when it starts.
//
// The kernel holds each library a process has loaded (kernel/dl.ts): the
// file's content as it was then (dl_open, dl_read) and the compiled module.
// So threads and forked children get the same library whatever has happened
// to the file since, and new threads and children get the module with their
// StartMessage instead of compiling it again.
//
// Where a library's imports are looked up is fixed when it is loaded: the
// main program, the libraries that were RTLD_GLOBAL then (in the order they
// became so), its own dependencies. Making a library RTLD_GLOBAL later
// changes what dlsym(RTLD_DEFAULT) and libraries loaded after that see, not
// what is bound already (as with ELF); every thread and forked child binds a
// library as the thread that loaded it did, whenever it catches up.
//
// Fields the libc does not use: an entry's `pad` holds the kernel's id of its
// content; its `hash` its RTLD_GLOBAL rank (low half, 0 while it is not) and
// how many libraries had one when it was loaded (high half); the registry's
// `pad` how many have one; the registry's `ack` is the lock for committing
// entry 0 (dlsym() may do that, without the libc's lock). Ranks are given
// under the libc's lock (dlopen()).

import * as A from '../shared/abi.ts';
import { MAX_IO_BYTES, type SyscallClient } from '../shared/channel.ts';
import { decodeOsBytes } from '../shared/codec.ts';
import { E } from '../shared/errno.ts';
import { K } from '../shared/kcalls.ts';
import type { DlModule, WorkerToKernel } from '../kernel/platform.ts';
import { parseWasm, prepareModule, type WasmInfo } from '../wasm/module.ts';
import { DylinkError, MAX_NEEDED, parseDylink, parseDylinkSection, type Dylink } from './dylink.ts';
import type { Mem } from './mem.ts';
import { unwound } from '../shared/unwind.ts';

// --- the registry's layout (h5box_dl.h, version 1) ------------------------------------------
const MAGIC = 0x6c643568;
const VERSION = 1;
const R_GEN = 8;
/** `ack` in h5box_dl.h: here, the lock for committing entry 0 (0, or the tid holding it). */
const R_LOCK = 12;
/**
 * How many entries the registry has, entry 0 the main program's: the libc's
 * H5BOX_DL_MAX_LIBS, 64 up to h5box-toolchain:d6x and 256 since d7l. The
 * entries come after the thread slots, of which there are `max_threads` (64;
 * unused: the kernel does the handshake, kernel/dl.ts).
 */
const R_MAX_LIBS = 16;
const R_MAX_THREADS = 20;
/** The longest any thread's table has been (a failed load may have grown one): new libraries start past it. */
const R_TABLE_TOP = 24;
/** `pad`: how many libraries have become RTLD_GLOBAL (the ranks given out). */
const R_GLOBALS = 28;
const R_THREADS = 32;
const T_SIZE = 16;
/** The most entries a registry may have (RTLD_GLOBAL ranks have 16 bits: L_SCOPE), and thread slots. */
const MAX_LIBS = 1 << 16;
const MAX_THREADS = 1 << 16;
const L_SIZE = 112 + 256;
const L_KIND = 0;
const L_MODE = 4;
const L_FILE_SIZE = 8;
/** `hash`: the library's RTLD_GLOBAL rank (low half; 0: not global), and R_GLOBALS when it was loaded (high half). */
const L_SCOPE = 12;
const L_MEMORY_BASE = 16;
const L_MEMORY_SIZE = 20;
const L_TABLE_BASE = 24;
const L_TABLE_END = 28;
const L_CTORS = 32;
const L_REFCOUNT = 40;
const L_NDEPS = 44;
const L_DEPS = 48;
/** `pad`: the kernel's id of the library's content (kernel/dl.ts). */
const L_CONTENT = 108;
const L_PATH = 112;
const PATH_MAX = 256;
const KIND_MAIN = 1;
const KIND_LIB = 2;
const RTLD_GLOBAL = 0x100;

/** Libraries that need each other at most this deep. */
const MAX_DEPTH = 16;
/** The runtime's setjmp/longjmp family (imports of module wali, or env). */
const JMP = /^(_|sig)?setjmp$|^(_|sig)?longjmp$/;
/** The tag C++ exceptions are thrown with: a library imports it (prepare-wasm), its payload is the exception's address. */
const CPP_TAG = '__cpp_exception';

class LoadError extends Error {}

/** What the loader needs of the process runtime (src/runtime/process.ts). */
export interface DlHost {
  readonly mem: Mem;
  readonly sys: SyscallClient;
  readonly tid: number;
  readonly signalWord: number;
  /** The main program's module, its instance exports and function table. */
  module(): WebAssembly.Module;
  exports(): Record<string, any>;
  table(): WebAssembly.Table;
  stackPointer(): WebAssembly.Global | null;
  /** Names of the main program's mutable globals (not symbols). */
  mutableGlobals(): Set<string>;
  /** The main program's Asyncify state: 0 when the stack is neither unwinding nor rewinding. */
  asyncState(): number;
  /**
   * The runtime's implementation of an import of module wali (a system call), as the main program gets it;
   * where it has none, `own` (a definition of that name in the program or a library), else one that fails
   * with ENOSYS.
   */
  waliImport(name: string, results: number[], own?: unknown): unknown;
  /** The runtime's setjmp family. */
  jmpImport(name: string): unknown;
  signalPoll(): void;
  /** Anonymous memory of the process: its address, or -errno. */
  tryMmap(len: number): number;
  post(msg: WorkerToKernel): void;
  log(message: string): void;
  /** With kernel-call statistics on: how long a dlopen(), a compile, a replay took (shared/kstats.ts). */
  phase(name: 'dl.open' | 'dl.compile' | 'dl.replay', ms: number): void;
  /** Ends the process: its libraries cannot be put in step with the other threads. */
  fault(message: string): never;
}

/** A library compiled in this worker, or received from the kernel. */
interface Compiled {
  id: number;
  module: WebAssembly.Module;
  dylink: Dylink;
  imports: WebAssembly.ModuleImportDescriptor[];
  exports: WebAssembly.ModuleExportDescriptor[];
  /** Result types of its function imports of module wali (the JS API does not tell them). */
  results: Map<string, number[]>;
  /** Its mutable globals, by export name: what fork() carries over. */
  globals: string[];
}

/** A library loaded in this thread's instance. */
interface Lib {
  index: number;
  path: string;
  memoryBase: number;
  tableBase: number;
  tableEnd: number;
  exports: Record<string, any>;
  globals: WebAssembly.Global[];
  funcSlot: Map<string, number>;
  data: Map<string, number>;
  tls: Map<string, number>;
  tlsBase: number;
  deps: number[];
}

/** What a forked child needs to rebuild the forking thread's libraries (ForkState.dl). */
export interface ForkDl {
  globals: (number | bigint)[][];
  tls: number[];
  arena: [number, number];
}

/**
 * What a main program exports, the same for each of its instances: its
 * exported functions that its own table holds (name → slot), those it does
 * not (sorted: entry 0 gives them slots in this order), its data symbols.
 * Looking it up walks the table and every export (about 2 ms for 1,600
 * exports): a worker does it once per program.
 */
interface MainScan {
  slots: Map<string, number>;
  extra: string[];
  data: Map<string, number>;
}
const scans = new WeakMap<WebAssembly.Module, MainScan>();

/** Modules this worker has, by the kernel's id: from its StartMessage, and those it compiled since. */
const modules = new Map<number, Compiled | DlModule>();

/**
 * The kernel's list for a new image or thread (StartMessage.dl): what this
 * worker may use without compiling. It replaces what the worker had (a
 * reused one may hold modules the kernel has let go of since).
 */
export function receiveModules(list: DlModule[] | undefined): void {
  const had = new Map(modules);
  modules.clear();
  for (const m of list ?? []) modules.set(m.id, had.get(m.id) ?? m);
}

function compiledOf(m: Compiled | DlModule): Compiled {
  if ('dylink' in m) return m;
  const section = WebAssembly.Module.customSections(m.module, 'dylink.0')[0];
  const c: Compiled = {
    id: m.id,
    module: m.module,
    dylink: parseDylinkSection(new Uint8Array(section)),
    imports: WebAssembly.Module.imports(m.module),
    exports: WebAssembly.Module.exports(m.module),
    results: new Map(m.results),
    globals: m.globals,
  };
  modules.set(m.id, c);
  return c;
}

/** Names a module exports that are not symbols. */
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

function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

const utf8 = new TextEncoder();

/** What one dlopen() did so far: what to tell the kernel, what to undo if it fails. */
interface Attempt {
  /** Content the kernel holds for this process now and no committed entry uses yet. */
  held: number[];
  /** Modules this thread compiled (and posted to the kernel). */
  compiled: number[];
}

export class DynamicLinker {
  /** This thread's count of frames of libraries without Asyncify on the stack (h5box.side_depth). */
  readonly sideDepth = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
  private readonly host: DlHost;
  /** Address of the registry; 0 until attach() found a good one. */
  private reg = 0;
  /** Its entries: their number (R_MAX_LIBS) and where they start. */
  private maxLibs = 0;
  private libsAt = 0;
  /** Registry entries [0, gen) are loaded in this instance. */
  private gen = 0;
  private libs: (Lib | null)[] = [];
  private err = '';
  private syncing = false;
  // The main program, looked at when first needed.
  private main: MainScan | null = null;
  /** Slots entry 0 gave the main program's exported functions its table does not hold. */
  private mainExtra = new Map<string, number>();
  // Thread-local blocks of this thread's libraries: the free part of the last chunk, and the chunks.
  private tlsPtr = 0;
  private tlsEnd = 0;
  private tlsChunks: [number, number][] = [];
  /** This thread's C++ exception tag when the program has none of its own (tagFor()). */
  private cppTag: WebAssembly.Tag | null = null;

  constructor(host: DlHost) {
    this.host = host;
  }

  // --- attaching --------------------------------------------------------------------------

  /**
   * The main instance is ready: a new process or image ('start'), a new
   * thread, or (after the memory copy) a forked child. Finds the registry and
   * loads what it lists. Without a usable registry the program cannot load
   * libraries and everything here stays inert.
   */
  attach(kind: 'start' | 'thread' | 'fork', fork?: ForkDl): void {
    const g = this.host.exports().__h5box_dl_registry;
    if (!(g instanceof WebAssembly.Global)) return;
    const reg = (g.value as number) >>> 0;
    const m = this.host.mem;
    m.refresh();
    if (reg <= 0 || reg % 4 || reg + R_THREADS > m.u8.length) return;
    const i32 = m.i32;
    if (i32[reg >> 2] !== MAGIC || i32[(reg >> 2) + 1] !== VERSION) return;
    // Its size, as the libc the program was built with has it: max_libs entries after max_threads thread slots.
    const maxLibs = i32[(reg + R_MAX_LIBS) >> 2];
    const maxThreads = i32[(reg + R_MAX_THREADS) >> 2];
    if (maxLibs < 2 || maxLibs > MAX_LIBS || maxThreads < 0 || maxThreads > MAX_THREADS) return;
    const libsAt = reg + R_THREADS + T_SIZE * maxThreads;
    if (libsAt + L_SIZE * maxLibs > m.u8.length) return;
    [this.reg, this.maxLibs, this.libsAt] = [reg, maxLibs, libsAt];
    if (kind === 'fork') {
      // Only the forking thread goes on in the child: nobody else holds the lock.
      Atomics.store(i32, (reg + R_LOCK) >> 2, 0);
      if (fork) {
        this.tlsPtr = fork.arena[0];
        this.tlsEnd = fork.arena[1];
      }
    }
    this.replayTo(this.committed(), kind === 'fork' ? 'fork' : 'thread', fork);
    if (kind !== 'fork') this.check();
  }

  /** The thread ends: the thread-local blocks it got for libraries go back. */
  detach(): void {
    for (const [addr, len] of this.tlsChunks) this.host.sys.call(K.munmap, addr, len);
    this.tlsChunks = [];
    this.tlsPtr = this.tlsEnd = 0;
  }

  private l(i: number, field: number): number {
    return (this.libsAt + i * L_SIZE + field) >> 2;
  }

  private committed(): number {
    const n = Atomics.load(this.host.mem.i32, (this.reg + R_GEN) >> 2);
    if (n < 0 || n > this.maxLibs) this.host.fault(`the registry of loaded libraries is corrupt (gen ${n})`);
    return n;
  }

  // --- keeping up with the other threads ------------------------------------------------------

  /**
   * Loads what other threads have loaded since this one last looked. Called
   * before the thread runs any more of the program (see the head of this
   * file); cheap when there is nothing new.
   */
  check(): void {
    if (!this.reg || this.syncing) return;
    const i32 = this.host.mem.i32;
    if (Atomics.load(i32, (this.reg + R_GEN) >> 2) === this.gen) return;
    // Not while the stack is being unwound or rewound: a library that went
    // through Asyncify shares that state. The import that ends it catches up.
    if (this.host.asyncState() !== 0) return;
    this.host.mem.refresh();
    for (let target = this.committed(); target > this.gen; target = this.committed()) {
      this.replayTo(target, 'thread');
    }
  }

  private replayTo(target: number, how: 'thread' | 'fork', fork?: ForkDl): void {
    if (target <= this.gen) return;
    this.syncing = true;
    const t0 = performance.now();
    try {
      this.growFor(this.gen, target);
      for (let i = this.gen; i < target; i++) this.replay(i, how, fork);
      this.gen = target;
      this.host.phase('dl.replay', performance.now() - t0);
    } catch (err) {
      this.host.fault(`cannot load the libraries other threads have loaded: ${(err as Error).message ?? err}`);
    } finally {
      this.syncing = false;
    }
  }

  /**
   * Grows this thread's table, once, to where entry `target` - 1 ends, for replaying entries [from, target). A
   * grow takes the longer the more instances use the table (Node 22's V8: 0.07 ms with 64, 0.19 ms with 256), and
   * growing it for each library made a thread or a fork with 200 of them about a quarter slower.
   */
  private growFor(from: number, target: number): void {
    const t = this.host.table();
    const i32 = this.host.mem.i32;
    const base = i32[this.l(from, L_TABLE_BASE)] >>> 0;
    const end = i32[this.l(target - 1, L_TABLE_END)] >>> 0;
    if (t.length > base) throw new LoadError(`the table is ${t.length} long, the registry says ${base}`);
    if (end < base) throw new LoadError(`the registry is corrupt (entry ${target - 1})`);
    t.grow(end - t.length);
  }

  // --- the imports h5box_dl.c calls -----------------------------------------------------

  dlopen(file: number, mode: number, search: number, reg: number): number {
    this.err = '';
    const attempt: Attempt = { held: [], compiled: [] };
    let before = -1;
    const t0 = performance.now();
    try {
      if (!this.reg || reg >>> 0 !== this.reg) {
        throw new LoadError('dynamic loading is not set up in this program (link it with wali-cc -rdynamic)');
      }
      this.check();
      const m = this.host.mem;
      m.refresh();
      const name = m.cstr(file >>> 0);
      const dirs = search ? m.cstr(search >>> 0).split(':').filter(Boolean) : [];
      before = this.committed();
      this.ensureMain(false);
      const index = this.open(name, mode, dirs, [], 0, attempt);
      if (mode & RTLD_GLOBAL) this.promote(index);
      return index;
    } catch (err) {
      // The thread is leaving the program (its process is gone, the runtime failed): not a failed dlopen().
      if (unwound(err) !== err) throw err;
      for (const id of attempt.held) this.host.sys.call(K.dl_drop, id);
      this.err = err instanceof LoadError || err instanceof DylinkError ? err.message : `dlopen: ${(err as Error)?.message ?? err}`;
      return -1;
    } finally {
      // Entries committed now, even by a dlopen() that failed later, are there for good: every thread gets them.
      if (before >= 0 && this.committed() > before) {
        this.sync(attempt.compiled);
        this.host.phase('dl.open', performance.now() - t0);
      }
    }
  }

  dlsym(index: number, namePtr: number, out: number): number {
    this.err = '';
    this.check();
    const m = this.host.mem;
    m.refresh();
    const name = m.cstr(namePtr >>> 0);
    let v: number | null = null;
    if (index === -1) {
      if (this.reg) {
        v = this.mainSymbol(name);
        for (const lib of this.globalLibs(Atomics.load(this.host.mem.i32, (this.reg + R_GLOBALS) >> 2))) {
          if (v === null) v = this.libSymbol(lib, name);
        }
      }
    } else if (index > 0 && index < this.libs.length && this.libs[index]) {
      for (const lib of this.handleScope(this.libs[index]!)) if (v === null) v = this.libSymbol(lib, name);
    } else {
      this.err = 'invalid library handle';
      return -1;
    }
    if (v === null) {
      this.err = `undefined symbol: ${name}`;
      return -1;
    }
    m.refresh();
    m.setU32(out >>> 0, v >>> 0);
    return 0;
  }

  dlerror(buf: number, cap: number): number {
    const bytes = utf8.encode(this.err);
    this.err = '';
    if (cap > 0) {
      const m = this.host.mem;
      m.refresh();
      const n = Math.min(bytes.length, cap - 1);
      m.u8.set(bytes.subarray(0, n), buf >>> 0);
      m.u8[(buf >>> 0) + n] = 0;
    }
    return bytes.length;
  }

  /** Drops a reference; nothing is unloaded (docs/dynamic-loading.md, 第 6 条). */
  dlclose(index: number): number {
    if (!this.reg || index <= 0 || index >= this.committed()) {
      this.err = 'invalid library handle';
      return -1;
    }
    const i32 = this.host.mem.i32;
    if (i32[this.l(index, L_KIND)] !== KIND_LIB) {
      this.err = 'invalid library handle';
      return -1;
    }
    const at = this.l(index, L_REFCOUNT);
    for (let n = Atomics.load(i32, at); n > 0 && Atomics.compareExchange(i32, at, n, n - 1) !== n; n = Atomics.load(i32, at));
    return 0;
  }

  /**
   * After entries were committed: the kernel has the modules this thread
   * compiled, and every other thread has the new entries or will load them
   * before it runs any more of the program (kernel/dl.ts).
   */
  private sync(compiled: number[]): void {
    this.host.sys.call(K.dl_sync, compiled);
  }

  // --- entry 0: the main program ---------------------------------------------------------

  /** What the main program exports (MainScan): this worker's earlier look at the same program, or a look now. */
  private scanMain(): MainScan {
    if (this.main) return this.main;
    const module = this.host.module();
    let scan = scans.get(module);
    if (!scan) {
      // Before any library grows it, the table holds the program's own entries only.
      const t = this.host.table();
      const fn = new Map<unknown, number>();
      for (let i = 0; i < t.length; i++) {
        const f = t.get(i);
        if (f && !fn.has(f)) fn.set(f, i);
      }
      const mutable = this.host.mutableGlobals();
      scan = { slots: new Map(), extra: [], data: new Map() };
      for (const [name, v] of Object.entries(this.host.exports())) {
        if (internal(name)) continue;
        if (typeof v === 'function') {
          const slot = fn.get(v);
          if (slot === undefined) scan.extra.push(name);
          else scan.slots.set(name, slot);
        } else if (v instanceof WebAssembly.Global && !mutable.has(name)) scan.data.set(name, (v.value as number) >>> 0);
      }
      scan.extra.sort();
      scans.set(module, scan);
    }
    this.main = scan;
    return scan;
  }

  /**
   * Commits entry 0 if nobody has: table slots, after the program's own, for
   * every function it exports that has none, so that their addresses can be
   * given out. Under the registry's lock (dlsym() calls this without the
   * libc's), then the other threads are told (`sync`; dlopen() tells them
   * once it is done).
   */
  private ensureMain(sync = true): void {
    const i32 = this.host.mem.i32;
    if (Atomics.load(i32, (this.reg + R_GEN) >> 2) > 0) return;
    const lock = (this.reg + R_LOCK) >> 2;
    const sys = this.host.sys;
    while (Atomics.compareExchange(i32, lock, 0, this.host.tid) !== 0) {
      // Another thread commits it: wait as futex() does, so that the kernel sees this thread is not running.
      const holder = Atomics.load(i32, lock);
      if (holder === 0) continue;
      sys.enterWait();
      try {
        Atomics.wait(i32, lock, holder, 10);
      } finally {
        sys.leaveWait();
      }
    }
    let committed = false;
    try {
      if (this.committed() === 0) {
        this.commitMain();
        committed = true;
      }
    } finally {
      Atomics.store(i32, lock, 0);
      Atomics.notify(i32, lock);
    }
    if (committed && sync) this.sync([]);
    this.check();
  }

  private commitMain(): void {
    // Before the table grows (a first look walks it).
    const { extra } = this.scanMain();
    const t = this.host.table();
    const exps = this.host.exports();
    const i32 = this.host.mem.i32;
    const base = Math.max(t.length, Atomics.load(i32, (this.reg + R_TABLE_TOP) >> 2));
    if (base > t.length) t.grow(base - t.length);
    t.grow(extra.length);
    extra.forEach((n, k) => {
      t.set(base + k, exps[n]);
      this.mainExtra.set(n, base + k);
    });
    i32.fill(0, this.l(0, 0), this.l(0, 0) + L_SIZE / 4);
    i32[this.l(0, L_KIND)] = KIND_MAIN;
    i32[this.l(0, L_TABLE_BASE)] = base;
    i32[this.l(0, L_TABLE_END)] = t.length;
    Atomics.store(i32, (this.reg + R_TABLE_TOP) >> 2, t.length);
    // From here on table slots belong to libraries (h5box_dl.c: __h5box_dl_side_start).
    const side = exps.__h5box_dl_side_start;
    if (side instanceof WebAssembly.Global) Atomics.store(i32, (side.value as number) >>> 2, t.length);
    this.libs[0] = null;
    this.gen = 1;
    Atomics.store(i32, (this.reg + R_GEN) >> 2, 1);
  }

  private replayMain(): void {
    const { extra } = this.scanMain();
    const t = this.host.table();
    const exps = this.host.exports();
    const i32 = this.host.mem.i32;
    // growFor() made the room.
    const base = i32[this.l(0, L_TABLE_BASE)];
    const end = i32[this.l(0, L_TABLE_END)];
    if (base + extra.length !== end) throw new LoadError('the main program exports differ from the registry');
    extra.forEach((n, k) => {
      t.set(base + k, exps[n]);
      this.mainExtra.set(n, base + k);
    });
    this.libs[0] = null;
  }

  // --- loading ---------------------------------------------------------------------------

  private entryPath(i: number): string {
    const u8 = this.host.mem.u8;
    const p = this.libsAt + i * L_SIZE + L_PATH;
    let end = u8.indexOf(0, p);
    if (end < 0 || end > p + PATH_MAX) end = p + PATH_MAX;
    return decodeOsBytes(u8.subarray(p, end));
  }

  /** The committed entry loaded from `path`, or of the kernel's content `id`; -1 if none. */
  private findLoaded(path: string, id = 0): number {
    const n = this.committed();
    const i32 = this.host.mem.i32;
    for (let i = 1; i < n; i++) {
      if (i32[this.l(i, L_KIND)] !== KIND_LIB) continue;
      if (id ? i32[this.l(i, L_CONTENT)] === id : this.entryPath(i) === path) return i;
    }
    return -1;
  }

  /** An entry that is there already: one more reference (dlopen() makes it RTLD_GLOBAL if asked). */
  private reuse(i: number): number {
    Atomics.add(this.host.mem.i32, this.l(i, L_REFCOUNT), 1);
    return i;
  }

  /**
   * dlopen(RTLD_GLOBAL) succeeded: the library, then its dependencies
   * (breadth first), become RTLD_GLOBAL, each with the next rank unless it
   * has one (as musl adds them to its global list). Under the libc's lock.
   */
  private promote(index: number): void {
    const i32 = this.host.mem.i32;
    const lib = this.libs[index];
    if (!lib) return;
    for (const l of this.handleScope(lib)) {
      const at = this.l(l.index, L_SCOPE);
      const word = Atomics.load(i32, at);
      if (word & 0xffff) continue;
      const rank = Atomics.add(i32, (this.reg + R_GLOBALS) >> 2, 1) + 1;
      Atomics.store(i32, at, (word & ~0xffff) | rank);
    }
  }

  /** The libraries with an RTLD_GLOBAL rank of at most `upto`, by rank: the RTLD_GLOBAL ones when that many had one. */
  private globalLibs(upto: number): Lib[] {
    const i32 = this.host.mem.i32;
    const ranked: [number, Lib][] = [];
    const n = this.committed();
    for (let i = 1; i < n; i++) {
      const rank = Atomics.load(i32, this.l(i, L_SCOPE)) & 0xffff;
      const lib = this.libs[i];
      if (rank > 0 && rank <= upto && lib) ranked.push([rank, lib]);
    }
    return ranked.sort((a, b) => a[0] - b[0]).map(([, lib]) => lib);
  }

  private open(name: string, mode: number, search: string[], runPath: string[], depth: number, attempt: Attempt): number {
    if (depth > MAX_DEPTH) throw new LoadError(`${name}: libraries need each other more than ${MAX_DEPTH} deep`);
    const sys = this.host.sys;
    const { path, fd } = this.locate(name, search, runPath);
    let id: number;
    let size: number;
    try {
      const known = this.findLoaded(path);
      if (known >= 0) return this.reuse(known);
      const r = sys.call(K.dl_open, fd);
      if (typeof r === 'number') {
        if (r === -E.FBIG) throw new LoadError(`${path}: file too large`);
        if (r === -E.ACCES || r === -E.NOEXEC) throw new LoadError(`${path}: not a regular file`);
        // The kernel holds the file's content for the process, as part of its memory.
        if (r === -E.NOMEM) throw new LoadError(`${path}: no memory to hold the file (errno ${E.NOMEM})`);
        throw new LoadError(`${path}: cannot read it (errno ${-r})`);
      }
      [id, size] = r as number[];
    } finally {
      sys.call(K.close, fd);
    }
    // The same file under another name.
    const same = this.findLoaded(path, id);
    if (same >= 0) return this.reuse(same);
    attempt.held.push(id);
    const c = this.compiled(id, size, path, attempt);
    const dir = path.slice(0, path.lastIndexOf('/')) || '/';
    const ownRunPath = c.dylink.runPath.map((p) => p.replace(/\$\{?ORIGIN\}?/g, dir));
    if (c.dylink.needed.length > MAX_NEEDED) throw new LoadError(`${path}: needs more than ${MAX_NEEDED} libraries`);
    const deps: number[] = [];
    for (const need of c.dylink.needed) deps.push(this.open(need, mode, search, ownRunPath, depth + 1, attempt));
    const index = this.committed();
    if (index >= this.maxLibs) throw new LoadError(`${path}: more than ${this.maxLibs - 1} libraries are loaded`);
    const pathBytes = utf8.encode(path);
    if (pathBytes.length >= PATH_MAX) throw new LoadError(`${path}: path too long`);
    // Its data: an anonymous mapping of its own (counted against the process's memory, copied by fork).
    let memoryBase = 0;
    let mapAddr = 0;
    let mapLen = 0;
    const d = c.dylink;
    if (d.memorySize > 0) {
      const align = 2 ** d.memoryAlign;
      const len = d.memorySize + (align > A.PAGE_SIZE ? align : 0);
      const r = this.host.tryMmap(len);
      if (r < 0) throw new LoadError(`${path}: no memory for its data (${d.memorySize} bytes, errno ${-r})`);
      [mapAddr, mapLen] = [r, len];
      memoryBase = (r + align - 1) & -align;
    }
    const m = this.host.mem;
    const i32 = m.i32;
    const e = (f: number): number => this.l(index, f);
    i32.fill(0, e(0), e(0) + L_SIZE / 4);
    i32[e(L_KIND)] = KIND_LIB;
    i32[e(L_MODE)] = mode;
    i32[e(L_FILE_SIZE)] = size;
    // Its imports see the libraries that are RTLD_GLOBAL now, whoever loads it again (instantiate()).
    i32[e(L_SCOPE)] = Atomics.load(i32, (this.reg + R_GLOBALS) >> 2) << 16;
    i32[e(L_MEMORY_BASE)] = memoryBase;
    i32[e(L_MEMORY_SIZE)] = d.memorySize;
    i32[e(L_REFCOUNT)] = 1;
    i32[e(L_NDEPS)] = deps.length;
    deps.forEach((dep, k) => (i32[e(L_DEPS) + k] = dep));
    i32[e(L_CONTENT)] = id;
    m.u8.set(pathBytes, this.libsAt + index * L_SIZE + L_PATH);
    let lib: Lib;
    try {
      lib = this.instantiate(index, path, c, memoryBase, deps, 'new');
    } catch (err) {
      if (mapLen) sys.call(K.munmap, mapAddr, mapLen);
      throw err;
    } finally {
      const top = (this.reg + R_TABLE_TOP) >> 2;
      const len = this.host.table().length;
      if (len > Atomics.load(i32, top)) Atomics.store(i32, top, len);
    }
    i32[e(L_TABLE_BASE)] = lib.tableBase;
    i32[e(L_TABLE_END)] = lib.tableEnd;
    i32[e(L_CTORS)] = lib.funcSlot.get('__wasm_call_ctors') ?? 0;
    this.gen = index + 1;
    Atomics.store(i32, (this.reg + R_GEN) >> 2, this.gen);
    attempt.held.splice(attempt.held.indexOf(id), 1);
    return index;
  }

  /** Another thread's library, or a forked child's: the same content at the same place. */
  private replay(i: number, how: 'thread' | 'fork', fork?: ForkDl): void {
    const i32 = this.host.mem.i32;
    const kind = i32[this.l(i, L_KIND)];
    if (kind === KIND_MAIN && i === 0) return this.replayMain();
    if (kind !== KIND_LIB || i === 0) throw new LoadError(`the registry is corrupt (entry ${i})`);
    const path = this.entryPath(i);
    const id = i32[this.l(i, L_CONTENT)];
    const c = this.compiled(id, i32[this.l(i, L_FILE_SIZE)] >>> 0, path, null);
    const ndeps = i32[this.l(i, L_NDEPS)];
    if (ndeps < 0 || ndeps > MAX_NEEDED) throw new LoadError(`the registry is corrupt (entry ${i})`);
    const deps = Array.from({ length: ndeps }, (_, k) => i32[this.l(i, L_DEPS) + k]);
    if (deps.some((dep) => dep <= 0 || dep >= i)) throw new LoadError(`the registry is corrupt (entry ${i})`);
    // After the slots of the entries before it (growFor() checked those of the ones this thread had).
    if (i32[this.l(i, L_TABLE_BASE)] >>> 0 < i32[this.l(i - 1, L_TABLE_END)] >>> 0) throw new LoadError(`the registry is corrupt (entry ${i})`);
    const lib = this.instantiate(i, path, c, i32[this.l(i, L_MEMORY_BASE)] >>> 0, deps, how, fork);
    if (lib.tableBase !== i32[this.l(i, L_TABLE_BASE)] || lib.tableEnd !== i32[this.l(i, L_TABLE_END)]) {
      throw new LoadError(`${path}: its table slots differ between threads`);
    }
  }

  /**
   * Finds a library: a name with a slash as it is (relative to the working
   * directory), else in `search` (LD_LIBRARY_PATH), the run path of the
   * library that needs it, /lib and /usr/lib. Returns its path, open.
   */
  private locate(name: string, search: string[], runPath: string[]): { path: string; fd: number } {
    const sys = this.host.sys;
    let cwd: string | null = null;
    const abs = (p: string): string => {
      if (p.startsWith('/')) return normalize(p);
      if (cwd === null) {
        const r = sys.call(K.getcwd);
        cwd = typeof r === 'string' ? r : '/';
      }
      return normalize(`${cwd}/${p}`);
    };
    const tryOpen = (path: string): number => sys.call(K.openat, A.AT_FDCWD, path, A.O_RDONLY | A.O_CLOEXEC, 0) as number;
    if (name.includes('/')) {
      const path = abs(name);
      const fd = tryOpen(path);
      if (fd < 0) throw new LoadError(`${name}: cannot open shared object file: ${fd === -E.NOENT ? 'No such file or directory' : `errno ${-fd}`}`);
      return { path, fd };
    }
    for (const dir of [...search, ...runPath, '/lib', '/usr/lib']) {
      const path = abs(`${dir}/${name}`);
      const fd = tryOpen(path);
      if (fd >= 0) return { path, fd };
    }
    throw new LoadError(`${name}: cannot open shared object file: No such file or directory`);
  }

  /** The compiled library of the kernel's content `id`: this worker's, or compiled from the content now. */
  private compiled(id: number, size: number, path: string, attempt: Attempt | null): Compiled {
    const have = modules.get(id);
    if (have) return compiledOf(have);
    const t0 = performance.now();
    const bytes = this.read(id, size, path);
    const c = compile(id, path, bytes);
    modules.set(id, c);
    this.host.phase('dl.compile', performance.now() - t0);
    // The kernel keeps it for this process's new threads and children, and for other processes.
    if (attempt) {
      this.host.post({ type: 'dl-module', module: { id, module: c.module, results: [...c.results], globals: c.globals } });
      attempt.compiled.push(id);
    }
    return c;
  }

  /** The content the kernel holds for this process (dl_read). */
  private read(id: number, size: number, path: string): Uint8Array {
    const out = new Uint8Array(size);
    let done = 0;
    while (done < size) {
      const r = this.host.sys.call(K.dl_read, id, done, Math.min(size - done, MAX_IO_BYTES));
      if (!(r instanceof Uint8Array) || r.length === 0) throw new LoadError(`${path}: cannot read it (errno ${typeof r === 'number' ? -r : E.IO})`);
      out.set(r, done);
      done += r.length;
    }
    return out;
  }

  /**
   * The libraries whose symbols entry `index`'s imports see after the main
   * program's: those that were RTLD_GLOBAL when it was loaded (the registry
   * says how many), then its dependencies. The same in every thread and
   * forked child, whatever has become RTLD_GLOBAL since.
   */
  private importScope(index: number, deps: number[]): Lib[] {
    const out = this.globalLibs(this.host.mem.i32[this.l(index, L_SCOPE)] >>> 16);
    this.addDeps(deps, out, new Set(out.map((l) => l.index)));
    return out;
  }

  /** What dlsym(handle) sees: the library and its dependencies, breadth first. */
  private handleScope(lib: Lib): Lib[] {
    const out = [lib];
    this.addDeps(lib.deps, out, new Set([lib.index]));
    return out;
  }

  private addDeps(deps: number[], out: Lib[], seen: Set<number>): void {
    const queue = [...deps];
    while (queue.length) {
      const d = this.libs[queue.shift()!];
      if (d && !seen.has(d.index)) {
        seen.add(d.index);
        out.push(d);
        queue.push(...d.deps);
      }
    }
  }

  private mainSymbol(name: string): number | null {
    const f = this.host.exports()[name];
    const main = this.scanMain();
    if (typeof f === 'function' && !internal(name)) {
      const slot = main.slots.get(name);
      if (slot !== undefined) return slot;
      this.ensureMain();
      return this.mainExtra.get(name) ?? null;
    }
    return main.data.get(name) ?? null;
  }

  private libSymbol(lib: Lib, name: string): number | null {
    if (lib.funcSlot.has(name)) return lib.funcSlot.get(name)!;
    if (lib.data.has(name)) return lib.data.get(name)!;
    if (lib.tls.has(name)) return lib.tlsBase + lib.tls.get(name)!;
    return null;
  }

  /**
   * A tag a library imports: the program's, else one of a library in its scope (as functions), else, for the
   * C++ one, this thread's own. So every module of the thread throws and catches C++ exceptions with the same
   * tag (exceptions stay in their thread: each thread has its own instances).
   */
  private tagFor(name: string, scope: Lib[]): WebAssembly.Tag | null {
    const own = this.host.exports()[name];
    if (own instanceof WebAssembly.Tag) return own;
    for (const l of scope) if (l.exports[name] instanceof WebAssembly.Tag) return l.exports[name];
    if (name !== CPP_TAG) return null;
    return (this.cppTag ??= new WebAssembly.Tag({ parameters: ['i32'] }));
  }

  /** The exports of this thread's libraries, in the order they were loaded. */
  libraryExports(): Record<string, unknown>[] {
    return this.libs.flatMap((l) => (l ? [l.exports] : []));
  }

  private findFunc(name: string, scope: Lib[]): unknown {
    if (internal(name)) return undefined;
    const f = this.host.exports()[name];
    if (typeof f === 'function') return f;
    for (const l of scope) if (typeof l.exports[name] === 'function') return l.exports[name];
    return undefined;
  }

  private instantiate(
    index: number,
    path: string,
    c: Compiled,
    memoryBase: number,
    deps: number[],
    how: 'new' | 'thread' | 'fork',
    fork?: ForkDl,
  ): Lib {
    const host = this.host;
    const t = host.table();
    const d = c.dylink;
    const scope = this.importScope(index, deps);
    let tableBase: number;
    if (how === 'new') {
      const top = Math.max(t.length, Atomics.load(host.mem.i32, (this.reg + R_TABLE_TOP) >> 2));
      const align = 2 ** d.tableAlign;
      tableBase = (top + align - 1) & -align;
      t.grow(tableBase + d.tableSize - t.length);
    } else {
      // Its slots are there: growFor() made room for all the libraries replayTo() loads.
      tableBase = host.mem.i32[this.l(index, L_TABLE_BASE)];
    }
    const glob = (v: number, mutable = false): WebAssembly.Global => new WebAssembly.Global({ value: 'i32', mutable }, v);
    // Keyed by the library's names: no prototype to reach through (as the program's, process.ts buildImports()).
    const env: Record<string, unknown> = Object.create(null);
    const got: Record<string, Record<string, WebAssembly.Global>> = { 'GOT.mem': Object.create(null), 'GOT.func': Object.create(null) };
    const h5box: Record<string, unknown> = Object.create(null);
    const wali: Record<string, unknown> = Object.create(null);
    const created: WebAssembly.Global[] = [];
    const undefinedSyms: string[] = [];
    const exps = host.exports();
    for (const imp of c.imports) {
      // import-info names a symbol env.<name>, whether it is imported as a function or through the GOT.
      const weak = d.weakImports.has(`${imp.module}.${imp.name}`) || d.weakImports.has(`env.${imp.name}`);
      const n = imp.name;
      if (imp.module === 'env') {
        if (imp.kind === 'memory' && n === 'memory') env[n] = host.mem.memory;
        else if (imp.kind === 'table' && n === '__indirect_function_table') env[n] = t;
        else if (n === '__stack_pointer') env[n] = host.stackPointer();
        else if (n === '__memory_base') env[n] = glob(memoryBase);
        else if (n === '__table_base') env[n] = glob(tableBase);
        else if (n === '__tls_base') {
          const g = glob(0, true);
          created.push(g);
          env[n] = g;
        } else if (n === '__asyncify_state' || n === '__asyncify_data') {
          if (!(exps[n] instanceof WebAssembly.Global)) {
            throw new LoadError(`${path} went through Asyncify, but the program does not share its Asyncify state (prepare it again)`);
          }
          env[n] = exps[n];
        } else if (imp.kind === 'tag') {
          const tag = this.tagFor(n, scope);
          if (tag) env[n] = tag;
          else undefinedSyms.push(`${n} (tag)`);
        } else if (imp.kind === 'function' && JMP.test(n)) {
          env[n] = host.jmpImport(n);
        } else if (imp.kind === 'function') {
          const f = this.findFunc(n, scope);
          if (f) env[n] = f;
          else if (weak) {
            env[n] = () => host.fault(`${path}: called ${n}, a weak function nobody defines`);
          } else undefinedSyms.push(n);
        } else undefinedSyms.push(`${n} (${imp.kind})`);
      } else if (imp.module === 'GOT.mem' || imp.module === 'GOT.func') {
        let v: number | null = null;
        if (imp.module === 'GOT.func') {
          const f = this.findFunc(n, scope);
          if (f && exps[n] === f) v = this.mainSymbol(n);
          for (const l of scope) if (v === null && f && l.exports[n] === f) v = l.funcSlot.get(n) ?? null;
        } else {
          v = this.scanMain().data.get(n) ?? null;
          for (const l of scope) if (v === null) v = l.data.get(n) ?? (l.tls.has(n) ? l.tlsBase + l.tls.get(n)! : null);
        }
        // A symbol of the library itself (taken by address inside it) is set after instantiation.
        if (v === null && !weak && !c.exports.some((e) => e.name === n)) undefinedSyms.push(n);
        got[imp.module][n] = glob(v ?? 0, true);
      } else if (imp.module === 'h5box') {
        if (n === 'signal_word') h5box[n] = host.signalWord;
        else if (n === 'signal_poll') h5box[n] = () => host.signalPoll();
        else if (n === 'side_depth') h5box[n] = this.sideDepth;
        else undefinedSyms.push(`h5box.${n}`);
      } else if (imp.module === 'wali') {
        // <setjmp.h> declares the setjmp family as imports of the runtime; system calls straight from the
        // library (Rust's std gets argv so) are the runtime's own, as in the main program. wali-musl's
        // <fenv.h> declares its functions as imports of module wali too, which the runtime does not have:
        // the program's libc defines them (a static program links those in), and the library gets those.
        wali[n] = JMP.test(n) ? host.jmpImport(n) : host.waliImport(n, c.results.get(n) ?? [], this.findFunc(n, scope));
      } else {
        undefinedSyms.push(`${imp.module}.${n}`);
      }
    }
    if (undefinedSyms.length) throw new LoadError(`${path}: undefined symbol: ${undefinedSyms.slice(0, 5).join(', ')}`);
    let instance: WebAssembly.Instance;
    try {
      instance = new WebAssembly.Instance(c.module, { env, ...got, h5box, wali } as WebAssembly.Imports);
    } catch (err) {
      throw new LoadError(`${path}: ${(err as Error).message}`);
    }
    const ex = instance.exports as Record<string, any>;
    host.mem.refresh();
    // A table slot for every exported function: its own entry if it has one, else one after its range.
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
    const extraBase = tableBase + d.tableSize;
    if (how === 'new') t.grow(extra.length);
    else if (extraBase + extra.length > t.length) throw new LoadError(`${path}: its table slots differ between threads`);
    extra.forEach((n, k) => {
      t.set(extraBase + k, ex[n]);
      own.set(ex[n], extraBase + k);
    });
    for (const n of names) funcSlot.set(n, own.get(ex[n])!);
    // Its data and thread-local symbols.
    const data = new Map<string, number>();
    const tls = new Map<string, number>();
    for (const e of c.exports) {
      if (e.kind !== 'global' || internal(e.name) || c.globals.includes(e.name)) continue;
      const v = (ex[e.name] as WebAssembly.Global).value as number;
      if (d.tlsExports.has(e.name)) tls.set(e.name, v);
      else data.set(e.name, memoryBase + v);
    }
    for (const [name, g] of Object.entries(got['GOT.func'])) if (g.value === 0 && funcSlot.has(name)) g.value = funcSlot.get(name)!;
    for (const [name, g] of Object.entries(got['GOT.mem'])) if (g.value === 0 && data.has(name)) g.value = data.get(name)!;
    // Data that holds addresses: once per process (the memory is shared; a forked child has it relocated).
    if (how === 'new' && typeof ex.__wasm_apply_data_relocs === 'function') ex.__wasm_apply_data_relocs();
    // This thread's thread-local block.
    const globals = [...c.globals.map((n) => ex[n] as WebAssembly.Global), ...created];
    let tlsBase = 0;
    if (how === 'fork') {
      const saved = fork?.globals[index];
      if (!saved || saved.length !== globals.length) throw new LoadError(`${path}: the state fork() carried over does not match`);
      globals.forEach((g, k) => (g.value = saved[k]));
      tlsBase = fork!.tls[index] ?? 0;
    } else if (how === 'new' && ex.__tls_base instanceof WebAssembly.Global && ex.__tls_base.value) {
      // The instance that initialised the memory has its block in the library's own data.
      tlsBase = ex.__tls_base.value as number;
    } else if (typeof ex.__wasm_init_tls === 'function') {
      const size = (ex.__tls_size?.value as number) ?? 0;
      const align = Math.max(16, (ex.__tls_align?.value as number) ?? 16);
      if (size > 0) {
        tlsBase = this.tlsAlloc(size, align, path);
        ex.__wasm_init_tls(tlsBase);
      }
    }
    const lib: Lib = {
      index,
      path,
      memoryBase,
      tableBase,
      tableEnd: extraBase + extra.length,
      exports: ex,
      globals,
      funcSlot,
      data,
      tls,
      tlsBase,
      deps,
    };
    this.libs[index] = lib;
    return lib;
  }

  /** A thread-local block of `size` bytes, from this thread's chunks of process memory. */
  private tlsAlloc(size: number, align: number, path: string): number {
    let p = (this.tlsPtr + align - 1) & -align;
    if (!this.tlsEnd || p + size > this.tlsEnd) {
      const len = (size + align + A.PAGE_SIZE - 1) & -A.PAGE_SIZE;
      const r = this.host.tryMmap(len);
      if (r < 0) throw new LoadError(`${path}: no memory for its thread-local data (errno ${-r})`);
      this.tlsChunks.push([r, len]);
      this.tlsEnd = r + len;
      p = (r + align - 1) & -align;
    }
    this.tlsPtr = p + size;
    return p;
  }

  // --- fork --------------------------------------------------------------------------------

  /** What a forked child needs to rebuild this thread's libraries. */
  capture(): ForkDl | undefined {
    if (!this.reg) return undefined;
    const globals: (number | bigint)[][] = [];
    const tls: number[] = [];
    for (const lib of this.libs) {
      if (!lib) continue;
      globals[lib.index] = lib.globals.map((g) => g.value as number | bigint);
      tls[lib.index] = lib.tlsBase;
    }
    return { globals, tls, arena: [this.tlsPtr, this.tlsEnd] };
  }
}

/** Checks and compiles a library's content (the bad-file table of docs/dynamic-loading.md, 第 11 条). */
function compile(id: number, path: string, bytes: Uint8Array): Compiled {
  let dylink: Dylink;
  try {
    dylink = parseDylink(bytes);
  } catch (err) {
    throw new LoadError(`${path}: ${(err as Error).message}`);
  }
  let prepared: { bytes: Uint8Array; info: WasmInfo; globalExports: { name: string }[] };
  try {
    const info = parseWasm(bytes);
    // A library that touches no memory imports none (and has no data, TLS or globals to carry over).
    prepared = info.memory ? prepareModule(bytes) : { bytes, info, globalExports: [] };
  } catch (err) {
    throw new LoadError(`${path}: invalid module: ${(err as Error).message}`);
  }
  const info = prepared.info;
  if (info.hasActiveData) throw new LoadError(`${path}: has active data segments (not linked with --shared-memory)`);
  // Passive segments are copied in by the start function; without one the data would stay zero.
  if (!info.hasStart && dylink.memorySize > 0) throw new LoadError(`${path}: no start function to initialise its data`);
  if (info.memory && (!info.memory.imported || !info.memory.shared)) throw new LoadError(`${path}: does not import a shared memory`);
  const has = (module: string, name: string): boolean => info.imports.some((i) => i.module === module && i.name === name);
  const asyncified = has('env', '__asyncify_state');
  const usesJmp = info.imports.some((i) => (i.module === 'env' || i.module === 'wali') && /setjmp$/.test(i.name));
  if (usesJmp && !asyncified) throw new LoadError(`${path}: uses setjmp() but did not go through Asyncify (prepare-wasm --side-asyncify)`);
  if (!asyncified && !has('h5box', 'side_depth')) throw new LoadError(`${path}: not prepared for h5box (tools/prepare-wasm.mjs)`);
  let module: WebAssembly.Module;
  try {
    module = new WebAssembly.Module(prepared.bytes as BufferSource);
  } catch (err) {
    throw new LoadError(`${path}: invalid module: ${(err as Error).message}`);
  }
  const results = new Map<string, number[]>();
  for (const i of info.imports) {
    if (i.kind === 'func' && i.module === 'wali') results.set(i.name, info.types[i.typeIndex ?? -1]?.results ?? []);
  }
  return {
    id,
    module,
    dylink,
    imports: WebAssembly.Module.imports(module),
    exports: WebAssembly.Module.exports(module),
    results,
    globals: prepared.globalExports.map((g) => g.name),
  };
}
