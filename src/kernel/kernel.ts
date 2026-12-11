// The kernel: owns every process, file and terminal in a box and serves
// syscalls for the workers that run user code.
//
// The kernel is single-threaded JavaScript. User processes run in their own
// workers and block (Atomics.wait) on a shared-memory channel while the
// kernel services their requests, so from the program's point of view every
// syscall is an ordinary synchronous call.

import * as A from '../shared/abi.ts';
import { BoxRealtime, CHANNEL_PROTOCOL, CH_NR, Channel, REPLY_READY, SyscallServer, createDoorbell, hostNow, protocolMismatch, wallAhead } from '../shared/channel.ts';
import { CodecOverflow, type KValue } from '../shared/codec.ts';
import { E, KError, errnoName, restarting } from '../shared/errno.ts';
import { kcallName } from '../shared/kcalls.ts';
import { WASI_SHARED_BYTES, isWasm } from '../wasm/module.ts';
import {
  DEV_CONSOLE,
  DEV_FULL,
  DEV_NULL,
  DEV_PTMX,
  DEV_RANDOM,
  DEV_TTY,
  DEV_URANDOM,
  DEV_ZERO,
  FullFile,
  HostSinkFile,
  NullFile,
  PTS_MAJOR,
  RandomFile,
  ZeroFile,
  major,
  makedev,
  minor,
} from './devices.ts';
import { type File, type Path, pathToString } from './fs/file.ts';
import type { Inode } from './fs/inode.ts';
import { recordLocks } from './fs/locks.ts';
import { DEFAULT_IMAGE_CACHE_BYTES, MemFile, MemFs, MemNode, type FsHost, type LazyContent } from './fs/memfs.ts';
import { ProcFs } from './fs/procfs.ts';
import { Vfs } from './fs/vfs.ts';
import { fsnotify } from './inotify.ts';
import { reapClosed, revokeLeases } from './lease.ts';
import { Loader, checkArm64Args, keepArm64Module, type Arm64Option, type ExecImage, type LoadedExecutable } from './loader.ts';
import { MemoryPool, POOL_MAX_MEMORY_BYTES, stepDown, type Pooled } from './mempool.ts';
import { subtract, totalBytes, within, type Range } from './ranges.ts';
import { Mm } from './mm.ts';
import { NetStack, Socket, type NetHost } from './net/socket.ts';
// --- outbound networking (begin) ---
import type { NetBackend } from './net/backend.ts';
import { backendKernel } from './net/backend-kernel.ts';
import { DNS_ADDRESS } from './net/addr.ts';
// --- outbound networking (end) ---
import { DEFAULT_PIPE_CAPACITY, PIPE_BUF, PIPE_USER_HARD, PIPE_USER_SOFT, Pipe, PipeEnd, openFifo } from './pipe.ts';
import { waitAsync, type Platform, type StartMessage, type WorkerLike, type WorkerToKernel } from './platform.ts';
import { WorkerPool, type WorkerReuse } from './workerpool.ts';
import { installEventSyscalls } from './sys/event.ts';
import { openPtmx } from './pty.ts';
import { installFsSyscalls } from './sys/fs.ts';
import { installInotifySyscalls } from './sys/inotify.ts';
import { installMiscSyscalls } from './sys/misc.ts';
import { installNetSyscalls } from './sys/net.ts';
import { installProcessSyscalls } from './sys/process.ts';
import { installSignalSyscalls } from './sys/signal.ts';
import { FdTable, Process, Task, rootCred, type Cred, type FsContext, type Rlimit } from './task.ts';
import {
  CLD_CONTINUED,
  CLD_DUMPED,
  CLD_EXITED,
  CLD_KILLED,
  CLD_STOPPED,
  SI_KERNEL,
  clearSigMask,
  dequeueSig,
  encodeSigInfo,
  enqueueSig,
  userSigInfo,
  type SigInfo,
} from './siginfo.ts';
import { Tty, TtyFile, type TtyHost } from './tty.ts';
import { sleepOn } from './wait.ts';
// --- administration, kernel log, SysV IPC, signalfd (begin) ---
import { createInit } from './init.ts';
import { markBaseSystem } from './fs/imagefs.ts';
import { IpcNamespace } from './ipc.ts';
import { KernelLog, logToKernel } from './klog.ts';
import { KernelStats } from './kstats.ts';
import { Audit, type AuditOptions } from './audit.ts';
import { installAdminSyscalls } from './sys/admin.ts';
import { installIpcSyscalls } from './sys/ipc.ts';
import { installMountSyscalls } from './sys/mount.ts';
import { installSendfileSyscall } from './sys/sendfile.ts';
// --- administration, kernel log, SysV IPC, signalfd (end) ---
// --- python (begin) ---
import { installWaitidSyscall } from './sys/waitid.ts';
// --- python (end) ---
// --- pidfd, preadv2 (begin) ---
import { installPidfdSyscalls } from './sys/pidfd.ts';
// --- pidfd, preadv2 (end) ---
// --- signal poll (begin) ---
import { assignPollWord, growthSeen, setPollWord } from './sigpoll.ts';
// --- signal poll (end) ---
// --- nodejs (begin) ---
import { abandonChild, installSpawnSyscalls, posixSpawnSetup, type PosixChild, type PosixSpawn, type SpawnRequest } from './sys/spawn.ts';
// --- nodejs (end) ---
// --- kernel gaps (begin) ---
import { DEFAULT_MEMORY } from './meminfo.ts';
import { installPsemSyscalls } from './sys/psem.ts';
import { installCopyFileRangeSyscall, installSpliceSyscall } from './sys/sendfile.ts';
// --- kernel gaps (end) ---
// --- webcodecs (begin) ---
import { installWebCodecs } from './webcodecs.ts';
// --- webcodecs (end) ---
import { installGpu, type Gpu } from './gpu.ts';
// --- sound (begin) ---
import { installDsp, type Audio } from './dsp.ts';
import { installBrowserBridge, type BrowserBridge } from './browser.ts';
// --- sound (end) ---
import type { SerialDriver } from '../serial/driver.ts';
import { serialAtBoot } from './serial.ts';
// --- limits (begin) ---
import { CpuAccounting } from './acct.ts';
import { Limits, type BoxLimits, type Grant, type GroupLimits, type ResourceGroup } from './limits.ts';
// --- limits (end) ---
// --- dynamic loading (begin) ---
import { Libraries } from './dl.ts';
import { installDlSyscalls } from './sys/dl.ts';
// --- dynamic loading (end) ---

export type SyscallHandler = (task: Task, ...args: any[]) => KValue | Promise<KValue>;

/** Returned by handlers that must not send a response (the caller is gone). */
export const NO_REPLY = '\u0000no-reply\u0000';

export interface KernelOptions {
  platform: Platform;
  hostname?: string;
  /** Print every syscall (very verbose). */
  trace?: boolean;
  /**
   * Fresh process workers kept ready at least (default 2). Starting a worker
   * is the slowest part of fork() and spawn(); the pool also reuses the
   * workers of threads that end cleanly (workerpool.ts).
   */
  workerPool?: number;
  /**
   * Whether the worker of a thread that ended cleanly serves the next one
   * (workerpool.ts), and how far (WorkerReuse). Default: the platform's
   * (Platform.workerReuse), else true; false: every worker is ended with its
   * thread.
   */
  workerReuse?: boolean | WorkerReuse;
  /**
   * Whether a thread reads the regular files it opens read-only without the kernel (lease.ts), where it can.
   * Default true; false: every read, seek, fstat and close is a call to the kernel, as it is under `trace`.
   */
  fileLeases?: boolean;
  // --- outbound networking (begin) ---
  /**
   * Reaches hosts outside the box (net/backend.ts): a gateway, or the Node
   * host's own network. Default: none, only the box's own addresses answer.
   */
  network?: NetBackend;
  /**
   * An upstream DNS resolver ("host[:port]"): the box's DNS server sends it
   * the queries it does not answer itself (MX, TXT, SRV, ...), over TCP
   * through `network` (net/dns.ts). Default: none, such queries get NOTIMP.
   */
  dns?: string;
  // --- outbound networking (end) ---
  /**
   * Lets JavaScript executables run (loader.ts; the experimental Node.js
   * runtime is one). Off by default: such a program is not confined by
   * WebAssembly, it runs in its worker with the embedder's privileges.
   */
  jsExecutables?: boolean;
  // --- arm64 (begin) ---
  /**
   * Lets AArch64 Linux executables (ELF, static or dynamically linked) run in their process's worker, the code they
   * run often translated (src/arm64, docs/arm64-jit.md). Off by default: without it such a file is not executable
   * (ENOEXEC), as before.
   */
  arm64?: boolean | Arm64Option;
  // --- arm64 (end) ---
  // --- kernel gaps (begin) ---
  /**
   * Bytes of memory the box reports (sysinfo, /proc/meminfo), which
   * programs size their work by. Default: 2 GiB (meminfo.ts).
   */
  memory?: number;
  // --- kernel gaps (end) ---
  /** Count and time every kernel call and program start (kstats.ts), at a small cost per call; read with `stats.snapshot()`. Default: off. */
  stats?: boolean;
  /** Overrides Platform.threadReserveBytes (0: no reserve), for tests. */
  threadReserveBytes?: number;
  /**
   * Bytes of unchanged rootfs image file contents kept in memory before least recently used idle files are
   * dropped and reloaded on next use (fs/memfs.ts). Default: 64 MiB; 0 drops immediately when unused;
   * Infinity keeps all loaded image files in memory (previous behavior).
   */
  imageCacheBytes?: number;
  // --- limits (begin) ---
  /** What the box may use: memory, processes and threads, file data (limits.ts). */
  limits?: BoxLimits;
  // --- limits (end) ---
  /**
   * The host's serial ports the user granted before become the box's as it boots (serial.ts, docs/serial.md).
   * Default: off; they come when the box's serial ports are first asked for.
   */
  serial?: boolean;
  /** Keep an audit record of what happens in the box (audit.ts, docs/audit.md); read with `audit.read()`. Default: off. */
  audit?: boolean | AuditOptions;
}

export interface SpawnOptions {
  path: string;
  argv?: string[];
  env?: string[] | Record<string, string>;
  cwd?: string;
  /** Terminal to attach as the controlling tty and stdio. */
  tty?: Tty;
  /** Without a tty: sinks for stdout / stderr, told the pid spawned (they may hear from it before spawn() returns it). */
  stdout?: (data: Uint8Array, pid: number) => void;
  stderr?: (data: Uint8Array, pid: number) => void;
  /** Without a tty: bytes available on stdin (default: empty). */
  stdin?: Uint8Array;
  /** Without a tty: the pipe stdin reads from; its writer is the caller's (`stdin` is put into it first). */
  stdinPipe?: Pipe;
  uid?: number;
  gid?: number;
  // --- limits (begin) ---
  /** The process starts a group of its own (limits.ts): it and what it starts, with these limits. */
  limits?: GroupLimits;
  /**
   * Its rlimits (by resource, A.RLIMIT_*), which its children inherit: for
   * helpers the kernel starts, such as a memory limit (RLIMIT_AS).
   */
  rlimits?: Record<number, Rlimit>;
  // --- limits (end) ---
  /** A helper of the kernel's (net/backend-kernel.ts): it and its children are left out of the audit record. */
  helper?: boolean;
  /** Mounts whose changes need a grant that its group gets until it exits (limits.ts revoke). */
  grants?: Grant[];
}

const sigbit = (sig: number): bigint => 1n << BigInt(sig - 1);
/** What a program imports to start a thread (runtime/wali/syscalls.ts). */
const THREAD_SPAWN_IMPORT = '__wasm_thread_spawn';

/**
 * The maximum a memory for `image` is made with: the program's, or less under
 * a hard RLIMIT_AS of `as` bytes (never below its initial size). WebKit counts
 * every shared memory's declared maximum against the page, so the kernel's
 * helpers (net/backend-kernel.ts) start with a small one.
 */
const capPages = (image: ExecImage, as: bigint): number =>
  as === A.RLIM_INFINITY
    ? image.maxPages
    : Math.max(image.initialPages, Math.min(image.maxPages, Number(as / BigInt(A.WASM_PAGE_SIZE))));
const UNBLOCKABLE = sigbit(A.SIG.KILL) | sigbit(A.SIG.STOP);
/** Every signal a thread can block. */
const ALL_SIGNALS = ~UNBLOCKABLE & 0xffffffffffffffffn;
const STOP_SIGNALS = sigbit(A.SIG.STOP) | sigbit(A.SIG.TSTP) | sigbit(A.SIG.TTIN) | sigbit(A.SIG.TTOU);

/** 'core' ends a process as 'term' does: no core is dumped, so its wait status never says so (docs/limits.md). */
type DefaultAction = 'term' | 'core' | 'ign' | 'stop' | 'cont';

function defaultAction(sig: number): DefaultAction {
  switch (sig) {
    case A.SIG.CHLD:
    case A.SIG.URG:
    case A.SIG.WINCH:
      return 'ign';
    case A.SIG.STOP:
    case A.SIG.TSTP:
    case A.SIG.TTIN:
    case A.SIG.TTOU:
      return 'stop';
    case A.SIG.CONT:
      return 'cont';
    case A.SIG.QUIT:
    case A.SIG.ILL:
    case A.SIG.TRAP:
    case A.SIG.ABRT:
    case A.SIG.BUS:
    case A.SIG.FPE:
    case A.SIG.SEGV:
    case A.SIG.XCPU:
    case A.SIG.XFSZ:
    case A.SIG.SYS:
      return 'core';
    default:
      return 'term';
  }
}

/**
 * The signal a trap is, by the engine's message: an illegal instruction for
 * unreachable code and integer division (V8 "unreachable", "divide by zero",
 * "remainder by zero"; SpiderMonkey "unreachable executed", "integer divide by
 * zero"; JavaScriptCore "Unreachable code should not be executed", "Division
 * by zero"), a segmentation fault for anything else.
 */
export function trapSignal(message: string): number {
  return /unreachable|divi(?:de|sion)|remainder|integer overflow/i.test(message) ? A.SIG.ILL : A.SIG.SEGV;
}

function normalizeHelperPath(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') out.pop();
    else if (part !== '' && part !== '.') out.push(part);
  }
  return `/${out.join('/')}`;
}

export class Kernel implements FsHost, TtyHost, NetHost {
  readonly platform: Platform;
  hostname: string;
  readonly rootfs: MemFs;
  readonly devfs: MemFs;
  readonly vfs: Vfs;
  readonly loader: Loader;
  readonly net: NetStack;
  /** The origin of CLOCK_MONOTONIC (hostNow()). */
  readonly bootTime = hostNow();

  readonly procs = new Map<number, Process>();
  readonly tasks = new Map<number, Task>();
  readonly ttys: Tty[] = [];
  readonly handlers: SyscallHandler[] = [];
  /** Linear memories of finished images, reused by the next spawn, exec or fork. */
  readonly memoryPool = new MemoryPool({
    // The heaps of idle workers (and large pooled slots) may be what keeps old memories alive.
    onRefused: () => {
      this.memoryPool.dropLarge();
      this.workers.unpin(true);
    },
    later: (fn) => void this.platform.yieldMacrotask().then(fn),
  });

  /** Root filesystem context used for host-initiated operations. */
  readonly hostCtx: FsContext;
  readonly hostCred: Cred = rootCred();

  private readonly doorbellSab: SharedArrayBuffer;
  private readonly doorbell: Int32Array;
  private readonly taskList: Task[] = [];
  /** Trusted host- or base-image-installed helper executables by normalized path (K6). */
  private readonly helpers = new Map<string, { load: LazyContent | null; image: Promise<ExecImage> | null }>();
  private nextPid = 2;
  private running = false;
  private readonly stopping = new AbortController();
  /** Aborts once the kernel stops (stop()). */
  readonly stopped = this.stopping.signal;
  private trace: boolean;
  /** Threads may read files without the kernel (KernelOptions.fileLeases; not while every call is traced). */
  readonly fileLeases: boolean;
  /** Process workers, started ahead of need and reused. */
  readonly workers: WorkerPool;
  private readonly threadReserveBytes: number;

  /** Notified when a process starts listening on a TCP port (`pid`: which; 0 for the host), and when it stops (0). */
  onListen: ((port: number, listening: boolean, pid: number) => void) | null = null;

  // --- administration, kernel log, SysV IPC, signalfd (begin) ---
  domainname = '(none)';
  /** The box's wall clock: the host's, moved by clock_settime(). */
  readonly clock: BoxRealtime;
  /** The kernel log: dmesg, syslog(2), /dev/kmsg, /proc/kmsg. */
  readonly klog = new KernelLog(this.bootTime);
  /** Process 1 (see init.ts). */
  readonly init: Process;
  readonly ipc: IpcNamespace;
  /** Character devices that openDevice() does not know itself, by device number (one that opens later: a serial line's port). */
  readonly devices = new Map<number, (inode: Inode, flags: number, task: Task | null) => File | Promise<File>>();
  /** Called when fork() has created the child's thread, and when a process exits. */
  readonly forkHooks: ((parent: Task, child: Task) => void)[] = [];
  readonly exitHooks: ((proc: Process) => void)[] = [];
  // --- administration, kernel log, SysV IPC, signalfd (end) ---
  // --- kernel gaps (begin) ---
  /** The memory the box reports, in bytes (KernelOptions.memory). */
  readonly memory: number;
  // --- kernel gaps (end) ---
  /** Kernel-call statistics, when KernelOptions.stats is on. */
  readonly stats: KernelStats | null = null;
  /** The audit record, when KernelOptions.audit is on. */
  readonly audit: Audit | null = null;
  /**
   * Told when a process begins to load a program it executes, and when that is done (`unfetched`: it could not be, its
   * bytes not fetched, KError.unfetched): the display's launches wait meanwhile (display.ts KernelDisplayHost.spawn()).
   */
  onLoad: ((proc: Process, on: boolean, unfetched?: boolean) => void) | null = null;
  /** Processes' GPU workers (gpu.ts), where the host has them. */
  readonly gpu: Gpu | null;
  // --- sound (begin) ---
  /** /dev/dsp's streams (dsp.ts). */
  readonly audio: Audio;
  private browser: BrowserBridge | null = null;
  // --- sound (end) ---
  /** The serial ports' driver, once it was asked for (serial.ts). */
  serial?: Promise<SerialDriver>;
  // --- limits (begin) ---
  readonly limits: Limits;
  /** Per-uid reserved pipe buffer capacity in bytes (pipe.ts). */
  private readonly pipeBytesByUid = new Map<number, number>();
  /** CPU time (acct.ts). */
  readonly acct = new CpuAccounting(this);
  /** FsHost: the box's limit on file data, shared by its memory filesystems. */
  get quota(): Limits {
    return this.limits;
  }
  // --- limits (end) ---
  // --- dynamic loading (begin) ---
  /** The libraries processes have loaded (dl.ts). */
  readonly libraries = new Libraries({
    log: (level, m) => this.platform.log(level, m),
    settle: (t) => this.updatePollWord(t),
    yieldMacrotask: () => this.platform.yieldMacrotask(),
    account: (proc, bytes, check) => this.limits.holdLibraries(proc, bytes, check),
  });
  // --- dynamic loading (end) ---

  constructor(opts: KernelOptions) {
    this.limits = new Limits(this, opts.limits);
    this.platform = logToKernel(opts.platform, this.klog);
    this.hostname = opts.hostname ?? 'h5box';
    this.trace = opts.trace ?? false;
    this.fileLeases = (opts.fileLeases ?? true) && !this.trace;
    this.workers = new WorkerPool({
      create: () => this.platform.createProcessWorker(),
      floor: opts.workerPool ?? 2,
      reuse: opts.workerReuse ?? this.platform.workerReuse ?? true,
      inUse: () => this.liveMemories(),
      log: (level, m) => this.platform.log(level, m),
      onSettle: () => this.memoryPool.dropLarge(),
      // A module compiled just before the thread ended, which the worker sent before it went back to the pool.
      late: (msg) => {
        const m = msg as WorkerToKernel | undefined;
        // --- dynamic loading (begin) ---
        if (m?.type === 'dl-module') this.libraries.received(m.module);
        // --- dynamic loading (end) ---
        // --- arm64 (begin) ---
        if (m?.type === 'arm64-module') keepArm64Module(m.cache, m.record, m.module);
        // --- arm64 (end) ---
      },
    });
    this.threadReserveBytes = opts.threadReserveBytes ?? this.platform.threadReserveBytes ?? 0;
    this.doorbellSab = createDoorbell();
    this.doorbell = new Int32Array(this.doorbellSab);
    this.clock = new BoxRealtime(this.doorbellSab, hostNow, () => Date.now()); // wall clock: the box's clock follows it

    this.rootfs = new MemFs(this, 'rootfs');
    this.rootfs.clock = this.clock;
    if (opts.imageCacheBytes === undefined) {
      this.rootfs.cacheLimit = DEFAULT_IMAGE_CACHE_BYTES;
    } else if (opts.imageCacheBytes === Infinity) {
      this.rootfs.cacheLimit = Infinity;
    } else if (typeof opts.imageCacheBytes !== 'number' || Number.isNaN(opts.imageCacheBytes) || opts.imageCacheBytes < 0) {
      throw new RangeError('imageCacheBytes must be a non-negative number or Infinity');
    } else {
      this.rootfs.cacheLimit = Math.floor(opts.imageCacheBytes);
    }
    this.vfs = new Vfs(this.rootfs);
    this.hostCtx = this.vfs.rootContext();
    this.loader = new Loader(
      this.vfs,
      !!opts.jsExecutables,
      opts.arm64
        ? {
            ...(opts.arm64 === true ? {} : opts.arm64),
            loadCore: this.platform.loadArm64Core && (() => this.platform.loadArm64Core!()),
            loadCache: this.platform.loadArm64Cache && (() => this.platform.loadArm64Cache!()),
            log: (level, m) => this.platform.log(level, m),
          }
        : false,
      () => this.platform.yieldMacrotask(),
      () => {
        const busy = new Set<SharedArrayBuffer>();
        for (const p of this.procs.values()) {
          const c = p.image?.descriptor.arm64?.cache;
          if (c) busy.add(c);
        }
        return busy;
      },
      (message) => this.platform.log('warn', message),
    );
    this.net = new NetStack(this, opts.network ?? null, opts.dns ?? null);
    opts.network?.attach?.(backendKernel(this));

    this.populateBaseSystem();
    this.devfs = new MemFs(this, 'devtmpfs');
    this.vfs.mount('/dev', this.devfs);
    this.populateDev();
    this.vfs.mount('/proc', new ProcFs(this));

    installFsSyscalls(this);
    installProcessSyscalls(this);
    installSignalSyscalls(this);
    installMiscSyscalls(this);
    installNetSyscalls(this);
    installEventSyscalls(this);
    installInotifySyscalls(this);
    // --- administration, kernel log, SysV IPC, signalfd (begin) ---
    this.ipc = new IpcNamespace(this.clock, this.limits);
    this.init = createInit(this);
    installMountSyscalls(this);
    installAdminSyscalls(this);
    installIpcSyscalls(this);
    installSendfileSyscall(this);
    // --- administration, kernel log, SysV IPC, signalfd (end) ---
    // --- python (begin) ---
    installWaitidSyscall(this);
    // --- python (end) ---
    // --- pidfd, preadv2 (begin) ---
    installPidfdSyscalls(this);
    // --- pidfd, preadv2 (end) ---
    // --- nodejs (begin) ---
    installSpawnSyscalls(this);
    // --- nodejs (end) ---
    // --- kernel gaps (begin) ---
    this.memory = opts.memory ?? DEFAULT_MEMORY;
    installPsemSyscalls(this);
    installCopyFileRangeSyscall(this);
    installSpliceSyscall(this);
    // --- kernel gaps (end) ---
    // --- webcodecs (begin) ---
    installWebCodecs(this);
    // --- webcodecs (end) ---
    this.gpu = installGpu(this);
    // --- sound (begin) ---
    this.audio = installDsp(this);
    // --- sound (end) ---
    // --- dynamic loading (begin) ---
    this.forkHooks.push((parent, child) => this.libraries.fork(parent.proc, child.proc));
    this.exitHooks.push((proc) => this.libraries.release(proc));
    installDlSyscalls(this);
    // --- dynamic loading (end) ---
    // --- arm64 (begin) ---
    if (opts.arm64) {
      this.exitHooks.push((proc) => {
        const cache = proc.image?.descriptor.arm64?.cache;
        if (cache) this.loader.arm64Exited(cache);
      });
    }
    // --- arm64 (end) ---
    if (opts.stats) this.timeCalls((this.stats = new KernelStats()));
    if (opts.audit) this.vfs.audit = this.audit = new Audit(this, opts.audit === true ? {} : opts.audit);
    // What every boot makes the same: snapshots are written as their difference from it.
    markBaseSystem(this);
    if (opts.serial) serialAtBoot(this);
  }

  /** Routes every call through `stats`; with statistics off, dispatch() and complete() run as they are. */
  private timeCalls(stats: KernelStats): void {
    const dispatch = this.dispatch;
    const complete = this.complete;
    this.dispatch = (task) => stats.dispatch(task, task.server!.channel.hdr[CH_NR], () => dispatch.call(this, task));
    this.complete = (task, value, nr) => {
      stats.complete(task, nr, value);
      complete.call(this, task, value, nr);
    };
  }

  // --- boot --------------------------------------------------------------------

  private populateBaseSystem(): void {
    const dirs = [
      '/bin', '/sbin', '/usr', '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/local', '/usr/local/bin',
      '/usr/share', '/lib', '/etc', '/home', '/root', '/var', '/var/tmp', '/var/log', '/run', '/opt',
      '/mnt', '/dev', '/proc', '/sys',
    ];
    for (const d of dirs) this.mkdirp(d, 0o755);
    this.mkdirp('/tmp', 0o1777);
    this.chmodPath('/tmp', 0o1777);
    this.chmodPath('/var/tmp', 0o1777);
    this.chmodPath('/root', 0o700);
    this.writeFile('/etc/passwd', 'root:x:0:0:root:/root:/bin/sh\nuser:x:1000:1000:user:/home/user:/bin/sh\nnobody:x:65534:65534:nobody:/nonexistent:/bin/false\n');
    this.writeFile('/etc/group', 'root:x:0:\ndialout:x:20:\nuser:x:1000:\nnogroup:x:65534:\n');
    this.writeFile('/etc/hostname', this.hostname + '\n');
    this.writeFile('/etc/hosts', `127.0.0.1\tlocalhost ${this.hostname}\n::1\tlocalhost\n`);
    this.writeFile(
      '/etc/services',
      'echo\t\t7/tcp\necho\t\t7/udp\ndiscard\t\t9/tcp\ndiscard\t\t9/udp\ndaytime\t\t13/tcp\ndaytime\t\t13/udp\n' +
        'qotd\t\t17/tcp\nqotd\t\t17/udp\nchargen\t\t19/tcp\nchargen\t\t19/udp\nftp-data\t20/tcp\nftp\t\t21/tcp\n' +
        'ssh\t\t22/tcp\ntelnet\t\t23/tcp\nsmtp\t\t25/tcp\ntime\t\t37/tcp\ntime\t\t37/udp\ndomain\t\t53/tcp\ndomain\t\t53/udp\n' +
        'http\t\t80/tcp\t\twww\nhttp\t\t80/udp\npop3\t\t110/tcp\nntp\t\t123/udp\nimap\t\t143/tcp\nsnmp\t\t161/udp\n' +
        'ldap\t\t389/tcp\nhttps\t\t443/tcp\nhttps\t\t443/udp\nsmtps\t\t465/tcp\nsyslog\t\t514/udp\n' +
        'submission\t587/tcp\nldaps\t\t636/tcp\nimaps\t\t993/tcp\npop3s\t\t995/tcp\n',
    );
    // --- outbound networking (begin) ---
    // With a network backend the box's DNS server answers (net/dns.ts).
    this.writeFile('/etc/resolv.conf', `nameserver ${this.net.backend ? DNS_ADDRESS : '127.0.0.53'}\n`);
    // --- outbound networking (end) ---
    this.writeFile(
      '/etc/os-release',
      'NAME="h5box"\nID=h5box\nPRETTY_NAME="h5box (WebAssembly)"\nHOME_URL="https://github.com/h5box/h5box"\n',
    );
    this.mkdirp('/home/user', 0o755);
  }

  private populateDev(): void {
    const dev = this.devfs.root;
    const cred = this.hostCred;
    const chr = (name: string, rdev: number, mode = 0o666): void => {
      dev.mknod(name, A.S_IFCHR | mode, rdev, cred);
    };
    chr('null', DEV_NULL);
    chr('zero', DEV_ZERO);
    chr('full', DEV_FULL);
    chr('random', DEV_RANDOM);
    chr('urandom', DEV_URANDOM);
    chr('tty', DEV_TTY);
    chr('console', DEV_CONSOLE, 0o600);
    chr('ptmx', DEV_PTMX);
    dev.mkdir('pts', 0o755, cred);
    dev.mkdir('shm', 0o1777, cred);
    dev.symlink('fd', '/proc/self/fd', cred);
    dev.symlink('stdin', '/proc/self/fd/0', cred);
    dev.symlink('stdout', '/proc/self/fd/1', cred);
    dev.symlink('stderr', '/proc/self/fd/2', cred);
  }

  // --- FsHost ------------------------------------------------------------------

  openDevice(inode: Inode, flags: number, task: Task | null): File | Promise<File> {
    const rdev = inode.rdev;
    switch (rdev) {
      case DEV_NULL:
        return new NullFile(flags);
      case DEV_ZERO:
        return new ZeroFile(flags);
      case DEV_FULL:
        return new FullFile(flags);
      case DEV_RANDOM:
      case DEV_URANDOM:
        return new RandomFile(flags);
      case DEV_TTY:
      case DEV_CONSOLE: {
        const tty = task ? task.proc.ctty : null;
        if (!tty) {
          if (rdev === DEV_CONSOLE) return new NullFile(flags);
          throw new KError(E.NXIO);
        }
        return new TtyFile(tty, flags);
      }
      case DEV_PTMX:
        return openPtmx(this, flags, task);
      default:
        break;
    }
    const opener = this.devices.get(rdev);
    if (opener) return opener(inode, flags, task);
    if (major(rdev) === PTS_MAJOR) {
      const tty = this.ttys[minor(rdev)];
      if (!tty) throw new KError(E.NXIO);
      const file = new TtyFile(tty, flags); // fails for a pty slave that is still locked
      if (task && !(flags & A.O_NOCTTY)) this.maybeAcquireCtty(task.proc, tty);
      return file;
    }
    throw new KError(E.NXIO);
  }

  /** A session leader without a controlling terminal acquires the first tty it opens. */
  maybeAcquireCtty(proc: Process, tty: Tty): void {
    if (proc.sid === proc.pid && !proc.ctty && tty.session === 0) {
      proc.ctty = tty;
      tty.session = proc.sid;
      tty.fgPgid = proc.pgid;
    }
  }

  /** Creates a user pipe (pipe2, FIFO) accounted against Limits and per-uid pipe capacity caps. */
  newPipe(task: Task | null): Pipe {
    const uid = task ? task.proc.cred.uid : -1;
    const group = task?.proc.group ?? null;
    const used = uid >= 0 ? (this.pipeBytesByUid.get(uid) ?? 0) : 0;
    if (uid >= 0 && used >= PIPE_USER_HARD) throw new KError(E.MFILE);
    const cap = uid >= 0 && used >= PIPE_USER_SOFT ? PIPE_BUF : DEFAULT_PIPE_CAPACITY;
    return new Pipe(cap, {
      alloc: (delta) => this.limits.charge(delta, null, group, delta > 0),
      reserve: (delta, grow) => {
        if (uid < 0) return;
        const cur = this.pipeBytesByUid.get(uid) ?? 0;
        if (grow && delta > 0 && cur + delta > PIPE_USER_SOFT) throw new KError(E.PERM);
        const next = cur + delta;
        if (next > 0) this.pipeBytesByUid.set(uid, next);
        else this.pipeBytesByUid.delete(uid);
      },
    });
  }

  openFifo(inode: Inode, flags: number, task: Task | null): Promise<File> {
    const node = inode as MemNode;
    if (!(node.bound instanceof Pipe) || (node.bound.readers === 0 && node.bound.writers === 0)) {
      node.bound = this.newPipe(task);
    }
    return openFifo(node.bound as Pipe, flags, task, (t, sig) => this.sendSignalToTask(t, sig, userSigInfo(t, sig)));
  }

  // --- NetHost -------------------------------------------------------------------

  sigpipe(task: Task): void {
    this.sendSignalToTask(task, A.SIG.PIPE, userSigInfo(task, A.SIG.PIPE));
  }

  listening(port: number, on: boolean, pid: number): void {
    if (this.onListen) this.onListen(port, on, pid);
  }

  bindUnixPath(task: Task, path: string, socket: Socket): void {
    const proc = task.proc;
    let node: Inode;
    try {
      node = this.vfs.mknod(proc.fs, proc.cred, proc.fs.cwd, path, A.S_IFSOCK | 0o777, 0, task);
    } catch (err) {
      if (err instanceof KError && err.errno === E.EXIST) throw new KError(E.ADDRINUSE);
      throw err;
    }
    (node as MemNode).bound = socket;
  }

  lookupUnixPath(task: Task, path: string): Socket | null {
    const proc = task.proc;
    const inode = this.vfs.resolveInode(proc.fs, proc.fs.cwd, path, true, task);
    const bound = (inode as MemNode).bound;
    return bound instanceof Socket ? bound : null;
  }

  // --- terminals -----------------------------------------------------------------

  createTty(): Tty {
    const index = this.ttys.length;
    const tty = new Tty(index, this);
    this.ttys.push(tty);
    const pts = this.devfs.root.lookup('pts') as Inode;
    pts.mknod(String(index), A.S_IFCHR | 0o620, makedev(PTS_MAJOR, index), this.hostCred);
    return tty;
  }

  // --- host filesystem helpers -----------------------------------------------------

  mkdirp(path: string, mode = 0o755): void {
    const parts = path.split('/').filter((p) => p.length > 0);
    let cur = '';
    for (const p of parts) {
      cur += '/' + p;
      try {
        this.vfs.mkdir(this.hostCtx, this.hostCred, this.vfs.root, cur, mode, null);
      } catch (err) {
        if (!(err instanceof KError) || err.errno !== E.EXIST) throw err;
      }
    }
  }

  chmodPath(path: string, mode: number): void {
    const inode = this.vfs.resolveInode(this.hostCtx, this.vfs.root, path, true, null);
    this.vfs.chmod(inode, this.hostCred, mode, null);
    if (this.audit) this.audit.changedAt(null, 'chmod', this.vfs.walk(this.hostCtx, this.vfs.root, path, true, null).path, { mode });
  }

  /** Registers a helper path so only host- or plain-image-installed WebAssembly bytes may run as a helper (K6). */
  watchHelper(path: string): void {
    const abs = normalizeHelperPath(path);
    if (!this.helpers.has(abs)) this.helpers.set(abs, { load: null, image: null });
  }

  /** Normalized paths registered for kernel helpers (imagefs.ts checks them in plain base images). */
  watchedHelpers(): Iterable<string> {
    return this.helpers.keys();
  }

  /** Whether a trusted helper source is held for `path`. */
  hasHelper(path: string): boolean {
    return this.helpers.get(normalizeHelperPath(path))?.load != null;
  }

  /** Records an immutable byte loader for a watched helper path (host install or plain base image). */
  setHelperSource(path: string, load: LazyContent): void {
    const entry = this.helpers.get(normalizeHelperPath(path));
    if (!entry) return;
    entry.load = load;
    entry.image = null;
  }

  private async loadHelper(path: string, argv: string[]): Promise<LoadedExecutable> {
    const abs = normalizeHelperPath(path);
    const entry = this.helpers.get(abs);
    if (!entry?.load) throw new KError(E.NOENT, `no trusted helper at ${abs}`);
    if (!entry.image) {
      const load = entry.load;
      const pending = Promise.resolve(load()).then((bytes) => this.loader.compileBytes(abs, bytes));
      entry.image = pending;
      pending.catch(() => {
        if (entry.image === pending) entry.image = null;
      });
    }
    return { image: await entry.image, argv };
  }

  /** Creates or replaces a regular file. */
  writeFile(path: string, data: Uint8Array | string, mode = 0o644): void {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const { file } = this.createFileNode(path, mode, bytes.byteLength);
    file.setContents(bytes.slice());
    if (this.helpers.size > 0 && (mode & 0o111) !== 0 && isWasm(bytes)) {
      const abs = normalizeHelperPath(path);
      if (this.helpers.has(abs)) {
        const copy = bytes.slice();
        this.setHelperSource(abs, () => copy);
      }
    }
  }

  /** Creates a regular file whose contents are produced on first use. */
  writeLazyFile(path: string, size: number, loader: LazyContent, mode = 0o644): void {
    const { file, existed } = this.createFileNode(path, mode, size);
    file.setLazy(size, loader);
    if (existed) {
      file.touchModified();
      fsnotify(file, A.IN_MODIFY);
    }
    file.sb.changed(file);
    if (this.helpers.size > 0 && (mode & 0o111) !== 0) this.setHelperSource(path, loader);
  }

  private createFileNode(path: string, mode: number, size: number): { file: MemFile; existed: boolean } {
    const slash = path.lastIndexOf('/');
    if (slash > 0) this.mkdirp(path.slice(0, slash));
    const { dir, name } = this.vfs.walkParent(this.hostCtx, this.vfs.root, path, null);
    const parent = dir[dir.length - 1].inode;
    let inode = parent.lookup(name, null);
    if (inode && !(inode instanceof MemFile)) throw new KError(inode.isDir ? E.ISDIR : E.EXIST);
    const existed = inode !== null;
    this.audit?.wroteFile(dir, name, size, !existed);
    if (!inode) inode = parent.create(name, mode, this.hostCred);
    else inode.mode = (inode.mode & A.S_IFMT) | (mode & 0o7777);
    return { file: inode as MemFile, existed };
  }

  async readFile(path: string): Promise<Uint8Array> {
    const file = await this.vfs.open(this.hostCtx, this.hostCred, this.vfs.root, path, A.O_RDONLY, 0, null);
    file.ref();
    try {
      const size = file.inode ? file.inode.size : 0;
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const chunk = await file.read(null, Math.max(65536, size));
        if (chunk.byteLength === 0) break;
        chunks.push(chunk.slice());
        total += chunk.byteLength;
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    } finally {
      file.unref();
    }
  }

  symlink(target: string, path: string): void {
    const slash = path.lastIndexOf('/');
    if (slash > 0) this.mkdirp(path.slice(0, slash));
    this.vfs.symlink(this.hostCtx, this.hostCred, target, this.vfs.root, path, null);
  }

  // --- the syscall pump -------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    this.workers.start();
    void this.run();
  }

  stop(): void {
    this.running = false;
    this.stopping.abort();
    this.acct.stop();
    this.workers.stop();
    this.platform.closeCodec?.();
    Atomics.add(this.doorbell, 0, 1);
    Atomics.notify(this.doorbell, 0);
    for (const proc of [...this.procs.values()]) this.exitProcess(proc, A.wstatusSignaled(A.SIG.KILL));
    // --- arm64 (begin) ---
    this.loader.flushArm64CacheSync();
    // --- arm64 (end) ---
    // --- sound (begin) ---
    // After the processes: their waits to write are interrupted first, none goes on into a new stream.
    this.audio.stop();
    // --- sound (end) ---
    this.browser?.stop();
    this.browser = null;
    this.memoryPool.clear();
    // --- outbound networking (begin) ---
    this.net.shutdown();
    // --- outbound networking (end) ---
  }

  /** Lazily installs /run/h5box/browser on first connect so idle kernels hold zero sockets or memfs nodes. */
  ensureBrowserBridge(): void {
    if (!this.browser && !this.stopping.signal.aborted) {
      this.browser = installBrowserBridge(this);
    }
  }

  private async run(): Promise<void> {
    const db = this.doorbell;
    const SLICE_MS = 4;
    const IDLE_SPINS = 200;
    // Where waking up costs (Platform.idleSpinMs), keep looking for work for
    // a while before going to sleep: a process that makes one call after
    // another would otherwise pay for a wakeup on each. Messages and timers
    // wait while the kernel spins (the worker of a process that is starting,
    // the timeout of a sleeping one), so let them in every IDLE_SLICE_MS.
    const IDLE_SLICE_MS = 0.1;
    const idleMs = this.platform.idleSpinMs ?? 0;
    while (this.running) {
      const seen = Atomics.load(db, 0);
      let idle = 0;
      let sliceStart = performance.now();
      let lastWork = sliceStart;
      for (;;) {
        const worked = this.pump();
        // Let promise continuations of blocked syscalls run.
        await null;
        if (worked) {
          idle = 0;
          lastWork = performance.now();
          if (lastWork - sliceStart > SLICE_MS) {
            await this.platform.yieldMacrotask();
            sliceStart = performance.now();
          }
          continue;
        }
        if (++idle <= IDLE_SPINS) continue;
        if (idleMs === 0) break;
        const now = performance.now();
        if (now - lastWork >= idleMs) break;
        if (now - sliceStart > IDLE_SLICE_MS) {
          await this.platform.yieldMacrotask();
          sliceStart = performance.now();
        }
      }
      if (!this.running) break;
      if (Atomics.load(db, 0) !== seen) continue;
      const wait = waitAsync(this.platform, db, 0, seen);
      if (wait.async) await wait.value;
    }
  }

  private pump(): boolean {
    let worked = false;
    const list = this.taskList;
    for (let i = 0; i < list.length; i++) {
      const task = list[i];
      if (task.inSyscall || task.exited || !task.server) continue;
      if (!task.server.hasRequest()) continue;
      if (task.proc.stopped) continue;
      worked = true;
      this.dispatch(task);
    }
    return worked;
  }

  private dispatch(task: Task): void {
    // What the process's threads closed without the kernel is closed before the call sees a descriptor (lease.ts).
    if (task.proc.leases.length !== 0) reapClosed(task.proc);
    task.inSyscall = true;
    task.calls++;
    let result: KValue | Promise<KValue>;
    let nr = -1;
    try {
      nr = task.server!.requestNr();
      task.call = nr;
      const args = task.server!.readArgs();
      const handler = this.handlers[nr];
      if (!handler) throw new KError(E.NOSYS, kcallName(nr));
      if (this.trace) this.platform.log('debug', `[${task.tid}] ${kcallName(nr)}(${traceArgs(args)})`);
      // Again from the start if it had to ask a storage first (fs/extfs.ts).
      result = restarting(() => handler(task, ...args));
    } catch (err) {
      result = this.errorToErrno(err, nr);
    }
    if (result instanceof Promise) {
      result.then(
        (v) => this.complete(task, v, nr),
        (err) => this.complete(task, this.errorToErrno(err, nr), nr),
      );
    } else {
      this.complete(task, result, nr);
    }
  }

  private errorToErrno(err: unknown, nr: number): number {
    if (err instanceof KError) return -err.errno;
    if (err instanceof CodecOverflow) return -E.INVAL;
    this.platform.log('error', `kernel bug in ${kcallName(nr)}: ${(err as Error)?.stack ?? err}`);
    return -E.IO;
  }

  private complete(task: Task, value: KValue, nr: number): void {
    if (task.exited || task.proc.state !== 'running') return;
    if (value === NO_REPLY) return;
    if (task.proc.stopped) {
      // A stopped process does not return to user space until it is continued.
      sleepOn(null, task.proc.stopWait).then(() => this.complete(task, value, nr));
      return;
    }
    // --- signal poll (begin) ---
    // Nor until its other threads have seen the memory grow (sigpoll.ts).
    const fence = growthSeen(task.proc, () => this.platform.yieldMacrotask(), (t) => this.updatePollWord(t));
    if (fence) {
      void fence.then(() => this.complete(task, value, nr));
      return;
    }
    // --- signal poll (end) ---
    task.inSyscall = false;
    this.acct.wake();
    if (this.trace) {
      const shown =
        value === REPLY_READY
          ? `<${task.server!.encodedBytesLen()} bytes>`
          : typeof value === 'number' && value < 0
            ? errnoName(value)
            : traceArgs([value]);
      this.platform.log('debug', `[${task.tid}] ${kcallName(nr)} -> ${shown}`);
    }
    if (value === REPLY_READY) {
      task.server!.publishEncoded();
    } else {
      try {
        task.server!.respond(value);
      } catch (err) {
        task.server!.respond(this.errorToErrno(err, nr));
      }
    }
  }

  // --- process creation ---------------------------------------------------------------

  private allocPid(): number {
    let pid = this.nextPid;
    while (this.procs.has(pid) || this.tasks.has(pid) || this.pidInUseAsGroup(pid)) pid++;
    this.nextPid = pid + 1;
    if (this.nextPid > 4194304) this.nextPid = 2;
    return pid;
  }

  private pidInUseAsGroup(id: number): boolean {
    for (const p of this.procs.values()) if (p.pgid === id || p.sid === id) return true;
    return false;
  }

  private addTask(task: Task): void {
    task.interruptCheck = (t) => this.interrupting(t.proc, (t.sigpending | t.proc.sigpending) & ~t.sigmask);
    this.tasks.set(task.tid, task);
    task.proc.threads.set(task.tid, task);
    this.taskList.push(task);
    this.acct.wake();
  }

  private removeTask(task: Task, deferUnpin = false): void {
    task.exited = true;
    this.acct.retire(task);
    // The files it read without the kernel are the kernel's again: its channel goes with it (lease.ts).
    revokeLeases(task);
    // The record locks the thread owns (the Node.js runtime's native library: fs/locks.ts).
    recordLocks.release(task);
    this.tasks.delete(task.tid);
    task.proc.threads.delete(task.tid);
    const i = this.taskList.indexOf(task);
    if (i >= 0) this.taskList.splice(i, 1);
    if (task.waiter) task.waiter.interrupt();
    // The thread never returns to user code from now on. If it may be in
    // user code right now, it can touch the memory until the worker is gone.
    const quiet = task.server ? task.server.kill() : true;
    if (!quiet && task.proc.mm) task.proc.mm.reusable = false;
    const pending = this.instantiated.get(task);
    if (pending) {
      this.instantiated.delete(task);
      for (const cb of pending) cb(quiet);
    }
    if (task.worker) {
      const worker = task.worker;
      task.worker = null;
      worker.onmessage = null;
      worker.onerror = null;
      // The worker can serve another thread if this one is parked where it can unwind from without running any
      // of the program's code: not in user code, and not in an image that could catch it on the way (a catch_all).
      // The unwind passes catch_all (shared/unwind.ts), as long as the engine keeps doing what the tests check;
      // an image or library with exception tags (declared or imported) still ends its worker, in case one does not.
      const server = task.server;
      const unwinds = quiet && server && !task.proc.image?.info.exceptions && !this.libraries.exceptions(task.proc);
      this.workers.giveBack(worker, unwinds ? () => server.release() : null, deferUnpin);
    }
  }

  /**
   * The syscall channel of a task to be: shared memory, which a page can have no more of (WebKit counts it against
   * a quota). ENOMEM then, so whoever makes a task asks for it before anything of the task is set up, and after
   * what else may refuse it: the limits, then a process's memory (the pool makes room for that where a page is
   * short of shared memory, so the memory is asked for first). `giveBack` returns those if there is no channel.
   */
  private newChannel(giveBack: () => void): Channel {
    try {
      return new Channel();
    } catch {
      giveBack();
      throw new KError(E.NOMEM, 'cannot allocate memory for a new task');
    }
  }

  private attachWorker(task: Task, channel: Channel, given: WorkerLike | null = null): void {
    const worker = given ?? this.workers.take();
    task.worker = worker;
    worker.onmessage = (data) => this.onWorkerMessage(task, data as WorkerToKernel);
    worker.onerror = (err) => this.onWorkerFault(task, String((err as Error)?.message ?? err));
    task.server = new SyscallServer(channel);
  }

  private onWorkerMessage(task: Task, msg: WorkerToKernel): void {
    switch (msg.type) {
      case 'ready':
        if (!this.workers.ready(task.worker!, msg.held, msg.received, msg.protocol)) this.onWorkerFault(task, protocolMismatch(msg.protocol));
        break;
      case 'started':
        if (msg.tid === undefined || msg.tid === task.tid) task.started = true;
        break;
      case 'instantiated': {
        task.started = true;
        const pending = this.instantiated.get(task);
        const cb = pending?.shift();
        if (pending && pending.length === 0) this.instantiated.delete(task);
        if (cb) cb(true);
        break;
      }
      case 'trap':
        this.onWorkerFault(task, msg.message, msg.stack);
        break;
      case 'log':
        this.platform.log('info', `[${task.tid}] ${msg.message}`);
        break;
      // --- dynamic loading (begin) ---
      case 'dl-module':
        this.libraries.received(msg.module);
        break;
      // --- dynamic loading (end) ---
      // --- arm64 (begin) ---
      case 'arm64-module':
        keepArm64Module(msg.cache, msg.record, msg.module);
        break;
      // --- arm64 (end) ---
    }
  }

  /**
   * Per task, in order, what to do when the worker reports that it has
   * instantiated an image sent with 'exec' or 'fork'. Called with true then,
   * or, if the task dies first, with whether it was quiet (not in user code).
   */
  private readonly instantiated = new Map<Task, ((ok: boolean) => void)[]>();

  private whenInstantiated(task: Task, cb: (ok: boolean) => void): void {
    const pending = this.instantiated.get(task);
    if (pending) pending.push(cb);
    else this.instantiated.set(task, [cb]);
  }

  /** A worker died or its program trapped: the process takes a fatal signal. */
  private onWorkerFault(task: Task, message: string, stack?: string): void {
    if (task.exited) return;
    // It left the code it ran for its event loop, not parked where a release would find it (SyscallServer.release).
    if (task.worker) this.workers.taint(task.worker);
    const proc = task.proc;
    const sig = trapSignal(message);
    const tty = proc.ctty;
    const text = `${proc.comm || 'process'}[${proc.pid}]: fatal: ${message}\n`;
    if (tty) tty.write(null, new TextEncoder().encode(text));
    this.platform.log('warn', text.trim() + (stack ? '\n' + stack : ''));
    this.exitProcess(proc, A.wstatusSignaled(sig));
  }

  /**
   * Linear memory for a new program image (see MemoryPool), within a hard RLIMIT_AS of `as`; none for a JavaScript
   * executable. A WASI program grows its memory itself, which the kernel does not see: it gets one of the size it
   * declares (it could not use pages it did not grow itself), which can grow to no more than what the limits of
   * `group` (and `cap`) leave it now when it is counted as `held` (Limits.memoryLeft); held to less than it could
   * otherwise grow to, to one of a few steps below (stepDown), which the next such program asks for too: the pool
   * has it for that one.
   */
  private allocMemory(image: ExecImage, as: bigint, group: ResourceGroup | null, held: number, cap = Infinity): Promise<Pooled | null> {
    if (image.script !== undefined) return Promise.resolve(null);
    const max = capPages(image, as);
    if (image.descriptor.abi !== 'wasi') return this.memoryPool.acquire(image.initialPages, max, null, this.mayReserve(image) ? 'large' : 'small');
    const left = Math.min(this.limits.memoryLeft(group, held), cap);
    const room = Math.max(image.initialPages, Math.floor(left / A.WASM_PAGE_SIZE));
    return this.memoryPool.acquire(image.initialPages, room < max ? Math.max(image.initialPages, stepDown(room)) : max, null, 'exact');
  }

  /** Whether the image's threads would get a reserve (spawnThread): it imports the call that starts them. */
  private mayReserve(image: ExecImage): boolean {
    return this.threadReserveBytes > 0 && image.info.imports.some((i) => i.name === THREAD_SPAWN_IMPORT);
  }

  /** Memories held by live processes or the pool's large-memory slots (not kept alive by worker heaps alone). */
  private liveMemories(): WebAssembly.Memory[] {
    const out: WebAssembly.Memory[] = [];
    for (const p of this.procs.values()) if (p.memory) out.push(p.memory);
    this.memoryPool.addLargeMemories(out);
    return out;
  }

  /** Hands the memory of an image nobody runs any more back for reuse (not, if asked so, while a worker heap holds it). */
  private retireMemory(mm: Mm | null, quiet = true): void {
    if (!mm) return;
    const safe = quiet && mm.reusable && !mm.held && this.workers.mayShare(mm.memory);
    this.memoryPool.release(mm.memory, mm.maxBytes / A.WASM_PAGE_SIZE, safe, mm.writtenRanges(), mm.exact);
  }

  private setImage(proc: Process, image: ExecImage, memory: Pooled | null, argv: string[], env: string[]): void {
    if (proc.mm) {
      proc.peakBytes = Math.max(proc.peakBytes, proc.mm.usedBytes);
      proc.mm.release();
    }
    // What the old image held besides its memory went with it.
    proc.extraBytes = 0;
    proc.memory = memory && memory.memory;
    proc.mm = memory && new Mm(memory.memory, image.initialPages * A.WASM_PAGE_SIZE, memory.maxPages * A.WASM_PAGE_SIZE);
    if (proc.mm) {
      proc.mm.limit = (bytes) => this.limits.grow(proc, bytes);
      proc.mm.mayChange = (sb) => !sb.ungranted(proc, proc.cred);
      proc.mm.exact = memory!.exact;
    }
    const prevArm64Cache = proc.image?.descriptor.arm64?.cache;
    proc.image = image;
    if (prevArm64Cache && prevArm64Cache !== image.descriptor.arm64?.cache) this.loader.arm64Exited(prevArm64Cache);
    proc.wasiShared = image.descriptor.abi === 'wasi' ? new SharedArrayBuffer(WASI_SHARED_BYTES) : null;
    proc.exe = image.path;
    proc.argv = argv;
    proc.env = env;
    // execve(2): the saved set-user-ID and set-group-ID become the effective ones (no program here is set-ID).
    proc.cred.suid = proc.cred.euid;
    proc.cred.sgid = proc.cred.egid;
    // --- dynamic loading (begin) ---
    this.libraries.release(proc);
    // --- dynamic loading (end) ---
    // The old image's GPU worker goes with it (its memory, held until the worker lets go, does not go back to the pool before).
    this.gpu?.release(proc);
    const name = argv[0] ?? image.path;
    proc.comm = name.slice(name.lastIndexOf('/') + 1).slice(0, 15);
    this.audit?.exec(proc);
  }

  private startMessage(task: Task, type: StartMessage['type'], channel: Channel | null): StartMessage {
    const proc = task.proc;
    const image = proc.image!;
    if (image.script !== undefined) this.workers.taint(task.worker!);
    const msg: StartMessage = {
      type,
      protocol: CHANNEL_PROTOCOL,
      pid: proc.pid,
      tid: task.tid,
      channel: channel ? channel.sab : undefined,
      doorbell: channel ? this.doorbellSab : undefined,
      image: image.descriptor,
      memory: proc.memory!,
      memoryId: proc.memory ? this.workers.send(task.worker!, proc.memory) : undefined,
      argv: proc.argv,
      env: proc.env,
      envFile: `/proc/${proc.pid}/environ.wali`,
      bootTime: this.bootTime,
      wallAhead: wallAhead(hostNow),
      debug: this.trace,
      // --- signal poll (begin) ---
      signalWord: this.newPollWord(task),
      // --- signal poll (end) ---
      // --- nodejs (begin) ---
      script: image.script,
      nativeWaitAsync: image.script === undefined ? undefined : this.platform.nativeWaitAsync?.(),
      // --- nodejs (end) ---
      stats: this.stats?.thread(task, type),
      // --- dynamic loading (begin) ---
      dl: image.descriptor.dl ? this.libraries.modules() : undefined,
      // --- dynamic loading (end) ---
    };
    // Only a WASI image's message has the key: a profile of starts put part of postMessage's time on it (serializing
    // the message alone with and without it showed no difference).
    if (proc.wasiShared) msg.wasiShared = proc.wasiShared;
    return msg;
  }

  // --- signal poll (begin) ---
  /** The signal word of the instance `task` is about to start, set as it should be (sigpoll.ts). */
  private newPollWord(task: Task): number {
    assignPollWord(task);
    this.updatePollWord(task);
    return task.pollWord;
  }

  /** A thread with the loop-header check enters the kernel if it has a signal to take or its process is stopped. */
  private updatePollWord(task: Task): void {
    if (!task.pollWord) return;
    const pending = ((task.sigpending | task.proc.sigpending) & ~task.sigmask) !== 0n;
    // --- dynamic loading (begin) ---
    // Or the kernel has asked it to take libraries another thread loaded (dl.ts).
    setPollWord(task, pending || task.proc.stopped || this.libraries.poked(task));
    // --- dynamic loading (end) ---
  }
  // --- signal poll (end) ---

  /** Starts a new process from the host side. */
  async spawn(opts: SpawnOptions): Promise<Process> {
    const argv = opts.argv && opts.argv.length > 0 ? opts.argv : [opts.path];
    const given = Array.isArray(opts.env)
      ? opts.env
      : Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
    // --- outbound networking (begin) ---
    // What the network backend needs programs to know (the fetch network's CA), under the caller's own.
    const extra = Object.entries((await this.net.backend?.environment?.()) ?? {});
    const env = [...extra.filter(([k]) => !given.some((e) => e.startsWith(`${k}=`))).map(([k, v]) => `${k}=${v}`), ...given];
    // --- outbound networking (end) ---
    const cred = rootCred();
    if (opts.uid !== undefined) cred.uid = cred.euid = cred.suid = opts.uid;
    if (opts.gid !== undefined) {
      cred.gid = cred.egid = cred.sgid = opts.gid;
      cred.groups = [opts.gid];
    }
    const ctx: FsContext = { root: this.vfs.root, cwd: this.vfs.root, umask: 0o022 };
    if (opts.cwd) {
      const cwd = this.vfs.walk(ctx, this.vfs.root, opts.cwd, true, null).path;
      if (!cwd[cwd.length - 1].inode.isDir) throw new KError(E.NOTDIR);
      ctx.cwd = cwd;
    }
    const loaded = opts.helper
      ? await this.loadHelper(opts.path, argv)
      : await this.loader.load(ctx, cred, ctx.cwd, opts.path, argv, null);
    // --- arm64 (begin) ---
    checkArm64Args(loaded.image, loaded.argv, env);
    // --- arm64 (end) ---
    const release = this.limits.startTask(null, cred, null, imageBytes(loaded.image));
    let memory: Pooled | null;
    try {
      memory = await this.allocMemory(loaded.image, opts.rlimits?.[A.RLIMIT_AS]?.max ?? A.RLIM_INFINITY, null, imageBytes(loaded.image), opts.limits?.memoryBytes);
    } catch (err) {
      release();
      throw err;
    }
    const channel = this.newChannel(() => {
      release();
      if (memory) this.memoryPool.release(memory.memory, memory.maxPages, true, undefined, memory.exact);
    });

    const proc = new Process(this.allocPid(), ctx, cred);
    this.procs.set(proc.pid, proc);
    proc.parent = this.init;
    this.init.children.add(proc);
    const group = this.limits.newGroup(proc.pid, opts.limits, opts.helper, opts.grants);
    group.leader = proc;
    this.limits.join(proc, group);
    for (const [resource, limit] of Object.entries(opts.rlimits ?? {})) this.limits.set(proc, Number(resource), limit);
    const task = new Task(proc.pid, proc);
    this.addTask(task);
    release();

    if (opts.tty) {
      const tty = opts.tty;
      proc.ctty = tty;
      tty.session = proc.sid;
      tty.fgPgid = proc.pgid;
      const ttyPath = this.vfs.walk(this.hostCtx, this.vfs.root, tty.name, true, null).path;
      for (let fd = 0; fd < 3; fd++) {
        const f = new TtyFile(tty, A.O_RDWR);
        f.path = ttyPath;
        f.inode = ttyPath[ttyPath.length - 1].inode;
        proc.fds.install(fd, f);
      }
    } else {
      const stdin = opts.stdinPipe ?? new Pipe(Math.max(65536, opts.stdin?.byteLength ?? 0));
      if (opts.stdin) stdin.put(opts.stdin);
      proc.fds.install(0, new PipeEnd(stdin, A.O_RDONLY, () => {}));
      proc.fds.install(1, new HostSinkFile(A.O_WRONLY, (data) => opts.stdout?.(data, proc.pid)));
      proc.fds.install(2, new HostSinkFile(A.O_WRONLY, (data) => opts.stderr?.(data, proc.pid)));
    }

    this.setImage(proc, loaded.image, memory, loaded.argv, env);
    this.attachWorker(task, channel);
    task.worker!.postMessage(this.startMessage(task, 'start', channel));
    return proc;
  }

  /** execve() / execveat(): replaces the calling process's program. */
  async exec(task: Task, path: string, argv: string[], env: string[], dirfd = A.AT_FDCWD, flags = 0): Promise<KValue> {
    const proc = task.proc;
    // Loading (downloaded maybe) until its worker has the new image, or until it fails or the process is gone.
    this.onLoad?.(proc, true);
    let handed = false;
    let unfetched: boolean | undefined;
    try {
      return await this.execLoaded(task, path, argv, env, () => (handed = true), dirfd, flags);
    } catch (err) {
      unfetched = (err as KError | undefined)?.unfetched;
      throw err;
    } finally {
      if (!handed) this.onLoad?.(proc, false, unfetched);
    }
  }

  /** exec() once told it loads: `handed` once the new image is the worker's to start (onLoad then follows its instantiation). */
  private async execLoaded(task: Task, path: string, argv: string[], env: string[], handed: () => void, dirfd = A.AT_FDCWD, flags = 0): Promise<KValue> {
    const proc = task.proc;
    if (path === '' && (flags & A.AT_EMPTY_PATH) === 0) throw new KError(E.NOENT);
    if (flags & ~(A.AT_EMPTY_PATH | A.AT_SYMLINK_NOFOLLOW)) throw new KError(E.INVAL);
    let loaded: LoadedExecutable;
    if (path === '') {
      if (dirfd === A.AT_FDCWD) throw new KError(E.ACCES);
      const entry = proc.fds.entry(dirfd);
      loaded = await this.loader.loadFile(proc.fs, proc.cred, entry.file, dirfd, argv, task, entry.cloexec);
    } else {
      const base = this.baseFor(task, dirfd, path);
      loaded = await this.loader.load(proc.fs, proc.cred, base, path, argv, task, 0, (flags & A.AT_SYMLINK_NOFOLLOW) !== 0);
    }
    if (task.exited) return NO_REPLY;
    // --- arm64 (begin) ---
    checkArm64Args(loaded.image, loaded.argv, env);
    // --- arm64 (end) ---
    // Everything that can fail happens before the old image is torn down.
    const held = this.limits.memoryOf(proc);
    this.limits.checkMemory(proc, proc.group, imageBytes(loaded.image) - held);
    const memory = await this.allocMemory(loaded.image, this.limits.rlimit(proc, A.RLIMIT_AS).max, proc.group, held);
    if (task.exited) {
      if (memory) this.memoryPool.release(memory.memory, memory.maxPages, true, undefined, memory.exact);
      return NO_REPLY;
    }

    // Point of no return.
    for (const other of [...proc.threads.values()]) if (other !== task) this.removeTask(other);
    // The new image's runtime knows nothing of the files the old one read without the kernel (lease.ts).
    revokeLeases(task);
    proc.fds.closeOnExec();
    for (let sig = 1; sig < A.NSIG; sig++) {
      const act = proc.sigactions[sig];
      if (act.handler !== A.SIG_IGN) proc.sigactions[sig] = { handler: A.SIG_DFL, flags: 0, mask: 0n, restorer: 0 };
    }
    task.altstack = { sp: 0, flags: 2, size: 0 };
    task.clearChildTid = 0;
    this.finishVfork(proc);
    const old = proc.mm;
    this.setImage(proc, loaded.image, memory, loaded.argv, env);
    // This thread is still in the old image until its worker has unwound it
    // and loaded the new one.
    this.whenInstantiated(task, (ok) => {
      this.retireMemory(old, ok);
      if (old && (!ok || old.memory.buffer.byteLength > POOL_MAX_MEMORY_BYTES)) this.workers.unpin();
      this.onLoad?.(proc, false);
    });
    handed();
    task.started = true;
    task.worker!.postMessage(this.startMessage(task, 'exec', null));
    return { exec: true };
  }

  /** fork(): duplicates the calling process. `state` is opaque runtime state. */
  async fork(task: Task, state: KValue): Promise<KValue> {
    const parent = task.proc;
    const image = parent.image!;
    // A process without a linear memory (a JavaScript program) cannot be copied: it spawns instead.
    if (!parent.memory) throw new KError(E.NOSYS);
    const parentMem = parent.memory;
    const pages = parentMem.buffer.byteLength / A.WASM_PAGE_SIZE;
    const group = parent.childGroup ?? parent.group;
    const release = this.limits.startTask(parent, parent.cred, group, this.limits.memoryOf(parent));
    let got: Pooled;
    try {
      // Not wiped: what the parent uses is copied over it before the child runs (copyImage).
      got = await this.memoryPool.acquire(pages, parent.mm!.maxBytes / A.WASM_PAGE_SIZE, parent.mm!.liveRanges());
    } catch (err) {
      release();
      throw err;
    }
    const { memory, maxPages, dirty: stale = [] } = got;
    const giveBack = (): void => {
      release();
      this.memoryPool.release(memory, maxPages, true, stale);
    };
    if (task.exited) {
      giveBack();
      return NO_REPLY;
    }
    const channel = this.newChannel(giveBack);
    const child = new Process(this.allocPid(), { ...parent.fs }, { ...parent.cred, groups: [...parent.cred.groups] });
    child.parent = parent;
    child.pgid = parent.pgid;
    child.sid = parent.sid;
    child.ctty = parent.ctty;
    child.fds = parent.fds.clone();
    child.sigactions = parent.sigactions.map((a) => ({ ...a }));
    child.rlimits = new Map(parent.rlimits);
    child.image = image;
    child.exe = parent.exe;
    child.argv = parent.argv;
    child.env = parent.env;
    child.comm = parent.comm;
    child.memory = memory;
    child.mm = parent.mm!.clone(memory, maxPages * A.WASM_PAGE_SIZE);
    child.mm.limit = (bytes) => this.limits.grow(child, bytes);
    child.mm.mayChange = (sb) => !sb.ungranted(child, child.cred);

    this.procs.set(child.pid, child);
    parent.children.add(child);
    this.limits.join(child, group);
    const ctask = new Task(child.pid, child);
    ctask.sigmask = task.sigmask;
    ctask.altstack = { ...task.altstack };
    this.addTask(ctask);
    release();
    for (const hook of this.forkHooks) hook(task, ctask);

    this.attachWorker(ctask, channel);
    const msg = this.startMessage(ctask, 'fork', channel);
    msg.forkState = state;
    // The child instantiates, has the parent's image copied over its memory, and resumes ('go'). Instantiating runs
    // the module's start function: with passive data segments, __wasm_init_memory, which waits for good if a word
    // of the memory says another thread is initialising it. The memory is not wiped, so the image comes first, and
    // the function finds it initialised. Active data segments are applied by every instantiation: the image after.
    // Without the image first, the start function would run on what an earlier owner left: that goes first.
    const imageFirst = !image.info.hasActiveData;
    if (imageFirst) this.copyImage(parentMem, ctask, stale);
    else this.clearStale(memory, stale, []);
    const ready = new Promise<boolean>((resolve) => this.whenInstantiated(ctask, resolve));
    ctask.worker!.postMessage(msg);
    await ready;
    if (ctask.exited) throw new KError(E.AGAIN);
    if (!imageFirst) {
      if (task.exited) {
        // The parent died meanwhile; its memory may already serve another process.
        this.exitProcess(child, A.wstatusSignaled(A.SIG.KILL));
        return NO_REPLY;
      }
      this.copyImage(parentMem, ctask, []);
    }
    ctask.worker!.postMessage({ type: 'go' });
    return child.pid;
  }

  /**
   * Copies what the parent uses of its memory over the child's (its live ranges, which the child's Mm took over as
   * what it may have written: Mm.clone), and clears the rest of what an earlier owner left there (`stale`,
   * Pooled.dirty) (fork()).
   */
  private copyImage(parent: WebAssembly.Memory, child: Task, stale: Range[]): void {
    const bytes = new Uint8Array(child.proc.memory!.buffer);
    const from = new Uint8Array(parent.buffer);
    const live = within(child.proc.mm!.writtenRanges(), 0, bytes.length);
    for (const r of live) bytes.set(from.subarray(r.addr, r.addr + r.len), r.addr);
    this.memoryPool.stats.forkCopied += totalBytes(live);
    this.clearStale(child.proc.memory!, stale, live);
    // --- signal poll (begin) ---
    // The copy brought the parent's words along.
    this.updatePollWord(child);
    // --- signal poll (end) ---
  }

  /** Clears what an earlier owner left in a fork child's memory (`stale`, Pooled.dirty) but for what is copied over it (`copied`). */
  private clearStale(memory: WebAssembly.Memory, stale: Range[], copied: Range[]): void {
    const bytes = new Uint8Array(memory.buffer);
    const clear = subtract(stale, copied);
    for (const r of clear) bytes.fill(0, r.addr, r.addr + r.len);
    this.memoryPool.stats.forkCleared += totalBytes(clear);
  }

  // --- nodejs (begin) ---
  // --- posix_spawn (begin) ---
  /**
   * spawnChild() for a WebAssembly program's posix_spawn (`req.posix`): the
   * child starts as after fork and exec (posixSpawnSetup), and the caller's
   * signals wait until it has, as musl holds them: SIGKILL alone ends the
   * call while a file action waits.
   */
  async posixSpawn(task: Task, req: SpawnRequest, posix: PosixSpawn): Promise<KValue> {
    const mask = task.sigmask;
    this.setSigmask(task, ALL_SIGNALS);
    try {
      return await this.spawnChild(task, { ...req, posix: { ...posix, sigmask: posix.sigmask ?? mask } });
    } finally {
      this.setSigmask(task, mask);
    }
  }
  // --- posix_spawn (end) ---

  /**
   * posix_spawn(): starts a program as a new child of the calling process,
   * for processes that cannot fork (sys/spawn.ts). The child's descriptors
   * are exactly `req.fds` (the parent's descriptor for each child descriptor,
   * or -1), and it starts with every signal at its default action and none
   * blocked, as libuv's children do; with `req.posix`, as posixSpawn() has it.
   */
  async spawnChild(task: Task, req: SpawnRequest): Promise<KValue> {
    const parent = task.proc;
    let fs: FsContext = { ...parent.fs };
    if (req.cwd !== null) {
      const cwd = this.vfs.walk(parent.fs, parent.fs.cwd, req.cwd, true, task).path;
      if (!cwd[cwd.length - 1].inode.isDir) throw new KError(E.NOTDIR);
      this.vfs.mayAccess(cwd[cwd.length - 1].inode, parent.cred, A.X_OK);
      fs.cwd = cwd;
    }
    const cred: Cred = { ...parent.cred, groups: [...parent.cred.groups] };
    if (req.uid >= 0 || req.gid >= 0) {
      if (parent.cred.euid !== 0) throw new KError(E.PERM);
      if (req.uid >= 0) cred.uid = cred.euid = cred.suid = req.uid;
      if (req.gid >= 0) {
        cred.gid = cred.egid = cred.sgid = req.gid;
        cred.groups = [req.gid];
      }
    }
    let pgid = parent.pgid;
    if (req.pgid > 0) {
      let found = false;
      for (const p of this.procs.values()) if (p.pgid === req.pgid && p.sid === parent.sid) found = true;
      if (!found) throw new KError(E.PERM);
      pgid = req.pgid;
    }
    const files = req.fds.map((fd) => (fd < 0 ? null : parent.fds.get(fd)));
    // posix_spawn: the child's own copy of the descriptors (and terminal), made and changed before anything is reserved.
    let made: PosixChild | null = null;
    let loaded: LoadedExecutable;
    if (req.posix) ({ fs, loaded } = made = await posixSpawnSetup(this, task, req, fs, cred));
    else loaded = await this.loader.load(fs, cred, fs.cwd, req.path, req.argv, task);
    // --- arm64 (begin) ---
    try {
      checkArm64Args(loaded.image, loaded.argv, req.env);
    } catch (err) {
      if (made) abandonChild(made);
      throw err;
    }
    // --- arm64 (end) ---
    const group = parent.childGroup ?? parent.group;
    let release = (): void => {};
    let memory: Pooled | null;
    try {
      release = this.limits.startTask(parent, cred, group, imageBytes(loaded.image));
      memory = await this.allocMemory(loaded.image, this.limits.rlimit(parent, A.RLIMIT_AS).max, group, imageBytes(loaded.image));
    } catch (err) {
      release();
      if (made) abandonChild(made);
      throw err;
    }
    const giveBack = (): void => {
      release();
      if (memory) this.memoryPool.release(memory.memory, memory.maxPages, true, undefined, memory.exact);
    };
    if (task.exited) {
      giveBack();
      if (made) abandonChild(made);
      return NO_REPLY;
    }
    // Past the caller's RLIMIT_NOFILE as it is now, after the awaits (prlimit may have lowered it meanwhile), as
    // posix_spawn's dup2 on Linux. Nothing below can then throw while the reservation is held (K32).
    const fdLimit = parent.fds.limit;
    if (files.some((file, fd) => file && fd >= fdLimit)) {
      giveBack();
      throw new KError(E.BADF);
    }
    const channel = this.newChannel(giveBack);
    const child = new Process(this.allocPid(), fs, cred);
    child.parent = parent;
    child.sid = parent.sid;
    child.ctty = parent.ctty;
    child.pgid = req.pgid === 0 ? child.pid : pgid;
    if (req.setsid) {
      child.sid = child.pgid = child.pid;
      child.ctty = null;
    }
    child.rlimits = new Map(parent.rlimits);
    if (made) child.fds = made.fds;
    child.fds.limit = fdLimit;
    files.forEach((file, fd) => file && child.fds.install(fd, file));
    // --- posix_spawn (begin) ---
    // As after fork and exec: the caller's nice value and mask, what it ignores (but POSIX_SPAWN_SETSIGDEF's).
    const posix = req.posix;
    if (posix) {
      child.nice = parent.nice;
      for (let sig = 1; sig < A.NSIG; sig++) {
        const act = parent.sigactions[sig];
        if (act.handler === A.SIG_IGN && !(posix.sigdef & sigbit(sig))) child.sigactions[sig] = { ...act };
      }
    }
    // The terminal a file action took with POSIX_SPAWN_SETSID is the child's session's, unless it was hung up since.
    const tty = made?.tty;
    if (tty && !tty.hungUp) {
      child.ctty = tty;
      tty.session = child.sid;
      tty.fgPgid = child.pgid;
    }
    // --- posix_spawn (end) ---
    this.procs.set(child.pid, child);
    parent.children.add(child);
    this.limits.join(child, group);
    const ctask = new Task(child.pid, child);
    if (posix) ctask.sigmask = posix.sigmask! & ~UNBLOCKABLE;
    this.addTask(ctask);
    release();
    this.setImage(child, loaded.image, memory, loaded.argv, req.env);
    this.attachWorker(ctask, channel);
    ctask.worker!.postMessage(this.startMessage(ctask, 'start', channel));
    return child.pid;
  }
  // --- nodejs (end) ---

  // --- node workers (begin) ---
  /**
   * spawnThread() for a thread of a JavaScript program (sys/spawn.ts). It
   * starts with every signal blocked: the program's main thread takes them.
   * Given `makeWorker` (for one with heap limits), the thread runs in the
   * worker it makes rather than in a pooled one.
   */
  spawnScriptThread(task: Task, makeWorker: (() => WorkerLike) | null): Task {
    const t = this.tasks.get(this.spawnThread(task, 0, 0, makeWorker))!;
    this.setSigmask(t, ALL_SIGNALS);
    return t;
  }
  // --- node workers (end) ---

  /**
   * Creates a new thread in the calling process; `makeWorker` is called for its worker once nothing can refuse it.
   * `parentTid` (CLONE_PARENT_SETTID, an aligned address the caller checked) gets the new thread's id before the thread
   * starts and before the caller returns, as Linux writes it: musl's thread list lock reads it from the new thread.
   */
  spawnThread(task: Task, fn: number, arg: number, makeWorker: (() => WorkerLike) | null = null, state?: unknown, parentTid = 0): number {
    const proc = task.proc;
    const release = this.limits.startTask(proc, proc.cred, proc.group, null);
    const channel = this.newChannel(release);
    // Not for a WASI program: it grows its memory itself, from where it ends, past any reserve.
    if (proc.threads.size === 1 && this.threadReserveBytes && proc.image?.descriptor.abi !== 'wasi') proc.mm?.reserve(this.threadReserveBytes);
    const t = new Task(this.allocPid(), proc);
    t.sigmask = task.sigmask;
    this.addTask(t);
    release();
    this.attachWorker(t, channel, makeWorker?.() ?? null);
    const msg = this.startMessage(t, 'thread', channel);
    msg.threadFn = fn;
    msg.threadArg = arg;
    if (state !== undefined) msg.threadState = state;
    const memory = proc.memory;
    if (parentTid && memory && parentTid % 4 === 0 && parentTid + 4 <= memory.buffer.byteLength) {
      Atomics.store(new Int32Array(memory.buffer), parentTid >>> 2, t.tid);
    }
    t.worker!.postMessage(msg);
    return t.tid;
  }

  // --- process exit ----------------------------------------------------------------------

  /** Terminates one thread (SYS_exit). */
  exitThread(task: Task, code: number): void {
    const proc = task.proc;
    if (proc.threads.size <= 1) {
      this.exitProcess(proc, A.wstatusExited(code));
      return;
    }
    const ctid = task.clearChildTid;
    this.removeTask(task);
    if (ctid && proc.memory) {
      // CLONE_CHILD_CLEARTID: zero the tid word and wake pthread_join().
      const i32 = new Int32Array(proc.memory.buffer);
      Atomics.store(i32, ctid >>> 2, 0);
      Atomics.notify(i32, ctid >>> 2);
    }
  }

  private finishVfork(proc: Process): void {
    if (proc.vforkDone) {
      const q = proc.vforkDone;
      proc.vforkDone = null;
      q.wake();
    }
  }

  /** Terminates a whole process with a wait(2)-style status. */
  exitProcess(proc: Process, status: number): void {
    if (proc.state !== 'running' || proc === this.init) return;
    proc.state = 'zombie';
    proc.exitStatus = status;
    proc.stopped = false;
    for (const t of [...proc.threads.values()]) this.removeTask(t, true);
    for (const hook of this.exitHooks) hook(proc);
    this.limits.leave(proc);
    if (proc.itimerReal.timer) clearTimeout(proc.itimerReal.timer);
    proc.itimerReal.timer = null;
    proc.fds.closeAll();
    if (proc.mm) {
      const mm = proc.mm;
      proc.peakBytes = Math.max(proc.peakBytes, mm.usedBytes);
      mm.release();
      proc.mm = null;
      proc.memory = null;
      this.retireMemory(mm);
      this.workers.unpin();
    } else {
      proc.memory = null;
    }
    proc.argv = [];
    proc.env = [];
    proc.image = null;
    proc.wasiShared = null;
    proc.sigqueue = null;
    this.finishVfork(proc);
    proc.stopWait.wake();

    // Losing the session leader hangs up its terminal.
    if (proc.sid === proc.pid && proc.ctty) {
      const tty = proc.ctty;
      const fg = tty.fgPgid;
      tty.session = 0;
      tty.fgPgid = 0;
      if (fg && fg !== proc.pgid) {
        this.signalProcessGroup(fg, A.SIG.HUP);
        this.signalProcessGroup(fg, A.SIG.CONT);
      }
      for (const p of this.procs.values()) if (p.sid === proc.sid) p.ctty = null;
    }

    // Orphans are adopted by init, which reaps them as they exit.
    for (const c of [...proc.children]) {
      proc.children.delete(c);
      c.parent = this.init;
      this.init.children.add(c);
      if (c.state === 'zombie') this.reap(c);
    }

    proc.exitWait.wake();
    const parent = proc.parent;
    if (!parent || parent === this.init) {
      this.reap(proc);
      return;
    }
    const chld = parent.sigactions[A.SIG.CHLD];
    if (chld.handler === A.SIG_IGN || chld.flags & A.SA_NOCLDWAIT) {
      this.reap(proc);
    } else {
      const exited = (status & 0x7f) === 0;
      this.sendSignal(parent, A.SIG.CHLD, undefined, {
        signo: A.SIG.CHLD,
        code: exited ? CLD_EXITED : status & 0x80 ? CLD_DUMPED : CLD_KILLED,
        pid: proc.pid,
        uid: proc.cred.uid,
        status: exited ? (status >> 8) & 0xff : status & 0x7f,
      });
    }
    parent.childWait.wake();
  }

  /** Removes a zombie from the process table. */
  reap(proc: Process): void {
    proc.state = 'dead';
    proc.exitWait.wake();
    this.procs.delete(proc.pid);
    this.limits.reaped(proc);
    if (proc.parent && proc.parent !== this.init) this.acct.reaped(proc.parent, proc);
    if (proc.parent) proc.parent.children.delete(proc);
    proc.parent = null;
  }

  /** Resolves with the wait status once `proc` has exited. */
  async waitExit(proc: Process): Promise<number> {
    while (proc.state === 'running') await sleepOn(null, proc.exitWait);
    return proc.exitStatus;
  }

  // --- signals ---------------------------------------------------------------------------

  private stopProcess(proc: Process, sig: number): void {
    if (proc.stopped) return;
    proc.stopped = true;
    // --- signal poll (begin) ---
    for (const t of proc.threads.values()) this.updatePollWord(t);
    // --- signal poll (end) ---
    proc.stopReport = sig;
    proc.continuedReport = false;
    const parent = proc.parent;
    if (parent) {
      if (!(parent.sigactions[A.SIG.CHLD].flags & A.SA_NOCLDSTOP)) {
        this.sendSignal(parent, A.SIG.CHLD, undefined, {
          signo: A.SIG.CHLD,
          code: CLD_STOPPED,
          pid: proc.pid,
          uid: proc.cred.uid,
          status: sig,
        });
      }
      parent.childWait.wake();
    }
  }

  private continueProcess(proc: Process): void {
    if (!proc.stopped) return;
    proc.stopped = false;
    // --- signal poll (begin) ---
    for (const t of proc.threads.values()) this.updatePollWord(t);
    // --- signal poll (end) ---
    proc.stopReport = null;
    proc.continuedReport = true;
    proc.stopWait.wake();
    Atomics.add(this.doorbell, 0, 1);
    Atomics.notify(this.doorbell, 0);
    const parent = proc.parent;
    if (parent) {
      if (!(parent.sigactions[A.SIG.CHLD].flags & A.SA_NOCLDSTOP)) {
        this.sendSignal(parent, A.SIG.CHLD, undefined, {
          signo: A.SIG.CHLD,
          code: CLD_CONTINUED,
          pid: proc.pid,
          uid: proc.cred.uid,
          status: A.SIG.CONT,
        });
      }
      parent.childWait.wake();
    }
  }

  /** Re-evaluates whether `task` has a deliverable signal and pokes it if so. */
  recalcSignals(task: Task): void {
    if (task.exited) return;
    const pending = ((task.sigpending | task.proc.sigpending) & ~task.sigmask) !== 0n;
    if (task.server) task.server.setSignalPending(pending);
    // --- signal poll (begin) ---
    this.updatePollWord(task);
    // --- signal poll (end) ---
    if (pending && task.waiter && task.hasInterruptingSignal()) task.waiter.interrupt();
  }

  /** Whether any of `pending` would do something: a signal that is ignored never interrupts a sleep. */
  private interrupting(proc: Process, pending: bigint): boolean {
    for (let sig = 1; pending !== 0n; sig++, pending >>= 1n) {
      if (!(pending & 1n)) continue;
      const handler = proc.sigactions[sig].handler;
      if (handler === A.SIG_IGN) continue;
      if (handler === A.SIG_DFL) {
        const action = defaultAction(sig);
        if (action === 'ign' || action === 'cont') continue;
      }
      return true;
    }
    return false;
  }

  /** Sends `sig` to a process (or to one specific thread of it). Returns false if an RT signal queue is full. */
  sendSignal(proc: Process, sig: number, target?: Task, info?: SigInfo, fallback = true): boolean {
    if (proc.state !== 'running' || sig <= 0 || sig >= A.NSIG) return true;
    // init ignores every signal.
    if (proc === this.init) return true;
    const bit = sigbit(sig);

    if (sig === A.SIG.CONT) {
      clearSigMask(proc, STOP_SIGNALS);
      for (const t of proc.threads.values()) clearSigMask(t, STOP_SIGNALS);
      this.continueProcess(proc);
    } else if (bit & STOP_SIGNALS) {
      const cont = sigbit(A.SIG.CONT);
      clearSigMask(proc, cont);
      for (const t of proc.threads.values()) clearSigMask(t, cont);
    }

    if (sig === A.SIG.KILL) {
      this.exitProcess(proc, A.wstatusSignaled(sig));
      return true;
    }
    if (sig === A.SIG.STOP) {
      this.stopProcess(proc, sig);
      return true;
    }

    const act = proc.sigactions[sig];
    let unblocked = false;
    if (target) unblocked = !(target.sigmask & bit);
    else for (const t of proc.threads.values()) if (!(t.sigmask & bit)) unblocked = true;
    // A blocked signal is queued even if its action is to be ignored: it can
    // still be taken with signalfd or sigtimedwait (as on Linux).
    if (act.handler === A.SIG_IGN && unblocked) return true;
    if (act.handler === A.SIG_DFL && unblocked) {
      const action = defaultAction(sig);
      if (action === 'ign' || action === 'cont') return true;
      if (action === 'stop') this.stopProcess(proc, sig);
      else this.exitProcess(proc, A.wstatusSignaled(sig));
      return true;
    }
    const entry: SigInfo = info ?? { signo: sig, code: SI_KERNEL, pid: 0, uid: 0 };
    if (target) {
      if (!enqueueSig(target, sig, entry, fallback)) return false;
      this.recalcSignals(target);
    } else {
      if (!enqueueSig(proc, sig, entry, fallback)) return false;
      for (const t of proc.threads.values()) this.recalcSignals(t);
    }
    proc.sigWait.wake();
    return true;
  }

  sendSignalToTask(task: Task, sig: number, info?: SigInfo, fallback = true): boolean {
    return this.sendSignal(task.proc, sig, task, info, fallback);
  }

  signalProcessGroup(pgid: number, sig: number, info?: SigInfo): void {
    for (const p of [...this.procs.values()]) if (p.pgid === pgid) this.sendSignal(p, sig, undefined, info);
  }

  signalIgnoredOrBlocked(task: Task, sig: number): boolean {
    const act = task.proc.sigactions[sig];
    return act.handler === A.SIG_IGN || (task.sigmask & sigbit(sig)) !== 0n;
  }

  /**
   * Picks the next signal the thread should handle. Default actions are
   * carried out here; a caught signal is returned for the runtime to invoke.
   */
  takeSignal(task: Task): KValue {
    const proc = task.proc;
    for (;;) {
      const pending = (task.sigpending | proc.sigpending) & ~task.sigmask;
      if (pending === 0n) {
        this.recalcSignals(task);
        return 0;
      }
      let sig = 1;
      while (!(pending & sigbit(sig))) sig++;
      const bit = sigbit(sig);
      const info = task.sigpending & bit ? dequeueSig(task, sig) : dequeueSig(proc, sig);

      const act = proc.sigactions[sig];
      if (act.handler === A.SIG_IGN) continue;
      if (act.handler === A.SIG_DFL) {
        const action = defaultAction(sig);
        if (action === 'ign' || action === 'cont') continue;
        if (action === 'stop') {
          this.stopProcess(proc, sig);
          continue;
        }
        this.exitProcess(proc, A.wstatusSignaled(sig));
        return NO_REPLY;
      }
      const oldMask = task.savedSigmask ?? task.sigmask;
      task.savedSigmask = null;
      let mask = task.sigmask | act.mask;
      if (!(act.flags & A.SA_NODEFER)) mask |= bit;
      task.sigmask = mask & ~UNBLOCKABLE;
      const result = encodeSigInfo(info, {
        handler: act.handler,
        flags: act.flags,
        oldMask,
        restart: (act.flags & A.SA_RESTART) !== 0,
      });
      if (act.flags & A.SA_RESETHAND) proc.sigactions[sig] = { handler: A.SIG_DFL, flags: 0, mask: 0n, restorer: 0 };
      this.recalcSignals(task);
      return result;
    }
  }

  setSigmask(task: Task, mask: bigint): void {
    task.sigmask = mask & ~UNBLOCKABLE;
    this.recalcSignals(task);
  }

  // --- lookups used by syscalls -------------------------------------------------------------

  /** Directory a relative path is resolved against for an *at() syscall. */
  baseFor(task: Task, dirfd: number, path: string): Path {
    if (path.charCodeAt(0) === 47 || dirfd === A.AT_FDCWD) return task.proc.fs.cwd;
    const file = task.proc.fds.get(dirfd);
    if (!file.path || !file.inode || !file.inode.isDir) throw new KError(E.NOTDIR);
    return file.path;
  }

  findProcess(pid: number): Process {
    const p = this.procs.get(pid);
    if (!p || p.state === 'dead') throw new KError(E.SRCH);
    return p;
  }

  cwdString(proc: Process): string {
    return pathToString(proc.fs.cwd);
  }

  newFdTable(): FdTable {
    return new FdTable();
  }
}

/** Bytes of linear memory a new image starts with (none for a JavaScript program). */
function imageBytes(image: ExecImage): number {
  return image.script === undefined ? image.initialPages * A.WASM_PAGE_SIZE : 0;
}

function traceArgs(args: KValue[]): string {
  return args
    .map((a) => {
      if (a instanceof Uint8Array) return `<${a.byteLength} bytes>`;
      if (typeof a === 'string') return JSON.stringify(a.length > 60 ? a.slice(0, 60) + '…' : a);
      if (typeof a === 'bigint') return a.toString() + 'n';
      if (a && typeof a === 'object') {
        try {
          return JSON.stringify(a, (_k, v) => (typeof v === 'bigint' ? v.toString() + 'n' : v instanceof Uint8Array ? `<${v.byteLength} bytes>` : v)).slice(0, 120);
        } catch {
          return '{…}';
        }
      }
      return String(a);
    })
    .join(', ');
}
