// The runtime of an AArch64 Linux process: the counterpart of ProcessRuntime (runtime/process.ts) for images
// the kernel's loader marks `abi: 'arm64'`. It lives in the process's worker, puts the ELF image into the
// process's linear memory, builds the initial stack, and runs the guest: the engine (engine.ts) executes
// instructions until one needs the runtime (a system call, a fault), which this file handles.
//
// The guest's address space is the linear memory, and its system calls are the kernel's through the WALI
// layer (syscalls.ts), so everything else about the process (files, memory mappings, signals' bookkeeping,
// fork, exec, threads) is the kernel's as for any other program. docs/arm64-jit.md is the design.

import * as A from '../shared/abi.ts';
import type { SyscallClient } from '../shared/channel.ts';
import type { KValue } from '../shared/codec.ts';
import { encodeOsBytes } from '../shared/codec.ts';
import { E } from '../shared/errno.ts';
import { K } from '../shared/kcalls.ts';
import type { StartMessage, WorkerToKernel } from '../kernel/platform.ts';
import type { Mem } from '../runtime/mem.ts';
import type { WaliHost, WaliImpl } from '../runtime/wali/syscalls.ts';
import { BLOCK_BYTES, CODE_LOCK, CPU_BYTES, CPU_EXCL_ADDR, CPU_TPIDR, Cpu, EXIT_BREAK, EXIT_BUDGET, EXIT_FAULT, EXIT_SVC, EXIT_UNDEFINED, GuestFault, LOW, PAIR_LOCK } from './cpu.ts';
import { STACK_BASE, STACK_BYTES, loadSegments, mainStack, parseElf, type ElfImage } from './elf.ts';
import { CACHE_ID } from './cache.ts';
import { ARENA_BYTES, instantiateCore } from './core.ts';
import { createEngine, type Engine } from './engine.ts';
import { KEEP, RESTARTABLE, SCRATCH_BYTES, SS_DISABLE, SS_ONSTACK, createArm64Syscalls, syscallName, type Arm64SyscallHost, type SyscallResult } from './syscalls.ts';

/** What the worker gives the runtime of the generic process runtime's parts, so that this module does not carry them again. */
export interface Arm64Deps {
  /** The thread's system call client for a StartMessage that has a channel, with the host clock aligned. */
  connect(msg: StartMessage): SyscallClient;
  mem(memory: WebAssembly.Memory): Mem;
  wali(host: WaliHost): Record<string, WaliImpl>;
}

/** A fatal condition of the runtime or the guest, which the kernel reports as a crash of the process. */
export class Arm64Fault extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeFault';
  }
}

class ExecUnwind {}

// Each thread has a block in the process's memory (BLOCK_BYTES, cpu.ts): the CPU state, the code a signal handler
// returns to when the program gave no restorer, the scratch area of the system call conversions, and the core's part.
const BLOCK_TRAMPOLINE = CPU_BYTES;
const BLOCK_SCRATCH = 0x1000;

/** Instructions between two looks at pending signals when the guest makes no system call. */
const SLICE = 1 << 16;

const CLONE_VM = 0x100;
const CLONE_VFORK = 0x4000;
const CLONE_THREAD = 0x10000;
const CLONE_SETTLS = 0x80000;
const CLONE_PARENT_SETTID = 0x100000;
const CLONE_CHILD_CLEARTID = 0x200000;
const CLONE_CHILD_SETTID = 0x1000000;

// The signal frame, as Linux lays it out on AArch64 (struct rt_sigframe): siginfo, then ucontext with the
// general registers in uc_mcontext and the FP/SIMD registers in a record of its reserved space.
const SIGINFO_BYTES = 128;
const SI_CODE = 8;
const SI_ADDR = 16;
const UC_STACK = 16;
const UC_SIGMASK = 40;
const UC_MCONTEXT = 176;
const MC_FAULT = 0;
const MC_REGS = 8;
const MC_SP = 256;
const MC_PC = 264;
const MC_PSTATE = 272;
const MC_RESERVED = 288;
const FPSIMD_MAGIC = 0x46508001;
const FPSIMD_BYTES = 528;
const FRAME_BYTES = SIGINFO_BYTES + UC_MCONTEXT + MC_RESERVED + 4096;

// The auxiliary vector's keys (elf.h).
const AT_NULL = 0;
const AT_PHDR = 3;
const AT_PHENT = 4;
const AT_PHNUM = 5;
const AT_PAGESZ = 6;
const AT_BASE = 7;
const AT_FLAGS = 8;
const AT_ENTRY = 9;
const AT_UID = 11;
const AT_EUID = 12;
const AT_GID = 13;
const AT_EGID = 14;
const AT_PLATFORM = 15;
const AT_HWCAP = 16;
const AT_CLKTCK = 17;
const AT_SECURE = 23;
const AT_RANDOM = 25;
const AT_HWCAP2 = 26;
const AT_EXECFN = 31;
/** What the core has of the optional features: FP, ASIMD, CRC32, ATOMICS (LSE). */
const HWCAP = 0x1 | 0x2 | 0x80 | 0x100;

interface ForkState {
  block: number;
  arena: number;
  brk: number;
  flags: number;
  stack: number;
  tls: number;
  ctid: number;
}

export class Arm64Runtime implements Arm64SyscallHost {
  mem!: Mem;
  sys!: SyscallClient;
  pid = 0;
  tid = 0;
  argv: string[] = [];
  envFile = '';
  bootTime = 0;
  readonly cpuCount: number;
  scratch = 0;

  private readonly post: (msg: WorkerToKernel) => void;
  private readonly deps: Arm64Deps;
  private cpu!: Cpu;
  private engine!: Engine;
  private block = 0;
  /** Whether hot code is translated to WebAssembly (the image's option); otherwise everything is interpreted. */
  private jit = false;
  /** The memory this thread's translator works in, once it has translated something (0: not yet). */
  private arena = 0;
  /** What the workers that run this image share of its translations (cache.ts), and those of them compiled so far (loader.ts keepArm64Module). */
  private cache: SharedArrayBuffer | undefined;
  private modules: Map<number, WebAssembly.Module> | undefined;
  /**
   * The process's tag, and whether it has had another thread: its translations are then its own (cache.ts). Every
   * thread but the first was started by one that has had another, so each thread knows this of the process.
   */
  private tag = 0;
  private threaded = false;
  /** The core (core.ts), which the image comes with: each thread has an instance of it. */
  private coreModule!: WebAssembly.Module;
  private theBrk = 0;
  /** The fault raise() is delivering: the siginfo of its signal. */
  private fault: { signo: number; code: number; addr: number } | null = null;
  private wali: Record<string, WaliImpl> = {};
  private syscalls!: (nr: number, a: number[]) => SyscallResult;
  private readonly args = [0, 0, 0, 0, 0, 0];

  constructor(post: (msg: WorkerToKernel) => void, cpuCount: number, deps: Arm64Deps) {
    this.post = post;
    this.cpuCount = cpuCount;
    this.deps = deps;
  }

  /** To the kernel's log, in step with the system calls (a message posted to the kernel could come after the process is gone). */
  log(message: string): void {
    this.sys.call(K.log, message);
  }

  hasFunction(): boolean {
    return false;
  }

  // --- loading -----------------------------------------------------------------------------------

  /** Takes the image of `msg`: a new program (start, exec), a forked child's (its state comes with resumeAsForkChild), or a thread's. */
  load(msg: StartMessage): void {
    if (msg.channel && msg.doorbell) this.sys = this.deps.connect(msg);
    this.pid = msg.pid;
    this.tid = msg.tid;
    this.argv = msg.argv;
    this.envFile = msg.envFile;
    this.bootTime = msg.bootTime;
    this.mem = this.deps.mem(msg.memory);
    this.jit = msg.image.arm64?.jit === true;
    this.cache = msg.image.arm64?.cache;
    this.modules = msg.image.arm64?.modules;
    this.coreModule = msg.image.module;
    this.wali = this.deps.wali(this);
    if (msg.type === 'start' || msg.type === 'exec') this.startImage(msg);
    else if (msg.type === 'thread') {
      // A new thread's instance may take the memory for smaller than it is (see ProcessRuntime.load).
      msg.memory.grow(0);
      this.mem.refresh();
      this.arena = 0;
      // The thread that started this one gave the process's tag for the entry point (clone()).
      this.tag = msg.threadFn!;
      this.threaded = true;
      this.attach(msg.threadArg!);
      const [flags, ctid] = (msg.threadState as [number, number] | undefined) ?? [0, 0];
      this.afterClone(flags, ctid);
    }
  }

  /** The thread's block is at `block`, with its registers in it. */
  private attach(block: number): void {
    this.block = block;
    this.scratch = block + BLOCK_SCRATCH;
    this.cpu = new Cpu(() => this.mem.memory.buffer, block);
    this.cpu.leave();
    const core = instantiateCore(this.coreModule, this.mem.memory, block);
    const arena = (): number => (this.arena ||= this.tryMmap(ARENA_BYTES));
    const cache = this.cache && new Int32Array(this.cache)[CACHE_ID];
    const compiled = (record: number, module: WebAssembly.Module): void => this.post({ type: 'arm64-module', cache: cache!, record, module });
    const threaded = (): boolean => this.threaded;
    this.engine = createEngine(this.cpu, { memory: this.mem.memory, state: block, core, jit: this.jit, arena, cache: this.cache, modules: this.modules, compiled, tag: this.tag, threaded });
    this.syscalls = createArm64Syscalls(this, this.wali);
  }

  /** A process of one thread, with a tag of its own: nonzero, and unlike any other process's but by chance (one in 2^32). */
  private newProcess(): void {
    this.tag = crypto.getRandomValues(new Uint32Array(1))[0] | 0 || 1;
    this.threaded = false;
  }

  private tryMmap(len: number): number {
    const r = this.sys.call(K.mmap, 0, len, A.PROT_READ | A.PROT_WRITE, A.MAP_PRIVATE | A.MAP_ANONYMOUS, -1, 0) as number;
    if (r >= 0) this.mem.refresh();
    return r;
  }

  private mmap(len: number): number {
    const r = this.tryMmap(len);
    if (r < 0) throw new Arm64Fault('arm64: out of memory for the program\'s stack and registers');
    return r;
  }

  private startImage(msg: StartMessage): void {
    const bytes = new Uint8Array(msg.image.arm64!.elf);
    const image = parseElf(bytes);
    const mem = this.mem;
    loadSegments(mem.u8, bytes, image);
    this.theBrk = image.end;
    // A dynamically linked program starts in its interpreter, which the kernel put past it (loader.ts arm64Pair) and
    // which finds the program by AT_PHDR and AT_ENTRY, and itself by AT_BASE.
    const interp = msg.image.arm64!.interp;
    let ldso: ElfImage | null = null;
    if (interp) {
      const ldBytes = new Uint8Array(interp.elf);
      ldso = parseElf(ldBytes, interp.base);
      loadSegments(mem.u8, ldBytes, ldso);
    }

    // Under the program (elf.ts STACK_BASE), where a position-independent one leaves room for it, and so does one
    // linked high enough; one linked lower has it from the mmap area, with nothing below it that faults. A program
    // linked higher than that leaves room that is part of its image all the same (the kernel's mmap area starts
    // past it), copied by fork and cleared for the next process: the thread's block and the translator's room go
    // there then, instead of making the process larger, and the stack takes what is left.
    const main = mainStack(image.start, this.jit ? [BLOCK_BYTES, ARENA_BYTES] : [BLOCK_BYTES]);
    const block = main.at[0] ?? this.mmap(BLOCK_BYTES);
    // mov x8, #139 (rt_sigreturn); svc #0
    mem.setU32(block + BLOCK_TRAMPOLINE, 0xd2801168);
    mem.setU32(block + BLOCK_TRAMPOLINE + 4, 0xd4000001);
    const stack = main.bytes > 0 ? STACK_BASE : this.mmap(STACK_BYTES);
    const stackBytes = main.bytes || STACK_BYTES;
    // The translator's room now, not when it is first needed: where the program's own mappings go (ld.so's
    // libraries) then does not depend on when something got hot, and what the cache has of library code is at the
    // addresses the next process has it at. After the stack: without room for both (a small memory limit), the
    // program runs, interpreted.
    this.arena = !this.jit ? 0 : (main.at[1] ?? this.tryMmap(ARENA_BYTES));
    this.newProcess();
    this.attach(block);
    this.cpu.exclAddress = -1;

    // The initial stack (the System V ABI's process start): from the top, the strings and the 16 random bytes; then,
    // from the stack pointer up: argc, argv[], NULL, envp[], NULL, the auxiliary vector.
    let top = stack + stackBytes;
    const push = (data: Uint8Array): number => {
      top -= data.byteLength + 1;
      mem.u8.set(data, top);
      mem.u8[top + data.byteLength] = 0;
      return top;
    };
    const execfn = push(encodeOsBytes(msg.argv[0] ?? ''));
    const platform = push(encodeOsBytes('aarch64'));
    top -= 16;
    const random = top;
    this.wali.SYS_getrandom(random, 16, 0);
    const envp = msg.env.map((s) => push(encodeOsBytes(s)));
    const argv = msg.argv.map((s) => push(encodeOsBytes(s)));
    const id = (name: string): number => this.wali[name]();
    const auxv: [number, number][] = [
      [AT_PHDR, image.phdr],
      [AT_PHENT, image.phentsize],
      [AT_PHNUM, image.phnum],
      [AT_PAGESZ, A.PAGE_SIZE],
      [AT_BASE, ldso ? ldso.bias : 0],
      [AT_FLAGS, 0],
      [AT_ENTRY, image.entry],
      [AT_UID, id('SYS_getuid')],
      [AT_EUID, id('SYS_geteuid')],
      [AT_GID, id('SYS_getgid')],
      [AT_EGID, id('SYS_getegid')],
      [AT_PLATFORM, platform],
      [AT_HWCAP, HWCAP],
      [AT_CLKTCK, 100],
      [AT_SECURE, 0],
      [AT_RANDOM, random],
      [AT_HWCAP2, 0],
      [AT_EXECFN, execfn],
      [AT_NULL, 0],
    ];
    const words = 1 + argv.length + 1 + envp.length + 1 + auxv.length * 2;
    let sp = (top - words * 8) & ~15;
    const cpu = this.cpu;
    cpu.x[31] = BigInt(sp);
    const put = (v: number): void => {
      mem.setU64(sp, BigInt(v >>> 0));
      sp += 8;
    };
    put(argv.length);
    argv.forEach(put);
    put(0);
    envp.forEach(put);
    put(0);
    for (const [key, value] of auxv) {
      put(key);
      put(value);
    }
    cpu.pc = ldso ? ldso.entry : image.entry;
  }

  // --- running -----------------------------------------------------------------------------------

  /** Runs the guest until it calls execve() ('exec'). A process's or thread's exit does not return (the worker handles what the kernel does then). */
  run(): 'exec' | 'done' {
    try {
      for (;;) this.step();
    } catch (e) {
      if (e instanceof ExecUnwind) return 'exec';
      throw e;
    }
  }

  private step(): void {
    const cpu = this.cpu;
    const why = this.engine.run(SLICE);
    switch (why) {
      case EXIT_SVC:
        return this.syscall();
      case EXIT_BUDGET:
        if (this.sys.signalPending()) this.deliverSignals(null);
        return;
      case EXIT_UNDEFINED: {
        // Another thread may have grown the memory: refresh views before reading the faulting instruction word.
        this.mem.memory.grow(0);
        this.mem.refresh();
        cpu.refresh();
        const insn = cpu.pc + 4 <= cpu.limit ? `${cpu.dv.getUint32(cpu.pc, true).toString(16).padStart(8, '0')} ` : '';
        return this.raise(A.SIG.ILL, `undefined instruction ${insn}at 0x${cpu.pc.toString(16)}`);
      }
      case EXIT_BREAK:
        return this.raise(A.SIG.TRAP, `brk at 0x${cpu.pc.toString(16)}`);
      case EXIT_FAULT: {
        // Another thread may have grown the memory without this one having been told yet (V8 tells lazily; see
        // ProcessRuntime.load): a grow by nothing has it told, and the instruction is tried again.
        const known = cpu.limit;
        this.mem.memory.grow(0);
        this.mem.refresh();
        cpu.refresh();
        if (cpu.limit > known) return;
        return this.raise(A.SIG.SEGV, `access to 0x${cpu.faultAddress.toString(16)} outside the memory, at 0x${cpu.pc.toString(16)}`, cpu.faultAddress);
      }
    }
  }

  private syscall(): void {
    const cpu = this.cpu;
    const a = this.args;
    for (let i = 0; i < 6; i++) {
      // Addresses and sizes are below 2^32 here; a value above 2^53 loses its low bits, which only an invalid argument has.
      a[i] = cpu.w[(i << 1) | 1] === 0 ? cpu.w[i << 1] : Number(cpu.xs[i]);
    }
    const nr = cpu.w[16];
    const arg0 = cpu.x[0];
    let r: SyscallResult;
    try {
      r = this.syscalls(nr, a);
    } catch (e) {
      // An address the call was given is outside the memory.
      if (!(e instanceof RangeError) && !(e instanceof GuestFault)) throw e;
      r = -E.FAULT;
    }
    this.mem.refresh();
    cpu.refresh();
    if (r !== KEEP) cpu.x[0] = BigInt.asUintN(64, BigInt(typeof r === 'number' && r === r ? Math.trunc(r) : -E.NOSYS));
    if (this.sys.signalPending()) this.deliverSignals(r === -E.INTR && RESTARTABLE.has(syscallName(nr) ?? '') ? arg0 : null);
  }

  // --- signals -----------------------------------------------------------------------------------

  /**
   * Takes the pending signals: for each one with a handler, a frame on the guest's stack and the registers set to
   * enter the handler, which returns through rt_sigreturn. `restart`: the first argument of the interrupted system
   * call (it gave EINTR) if it may be restarted: with a handler that asks for it (SA_RESTART), the call is made
   * again when the handler returns.
   */
  private deliverSignals(restart: bigint | null): void {
    const cpu = this.cpu;
    for (;;) {
      const r = this.sys.call(K.sig_take);
      if (typeof r !== 'object' || r === null) break;
      const s = r as unknown as { signo: number; handler: number; flags: number; oldMask: bigint; restart: boolean };
      if (restart !== null && s.restart) {
        cpu.x[0] = restart;
        cpu.pc -= 4;
      }
      restart = null;
      this.pushFrame(s.signo, s.handler >>> 0, s.flags, s.oldMask);
    }
    this.mem.refresh();
    cpu.refresh();
  }

  private pushFrame(signo: number, handler: number, flags: number, oldMask: bigint): void {
    const cpu = this.cpu;
    const mem = this.mem;
    // A handler that asks for it (SA_ONSTACK) runs on the alternate stack, unless it is on it already.
    const alt = this.altStack();
    let top: number;
    if (flags & A.SA_ONSTACK && alt.flags === 0) {
      top = alt.sp + alt.size;
    } else {
      if (cpu.w[63] !== 0) throw new Arm64Fault(`arm64: no room on the stack for the frame of signal ${signo}`);
      top = cpu.w[62];
    }
    let frame: number;
    try {
      frame = cpu.check(((top - FRAME_BYTES) & ~15) >>> 0, FRAME_BYTES);
    } catch {
      throw new Arm64Fault(`arm64: no room on the stack for the frame of signal ${signo}`);
    }
    mem.refresh();
    mem.zero(frame, FRAME_BYTES);
    mem.setI32(frame, signo);
    const uc = frame + SIGINFO_BYTES;
    const mc = uc + UC_MCONTEXT;
    // A fault of the instruction at pc: what it was and the address (si_code, si_addr; for an access, fault_address).
    // Only that signal's frame says so: others taken before it (a lower number pending too) leave it for it.
    const fault = this.fault?.signo === signo ? this.fault : null;
    if (fault) {
      this.fault = null;
      mem.setI32(frame + SI_CODE, fault.code);
      mem.setU64(frame + SI_ADDR, BigInt(fault.addr));
      if (signo === A.SIG.SEGV) mem.setU64(mc + MC_FAULT, BigInt(fault.addr));
    }
    mem.setU64(uc + UC_STACK, BigInt(alt.sp));
    mem.setI32(uc + UC_STACK + 8, alt.flags);
    mem.setU64(uc + UC_STACK + 16, BigInt(alt.size));
    mem.setU64(uc + UC_SIGMASK, oldMask);
    for (let i = 0; i < 31; i++) mem.setU64(mc + MC_REGS + i * 8, cpu.x[i]);
    mem.setU64(mc + MC_SP, cpu.x[31]);
    mem.setU64(mc + MC_PC, BigInt(cpu.pc));
    mem.setU64(mc + MC_PSTATE, BigInt(cpu.nzcv) << 28n);
    const fp = mc + MC_RESERVED;
    mem.setU32(fp, FPSIMD_MAGIC);
    mem.setU32(fp + 4, FPSIMD_BYTES);
    mem.setU32(fp + 8, cpu.fpsr);
    mem.setU32(fp + 12, cpu.fpcr);
    mem.u8.set(cpu.vb, fp + 16);

    const restorer = (this.sys.call(K.sigaction, signo, null) as unknown as { restorer: number; flags: number }) ?? null;
    cpu.x[0] = BigInt(signo);
    cpu.x[1] = BigInt(frame);
    cpu.x[2] = BigInt(uc);
    cpu.x[30] = BigInt(restorer && restorer.restorer ? restorer.restorer >>> 0 : this.block + BLOCK_TRAMPOLINE);
    cpu.x[31] = BigInt(frame);
    cpu.pc = handler;
  }

  /** rt_sigreturn: the registers as the frame at the stack pointer has them (the handler may have changed them), and the signal mask. */
  sigreturn(): void {
    const cpu = this.cpu;
    const mem = this.mem;
    if (cpu.w[63] !== 0) throw new GuestFault(Number(cpu.x[31]));
    const frame = cpu.check(cpu.w[62], FRAME_BYTES);
    const uc = frame + SIGINFO_BYTES;
    const mc = uc + UC_MCONTEXT;
    for (let i = 0; i < 31; i++) cpu.x[i] = mem.u64(mc + MC_REGS + i * 8);
    cpu.x[31] = mem.u64(mc + MC_SP);
    const pc = mem.u64(mc + MC_PC);
    cpu.pc = pc > 0xffffffffn ? 0xfffffffc : Number(pc);
    cpu.nzcv = Number((mem.u64(mc + MC_PSTATE) >> 28n) & 15n);
    const fp = mc + MC_RESERVED;
    if (mem.u32(fp) === FPSIMD_MAGIC) {
      cpu.fpsr = mem.u32(fp + 8);
      cpu.fpcr = mem.u32(fp + 12);
      cpu.vb.set(mem.u8.subarray(fp + 16, fp + 16 + 512));
    }
    this.sys.call(K.sig_done, mem.u64(uc + UC_SIGMASK));
  }

  /**
   * The thread's alternate signal stack (sigaltstack), with flags as Linux reports them: SS_DISABLE without one,
   * SS_ONSTACK while the stack pointer is on it, 0 otherwise.
   */
  altStack(): { sp: number; flags: number; size: number } {
    const alt = this.sys.call(K.sigaltstack, null) as unknown as { sp: number; flags: number; size: number };
    if (alt.flags & SS_DISABLE || alt.size === 0) return { sp: alt.sp, flags: SS_DISABLE, size: alt.size };
    const sp = this.cpu.w[62];
    return { sp: alt.sp, flags: this.cpu.w[63] === 0 && sp > alt.sp && sp - alt.sp <= alt.size ? SS_ONSTACK : 0, size: alt.size };
  }

  /**
   * A signal the instruction at pc caused (si_code 1 for each: ILL_ILLOPC, TRAP_BRKPT, SEGV_MAPERR), at `addr`. Its
   * handler runs if there is one; otherwise the process ends by it.
   */
  private raise(sig: number, what: string, addr = this.cpu.pc): void {
    this.log(`arm64: ${what}`);
    this.fault = { signo: sig, code: 1, addr };
    this.sys.call(K.tkill, this.tid, sig);
    const pc = this.cpu.pc;
    this.deliverSignals(null);
    this.fault = null;
    // Still here and still at the instruction: the signal is ignored or blocked, which does not stand for one of these.
    if (this.cpu.pc === pc) throw new Arm64Fault(`arm64: ${what}`);
  }

  // --- process control -----------------------------------------------------------------------------

  exit(code: number): never {
    this.sys.call(K.exit_group, code);
    throw new Arm64Fault('exit returned');
  }

  exitThread(code: number): never {
    // What the thread had of its own goes back: the translator's room and its block (registers, the core's stack,
    // its table of regions), which nothing of it touches from here on. Those under a fixed-address program are part
    // of the image, where munmap does nothing.
    if (this.arena > 0) this.sys.call(K.munmap, this.arena, ARENA_BYTES);
    this.sys.call(K.munmap, this.block, BLOCK_BYTES);
    this.sys.call(K.exit, code);
    throw new Arm64Fault('thread exit returned');
  }

  execUnwind(): never {
    throw new ExecUnwind();
  }

  /** The break never moves, as for every program here: the C library then takes its memory from mmap. */
  brk(): number {
    return this.theBrk;
  }

  codeChanged(addr: number, len: number): void {
    this.engine.invalidate(addr >>> 0, len >>> 0);
  }

  codeMapped(addr: number, len: number): void {
    this.engine.mapped(addr >>> 0, len >>> 0);
  }

  /**
   * clone(): a thread (CLONE_VM | CLONE_THREAD), or a new process. A process always gets a copy of the memory,
   * also with CLONE_VM | CLONE_VFORK (vfork, posix_spawn): what such a child writes before it execs the parent does
   * not see. A process that shares the memory without being a vfork child has none to share (each process has a
   * memory of its own): ENOSYS, rather than a copy that would silently not be shared.
   */
  clone(flags: number, stack: number, ptid: number, tls: number, ctid: number): number {
    const cpu = this.cpu;
    flags >>>= 0;
    // Where the thread's id is written, and cleared when it ends (by the kernel). As on Linux, one that cannot be
    // written to is not, and the call goes on; below 64 KiB there is the runtime's (cpu.ts LOW).
    ptid = this.word(ptid);
    ctid = this.word(ctid);
    if (flags & CLONE_VM && !(flags & (CLONE_THREAD | CLONE_VFORK))) {
      this.log('arm64: clone() of a process that shares the memory (CLONE_VM without CLONE_THREAD or CLONE_VFORK) is not supported');
      return -E.NOSYS;
    }
    if (flags & CLONE_THREAD) {
      if (!(flags & CLONE_VM)) return -E.INVAL;
      const block = this.tryMmap(BLOCK_BYTES);
      if (block < 0) return block;
      // The child's registers: the parent's, with the system call's result 0, its own stack and thread pointer.
      cpu.enter();
      const mem = this.mem;
      mem.u8.copyWithin(block, this.block, this.block + BLOCK_TRAMPOLINE + 8);
      mem.setU64(block + CPU_EXCL_ADDR, 0xffffffffffffffffn);
      mem.setU64(block, 0n);
      mem.setU64(block + 31 * 8, BigInt(stack >>> 0));
      if (flags & CLONE_SETTLS) mem.setU64(block + CPU_TPIDR, BigInt(tls >>> 0));
      // From here on the process has another thread, which may write anywhere in its memory while this one translates.
      this.threaded = true;
      // CLONE_PARENT_SETTID: the kernel writes the id before the thread runs (the child reads it, as musl's lock does).
      const parentTid = flags & CLONE_PARENT_SETTID && ptid % 4 === 0 ? this.word(ptid) : 0;
      const tid = this.sys.call(K.thread_spawn, this.tag, block, [flags, ctid], parentTid) as number;
      if (tid < 0) this.sys.call(K.munmap, block, BLOCK_BYTES);
      return tid;
    }
    cpu.enter();
    const state: ForkState = { block: this.block, arena: this.arena, brk: this.theBrk, flags, stack: stack >>> 0, tls: tls >>> 0, ctid };
    const pid = this.sys.call(K.fork, state as unknown as KValue) as number;
    if (pid > 0 && flags & CLONE_PARENT_SETTID && ptid) this.mem.setI32(ptid, pid);
    return pid;
  }

  /** In a forked child, once its memory is the parent's: the parent's registers, with the system call's result 0. */
  resumeAsForkChild(state: unknown): void {
    const s = state as ForkState;
    this.mem.refresh();
    this.theBrk = s.brk;
    this.arena = s.arena;
    // A thread of the parent may have been entering a change of the code, or exchanging a pair of words, when the
    // memory was copied: those locks are nobody's here.
    this.mem.setU32(CODE_LOCK, 0);
    this.mem.setU32(PAIR_LOCK, 0);
    this.newProcess();
    this.attach(s.block);
    this.cpu.x[0] = 0n;
    if (s.stack) this.cpu.x[31] = BigInt(s.stack);
    if (s.flags & CLONE_SETTLS) this.cpu.tpidr = BigInt(s.tls);
    this.afterClone(s.flags, s.ctid);
  }

  /** What clone() asked of the child about its thread id. CLONE_PARENT_SETTID was written synchronously by the parent. */
  private afterClone(flags: number, ctid: number): void {
    ctid = this.word(ctid);
    if (flags & CLONE_CHILD_SETTID && ctid) this.mem.setI32(ctid, this.tid);
    if (flags & CLONE_CHILD_CLEARTID) this.sys.call(K.set_tid_address, ctid);
  }

  /** `p`, an address the guest gave, if a word there is the guest's to have written; 0 if not. */
  private word(p: number): number {
    this.mem.refresh();
    return p >= LOW && p + 4 <= this.mem.u8.length ? p : 0;
  }

  // What WALI programs ask of the runtime and an AArch64 program does with its own instructions.
  fork(): number {
    return -E.NOSYS;
  }
  setjmp(): number {
    return -E.NOSYS;
  }
  longjmp(): never {
    throw new Arm64Fault('arm64: longjmp import');
  }
}
