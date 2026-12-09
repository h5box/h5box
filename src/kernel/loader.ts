// Executable loading: turns a file in the VFS into something a worker can run.
//
// Supported formats:
//   * WebAssembly modules targeting the Linux syscall interface (WALI) or
//     WASI preview 1;
//   * `#!` scripts, which are redirected to their interpreter;
//   * JavaScript executables (see scriptImage below);
//   * AArch64 Linux executables (ELF), run by the translator of src/arm64, if the kernel was booted with it.

import { O_RDONLY, X_OK } from '../shared/abi.ts';
import { utf8Decode } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { WASI_MODULES, WASI_THREADS_MODULE, isWasm, prepareModule, prepareModuleAsync, type PreparedModule, type WasmInfo } from '../wasm/module.ts';
// --- signal poll (begin) ---
import { SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT } from '../wasm/module.ts';
// --- signal poll (end) ---
// --- arm64 (begin) ---
import { CACHE_ID, createCache } from '../arm64/cache.ts';
import { argsFit, isArm64Elf, parseElf } from '../arm64/elf.ts';
import { WASM_PAGE_SIZE } from '../shared/abi.ts';
import { sha256Hex } from '../shared/sha256.ts';
// --- arm64 (end) ---
import { DL_REGISTRY } from './dl.ts';
import { pathToString, type File, type Path } from './fs/file.ts';
import type { Inode } from './fs/inode.ts';
import { MemFile } from './fs/memfs.ts';
import type { Vfs } from './fs/vfs.ts';
import type { Arm64CacheManager, Arm64CacheModule, Arm64CacheOption, Arm64CacheStore, ModuleDescriptor, Platform } from './platform.ts';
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
  // --- arm64 (begin) ---
  /** A dynamically linked AArch64 program: the program interpreter (ld.so) it asks for, loaded with it at each exec. */
  interpreter?: string;
  // --- arm64 (end) ---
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

function hit(inode: Inode, e: CacheEntry | undefined): e is CacheEntry {
  return e !== undefined && e.mtime === inode.mtime && e.size === inode.size && e.modCount === inode.modCount;
}

const MAX_INTERPRETER_DEPTH = 4;
/** Default cap on total memory bytes held by cached AArch64 translation SABs in one kernel (128 MiB). */
const DEFAULT_ARM64_MEMORY_MAX = 128 << 20;

interface Arm64Core {
  module: WebAssembly.Module;
  sha256: string | null;
}

export class Loader {
  private readonly vfs: Vfs;
  private readonly cache = new WeakMap<Inode, CacheEntry>();

  /** Whether JavaScript executables may run (KernelOptions.jsExecutables). */
  private readonly scripts: boolean;

  // --- arm64 (begin) ---
  /** Whether AArch64 Linux executables may run (KernelOptions.arm64). */
  private readonly arm64: Arm64Option | null;
  /** Program interpreters (ld.so) loaded for dynamically linked executables (no unused translation SAB). */
  private readonly interpCache = new WeakMap<Inode, CacheEntry>();
  /** Each dynamically linked program with the interpreter it was last paired with. */
  private readonly pairs = new WeakMap<ExecImage, { interp: SharedArrayBuffer; image: Promise<ExecImage> }>();
  /** Loaded AArch64 translation SABs in LRU order (oldest first), bounded by arm64MemoryMax. */
  private readonly arm64Lru = new Map<SharedArrayBuffer, { inode: WeakRef<Inode>; program: WeakRef<ExecImage> | null }>();
  private readonly arm64MemoryMax: number;
  private readonly inUseArm64: (() => Set<SharedArrayBuffer>) | undefined;
  private arm64CorePromise: Promise<Arm64Core> | null = null;
  private arm64ManagerPromise: Promise<Arm64CacheManager | null> | null = null;
  private arm64Manager: Arm64CacheManager | null = null;
  // --- arm64 (end) ---
  /** Yields a macrotask while copying large wasm modules during preparation. */
  private readonly yieldTurn: (() => Promise<void>) | undefined;

  constructor(
    vfs: Vfs,
    scripts = false,
    arm64: Arm64Option | boolean = false,
    yieldTurn?: () => Promise<void>,
    inUseArm64?: () => Set<SharedArrayBuffer>,
  ) {
    this.vfs = vfs;
    this.scripts = scripts;
    this.arm64 = arm64 === true ? {} : arm64 ? { ...arm64 } : null;
    this.arm64MemoryMax = this.arm64?.memoryMaxBytes ?? DEFAULT_ARM64_MEMORY_MAX;
    this.inUseArm64 = inUseArm64;
    this.yieldTurn = yieldTurn;
  }

  async load(
    ctx: FsContext,
    cred: Cred,
    base: Path,
    path: string,
    argv: string[],
    task: Task | null,
    depth = 0,
    nofollow = false,
  ): Promise<LoadedExecutable> {
    if (depth > MAX_INTERPRETER_DEPTH) throw new KError(E.LOOP);
    const lookup = this.vfs.walk(ctx, base, path, !nofollow, task);
    const nodes = lookup.path;
    const inode = nodes[nodes.length - 1].inode;
    if (nofollow && inode.isSymlink) throw new KError(E.LOOP);
    const absolute = pathToString(nodes);
    const scriptArg = base === ctx.cwd ? path : absolute;
    return this.loadInode(ctx, cred, inode, absolute, scriptArg, argv, task, depth);
  }

  /**
   * Loads an executable directly from an open file descriptor (execveat(AT_EMPTY_PATH)).
   * For non-O_CLOEXEC path-backed scripts, passes file.path (memfd uses /dev/fd/<dirfd>);
   * O_CLOEXEC #! scripts fail with ENOENT as on Linux (BINPRM_FLAGS_PATH_INACCESSIBLE).
   */
  async loadFile(
    ctx: FsContext,
    cred: Cred,
    file: File,
    dirfd: number,
    argv: string[],
    task: Task | null,
    cloexec = false,
  ): Promise<LoadedExecutable> {
    const inode = file.inode;
    if (!inode) throw new KError(E.ACCES);
    if (inode.isSymlink) throw new KError(E.LOOP);
    const absolute = file.path ? pathToString(file.path) : `/dev/fd/${dirfd}`;
    return this.loadInode(ctx, cred, inode, absolute, absolute, argv, task, 0, cloexec);
  }

  private async loadInode(
    ctx: FsContext,
    cred: Cred,
    inode: Inode,
    absolute: string,
    scriptArg: string,
    argv: string[],
    task: Task | null,
    depth: number,
    cloexec = false,
  ): Promise<LoadedExecutable> {
    if (inode.isDir) throw new KError(E.ACCES);
    if (!inode.isRegular) throw new KError(E.ACCES);
    this.vfs.mayAccess(inode, cred, X_OK);

    // A MemFile's metadata is already authoritative in memory: check the compiled-module cache first so
    // re-executing a program whose memfs copy was dropped after compilation does not reload it from the image.
    if (inode instanceof MemFile) {
      const cached = this.cache.get(inode);
      if (hit(inode, cached)) {
        let image = await cached.image;
        // --- arm64 (begin) ---
        if (image.interpreter !== undefined) image = await this.withInterpreter(ctx, cred, ctx.cwd, image, inode, task);
        else if (image.descriptor.arm64?.cache) this.touchArm64(image.descriptor.arm64.cache);
        // --- arm64 (end) ---
        return { image: { ...image, path: absolute }, argv };
      }
    }

    const head = await inode.readAsync(0, 256);

    if (head.length >= 2 && head[0] === 0x23 && head[1] === 0x21) {
      if (cloexec) throw new KError(E.NOENT);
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
      next.push(scriptArg, ...argv.slice(1));
      return this.load(ctx, cred, ctx.cwd, interp, next, task, depth + 1);
    }

    const script = isScript(head);
    if (script && !this.scripts) {
      if (inode instanceof MemFile) inode.sb.trimCache();
      throw new KError(E.ACCES, 'JavaScript executables are not enabled');
    }
    // --- arm64 (begin) ---
    // Without the option, such a file is what it was before: not an executable of this kernel.
    const arm64 = this.arm64 !== null && isArm64Elf(head);
    // --- arm64 (end) ---
    if (!isWasm(head) && !script && !arm64) {
      if (inode instanceof MemFile) inode.sb.trimCache();
      throw new KError(E.NOEXEC);
    }

    let image = await this.image(inode, script ? 'script' : arm64 ? 'arm64' : 'wasm');
    // --- arm64 (begin) ---
    if (image.interpreter !== undefined) image = await this.withInterpreter(ctx, cred, ctx.cwd, image, inode, task);
    else if (image.descriptor.arm64?.cache) this.touchArm64(image.descriptor.arm64.cache);
    // --- arm64 (end) ---
    return { image: { ...image, path: absolute }, argv };
  }

  /** The image of the file `inode`, made once for each version of the file. */
  private async image(inode: Inode, kind: 'script' | 'arm64' | 'arm64-interp' | 'wasm'): Promise<ExecImage> {
    const store = kind === 'arm64-interp' ? this.interpCache : this.cache;
    let entry = store.get(inode);
    if (!hit(inode, entry)) {
      // Files on external storage may answer later; the others at once, so nothing comes between here and the cache.
      // compileImage() passes prepareModule()'s bytes (which may alias `bytes` on its zero-copy fast path) synchronously
      // to WebAssembly.compile() before any await, scriptImage() calls utf8Decode(), and arm64Image() calls parseElf()
      // and copies into a SharedArrayBuffer synchronously, none mutating `bytes` or reading it after await (async sliced
      // preparation below only runs on detached or COW-shared buffers), so no defensive `.slice()` copy is needed.
      const read = inode.readAsync(0, inode.size);
      const bytes = read instanceof Promise ? await read : read;
      // Another concurrent load may have compiled and cached the same inode while read awaited.
      entry = store.get(inode);
      const memFile = inode instanceof MemFile ? inode : null;
      const evictable = memFile !== null && memFile.sb.cacheLimit !== Infinity;
      if (!hit(inode, entry)) {
        let imagePromise: Promise<ExecImage>;
        if (kind === 'script') {
          imagePromise = scriptImage(bytes);
          if (evictable) memFile.drop();
        } else if (kind === 'arm64' || kind === 'arm64-interp') {
          imagePromise = this.arm64Image(bytes, inode, kind === 'arm64-interp');
          if (evictable) memFile.drop();
        } else {
          // Dropping an unchanged lazy MemFile detaches `bytes`; otherwise shareContents() marks it copy-on-write,
          // so prepareModuleAsync() can safely yield while copying large binaries without racing with writes.
          const dropped = evictable && memFile.drop();
          let input = bytes;
          let sliceYield: (() => Promise<void>) | undefined;
          if (this.yieldTurn && bytes.byteLength >= PREPARE_SLICE_BYTES && memFile) {
            if (dropped) sliceYield = this.yieldTurn;
            else if (memFile.isLoaded) {
              input = memFile.shareContents();
              sliceYield = this.yieldTurn;
            }
          }
          imagePromise = compileImage(input, sliceYield);
        }
        const made: CacheEntry = { mtime: inode.mtime, size: inode.size, modCount: inode.modCount, image: imagePromise };
        entry = made;
        store.set(inode, made);
        made.image.catch(() => {
          if (store.get(inode) === made) store.delete(inode);
        });
      } else if (evictable) {
        memFile.drop();
      }
    }
    return entry.image;
  }

  // --- arm64 (begin) ---
  /** Loads and compiles the AArch64 core once per kernel (and hashes it in parallel when cache persistence is on). */
  private getArm64Core(): Promise<Arm64Core> {
    if (!this.arm64CorePromise) {
      const option = this.arm64!;
      const wantHash = arm64CacheRequested(option);
      const p: Promise<Arm64Core> = option.loadCore
        ? option.loadCore().then(async (source) => {
            const bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
            const [module, sha256] = await Promise.all([
              WebAssembly.compile(source),
              wantHash ? sha256Hex(bytes) : Promise.resolve(null),
            ]);
            return { module, sha256 };
          })
        : Promise.reject(new Error('this platform does not have it'));
      // A failed load is not kept: the next program asks again.
      p.catch(() => {
        if (this.arm64CorePromise === p) this.arm64CorePromise = null;
      });
      this.arm64CorePromise = p;
    }
    return this.arm64CorePromise;
  }

  /** Lazily initializes the persistent translation cache manager when `arm64.cache` is enabled; never fails exec. */
  private getArm64Manager(): Promise<Arm64CacheManager | null> {
    if (!arm64CacheRequested(this.arm64) || !this.arm64?.loadCache) return Promise.resolve(null);
    if (!this.arm64ManagerPromise) {
      const option = this.arm64;
      const log: Platform['log'] = option.log ?? (() => {});
      const yieldMacrotask = this.yieldTurn ?? (() => Promise.resolve());
      this.arm64ManagerPromise = option
        .loadCache!()
        .then((mod) => {
          const cfg = option.cache;
          const store = isArm64CacheStore(cfg) ? cfg : mod.openStore(cfg === true ? {} : (cfg as Arm64CacheOption), log);
          if (!store) return null;
          const maxImageBytes = !isArm64CacheStore(cfg) && typeof cfg === 'object' ? cfg.maxImageBytes : undefined;
          const mgr = mod.createManager(store, { maxImageBytes, log, yieldMacrotask });
          this.arm64Manager = mgr;
          return mgr;
        })
        .catch((err) => {
          log('warn', `arm64 cache disabled: ${(err as Error)?.message ?? err}`);
          return null;
        });
    }
    return this.arm64ManagerPromise;
  }

  private arm64Image(bytes: Uint8Array, inode: Inode, forInterp: boolean): Promise<ExecImage> {
    let end: number;
    let text: [number, number];
    let interp: string | null;
    try {
      const elf = parseElf(bytes);
      end = elf.end;
      text = elf.text;
      interp = elf.interp;
    } catch (err) {
      return Promise.reject(new KError(E.NOEXEC, `AArch64 executable: ${(err as Error).message}`));
    }
    const elf = new SharedArrayBuffer(bytes.byteLength);
    new Uint8Array(elf).set(bytes);
    // Keep `bytes` out of the async frame so dropping the MemFile frees it before the core finishes compiling.
    return this.arm64Build(elf, end, text, interp, inode, forInterp);
  }

  private async arm64Build(
    elf: SharedArrayBuffer,
    end: number,
    text: [number, number],
    interp: string | null,
    inode: Inode,
    forInterp: boolean,
  ): Promise<ExecImage> {
    const option = this.arm64!;
    const jit = option.jit !== false;
    const needsCache = jit && interp === null && !forInterp;
    const [core, manager] = await Promise.all([
      this.getArm64Core().catch((err: Error) => {
        throw new KError(E.NOEXEC, `AArch64 executable: the core that runs it (arm64.core.wasm) could not be loaded: ${err.message}`);
      }),
      needsCache ? this.getArm64Manager() : Promise.resolve(null),
    ]);
    const tr = needsCache ? translations(text) : undefined;
    if (tr && manager && core.sha256) {
      await manager.restore(core.sha256, elf, null, text, tr.cache, tr.modules);
    }
    if (tr) this.trackArm64(tr.cache, inode, null);
    const info: WasmInfo = { types: [], imports: [], exports: [], memory: null, globals: [], tableCount: 0, hasStart: false, hasActiveData: false, exceptions: false };
    return {
      path: '',
      descriptor: {
        module: core.module,
        abi: 'arm64',
        globalExports: [],
        tableExport: null,
        asyncify: false,
        memoryImport: { module: '', name: '' },
        funcImports: [],
        // What is translated of this file's code is translated once: every process that runs it has this cache (a
        // dynamically linked program's is made with its interpreter's, buildArm64Pair), and compiled once (keepArm64Module).
        arm64: { elf, runtime: option.runtime, jit, ...tr },
      },
      info,
      initialPages: Math.ceil(end / WASM_PAGE_SIZE),
      maxPages: 32768,
      ...(interp !== null && { interpreter: interp }),
    };
  }

  /**
   * A dynamically linked AArch64 program with its program interpreter, as Linux's binfmt_elf loads one: the
   * interpreter must be an executable AArch64 file that needs none itself (it is put past the program, and the
   * program starts in it); a missing one is ENOENT, one the caller may not execute EACCES. The two together are made
   * once for each version of the pair.
   */
  private async withInterpreter(ctx: FsContext, cred: Cred, base: Path, program: ExecImage, programInode: Inode, task: Task | null): Promise<ExecImage> {
    const path = program.interpreter!;
    const nodes = this.vfs.walk(ctx, base, path, true, task).path;
    const inode = nodes[nodes.length - 1].inode;
    if (!inode.isRegular) throw new KError(E.ACCES);
    this.vfs.mayAccess(inode, cred, X_OK);
    let interp: ExecImage | undefined;
    if (inode instanceof MemFile) {
      const cached = this.cache.get(inode) ?? this.interpCache.get(inode);
      if (hit(inode, cached)) interp = await cached.image;
    }
    if (!interp) {
      if (!isArm64Elf(await inode.readAsync(0, 64))) {
        if (inode instanceof MemFile) inode.sb.trimCache();
        throw new KError(E.NOEXEC, `AArch64 executable: its interpreter ${path} is not an AArch64 ELF file`);
      }
      interp = await this.image(inode, 'arm64-interp');
    } else if (interp.descriptor.abi !== 'arm64') {
      throw new KError(E.NOEXEC, `AArch64 executable: its interpreter ${path} is not an AArch64 ELF file`);
    }
    if (interp.interpreter !== undefined) throw new KError(E.NOEXEC, `AArch64 executable: its interpreter ${path} asks for an interpreter itself`);
    const elf = interp.descriptor.arm64!.elf;
    const known = this.pairs.get(program);
    if (known?.interp === elf) {
      const image = await known.image;
      if (image.descriptor.arm64?.cache) this.touchArm64(image.descriptor.arm64.cache);
      return image;
    }
    const building = this.buildArm64Pair(program, elf, path, programInode);
    const entry = { interp: elf, image: building };
    this.pairs.set(program, entry);
    building.catch(() => {
      if (this.pairs.get(program) === entry) this.pairs.delete(program);
    });
    return building;
  }

  /** `program` with the interpreter `interp` (the bytes of `path`) put past it, where it starts. */
  private async buildArm64Pair(program: ExecImage, interp: SharedArrayBuffer, path: string, programInode: Inode): Promise<ExecImage> {
    const { elf, jit } = program.descriptor.arm64!;
    let base: number;
    let text: [number, number];
    let end: number;
    try {
      // Right past the program (Linux puts it at the top of the mmap area; here the mmap area starts past both, which
      // are the image the memory starts with, and the break, which never moves, stays the program's end).
      const main = parseElf(new Uint8Array(elf));
      base = main.end;
      const placed = parseElf(new Uint8Array(interp), base);
      // Linux takes one linked at fixed addresses too; every ld.so is position-independent, and one put where it
      // was linked would lie on the program or under it.
      if (placed.fixed) throw new Error('linked at fixed addresses (an interpreter is position-independent)');
      // The code of both, and what lies between: the interpreter of a musl program is its C library too.
      text = [Math.min(main.text[0], placed.text[0]), Math.max(main.text[1], placed.text[1])];
      end = placed.end;
    } catch (err) {
      throw new KError(E.NOEXEC, `AArch64 executable: its interpreter ${path}: ${(err as Error).message}`);
    }
    const tr = jit ? translations(text) : undefined;
    if (tr && arm64CacheRequested(this.arm64)) {
      const [core, manager] = await Promise.all([this.getArm64Core(), this.getArm64Manager()]);
      if (manager && core.sha256) {
        await manager.restore(core.sha256, elf, interp, text, tr.cache, tr.modules);
      }
    }
    if (tr) this.trackArm64(tr.cache, programInode, program);
    const arm64 = { ...program.descriptor.arm64!, interp: { elf: interp, base }, ...tr };
    return { ...program, descriptor: { ...program.descriptor, arm64 }, initialPages: Math.ceil(end / WASM_PAGE_SIZE), interpreter: undefined };
  }

  private touchArm64(cache: SharedArrayBuffer): void {
    const entry = this.arm64Lru.get(cache);
    if (!entry) return;
    this.arm64Lru.delete(cache);
    this.arm64Lru.set(cache, entry);
  }

  private trackArm64(cache: SharedArrayBuffer, inode: Inode, program: ExecImage | null): void {
    this.arm64Lru.delete(cache);
    this.arm64Lru.set(cache, { inode: new WeakRef(inode), program: program ? new WeakRef(program) : null });
    this.trimArm64Memory(cache);
  }

  /** Evicts least-recently-used idle AArch64 image caches when total SAB bytes exceed arm64MemoryMax. */
  private trimArm64Memory(keep: SharedArrayBuffer | null): void {
    let total = 0;
    for (const [sab, entry] of this.arm64Lru) {
      if (!entry.inode.deref() || (entry.program && !entry.program.deref())) {
        this.arm64Lru.delete(sab);
        this.arm64Manager?.forget(sab);
        continue;
      }
      total += sab.byteLength;
    }
    if (total <= this.arm64MemoryMax) return;
    const busy = this.inUseArm64?.();
    for (const [sab, entry] of [...this.arm64Lru]) {
      if (total <= this.arm64MemoryMax) break;
      if (sab === keep || busy?.has(sab)) continue;
      this.arm64Lru.delete(sab);
      total -= sab.byteLength;
      const prog = entry.program?.deref();
      if (prog) this.pairs.delete(prog);
      else {
        const inode = entry.inode.deref();
        if (inode) this.cache.delete(inode);
      }
      this.arm64Manager?.evict(sab);
    }
  }

  /** Called when an AArch64 process exits or execs away: schedules debounced persistence and checks memory cap. */
  arm64Exited(cache: SharedArrayBuffer): void {
    this.arm64Manager?.noteExit(cache);
    this.trimArm64Memory(null);
  }

  /** Flushes dirty persisted AArch64 caches asynchronously (KernelService.shutdown()). */
  async flushArm64Cache(): Promise<void> {
    if (!this.arm64ManagerPromise) return;
    const mgr = await this.arm64ManagerPromise.catch(() => null);
    await mgr?.flush();
  }

  /** Synchronously flushes bounded dirty AArch64 caches on kernel.stop() (Node CLI fast exit). */
  flushArm64CacheSync(): void {
    this.arm64Manager?.flushSync();
  }

  /** Current total bytes of tracked AArch64 image translation SABs in memory (for tests/diagnostics). */
  arm64MemoryBytes(): number {
    let total = 0;
    for (const sab of this.arm64Lru.keys()) total += sab.byteLength;
    return total;
  }
  // --- arm64 (end) ---

  /** Compiles a WebAssembly module from bytes held outside the box's VFS (kernel helpers: K6). */
  compileBytes(path: string, bytes: Uint8Array): Promise<ExecImage> {
    if (!isWasm(bytes)) return Promise.reject(new KError(E.NOEXEC, `${path}: not a WebAssembly module`));
    return compileImage(bytes).then((image) => ({ ...image, path }));
  }
}

/** Modules at least this large slice their section copy across macrotasks when `yieldTurn` is available. */
const PREPARE_SLICE_BYTES = 8 << 20;

function compileImage(bytes: Uint8Array, yieldTurn?: () => Promise<void>): Promise<ExecImage> {
  if (yieldTurn && bytes.byteLength >= PREPARE_SLICE_BYTES) {
    // Keep `bytes` out of compilePrepared()'s async frame so it can be freed before WebAssembly.compile finishes.
    return prepareModuleAsync(bytes, yieldTurn).then(compilePrepared, (err) => {
      throw new KError(E.NOEXEC, String((err as Error).message ?? err));
    });
  }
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
  const { bytes, info, globalExports, tableExport } = prepared;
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
    const compileP = WebAssembly.compile(bytes as BufferSource);
    module = await compileP;
  } catch (err) {
    throw new KError(E.NOEXEC, String((err as Error).message ?? err));
  }
  const mem = info.memory!;
  const descriptor: ModuleDescriptor = {
    module,
    abi,
    globalExports,
    tableExport,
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

// --- arm64 (begin) ---
/**
 * An AArch64 Linux executable: statically linked, at fixed addresses or position-independent. Nothing of it is
 * compiled here: the image is the file's bytes, which the worker's runtime (src/arm64/runtime.ts) puts into the
 * process's memory and runs, and its module is the core that executes them, the same for every such program. The memory starts as large as the program's segments reach (they sit at their own
 * addresses in it), and grows through the kernel's mmap like any other program's.
 */
export interface Arm64Option {
  /** Where a browser's process worker loads the runtime from (arm64.js, with importScripts) when it first runs such a program. */
  runtime?: string;
  /**
   * Whether the code a program runs often is translated to WebAssembly (the core's translator,
   * src/arm64/core/src/translate.rs). Default: true; false interprets every instruction (docs/arm64-jit.md).
   */
  jit?: boolean;
  /**
   * Persist translated AArch64 code across sessions (default: off unless explicitly set).
   * `true` uses platform defaults (IndexedDB in browsers, cache directory under Node); an object sets caps/directory;
   * a custom Arm64CacheStore may also be passed directly.
   */
  cache?: boolean | Arm64CacheOption | Arm64CacheStore;
  /** Max total memory bytes held by cached AArch64 translation SABs in one kernel (default: 128 MiB). */
  memoryMaxBytes?: number;
  /** The bytes of the core (src/arm64/core.wasm), which executes the instructions, from the platform (Platform.loadArm64Core); set by the kernel. */
  loadCore?: () => Promise<BufferSource>;
  /** Loads the persistence module (Platform.loadArm64Cache); set by the kernel. */
  loadCache?: () => Promise<Arm64CacheModule>;
  /** Kernel log sink for persistence warnings/diagnostics; set by the kernel. */
  log?: Platform['log'];
}

/** Whether `arm64` explicitly enables persistent translation caching (library API defaults to off). */
export function arm64CacheRequested(arm64: boolean | Arm64Option | null | undefined): boolean {
  return typeof arm64 === 'object' && arm64 !== null && arm64.jit !== false && !!arm64.cache;
}

function isArm64CacheStore(v: unknown): v is Arm64CacheStore {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as Arm64CacheStore).get === 'function' &&
    typeof (v as Arm64CacheStore).put === 'function' &&
    typeof (v as Arm64CacheStore).delete === 'function'
  );
}

/** The modules of each image's cache, by its CACHE_ID, for as long as the image is there. */
const compiled = new Map<number, WeakRef<Map<number, WebAssembly.Module>>>();
const gone = new FinalizationRegistry<number>((id) => compiled.delete(id));

/** The cache of the translations of an image whose code lies in [text[0], text[1]), and the map of their modules (keepArm64Module). */
function translations(text: [number, number]): { cache: SharedArrayBuffer; modules: Map<number, WebAssembly.Module> } {
  const cache = createCache(text[0], text[1]);
  const modules = new Map<number, WebAssembly.Module>();
  const id = new Int32Array(cache)[CACHE_ID];
  compiled.set(id, new WeakRef(modules));
  gone.register(modules, id);
  return { cache, modules };
}

/**
 * A module a worker compiled of the record at `record` of the cache `cache` (its CACHE_ID): the image keeps the first
 * one for every record, and the processes that run it after get them with their StartMessage, compiled, with what the
 * engine underneath has made of them since (the optimized code of a function that got hot in one process is the next
 * one's from its start). By the cache, not by the process: the message may come after the process has ended or execs.
 */
export function keepArm64Module(cache: number, record: number, module: WebAssembly.Module): void {
  const modules = compiled.get(cache)?.deref();
  if (modules && !modules.has(record)) modules.set(record, module);
}

/** An AArch64 program's arguments and environment go on its stack: too large for it, the exec or spawn fails (E2BIG). */
export function checkArm64Args(image: ExecImage, argv: string[], env: string[]): void {
  if (image.descriptor.arm64 && !argsFit(argv, env)) throw new KError(E.TOOBIG, 'arguments and environment too large for an AArch64 program\'s stack');
}
// --- arm64 (end) ---

/** Flags used when the kernel opens an executable for reading. */
export const EXEC_OPEN_FLAGS = O_RDONLY;
