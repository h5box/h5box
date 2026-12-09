// The process runtime: the JavaScript half of a process. It lives in the
// worker that runs the program, instantiates the WebAssembly module, wires
// its imports to the kernel, and implements the control flow WebAssembly
// cannot express natively: fork(), setjmp()/longjmp(), execve(), signal
// handlers and thread start-up.

import * as A from '../shared/abi.ts';
import { Channel, SyscallClient, alignHostClock, hostNow } from '../shared/channel.ts';
import type { KValue } from '../shared/codec.ts';
import { E } from '../shared/errno.ts';
import { K } from '../shared/kcalls.ts';
import { ProcessStats } from '../shared/kstats.ts';
import { unwind, unwound } from '../shared/unwind.ts';
import type { ModuleDescriptor, StartMessage, WorkerToKernel } from '../kernel/platform.ts';
import { VAL_I64 } from '../wasm/module.ts';
// --- signal poll (begin) ---
import { SIGNAL_POLL_IMPORT, SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT } from '../wasm/module.ts';
// --- signal poll (end) ---
import { Mem } from './mem.ts';
import { RESTARTABLE, createWaliSyscalls, type WaliHost, type WaliImpl } from './wali/syscalls.ts';
import * as W from '../shared/wasi-types/errno.ts';
import { WASI_MODULES, WASI_THREADS_MODULE, WASI_THREAD_SPAWN, WASI_THREAD_START } from '../wasm/module.ts';
import { createWasiImports } from './wasi.ts';
// --- dynamic loading (begin) ---
import { DynamicLinker, receiveModules, type DlHost, type ForkDl } from './dl.ts';
import { VAL_I32 } from '../wasm/module.ts';
// --- dynamic loading (end) ---

// What the runtime throws through the program's frames goes past their catch_all handlers (C++ cleanups):
// unwind() throws an error those cannot catch and keeps this reason, which unwound() gives back.

/** Thrown through the program's frames when execve() replaces the image. */
class ExecUnwind {
  readonly kind = 'exec';
}

/** Thrown by longjmp(); caught at the top of the program's call stack. */
class LongjmpUnwind {
  readonly id: number;
  readonly value: number;
  constructor(id: number, value: number) {
    this.id = id;
    this.value = value;
  }
}

/** A fatal condition in the runtime itself (reported to the kernel as a crash). */
export class RuntimeFault extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeFault';
  }
}

/** Ends the thread with a RuntimeFault, past the program's catch_all handlers. */
function fault(message: string): never {
  unwind(new RuntimeFault(message));
}

interface Asyncify {
  start_unwind(data: number): void;
  stop_unwind(): void;
  start_rewind(data: number): void;
  stop_rewind(): void;
  get_state(): number;
}

const ASYNCIFY_NORMAL = 0;
const ASYNCIFY_UNWINDING = 1;
const ASYNCIFY_REWINDING = 2;

/** Size of the buffer the call stack is saved into while unwinding. */
const ASYNCIFY_STACK_BYTES = 1 << 20;
const ARENA_CHUNK_BYTES = 1 << 16;
/** setjmp() writes this word and then its slot's id at the start of the jmp_buf. */
const JMP_MAGIC = 0x6a6d7062;
// --- dynamic loading (begin) ---
/** The slot id of a jmp_buf whose setjmp() was refused (a library without Asyncify, or a C++ catch block, was on the stack). */
const JMP_REFUSED = 0xffffffff;
// --- dynamic loading (end) ---

interface JmpSlot {
  /** Saved call stack (a copy of the asyncify buffer at setjmp time). */
  ptr: number;
  cap: number;
  len: number;
  /** Shadow stack pointer at setjmp time. */
  sp: number;
  /** The jmp_buf setjmp() filled. */
  env: number;
  /** Signal mask to restore (sigsetjmp with savesigs), as a decimal string. */
  mask: string | null;
}

type Entry = { kind: 'start' } | { kind: 'thread'; fn: number; arg: number };

type Pending = { kind: 'fork' } | { kind: 'setjmp'; env: number; saveMask: boolean };

/** Runtime state handed from a forking parent to its child. */
interface ForkState {
  globals: (number | bigint)[];
  asyData: number;
  jmp: [number, number, number, number, number, number, string | null][];
  jmpNext: number;
  jmpFree: [number, number][];
  arenaPtr: number;
  arenaEnd: number;
  sigScratch: number;
  entry: Entry;
  // --- dynamic loading (begin) ---
  dl?: ForkDl;
  // --- dynamic loading (end) ---
}

type Exports = Record<string, any>;

export class ProcessRuntime implements WaliHost {
  mem!: Mem;
  sys!: SyscallClient;
  pid = 0;
  tid = 0;
  argv: string[] = [];
  envFile = '';
  bootTime = 0;
  readonly cpuCount: number;

  private readonly post: (msg: WorkerToKernel) => void;
  private image!: ModuleDescriptor;
  private exports: Exports = {};
  private table: WebAssembly.Table | null = null;
  private spGlobal: WebAssembly.Global | null = null;
  private asy: Asyncify | null = null;
  private asyData = 0;
  private unwinding = false;
  private pending: Pending | null = null;
  private resumeValue = 0;
  /**
   * Saved setjmp() states by slot id. The id lives in the jmp_buf itself, so
   * a program that copies a jmp_buf away and back (bash saves and restores
   * its top-level jmp_buf around nested evaluations) jumps to the setjmp()
   * that filled the copy, as it would with a real jmp_buf.
   */
  private jmp = new Map<number, JmpSlot>();
  private jmpNext = 1;
  /** Buffers of slots whose frames have returned, for reuse. */
  private jmpFree: { ptr: number; cap: number }[] = [];
  private arenaPtr = 0;
  private arenaEnd = 0;
  private sigScratch = 0;
  private signalDepth = 0;
  private entry: Entry = { kind: 'start' };
  private warned = new Set<string>();
  private debug = false;
  /** Kernel-call statistics (StartMessage.stats), and when the fork() in progress last moved on. */
  private stats: ProcessStats | null = null;
  private forkMark = 0;
  // --- signal poll (begin) ---
  /** False while an image is being instantiated (its start function may run). */
  private started = false;
  /** Address of this thread's signal word (StartMessage.signalWord). */
  private signalWord = 0;
  /** The runtime cleared the signal word; the next deliverSignals() sets it again. */
  private pollMuted = false;
  // --- signal poll (end) ---
  // --- dynamic loading (begin) ---
  /** The loader of this thread, for images that can load libraries (dl.ts); dlopen() and its family ask it. */
  dl: DynamicLinker | null = null;
  /** The system calls of this image, which libraries may import too. */
  private wali: Record<string, WaliImpl> = {};
  // --- dynamic loading (end) ---

  constructor(post: (msg: WorkerToKernel) => void, cpuCount: number) {
    this.post = post;
    this.cpuCount = cpuCount;
  }

  log(message: string): void {
    this.post({ type: 'log', message });
  }

  hasFunction(index: number): boolean {
    const t = this.table;
    return !!t && index < t.length && t.get(index) !== null;
  }

  // --- loading -------------------------------------------------------------------

  /** Instantiates the image described by `msg` (start, exec, fork or thread). */
  load(msg: StartMessage): void {
    if (msg.channel && msg.doorbell) {
      this.sys = new SyscallClient(new Channel(msg.channel), msg.doorbell);
      // This worker's host clock against the kernel's: CLOCK_MONOTONIC, CLOCK_REALTIME.
      alignHostClock(hostNow, msg.wallAhead, () => this.sys.call(K.host_time) as number);
      this.stats = msg.stats ? new ProcessStats(msg.stats.sab, msg.tid) : null;
      this.stats?.timeCalls(this.sys);
    }
    const loadStart = this.stats ? hostNow() : 0;
    if (msg.stats) this.stats?.phase(`${msg.type}.wait`, loadStart - msg.stats.posted);
    this.pid = msg.pid;
    this.tid = msg.tid;
    this.argv = msg.argv;
    this.envFile = msg.envFile;
    this.bootTime = msg.bootTime;
    this.debug = msg.debug ?? false;
    this.image = msg.image;
    this.mem = new Mem(msg.memory);

    // A fresh image starts with fresh runtime state.
    this.asyData = 0;
    this.unwinding = false;
    this.pending = null;
    this.jmp = new Map();
    this.jmpNext = 1;
    this.jmpFree = [];
    this.arenaPtr = this.arenaEnd = 0;
    this.sigScratch = 0;
    this.signalDepth = 0;
    this.entry = msg.type === 'thread' ? { kind: 'thread', fn: msg.threadFn!, arg: msg.threadArg! } : { kind: 'start' };

    // --- signal poll (begin) ---
    this.started = false;
    this.signalWord = msg.signalWord ?? 0;
    this.pollMuted = false;
    // --- signal poll (end) ---
    // --- dynamic loading (begin) ---
    // A new image has no libraries; the imports built next ask this loader.
    receiveModules(msg.dl);
    this.dl = msg.image.dl ? new DynamicLinker(this.dlHost()) : null;
    // --- dynamic loading (end) ---
    const instance = new WebAssembly.Instance(msg.image.module, this.buildImports(msg));
    if (this.stats) {
      this.forkMark = hostNow();
      this.stats.phase(`${msg.type}.instantiate`, this.forkMark - loadStart);
    }
    // A new thread's instance can take the memory for smaller than it is
    // (V8): its atomic and bulk accesses beyond the size it knows then trap
    // until the engine next tells it the size. A grow by nothing has it told
    // now (kernel/sigpoll.ts growthSeen; docs/architecture.md, 浏览器差异).
    if (msg.type === 'thread') msg.memory.grow(0);
    const ex = instance.exports as Exports;
    this.exports = ex;
    this.table = msg.image.tableExport ? (ex[msg.image.tableExport] as WebAssembly.Table) : null;
    this.asy = msg.image.asyncify
      ? {
          start_unwind: ex.asyncify_start_unwind,
          stop_unwind: ex.asyncify_stop_unwind,
          start_rewind: ex.asyncify_start_rewind,
          stop_rewind: ex.asyncify_stop_rewind,
          get_state: ex.asyncify_get_state,
        }
      : null;
    // The shadow stack pointer is, by toolchain convention, the first
    // mutable i32 global (and usually exported as __stack_pointer).
    const sp = ex.__stack_pointer ?? (msg.image.globalExports[0] ? ex[msg.image.globalExports[0].name] : null);
    this.spGlobal = sp instanceof WebAssembly.Global ? sp : null;
    // --- dynamic loading (begin) ---
    // A thread loads what the process has loaded before it runs; a forked child once its memory is the parent's.
    if (this.dl && msg.type !== 'fork') this.dl.attach(msg.type === 'thread' ? 'thread' : 'start');
    // --- dynamic loading (end) ---
    // --- signal poll (begin) ---
    this.started = true;
    // --- signal poll (end) ---
  }

  // --- dynamic loading (begin) ---
  /** What the loader (dl.ts) gets of this runtime. */
  private dlHost(): DlHost {
    const rt = this;
    const unimplemented = (name: string): WaliImpl => () => {
      rt.warnOnce(`wali.${name}`, `unimplemented import wali.${name} of a library (returning ENOSYS)`);
      return -E.NOSYS;
    };
    return {
      get mem() {
        return rt.mem;
      },
      get sys() {
        return rt.sys;
      },
      get tid() {
        return rt.tid;
      },
      get signalWord() {
        return rt.signalWord;
      },
      module: () => rt.image.module,
      exports: () => rt.exports,
      table: () => {
        if (!rt.table) fault('the program has no function table to load libraries into');
        return rt.table;
      },
      stackPointer: () => rt.spGlobal,
      mutableGlobals: () => new Set(rt.image.globalExports.map((g) => g.name)),
      asyncState: () => (rt.asy ? rt.asy.get_state() : ASYNCIFY_NORMAL),
      waliImport: (name, results, own) => (rt.wali[name] || !own ? rt.wrap(name, rt.wali[name] ?? unimplemented(name), results) : own),
      jmpImport: (name) => rt.wrap(name, rt.wali[name] ?? unimplemented(name), name.endsWith('setjmp') ? [VAL_I32] : []),
      signalPoll: () => rt.signalPoll(),
      tryMmap: (len) => rt.tryMmap(len),
      post: (msg) => rt.post(msg),
      log: (message) => rt.log(message),
      phase: (name, ms) => rt.stats?.phase(name, ms),
      fault,
    };
  }
  // --- dynamic loading (end) ---

  private buildImports(msg: StartMessage): WebAssembly.Imports {
    const image = msg.image;
    // Keyed by the module's names (parseWasm() refuses __proto__ and the like): no prototype to reach through.
    const imports: Record<string, Record<string, any>> = Object.create(null);
    const slot = (module: string): Record<string, any> => (imports[module] ??= Object.create(null));
    slot(image.memoryImport.module)[image.memoryImport.name] = msg.memory;

    // A WASI program's system interface is preview1 (wasi.ts); every other program's is WALI.
    const wasi = image.abi === 'wasi' ? createWasiImports(this, this.mem, msg.argv, msg.env, msg.type !== 'thread', msg.wasiShared!) : null;
    const wali = wasi ? {} : createWaliSyscalls(this);
    // --- dynamic loading (begin) ---
    this.wali = wali;
    // --- dynamic loading (end) ---
    for (const imp of image.funcImports) {
      const mod = slot(imp.module);
      let impl: WaliImpl | undefined;
      if (wasi) {
        // wasi-threads: the new thread is this module again, on this memory, running wasi_thread_start(tid, arg).
        if (imp.module === WASI_THREADS_MODULE && imp.name === WASI_THREAD_SPAWN) {
          impl = (arg) => {
            if (typeof this.exports[WASI_THREAD_START] === 'function') return this.sys.call(K.thread_spawn, 0, arg >>> 0) as number;
            this.warnOnce(WASI_THREAD_SPAWN, `${WASI_THREAD_SPAWN} needs the module to export ${WASI_THREAD_START}`);
            return -E.NOSYS;
          };
        } else if (WASI_MODULES.includes(imp.module)) {
          const f = wasi(imp.name, imp.params, imp.results);
          if (f) {
            mod[imp.name] = f;
            continue;
          }
          // Not a function of preview1, or not declared as the one it is: WASI's ENOSYS. The closure takes `full`, not
          // `imp`: a loop variable a closure takes gets a context of its own on every turn, a WALI program's too.
          const full = `${imp.module}.${imp.name}`;
          impl = () => {
            this.warnOnce(full, `unimplemented import ${full} (returning ENOSYS)`);
            return W.NOSYS;
          };
        }
      }
      if (imp.module === 'wali') impl = wali[imp.name];
      if (!impl) {
        const full = `${imp.module}.${imp.name}`;
        impl = () => {
          if (!this.warned.has(full)) {
            this.warned.add(full);
            this.log(`unimplemented import ${full} (returning ENOSYS)`);
          }
          return -E.NOSYS;
        };
      }
      mod[imp.name] = this.wrap(imp.name, impl, imp.results);
    }
    // --- signal poll (begin) ---
    if (image.signalPoll) {
      const mod = slot(SIGNAL_POLL_MODULE);
      mod[SIGNAL_WORD_IMPORT] = this.signalWord;
      mod[SIGNAL_POLL_IMPORT] = () => this.signalPoll();
    }
    // --- signal poll (end) ---
    // --- dynamic loading (begin) ---
    // A call trampoline (CPython's, docs/dynamic-loading.md 调用跳板、ABI 陷阱与构建坑) calls a library's function from here:
    // a missing argument is 0 and an extra one is dropped, where call_indirect would trap on the type.
    if (imports.h5box && 'call_side' in imports.h5box) {
      imports.h5box.call_side = (f: number, a: number, b: number, c: number): unknown => {
        this.dl?.check();
        const fn = this.table && f >>> 0 < this.table.length ? (this.table.get(f >>> 0) as ((...x: number[]) => unknown) | null) : null;
        if (!fn) fault(`call_side: no function at table slot ${f >>> 0}`);
        return fn(a, b, c);
      };
    }
    // --- dynamic loading (end) ---
    return imports;
  }

  /**
   * Adapts an implementation to the wasm signature of the import and adds
   * the work that happens on every return to user code: signal delivery and
   * transparent restart of interrupted calls.
   */
  private wrap(name: string, impl: WaliImpl, results: number[]): (...args: (number | bigint)[]) => unknown {
    const rt = this;
    const hasResult = results.length > 0;
    const wantBig = results[0] === VAL_I64;
    const restartable = RESTARTABLE.has(name);
    // --- dynamic loading (begin) ---
    const dl = this.dl;
    // --- dynamic loading (end) ---
    return function (...args: (number | bigint)[]): unknown {
      rt.mem.refresh();
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (typeof a === 'bigint') args[i] = Number(a);
      }
      let r: number;
      for (;;) {
        r = impl.apply(null, args as number[]);
        if (rt.unwinding) break;
        if (rt.sys.signalPending() || rt.pollMuted) {
          const restart = rt.deliverSignals();
          if (r === -E.INTR && restart && restartable) continue;
        }
        break;
      }
      // --- dynamic loading (begin) ---
      // Back to the program: with what other threads loaded meanwhile (dl.ts).
      if (dl !== null && !rt.unwinding) dl.check();
      // --- dynamic loading (end) ---
      if (!hasResult) return undefined;
      if (typeof r !== 'number' || r !== r) r = -E.NOSYS;
      return wantBig ? BigInt(Math.trunc(r)) : r | 0;
    };
  }

  // --- running -------------------------------------------------------------------

  /**
   * Runs the program until it either calls execve() (returns 'exec') or its
   * entry point returns (returns 'done'). Process exit never returns: the
   * thread parks until the kernel ends the worker or releases it (ThreadReleased).
   */
  run(): 'exec' | 'done' {
    for (;;) {
      try {
        this.callEntry();
      } catch (thrown) {
        const err = unwound(thrown);
        if (err instanceof LongjmpUnwind) {
          this.resumeAtSetjmp(err);
          continue;
        }
        if (err instanceof ExecUnwind) return 'exec';
        if (err instanceof WebAssembly.Exception) this.uncaught(err);
        throw thrown;
      }
      const asy = this.asy;
      if (asy && asy.get_state() === ASYNCIFY_UNWINDING) {
        // The stack has been saved: do the work the import asked for, then
        // re-enter the program to rewind back to where it left off.
        asy.stop_unwind();
        this.unwinding = false;
        const pending = this.pending;
        this.pending = null;
        if (!pending) fault('asyncify unwound without a pending operation');
        if (pending.kind === 'fork') {
          this.forkPhase('fork.unwind');
          this.resumeValue = this.sys.call(K.fork, this.captureForkState() as unknown as KValue) as number;
          this.forkPhase(null);
        } else {
          this.saveJmp(pending.env, pending.saveMask);
          this.resumeValue = 0;
        }
        this.mem.refresh();
        asy.start_rewind(this.asyData);
        continue;
      }
      return 'done';
    }
  }

  private callEntry(): void {
    const entry = this.entry;
    if (entry.kind === 'start') {
      this.exports._start();
    } else if (this.image.abi === 'wasi') {
      this.exports[WASI_THREAD_START](this.tid, entry.arg);
    } else {
      const fn = this.table ? this.table.get(entry.fn) : null;
      if (!fn) fault(`thread entry ${entry.fn} is not a function`);
      fn(this.tid, entry.arg);
    }
  }

  // --- asyncify plumbing ------------------------------------------------------------

  /** Memory for the runtime's own use: its address, or -errno. */
  private tryMmap(len: number): number {
    const r = this.sys.call(K.mmap, 0, len, A.PROT_READ | A.PROT_WRITE, A.MAP_PRIVATE | A.MAP_ANONYMOUS, -1, 0) as number;
    if (r >= 0) this.mem.refresh();
    return r;
  }

  private mmap(len: number): number {
    const r = this.tryMmap(len);
    if (r < 0) fault('out of memory for runtime bookkeeping');
    return r;
  }

  private beginUnwind(): void {
    if (this.asyData === 0) this.asyData = this.mmap(ASYNCIFY_STACK_BYTES);
    const d = this.asyData;
    this.mem.setU32(d, d + 8);
    this.mem.setU32(d + 4, d + ASYNCIFY_STACK_BYTES);
    this.asy!.start_unwind(d);
    this.unwinding = true;
  }

  /** Called when an unwinding import is re-entered at the end of a rewind. */
  /** With statistics on: the fork() phase that ends now (if any) took since the last mark; a new one starts. */
  private forkPhase(ended: 'fork.unwind' | 'fork.rewind' | 'fork.copy' | 'fork.resume' | null): void {
    if (!this.stats) return;
    const now = hostNow();
    if (ended) this.stats.phase(ended, now - this.forkMark);
    this.forkMark = now;
  }

  private finishRewind(): number {
    this.asy!.stop_rewind();
    return this.resumeValue;
  }

  private arenaAlloc(size: number): number {
    size = (size + 15) & ~15;
    if (this.arenaPtr + size > this.arenaEnd) {
      const chunk = Math.max(ARENA_CHUNK_BYTES, (size + 4095) & ~4095);
      this.arenaPtr = this.mmap(chunk);
      this.arenaEnd = this.arenaPtr + chunk;
    }
    const p = this.arenaPtr;
    this.arenaPtr += size;
    return p;
  }

  // --- fork ----------------------------------------------------------------------------

  fork(): number {
    const asy = this.asy;
    if (!asy) {
      this.warnOnce('fork', 'fork() needs a binary prepared with tools/prepare-wasm.mjs (asyncify)');
      return -E.NOSYS;
    }
    if (asy.get_state() === ASYNCIFY_REWINDING) {
      this.forkPhase(this.resumeValue === 0 ? 'fork.resume' : 'fork.rewind');
      return this.finishRewind();
    }
    if (this.signalDepth > 0) {
      this.warnOnce('fork-sig', 'fork() inside a signal handler is not supported');
      return -E.AGAIN;
    }
    // --- dynamic loading (begin) ---
    // The stack cannot be unwound through a library that did not go through Asyncify (dl.ts).
    if (this.dl && (this.dl.sideDepth.value as number) > 0) {
      this.warnOnce('fork-dl', 'fork() with frames of a library that did not go through Asyncify on the stack: ENOSYS');
      return -E.NOSYS;
    }
    // --- dynamic loading (end) ---
    if (this.inCatch()) {
      this.warnOnce('fork-catch', 'fork() in a C++ catch block, or in a destructor an exception runs: Asyncify cannot unwind from there: ENOSYS');
      return -E.NOSYS;
    }
    this.forkPhase(null);
    // The stack is saved in memory of the process's own: without room for it
    // (a memory limit, limits.ts), fork fails as Linux's does.
    if (this.asyData === 0) {
      const r = this.tryMmap(ASYNCIFY_STACK_BYTES);
      if (r < 0) return r;
      this.asyData = r;
    }
    this.pending = { kind: 'fork' };
    this.beginUnwind();
    return 0;
  }

  private captureForkState(): ForkState {
    const globals: (number | bigint)[] = [];
    for (const g of this.image.globalExports) globals.push((this.exports[g.name] as WebAssembly.Global).value);
    const jmp: ForkState['jmp'] = [];
    for (const [id, s] of this.jmp) jmp.push([id, s.ptr, s.cap, s.len, s.sp, s.env, s.mask]);
    return {
      globals,
      asyData: this.asyData,
      jmp,
      jmpNext: this.jmpNext,
      jmpFree: this.jmpFree.map((f) => [f.ptr, f.cap]),
      arenaPtr: this.arenaPtr,
      arenaEnd: this.arenaEnd,
      sigScratch: this.sigScratch,
      entry: this.entry,
      // --- dynamic loading (begin) ---
      dl: this.dl?.capture(),
      // --- dynamic loading (end) ---
    };
  }

  /** In a freshly forked child: adopts the parent's state and arms the rewind. */
  resumeAsForkChild(state: ForkState): void {
    this.forkPhase('fork.copy');
    this.mem.refresh();
    const exports = this.image.globalExports;
    for (let i = 0; i < exports.length; i++) {
      (this.exports[exports[i].name] as WebAssembly.Global).value = state.globals[i];
    }
    this.asyData = state.asyData;
    this.jmp = new Map();
    for (const [id, ptr, cap, len, sp, env, mask] of state.jmp) this.jmp.set(id, { ptr, cap, len, sp, env, mask });
    this.jmpNext = state.jmpNext;
    this.jmpFree = state.jmpFree.map(([ptr, cap]) => ({ ptr, cap }));
    this.arenaPtr = state.arenaPtr;
    this.arenaEnd = state.arenaEnd;
    this.sigScratch = state.sigScratch;
    this.entry = state.entry;
    this.resumeValue = 0;
    // --- dynamic loading (begin) ---
    // The parent's libraries, at the same places, with the memory as the parent left it.
    this.dl?.attach('fork', state.dl);
    // --- dynamic loading (end) ---
    this.asy!.start_rewind(this.asyData);
  }

  // --- setjmp / longjmp -------------------------------------------------------------------

  setjmp(env: number, saveMask: boolean): number {
    const asy = this.asy;
    // Without asyncify, setjmp degrades to "returns 0" and longjmp is fatal.
    if (!asy) return 0;
    if (asy.get_state() === ASYNCIFY_REWINDING) return this.finishRewind();
    if (this.signalDepth > 0) return 0;
    // The stack cannot be saved through a library that did not go through Asyncify, nor from a C++ catch block:
    // setjmp() returns 0 without saving it, and a longjmp() to this jmp_buf ends the process saying why.
    // --- dynamic loading (begin) ---
    const inLib = !!this.dl && (this.dl.sideDepth.value as number) > 0;
    if (inLib || this.inCatch()) {
      if (inLib) this.warnOnce('setjmp-dl', 'setjmp() with frames of a library that did not go through Asyncify on the stack: refused');
      else this.warnOnce('setjmp-catch', 'setjmp() in a C++ catch block, or in a destructor an exception runs: Asyncify cannot unwind from there: refused');
      this.mem.refresh();
      this.mem.setU32(env, JMP_MAGIC);
      this.mem.setU32(env + 4, JMP_REFUSED);
      return 0;
    }
    // --- dynamic loading (end) ---
    this.pending = { kind: 'setjmp', env, saveMask };
    this.beginUnwind();
    return 0;
  }

  /**
   * Whether a C++ catch block, or a cleanup (destructor) an exception runs, is on the stack: Asyncify cannot
   * unwind from one (Binaryen 132 lets the code after the call go on, then traps). libc++abi's globals of this
   * thread tell (wali-c++ -fwasm-exceptions exports where they are): an exception caught and not done with,
   * or one on its way.
   */
  private inCatch(): boolean {
    const globals = this.exports.__cxa_get_globals_fast;
    if (typeof globals !== 'function') return false;
    const p = globals() >>> 0;
    if (p === 0) return false;
    this.mem.refresh();
    // struct __cxa_eh_globals { __cxa_exception *caughtExceptions; unsigned uncaughtExceptions; }
    return this.mem.u32(p) !== 0 || this.mem.u32(p + 4) !== 0;
  }

  private saveJmp(env: number, saveMask: boolean): void {
    const mem = this.mem;
    const start = this.asyData + 8;
    const len = mem.u32(this.asyData) - start;
    const sp = this.spGlobal ? (this.spGlobal.value as number) : 0;
    this.dropJmpSlotsBelow(sp);
    // Reuse the slot already in this jmp_buf if this frame (or one that has
    // returned) filled it. One filled by an enclosing frame, higher on the
    // stack, may have been copied away to be restored later: keep it.
    let id = this.jmpId(env);
    let slot = this.jmp.get(id);
    if (!slot || slot.sp > sp) {
      // The slot this jmp_buf got at this same depth is done with even when the program has written over the id
      // in it since: BusyBox ash fills a jmp_buf in the frame of every builtin it runs, and the stack is reused in
      // between. Kept, those slots piled up one per loop iteration, and every setjmp() walked them all.
      slot = undefined;
      for (const [i, s] of this.jmp) {
        if (s.sp === sp && s.env === env) {
          id = i;
          slot = s;
          break;
        }
      }
      if (!slot) id = this.jmpNext++;
    }
    if (!slot || slot.cap < len) {
      if (slot) this.jmpFree.push({ ptr: slot.ptr, cap: slot.cap });
      const i = this.jmpFree.findIndex((f) => f.cap >= len);
      const buf = i >= 0 ? this.jmpFree.splice(i, 1)[0] : null;
      const cap = buf ? buf.cap : Math.max(256, len + (len >> 1));
      slot = { ptr: buf ? buf.ptr : this.arenaAlloc(cap), cap, len: 0, sp: 0, env, mask: null };
      this.jmp.set(id, slot);
    }
    mem.refresh();
    mem.u8.copyWithin(slot.ptr, start, start + len);
    mem.setU32(env, JMP_MAGIC);
    mem.setU32(env + 4, id);
    slot.len = len;
    slot.sp = sp;
    slot.env = env;
    slot.mask = saveMask ? String(this.sys.call(K.sigprocmask, A.SIG_BLOCK, null)) : null;
  }

  /** The slot id a jmp_buf holds, or 0 if setjmp() never filled it. */
  private jmpId(env: number): number {
    this.mem.refresh();
    return this.mem.u32(env) === JMP_MAGIC ? this.mem.u32(env + 4) : 0;
  }

  /**
   * Frees the slots of setjmp() calls made deeper in the stack than `sp`
   * (the shadow stack grows down): those frames have returned or been
   * jumped over, so their jmp_bufs are no longer valid.
   */
  private dropJmpSlotsBelow(sp: number): void {
    for (const [id, s] of this.jmp) {
      if (s.sp < sp) {
        this.jmp.delete(id);
        this.jmpFree.push({ ptr: s.ptr, cap: s.cap });
      }
    }
  }

  longjmp(env: number, value: number): never {
    if (!this.asy) fault('longjmp() needs a binary prepared with tools/prepare-wasm.mjs (asyncify)');
    const id = this.jmpId(env);
    // --- dynamic loading (begin) ---
    if (id === JMP_REFUSED) {
      fault('longjmp() to a jmp_buf whose setjmp() was refused: a library without Asyncify, or a C++ catch block, was on the stack');
    }
    // --- dynamic loading (end) ---
    if (!this.jmp.has(id)) fault(`longjmp() to a jmp_buf that was never set (0x${env.toString(16)})`);
    unwind(new LongjmpUnwind(id, value));
  }

  /** After a longjmp unwound the stack: rebuild it as it was at setjmp(). */
  private resumeAtSetjmp(jump: LongjmpUnwind): void {
    const slot = this.jmp.get(jump.id)!;
    this.dropJmpSlotsBelow(slot.sp);
    const mem = this.mem;
    mem.refresh();
    const d = this.asyData;
    mem.u8.copyWithin(d + 8, slot.ptr, slot.ptr + slot.len);
    mem.setU32(d, d + 8 + slot.len);
    mem.setU32(d + 4, d + ASYNCIFY_STACK_BYTES);
    if (this.spGlobal) this.spGlobal.value = slot.sp;
    if (slot.mask !== null) this.sys.call(K.sigprocmask, A.SIG_SETMASK, BigInt(slot.mask));
    this.signalDepth = 0;
    // --- dynamic loading (begin) ---
    // The jump went over any library frames there were; setjmp() succeeds only without them.
    if (this.dl) this.dl.sideDepth.value = 0;
    // --- dynamic loading (end) ---
    this.unwinding = false;
    this.pending = null;
    this.resumeValue = jump.value === 0 ? 1 : jump.value;
    this.asy!.start_rewind(d);
  }

  // --- signals --------------------------------------------------------------------------

  /**
   * Runs handlers for pending signals. Returns true if at least one handler
   * ran and all of them asked for interrupted syscalls to be restarted.
   */
  deliverSignals(): boolean {
    // --- signal poll (begin) ---
    // The last sig_take below makes the kernel set the signal word again.
    this.pollMuted = false;
    // --- signal poll (end) ---
    let ran = false;
    let restart = true;
    for (;;) {
      const r = this.sys.call(K.sig_take);
      if (typeof r === 'number' || r === null || typeof r !== 'object') break;
      const s = r as unknown as {
        signo: number;
        handler: number;
        oldMask: bigint;
        restart: boolean;
        errno?: number;
        code?: number;
        pid?: number;
        uid?: number;
        status?: number;
        value?: bigint;
        addr?: bigint;
      };
      ran = true;
      if (!s.restart) restart = false;
      // --- dynamic loading (begin) ---
      // The handler is the program's code: with what other threads loaded meanwhile (dl.ts).
      this.dl?.check();
      // --- dynamic loading (end) ---
      const fn = this.table ? this.table.get(s.handler) : null;
      if (!fn) fault(`signal ${s.signo}: handler ${s.handler} is not a function`);
      if (this.sigScratch === 0) this.sigScratch = this.mmap(4096);
      const info = this.sigScratch + Math.min(this.signalDepth, 3) * 1024;
      this.mem.zero(info, 1024);
      this.mem.setI32(info, s.signo);
      this.mem.setI32(info + 4, s.errno ?? 0);
      this.mem.setI32(info + 8, s.code ?? 0);
      if (s.addr !== undefined) {
        this.mem.setU32(info + 16, Number(BigInt.asUintN(32, s.addr)));
      } else {
        this.mem.setI32(info + 16, s.pid ?? 0);
        this.mem.setU32(info + 20, s.uid ?? 0);
        if (s.status !== undefined) this.mem.setI32(info + 24, s.status);
        else if (s.value !== undefined) this.mem.setU32(info + 24, Number(BigInt.asUintN(32, s.value)));
      }
      this.signalDepth++;
      // Three-argument form covers both plain and SA_SIGINFO handlers.
      fn(s.signo, info, info + 256);
      this.signalDepth--;
      if (this.asy && this.asy.get_state() !== ASYNCIFY_NORMAL) {
        fault('a signal handler tried to suspend the stack (fork/setjmp)');
      }
      this.sys.call(K.sig_done, s.oldMask);
      this.mem.refresh();
    }
    return ran && restart;
  }

  // --- signal poll (begin) ---
  /**
   * The signal_poll import: a loop header found this thread's signal word set
   * (kernel/sigpoll.ts). Signals are taken as on the way back from a system
   * call; sig_take also holds the thread while its process is stopped. A
   * handler that longjmps leaves through here like through a system call.
   * The loop checks the word again when this returns.
   */
  private signalPoll(): void {
    this.mem.refresh();
    if (this.started && !(this.asy && this.asy.get_state() !== ASYNCIFY_NORMAL)) {
      // --- dynamic loading (begin) ---
      // The kernel may have set the word for this: another thread loaded libraries (kernel/dl.ts).
      this.dl?.check();
      // --- dynamic loading (end) ---
      this.deliverSignals();
      return;
    }
    // The instance is starting, or asyncify is rewinding the stack through
    // this loop: no signal can be taken now, and the loop has to go on. Clear
    // the word; the next import to return takes the signals (see wrap()),
    // and its sig_take has the kernel set the word again.
    Atomics.store(this.mem.u8, this.signalWord, 0);
    this.pollMuted = true;
  }
  // --- signal poll (end) ---

  // --- process control ---------------------------------------------------------------------

  exit(code: number): never {
    this.sys.call(K.exit_group, code);
    fault('exit returned');
  }

  exitThread(code: number): never {
    // --- dynamic loading (begin) ---
    this.dl?.detach();
    // --- dynamic loading (end) ---
    this.sys.call(K.exit, code);
    fault('thread exit returned');
  }

  execUnwind(): never {
    unwind(new ExecUnwind());
  }

  /**
   * A WebAssembly exception left the entry point: a C++ exception nobody caught. WebAssembly unwinds in one
   * phase, so libc++abi could not tell when it was thrown (the cleanups on the way have run; C++ allows either).
   * As libc++abi does then: the exception becomes the current one, and std::terminate() says what it was and
   * calls abort(). A program that does not export those (wali-c++ -fwasm-exceptions does) and has no library
   * that does, or another kind of exception, ends the same way with the runtime's line.
   */
  private uncaught(e: WebAssembly.Exception): never {
    // The program's libc++abi and the libraries' (they share the tag: dl.ts). std::terminate() calls the handler
    // of the libc++abi that threw, which looks at its own current exception: it becomes the current one in each.
    const abis = ([this.exports, ...(this.dl?.libraryExports() ?? [])] as Exports[]).filter((ex) => typeof ex.__cxa_begin_catch === 'function');
    const tag = abis.map((ex) => ex.__cpp_exception).find((t) => t instanceof WebAssembly.Tag && e.is(t));
    const terminate = abis.find((ex) => typeof ex._ZSt9terminatev === 'function')?._ZSt9terminatev;
    if (tag && terminate) {
      const thrown = e.getArg(tag, 0);
      for (const ex of abis) ex.__cxa_begin_catch(thrown);
      terminate();
    }
    this.sys.call(K.write, 2, new TextEncoder().encode('terminating: a WebAssembly exception (a C++ exception?) that nothing caught\n'));
    this.sys.call(K.kill, this.pid, A.SIG.ABRT);
    fault('abort() returned');
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.log(message);
  }
}
