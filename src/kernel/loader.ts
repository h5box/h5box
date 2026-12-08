// Executable loading: turns a file in the VFS into something a worker can run.
//
// Supported formats:
//   * WebAssembly modules targeting the Linux syscall interface (WALI) or
//     WASI preview 1;
//   * `#!` scripts, which are redirected to their interpreter;
//   * JavaScript executables (see scriptImage below).

import { O_RDONLY, X_OK } from '../shared/abi.ts';
import { utf8Decode } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { WASI_MODULES, WASI_THREADS_MODULE, isWasm, prepareModule, type PreparedModule, type WasmInfo } from '../wasm/module.ts';
// --- signal poll (begin) ---
import { SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT } from '../wasm/module.ts';
// --- signal poll (end) ---
import { DL_REGISTRY } from './dl.ts';
import type { Path } from './fs/file.ts';
import type { Inode } from './fs/inode.ts';
import { MemFile } from './fs/memfs.ts';
import type { Vfs } from './fs/vfs.ts';
import type { ModuleDescriptor } from './platform.ts';
import type { Cred, FsContext, Task } from './task.ts';

export interface ExecImage {
  /** Absolute path the image was loaded from. */
  path: string;
  descriptor: ModuleDescriptor;
  info: WasmInfo;
  initialPages: number;
  maxPages: number;
  // --- nodejs (begin) ---
  /** A JavaScript executable's program: its worker evaluates this instead of instantiating `descriptor`. */
  script?: string;
  // --- nodejs (end) ---
}

export interface LoadedExecutable {
  image: ExecImage;
  argv: string[];
}

interface CacheEntry {
  mtime: number;
  size: number;
  modCount: number;
  image: Promise<ExecImage>;
}

const MAX_INTERPRETER_DEPTH = 4;

export class Loader {
  private readonly vfs: Vfs;
  private readonly cache = new WeakMap<Inode, CacheEntry>();

  /** Whether JavaScript executables may run (KernelOptions.jsExecutables). */
  private readonly scripts: boolean;

  constructor(vfs: Vfs, scripts = false) {
    this.vfs = vfs;
    this.scripts = scripts;
  }

  async load(
    ctx: FsContext,
    cred: Cred,
    base: Path,
    path: string,
    argv: string[],
    task: Task | null,
    depth = 0,
  ): Promise<LoadedExecutable> {
    if (depth > MAX_INTERPRETER_DEPTH) throw new KError(E.LOOP);
    const lookup = this.vfs.walk(ctx, base, path, true, task);
    const nodes = lookup.path;
    const inode = nodes[nodes.length - 1].inode;
    if (inode.isDir) throw new KError(E.ACCES);
    if (!inode.isRegular) throw new KError(E.ACCES);
    this.vfs.mayAccess(inode, cred, X_OK);

    const absolute = nodes.length <= 1 ? '/' : nodes.slice(1).map((n) => '/' + n.name).join('');
    const hit = (e: CacheEntry | undefined): e is CacheEntry =>
      e !== undefined && e.mtime === inode.mtime && e.size === inode.size && e.modCount === inode.modCount;

    // A MemFile's metadata is already authoritative in memory: check the compiled-module cache first so
    // re-executing a program whose memfs copy was dropped after compilation does not reload it from the image.
    if (inode instanceof MemFile) {
      const cached = this.cache.get(inode);
      if (hit(cached)) {
        const image = await cached.image;
        return { image: { ...image, path: absolute }, argv };
      }
    }

    const head = await inode.readAsync(0, 256);

    if (head.length >= 2 && head[0] === 0x23 && head[1] === 0x21) {
      // "#!interpreter [optional-arg]"
      let end = head.indexOf(10);
      if (end < 0) end = head.length;
      const line = utf8Decode(head.subarray(2, end)).trim();
      if (inode instanceof MemFile) inode.sb.trimCache();
      if (line.length === 0) throw new KError(E.NOEXEC);
      const space = line.search(/[ \t]/);
      const interp = space < 0 ? line : line.slice(0, space);
      const arg = space < 0 ? '' : line.slice(space).trim();
      const next = [interp];
      if (arg) next.push(arg);
      next.push(path, ...argv.slice(1));
      return this.load(ctx, cred, base, interp, next, task, depth + 1);
    }

    const script = isScript(head);
    if (script && !this.scripts) {
      if (inode instanceof MemFile) inode.sb.trimCache();
      throw new KError(E.ACCES, 'JavaScript executables are not enabled');
    }
    if (!isWasm(head) && !script) {
      if (inode instanceof MemFile) inode.sb.trimCache();
      throw new KError(E.NOEXEC);
    }

    let entry = this.cache.get(inode);
    if (!hit(entry)) {
      // Files on external storage may answer later; the others at once, so nothing comes between here and the cache.
      // compileImage() calls prepareModule() and scriptImage() calls utf8Decode() synchronously before any await,
      // neither mutating nor retaining `bytes`, so no defensive `.slice()` copy is needed.
      const read = inode.readAsync(0, inode.size);
      const bytes = read instanceof Promise ? await read : read;
      // Another concurrent load may have compiled and cached the same inode while read awaited.
      entry = this.cache.get(inode);
      if (!hit(entry)) {
        const imagePromise = script ? scriptImage(bytes) : compileImage(bytes);
        // Once prepared/decoded, the executable's memfs bytes are no longer needed to run it: release them unless
        // image caching is unbounded (imageCacheBytes: Infinity).
        if (inode instanceof MemFile && inode.sb.cacheLimit !== Infinity) inode.drop();
        entry = { mtime: inode.mtime, size: inode.size, modCount: inode.modCount, image: imagePromise };
        this.cache.set(inode, entry);
        entry.image.catch(() => {
          if (this.cache.get(inode) === entry) this.cache.delete(inode);
        });
      } else if (inode instanceof MemFile && inode.sb.cacheLimit !== Infinity) {
        inode.drop();
      }
    }
    const image = await entry.image;
    return { image: { ...image, path: absolute }, argv };
  }
}

function compileImage(bytes: Uint8Array): Promise<ExecImage> {
  let prepared: PreparedModule;
  try {
    prepared = prepareModule(bytes);
  } catch (err) {
    return Promise.reject(new KError(E.NOEXEC, String((err as Error).message ?? err)));
  }
  // Keep `bytes` out of the async frame so dropping the MemFile frees it before WebAssembly.compile finishes.
  return compilePrepared(prepared);
}

async function compilePrepared(prepared: PreparedModule): Promise<ExecImage> {
  const info = prepared.info;
  const modules = new Set(info.imports.map((imp) => imp.module));
  // Anything from wali makes a WALI program, whatever else it imports.
  let abi: 'wali' | 'wasi' = 'wali';
  if (!modules.has('wali')) {
    // The interface before preview1, with other layouts under the same names: not run as what it is not.
    if (modules.has('wasi_unstable')) throw new KError(E.NOEXEC, 'a program for wasi_unstable, the interface before WASI preview1: not supported');
    // A program may take nothing from preview1 but a thread (wasi-threads): it is a WASI program all the same. A module with
    // no system imports at all runs as a WALI program.
    if (WASI_MODULES.some((m) => modules.has(m)) || modules.has(WASI_THREADS_MODULE)) abi = 'wasi';
  }
  const exported = (name: string): boolean => info.exports.some((e) => e.kind === 'func' && e.name === name);
  if (!exported('_start')) {
    // A WASI reactor is a library for an embedder to call into: there is nothing in it to run.
    const reactor = abi === 'wasi' && exported('_initialize');
    throw new KError(E.NOEXEC, reactor ? 'a WASI reactor (it exports _initialize, not _start): a library, not a program' : 'no _start export');
  }
  let module: WebAssembly.Module;
  try {
    module = await WebAssembly.compile(prepared.bytes as BufferSource);
  } catch (err) {
    throw new KError(E.NOEXEC, String((err as Error).message ?? err));
  }
  const mem = info.memory!;
  const descriptor: ModuleDescriptor = {
    module,
    abi,
    globalExports: prepared.globalExports,
    tableExport: prepared.tableExport,
    asyncify: info.exports.some((e) => e.name === 'asyncify_start_unwind'),
    memoryImport: { module: mem.importModule!, name: mem.importName! },
    funcImports: info.imports
      .filter((i) => i.kind === 'func')
      .map((i) => {
        const type = info.types[i.typeIndex ?? -1];
        return {
          module: i.module,
          name: i.name,
          params: type ? type.params : [],
          results: type ? type.results : [],
        };
      }),
    // --- signal poll (begin) ---
    signalPoll: info.imports.some((i) => i.module === SIGNAL_POLL_MODULE && i.name === SIGNAL_WORD_IMPORT),
    // --- signal poll (end) ---
    // --- dynamic loading (begin) ---
    dl: info.exports.some((e) => e.kind === 'global' && e.name === DL_REGISTRY),
    // --- dynamic loading (end) ---
  };
  return {
    path: '',
    descriptor,
    info,
    initialPages: mem.initial,
    maxPages: mem.maximum ?? 32768,
  };
}

// --- nodejs (begin) ---
/**
 * A JavaScript executable is a text file whose first line is SCRIPT_MAGIC,
 * followed by the body of a function: the program. The worker calls it with
 * one argument, the start context (src/runtime/script.ts). Such a process has
 * no WebAssembly module and no linear memory: it passes every byte through
 * the syscall channel. The Node.js runtime (/usr/bin/node) is one.
 *
 * Unlike a WebAssembly program, it is not confined to the box: it runs in
 * its worker with whatever the embedding page's origin may do. So the loader
 * runs these files only if the embedder allowed it when booting; otherwise
 * executing one fails with EACCES, as on a file system mounted noexec.
 */
export const SCRIPT_MAGIC = '//h5box:jsexe 1\n';

const SCRIPT_MAGIC_BYTES = new TextEncoder().encode(SCRIPT_MAGIC);

function isScript(head: Uint8Array): boolean {
  if (head.length < SCRIPT_MAGIC_BYTES.length) return false;
  for (let i = 0; i < SCRIPT_MAGIC_BYTES.length; i++) if (head[i] !== SCRIPT_MAGIC_BYTES[i]) return false;
  return true;
}

/** What a script image instantiates: nothing (the empty module, which needs no memory). */
const NO_MODULE: ModuleDescriptor = {
  module: new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])),
  abi: 'wali',
  globalExports: [],
  tableExport: null,
  asyncify: false,
  memoryImport: { module: '', name: '' },
  funcImports: [],
};

function scriptImage(bytes: Uint8Array): Promise<ExecImage> {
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
  return Promise.resolve({ path: '', descriptor: NO_MODULE, info, initialPages: 0, maxPages: 0, script: utf8Decode(bytes) });
}
// --- nodejs (end) ---

/** Flags used when the kernel opens an executable for reading. */
export const EXEC_OPEN_FLAGS = O_RDONLY;
