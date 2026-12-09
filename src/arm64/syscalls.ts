// The system calls of an AArch64 Linux program, on the kernel's existing ones.
//
// The kernel is reached through the WALI layer (runtime/wali/syscalls.ts), whose calls take the layouts of
// x86-64 Linux with 32-bit pointers. Most calls of the generic table AArch64 uses have the same arguments and
// layouts and go straight through by name; the ones below differ and are converted here, the structures
// through a scratch area in the process's memory. docs/arm64-jit.md has the table.

import * as A from '../shared/abi.ts';
import type { KValue } from '../shared/codec.ts';
import { E } from '../shared/errno.ts';
import { K } from '../shared/kcalls.ts';
import { GPU_IOC_CONNECT, GPU_IOC_RING } from '../gpu/protocol.ts';
import type { Mem } from '../runtime/mem.ts';
import type { WaliHost, WaliImpl } from '../runtime/wali/syscalls.ts';

/** The generic system call table (include/uapi/asm-generic/unistd.h), by number. */
export const NAMES: Readonly<Record<number, string>> = {
  5: 'setxattr', 6: 'lsetxattr', 7: 'fsetxattr', 8: 'getxattr', 9: 'lgetxattr', 10: 'fgetxattr', 11: 'listxattr',
  12: 'llistxattr', 13: 'flistxattr', 14: 'removexattr', 15: 'lremovexattr', 16: 'fremovexattr', 17: 'getcwd',
  19: 'eventfd2', 20: 'epoll_create1', 21: 'epoll_ctl', 22: 'epoll_pwait', 23: 'dup', 24: 'dup3', 25: 'fcntl',
  26: 'inotify_init1', 27: 'inotify_add_watch', 28: 'inotify_rm_watch', 29: 'ioctl', 32: 'flock', 33: 'mknodat',
  34: 'mkdirat', 35: 'unlinkat', 36: 'symlinkat', 37: 'linkat', 38: 'renameat', 39: 'umount2', 40: 'mount',
  41: 'pivot_root', 43: 'statfs', 44: 'fstatfs', 45: 'truncate', 46: 'ftruncate', 47: 'fallocate', 48: 'faccessat',
  49: 'chdir', 50: 'fchdir', 51: 'chroot', 52: 'fchmod', 53: 'fchmodat', 54: 'fchownat', 55: 'fchown', 56: 'openat',
  57: 'close', 59: 'pipe2', 61: 'getdents64', 62: 'lseek', 63: 'read', 64: 'write', 65: 'readv', 66: 'writev',
  67: 'pread64', 68: 'pwrite64', 69: 'preadv', 70: 'pwritev', 71: 'sendfile', 72: 'pselect6', 73: 'ppoll',
  74: 'signalfd4', 76: 'splice', 78: 'readlinkat', 79: 'newfstatat', 80: 'fstat', 81: 'sync', 82: 'fsync',
  83: 'fdatasync', 84: 'sync_file_range', 85: 'timerfd_create', 86: 'timerfd_settime', 87: 'timerfd_gettime',
  88: 'utimensat', 89: 'acct', 90: 'capget', 91: 'capset', 92: 'personality', 93: 'exit', 94: 'exit_group',
  95: 'waitid', 96: 'set_tid_address', 97: 'unshare', 98: 'futex', 99: 'set_robust_list', 100: 'get_robust_list',
  101: 'nanosleep', 102: 'getitimer', 103: 'setitimer', 107: 'timer_create', 112: 'clock_settime',
  113: 'clock_gettime', 114: 'clock_getres', 115: 'clock_nanosleep', 116: 'syslog', 118: 'sched_setparam',
  119: 'sched_setscheduler', 120: 'sched_getscheduler', 121: 'sched_getparam', 122: 'sched_setaffinity',
  123: 'sched_getaffinity', 124: 'sched_yield', 125: 'sched_get_priority_max', 126: 'sched_get_priority_min',
  127: 'sched_rr_get_interval', 129: 'kill', 130: 'tkill', 131: 'tgkill', 132: 'sigaltstack', 133: 'rt_sigsuspend',
  134: 'rt_sigaction', 135: 'rt_sigprocmask', 136: 'rt_sigpending', 137: 'rt_sigtimedwait', 138: 'rt_sigqueueinfo',
  139: 'rt_sigreturn', 140: 'setpriority', 141: 'getpriority', 142: 'reboot', 143: 'setregid', 144: 'setgid',
  145: 'setreuid', 146: 'setuid', 147: 'setresuid', 148: 'getresuid', 149: 'setresgid', 150: 'getresgid',
  151: 'setfsuid', 152: 'setfsgid', 153: 'times', 154: 'setpgid', 155: 'getpgid', 156: 'getsid', 157: 'setsid',
  158: 'getgroups', 159: 'setgroups', 160: 'uname', 161: 'sethostname', 162: 'setdomainname', 163: 'getrlimit',
  164: 'setrlimit', 165: 'getrusage', 166: 'umask', 167: 'prctl', 169: 'gettimeofday', 170: 'settimeofday',
  171: 'adjtimex', 172: 'getpid', 173: 'getppid', 174: 'getuid', 175: 'geteuid', 176: 'getgid', 177: 'getegid',
  178: 'gettid', 179: 'sysinfo', 186: 'msgget', 187: 'msgctl', 188: 'msgrcv', 189: 'msgsnd', 190: 'semget',
  191: 'semctl', 192: 'semtimedop', 193: 'semop', 194: 'shmget', 195: 'shmctl', 196: 'shmat', 197: 'shmdt',
  198: 'socket', 199: 'socketpair', 200: 'bind', 201: 'listen', 202: 'accept', 203: 'connect', 204: 'getsockname',
  205: 'getpeername', 206: 'sendto', 207: 'recvfrom', 208: 'setsockopt', 209: 'getsockopt', 210: 'shutdown',
  211: 'sendmsg', 212: 'recvmsg', 213: 'readahead', 214: 'brk', 215: 'munmap', 216: 'mremap', 220: 'clone',
  221: 'execve', 222: 'mmap', 223: 'fadvise64', 224: 'swapon', 225: 'swapoff', 226: 'mprotect', 227: 'msync',
  228: 'mlock', 229: 'munlock', 230: 'mlockall', 231: 'munlockall', 232: 'mincore', 233: 'madvise', 236: 'get_mempolicy',
  240: 'rt_tgsigqueueinfo', 242: 'accept4', 260: 'wait4', 261: 'prlimit64', 266: 'clock_adjtime', 267: 'syncfs', 268: 'setns',
  276: 'renameat2', 278: 'getrandom', 279: 'memfd_create', 281: 'execveat', 283: 'membarrier', 286: 'preadv2', 287: 'pwritev2',
  291: 'statx', 293: 'rseq', 434: 'pidfd_open', 435: 'clone3', 436: 'close_range', 439: 'faccessat2', 441: 'epoll_pwait2',
};

/** The name of system call `nr` in AArch64's table, or undefined. */
export const syscallName = (nr: number): string | undefined => NAMES[nr];

/** A call's result when X0 is not to be set: the call set the registers itself (rt_sigreturn). */
export const KEEP = Symbol('keep');
export type SyscallResult = number | typeof KEEP;

/** What the conversions need of the runtime besides the WALI host. */
export interface Arm64SyscallHost extends WaliHost {
  /** A scratch area of the thread in the process's memory, SCRATCH_BYTES long. */
  readonly scratch: number;
  clone(flags: number, stack: number, ptid: number, tls: number, ctid: number): number;
  brk(addr: number): number;
  sigreturn(): void;
  /** The thread's alternate signal stack, its flags as Linux reports them (SS_ONSTACK while the thread is on it). */
  altStack(): { sp: number; flags: number; size: number };
  /** What is in [addr, addr + len) has gone or changed (munmap, a mapping put over it, mremap). */
  codeChanged(addr: number, len: number): void;
  /** A file was mapped at [addr, addr + len) to be executed (a library ld.so loads). */
  codeMapped(addr: number, len: number): void;
}

export const SCRATCH_BYTES = 0xf000;

export interface SigInfoPayload {
  signo: number;
  errno?: number;
  code?: number;
  pid?: number;
  uid?: number;
  status?: number;
  value?: bigint;
  addr?: bigint;
}

export const SIGINFO_BYTES = 128;
const SI_ERRNO = 4;
const SI_CODE = 8;
const SI_ADDR = 16;
const SI_PID = 16;
const SI_UID = 20;
const SI_STATUS = 24;
const SI_VALUE = 24;

/** Writes Linux AArch64 struct siginfo_t (128 bytes) at `ptr`. */
export function writeArm64SigInfo(mem: Mem, ptr: number, s: SigInfoPayload): void {
  mem.zero(ptr, SIGINFO_BYTES);
  mem.setI32(ptr, s.signo);
  mem.setI32(ptr + SI_ERRNO, s.errno ?? 0);
  mem.setI32(ptr + SI_CODE, s.code ?? 0);
  if (s.addr !== undefined) {
    mem.setU64(ptr + SI_ADDR, BigInt.asUintN(64, s.addr));
  } else {
    mem.setI32(ptr + SI_PID, s.pid ?? 0);
    mem.setU32(ptr + SI_UID, s.uid ?? 0);
    if (s.status !== undefined) mem.setI32(ptr + SI_STATUS, s.status);
    else if (s.value !== undefined) mem.setU64(ptr + SI_VALUE, BigInt.asUintN(64, s.value));
  }
}

/** sigaltstack's flags (signal.h). */
export const SS_ONSTACK = 1;
export const SS_DISABLE = 2;
/** The smallest alternate signal stack AArch64 Linux takes (asm/signal.h). */
export const MINSIGSTKSZ = 5120;

const IOV_MAX = 1024;
/** Where a struct msghdr of the WALI layer is put together in the scratch area: past IOV_MAX of its iovecs. */
const MSGHDR_AT = 8 * IOV_MAX;
const MSGHDR_BYTES = 40;
const SIZEOF_RUSAGE_KERNEL = 144;
const SIZEOF_SYSINFO_KERNEL = 112;
const UTS_FIELD = 65;
const SIZEOF_EPOLL_X86 = 12;
const SIZEOF_EPOLL_ARM64 = 16;
const SA_RESTORER = 0x04000000;
/** The AArch64 spelling of SIG_IGN. */
const ARM64_SIG_IGN = 1;
/** get_mempolicy(2) flags. */
const MPOL_F_NODE = 1;
const MPOL_F_ADDR = 2;
const MPOL_F_MEMS_ALLOWED = 4;

// open() flags that have other bits on AArch64 than on x86-64 (octal, as the headers have them):
//                 AArch64    x86-64
//   O_DIRECTORY     40000    200000
//   O_NOFOLLOW     100000    400000
//   O_DIRECT       200000     40000
//   O_LARGEFILE    400000    100000
// The two columns are each other's swap, so one function converts both ways.
export function convertOpenFlags(flags: number): number {
  const moved = 0o40000 | 0o100000 | 0o200000 | 0o400000;
  let out = flags & ~moved;
  if (flags & 0o40000) out |= 0o200000;
  if (flags & 0o200000) out |= 0o40000;
  if (flags & 0o100000) out |= 0o400000;
  if (flags & 0o400000) out |= 0o100000;
  return out;
}

/**
 * The arguments that are user and group ids (uid_t, gid_t: 32 bits, unsigned), by call. A C library passes them
 * zero-extended, so -1, which these calls take as "leave it as it is", comes as 2^32 - 1: it is made -1 again. The
 * others stay unsigned, as the kernel keeps them (2^31 and up are ids too).
 */
const IDS: Record<string, number[]> = {
  fchownat: [2, 3],
  fchown: [1, 2],
  setuid: [0],
  setgid: [0],
  setreuid: [0, 1],
  setregid: [0, 1],
  setresuid: [0, 1, 2],
  setresgid: [0, 1, 2],
};

/**
 * The arguments that are addresses the call reads or writes through, by call (for ioctl, fcntl, prctl, futex,
 * msgctl, semctl and shmctl, which take one only with some commands: pointers()). One below 64 KiB, or past 2^32,
 * is EFAULT, as on Linux, where nothing is mapped there (mmap_min_addr): here the core keeps its constants and what
 * the threads know of the code's changes there (cpu.ts LOW), and a call must not write over them; the WALI layer
 * would take the low 32 bits of one past 2^32. So is NULL, unless the call takes NULL there (NULLABLE) or the
 * buffer is of no bytes (SIZED).
 */
const POINTERS: Record<string, number[]> = {
  setxattr: [0, 1, 2], lsetxattr: [0, 1, 2], fsetxattr: [1, 2], getxattr: [0, 1, 2], lgetxattr: [0, 1, 2],
  fgetxattr: [1, 2], listxattr: [0, 1], llistxattr: [0, 1], flistxattr: [1], removexattr: [0, 1],
  lremovexattr: [0, 1], fremovexattr: [1], getcwd: [0], epoll_ctl: [3], epoll_pwait: [1, 4], epoll_pwait2: [1, 3, 4],
  inotify_add_watch: [1], mknodat: [1], mkdirat: [1], unlinkat: [1], symlinkat: [0, 2], linkat: [1, 3],
  renameat: [1, 3], renameat2: [1, 3], umount2: [0], mount: [0, 1, 2, 4], pivot_root: [0, 1], statfs: [0, 1],
  fstatfs: [1], truncate: [0], faccessat: [1], faccessat2: [1], chdir: [0], chroot: [0], fchmodat: [1],
  fchownat: [1], openat: [1], pipe2: [0], getdents64: [1], read: [1], write: [1], readv: [1], writev: [1],
  pread64: [1], pwrite64: [1], preadv: [1], pwritev: [1], preadv2: [1], pwritev2: [1], sendfile: [2],
  pselect6: [1, 2, 3, 4, 5], ppoll: [0, 2, 3], signalfd4: [1], splice: [1, 3], readlinkat: [1, 2],
  newfstatat: [1, 2], fstat: [1], statx: [1, 4], timerfd_settime: [2, 3], timerfd_gettime: [1], utimensat: [1, 2],
  acct: [0], capget: [0, 1], capset: [0, 1], waitid: [2, 4], set_tid_address: [0],
  set_robust_list: [0], get_robust_list: [1, 2], nanosleep: [0, 1], getitimer: [1], setitimer: [1, 2],
  timer_create: [1, 2], clock_settime: [1], clock_gettime: [1], clock_getres: [1], clock_nanosleep: [2, 3],
  syslog: [1], sched_setparam: [1], sched_setscheduler: [2], sched_getparam: [1], sched_setaffinity: [2],
  sched_getaffinity: [2], sched_rr_get_interval: [1], sigaltstack: [0, 1], rt_sigsuspend: [0],
  rt_sigaction: [1, 2], rt_sigprocmask: [1, 2], rt_sigpending: [0], rt_sigtimedwait: [0, 1, 2],
  rt_sigqueueinfo: [2], rt_tgsigqueueinfo: [3], getresuid: [0, 1, 2], getresgid: [0, 1, 2], times: [0], getgroups: [1], setgroups: [1],
  uname: [0], sethostname: [0], setdomainname: [0], getrlimit: [1], setrlimit: [1], getrusage: [1],
  gettimeofday: [0, 1], settimeofday: [0, 1], adjtimex: [0], clock_adjtime: [1], sysinfo: [0], msgrcv: [1],
  msgsnd: [1], semtimedop: [1, 3], semop: [1], socketpair: [3], bind: [1], connect: [1], accept: [1, 2],
  accept4: [1, 2], getsockname: [1, 2], getpeername: [1, 2], sendto: [1, 4], recvfrom: [1, 4, 5], setsockopt: [3],
  getsockopt: [3, 4], sendmsg: [1], recvmsg: [1], execve: [0, 1, 2], execveat: [1, 2, 3], swapon: [0], swapoff: [0],
  mincore: [2], get_mempolicy: [0, 1], wait4: [1, 3], prlimit64: [2, 3], getrandom: [0], memfd_create: [0], rseq: [0], clone3: [0],
};

/** The pointer arguments that may be NULL, by call: "none" (an old action, no status, no timeout, ...). */
const NULLABLE: Record<string, number[]> = {
  epoll_ctl: [3], epoll_pwait: [4], epoll_pwait2: [3, 4], mount: [0, 2, 4], sendfile: [2], pselect6: [1, 2, 3, 4, 5],
  ppoll: [2, 3], splice: [1, 3], timerfd_settime: [3], utimensat: [1, 2], acct: [0], capget: [1], waitid: [2, 4],
  set_tid_address: [0], set_robust_list: [0], nanosleep: [1], setitimer: [1, 2], timer_create: [1],
  clock_getres: [1], clock_nanosleep: [3], sigaltstack: [0, 1], rt_sigaction: [1, 2], rt_sigprocmask: [1, 2],
  rt_sigtimedwait: [1, 2], times: [0], gettimeofday: [0, 1], settimeofday: [0, 1], semtimedop: [3], accept: [1, 2],
  accept4: [1, 2], sendto: [4], recvfrom: [4, 5], execve: [1, 2], execveat: [2, 3], get_mempolicy: [0, 1], wait4: [1, 3],
  prlimit64: [2, 3], rseq: [0], futex: [3],
};

/** Buffers that may be NULL when the argument that says how large they are is 0, by call: [buffer, size]. */
const SIZED: Record<string, [number, number][]> = {
  setxattr: [[2, 3]], lsetxattr: [[2, 3]], fsetxattr: [[2, 3]], getxattr: [[2, 3]], lgetxattr: [[2, 3]],
  fgetxattr: [[2, 3]], listxattr: [[1, 2]], llistxattr: [[1, 2]], flistxattr: [[1, 2]], getdents64: [[1, 2]],
  read: [[1, 2]], write: [[1, 2]], pread64: [[1, 2]], pwrite64: [[1, 2]], readv: [[1, 2]], writev: [[1, 2]],
  preadv: [[1, 2]], pwritev: [[1, 2]], preadv2: [[1, 2]], pwritev2: [[1, 2]], ppoll: [[0, 1]], readlinkat: [[2, 3]],
  syslog: [[1, 2]], getgroups: [[1, 0]], setgroups: [[1, 0]], sethostname: [[0, 1]], setdomainname: [[0, 1]],
  sendto: [[1, 2]], recvfrom: [[1, 2]], setsockopt: [[3, 4]], getrandom: [[0, 1]], mincore: [[2, 1]],
  sched_setaffinity: [[2, 1]], sched_getaffinity: [[2, 1]], epoll_pwait: [[1, 2]], epoll_pwait2: [[1, 2]],
};

/** /dev/gpu command-ring registration ioctl whose argument is a guest ring base address (src/gpu/protocol.ts). */
const GPU_IOC_RING = 0x4802;

/** The terminal, socket and device requests of ioctl that take an address, besides those whose number says so (_IOC_DIR). */
const IOCTL_POINTERS = new Set([
  A.TCGETS, A.TCSETS, A.TCSETSW, A.TCSETSF, A.TIOCGPGRP, A.TIOCSPGRP, A.TIOCOUTQ, A.TIOCGWINSZ, A.TIOCSWINSZ, A.FIONREAD,
  A.FIONBIO, A.TIOCGSID, A.TIOCMGET, A.TIOCMBIS, A.TIOCMBIC, A.TIOCMSET, A.TIOCGSERIAL, A.TIOCSSERIAL, A.TIOCGRS485,
  A.TIOCSRS485, A.TIOCGICOUNT, GPU_IOC_RING,
]);

/** The pointer arguments of a call with these arguments. */
function pointers(name: string, a: number[]): readonly number[] {
  switch (name) {
    case 'ioctl': {
      // Those of the socket layer (0x89xx) take a structure; FICLONE takes a file descriptor, its number says otherwise.
      const req = a[1] >>> 0;
      return (req >>> 30 !== 0 && req !== A.FICLONE) || IOCTL_POINTERS.has(req) || req >>> 8 === 0x89 ? [2] : [];
    }
    case 'fcntl':
      return FCNTL_POINTERS.has(a[1]) ? [2] : [];
    case 'prctl':
      return a[0] === A.PR_SET_NAME || a[0] === A.PR_GET_NAME ? [1] : [];
    case 'futex': {
      const cmd = a[1] & ~(A.FUTEX_PRIVATE | A.FUTEX_CLOCK_REALTIME);
      return cmd === A.FUTEX_WAIT || cmd === A.FUTEX_WAIT_BITSET ? [0, 3] : [0];
    }
    case 'msgctl':
      return MSGCTL_POINTERS.has(a[1] & ~A.IPC_64) ? [2] : [];
    case 'semctl':
      return SEMCTL_POINTERS.has(a[2] & ~A.IPC_64) ? [3] : [];
    case 'shmctl':
      return SHMCTL_POINTERS.has(a[1] & ~A.IPC_64) ? [2] : [];
    default:
      return POINTERS[name] ?? [];
  }
}

/** fcntl's commands that take an address: the record locks, and F_GETOWN_EX/F_SETOWN_EX. */
const F_SETOWN_EX = 15;
const F_GETOWN_EX = 16;
const FCNTL_POINTERS = new Set([A.F_GETLK, A.F_SETLK, A.F_SETLKW, A.F_OFD_GETLK, A.F_OFD_SETLK, A.F_OFD_SETLKW, F_SETOWN_EX, F_GETOWN_EX]);
const MSGCTL_POINTERS = new Set([A.IPC_STAT, A.MSG_STAT, A.MSG_STAT_ANY, A.IPC_INFO, A.MSG_INFO, A.IPC_SET]);
const SEMCTL_POINTERS = new Set([A.GETALL, A.SETALL, A.IPC_STAT, A.SEM_STAT, A.SEM_STAT_ANY, A.IPC_INFO, A.SEM_INFO, A.IPC_SET]);
const SHMCTL_POINTERS = new Set([A.IPC_STAT, A.SHM_STAT, A.SHM_STAT_ANY, A.IPC_INFO, A.SHM_INFO, A.IPC_SET]);

/** /dev/webcodecs ioctl numbers whose structures hold 64-bit guest addresses (runtime/wali/webcodecs.ts). */
const wcIoc = (dir: number, nr: number, size: number): number => ((dir << 30) | (size << 16) | (0x57 << 8) | nr) >>> 0;
const WC_IOC_CONFIGURE = wcIoc(1, 1, 32);
const WC_IOC_SEND = wcIoc(1, 2, 224);
const WC_IOC_RECV = wcIoc(3, 3, 224);
const WC_IOC_STATUS = wcIoc(3, 6, 288);

/** Below this the guest has nothing (cpu.ts LOW). */
const LOW = 0x10000;

/** Whether `v`, an argument as the runtime gives it (a 64-bit register as a number), is below 2^32: an address or length here. */
const u32 = (v: number): boolean => v >= 0 && v < 2 ** 32;

/** System calls that are restarted after a handler installed with SA_RESTART (as RESTARTABLE of the WALI layer). */
export const RESTARTABLE = new Set([
  'read', 'readv', 'write', 'writev', 'pread64', 'pwrite64', 'openat', 'wait4', 'waitid', 'ioctl', 'accept', 'accept4',
  'connect', 'recvfrom', 'sendto', 'futex', 'flock', 'fcntl', 'sendfile', 'splice',
]);

export function createArm64Syscalls(host: Arm64SyscallHost, wali: Record<string, WaliImpl>): (nr: number, a: number[]) => SyscallResult {
  const mem = host.mem;
  const scratch = host.scratch;
  const warned = new Set<string>();
  const call = (nr: number, ...args: KValue[]): KValue => host.sys.call(nr, ...args);

  /** A 64-bit pointer or size of the guest as a number; -1 if it does not fit the address space. */
  const word = (at: number): number => (mem.u32(at + 4) === 0 ? mem.u32(at) : -1);
  /** Whether a nested 64-bit pointer at `at` (for a `len`-byte buffer) is outside [LOW, 2^32); NULL is allowed when `len === 0`. */
  const badNested = (at: number, len: number): boolean => {
    const p = word(at);
    return p < 0 || (p < LOW && (p !== 0 || len !== 0));
  };

  /** Copies `count` AArch64 iovecs (16 bytes) at `iov` to WALI ones (8 bytes) in the scratch area; 0 or -errno. */
  const iovecs = (iov: number, count: number): number => {
    if (count < 0 || count > IOV_MAX) return -E.INVAL;
    for (let i = 0; i < count; i++) {
      const base = word(iov + i * 16);
      const len = word(iov + i * 16 + 8);
      if (base < 0 || len < 0 || (len > 0 && base < LOW)) return -E.FAULT;
      mem.setU32(scratch + i * 8, base);
      mem.setU32(scratch + i * 8 + 4, len);
    }
    return 0;
  };
  /**
   * An AArch64 struct msghdr at `msg` (56 bytes: pointers and sizes of 64 bits) as the WALI layer's (sockets.ts:
   * 32-bit pointers), in the scratch area past the iovecs it points to: its address, or -errno. The control messages
   * are laid out alike in both (cmsg_len of 64 bits, the data at 16, each at a multiple of 8): those stay where they
   * are, as the name does.
   */
  const msghdr = (msg: number): number => {
    const [name, iov, control, controllen] = [word(msg), word(msg + 16), word(msg + 32), word(msg + 40)];
    const count = word(msg + 24);
    if (count < 0) return -E.INVAL;
    if (controllen < 0 || (count > 0 && iov < LOW)) return -E.FAULT;
    for (const p of [name, control]) if (p !== 0 && p < LOW) return -E.FAULT;
    const r = iovecs(iov, count);
    if (r < 0) return r;
    const h = scratch + MSGHDR_AT;
    mem.zero(h, MSGHDR_BYTES);
    mem.setU32(h, name);
    mem.setU32(h + 4, mem.u32(msg + 8));
    mem.setU32(h + 8, scratch);
    mem.setI32(h + 12, count);
    mem.setU32(h + 20, control);
    mem.setU32(h + 24, controllen);
    return h;
  };

  const vectored =
    (name: string): ((a: number[]) => number) =>
    (a) =>
      iovecs(a[1], a[2]) || wali[name](a[0], scratch, a[2], a[3], a[4], a[5]);

  /** After a stat call filled the x86-64 structure in the scratch area: the AArch64 one at `to`. */
  const stat = (r: number, to: number): number => {
    if (r < 0) return r;
    const s = scratch;
    mem.u8.copyWithin(to, s, s + 16); // st_dev, st_ino
    mem.setU32(to + 16, mem.u32(s + 24)); // st_mode
    mem.setU32(to + 20, mem.u32(s + 16)); // st_nlink
    mem.setU32(to + 24, mem.u32(s + 28)); // st_uid
    mem.setU32(to + 28, mem.u32(s + 32)); // st_gid
    mem.u8.copyWithin(to + 32, s + 40, s + 48); // st_rdev
    mem.setU64(to + 40, 0n);
    mem.u8.copyWithin(to + 48, s + 48, s + 56); // st_size
    mem.setU32(to + 56, mem.u32(s + 56)); // st_blksize
    mem.setU32(to + 60, 0);
    mem.u8.copyWithin(to + 64, s + 64, s + 120); // st_blocks, the three times
    mem.setU64(to + 120, 0n);
    return r;
  };

  /** Runs a call that fills a structure of the libc's size in the scratch area, and copies the kernel's `size` bytes of it. */
  const sized = (r: number, to: number, size: number): number => {
    if (r >= 0 && to !== 0) mem.u8.copyWithin(to, scratch, scratch + size);
    return r;
  };

  const epollOut = (r: number, to: number): number => {
    for (let i = 0; i < r; i++) {
      const from = scratch + i * SIZEOF_EPOLL_X86;
      mem.setU64(to + i * SIZEOF_EPOLL_ARM64, BigInt(mem.u32(from)));
      mem.setU64(to + i * SIZEOF_EPOLL_ARM64 + 8, mem.u64(from + 4));
    }
    return r;
  };
  const epollMax = (max: number): number => Math.min(max, Math.floor(SCRATCH_BYTES / SIZEOF_EPOLL_X86));
  /** Expands `[addr, addr + len)` to full pages within 32 bits, as Mm rounds mmap/munmap/mremap lengths up to PAGE_SIZE. */
  const pageRange = (addr: number, len: number, fn: (start: number, bytes: number) => void): void => {
    if (len <= 0) return;
    const start = Math.floor(addr / A.PAGE_SIZE) * A.PAGE_SIZE;
    const end = Math.min(0xffffffff, Math.ceil((addr + len) / A.PAGE_SIZE) * A.PAGE_SIZE);
    if (end > start) fn(start, end - start);
  };

  /** Whether `[addr, addr + len)` is within the process's linear memory (refreshing once if another thread grew it). */
  const inBounds = (addr: number, len: number): boolean => {
    if (addr < LOW || !u32(addr) || addr + len > 2 ** 32) return false;
    if (addr + len > mem.size) {
      mem.memory.grow(0);
      mem.refresh();
    }
    return addr + len <= mem.size;
  };
  /** Reads a NUL-terminated vector of 64-bit string pointers for execve()/execveat(); null on a bad pointer. */
  const execStrings = (at: number): string[] | null => {
    const out: string[] = [];
    for (let p = at; p !== 0; p += 8) {
      const s = word(p);
      if (s === 0) break;
      if (s < LOW) return null;
      out.push(mem.cstr(s));
    }
    return out;
  };

  const converted: Record<string, (a: number[]) => SyscallResult> = {
    openat: (a) => wali.SYS_openat(a[0], a[1], convertOpenFlags(a[2]), a[3]),
    close_range: (a) => call(K.close, a[0] >>> 0, a[1] >>> 0, a[2] >>> 0) as number,
    pidfd_open: (a) => wali.SYS_pidfd_open(a[0] | 0, a[1] >>> 0),
    ioctl: (a) => {
      const req = a[1] >>> 0;
      const p = a[2];
      if (req === GPU_IOC_CONNECT) {
        if (!u32(p)) return -E.INVAL;
      } else if (req === GPU_IOC_RING) {
        if (p + 64 > mem.size) {
          mem.memory.grow(0);
          mem.refresh();
        }
        if (p + 64 > mem.size) return -E.FAULT;
      } else if (req === WC_IOC_CONFIGURE) {
        if (badNested(p + 8, mem.u32(p + 24)) || badNested(p + 16, mem.u32(p + 28))) return -E.FAULT;
      } else if (req === WC_IOC_SEND || req === WC_IOC_RECV) {
        const n = Math.min(mem.u32(p + 88), 8);
        for (let i = 0; i < n; i++) if (word(p + 96 + i * 16) < LOW) return -E.FAULT;
      } else if (req === WC_IOC_STATUS) {
        if (badNested(p + 16, mem.u32(p + 24))) return -E.FAULT;
      }
      return wali.SYS_ioctl(a[0], a[1], a[2]);
    },
    pselect6: (a) => {
      let sig = a[5];
      if (sig !== 0) {
        const ss = word(sig);
        if (ss < 0 || (ss !== 0 && ss < LOW)) return -E.FAULT;
        if (ss === 0) sig = 0;
        else {
          mem.setU32(scratch, ss);
          sig = scratch;
        }
      }
      return wali.SYS_pselect6(a[0] | 0, a[1], a[2], a[3], a[4], sig);
    },
    fcntl: (a) => {
      if (a[1] === A.F_SETFL) return wali.SYS_fcntl(a[0], a[1], convertOpenFlags(a[2]));
      const r = wali.SYS_fcntl(a[0], a[1], a[2]);
      return a[1] === A.F_GETFL && r >= 0 ? convertOpenFlags(r) : r;
    },
    sendmsg: (a) => {
      const h = msghdr(a[1]);
      return h < 0 ? h : wali.SYS_sendmsg(a[0], h, a[2]);
    },
    recvmsg: (a) => {
      const h = msghdr(a[1]);
      if (h < 0) return h;
      const r = wali.SYS_recvmsg(a[0], h, a[2]);
      // What the call says back: the name's length, the control messages', and the flags.
      if (r >= 0) {
        mem.setU32(a[1] + 8, mem.u32(h + 4));
        mem.setU64(a[1] + 40, BigInt(mem.u32(h + 24)));
        mem.setI32(a[1] + 48, mem.i32at(h + 32));
      }
      return r;
    },
    readv: vectored('SYS_readv'),
    writev: vectored('SYS_writev'),
    preadv: vectored('SYS_preadv'),
    pwritev: vectored('SYS_pwritev'),
    preadv2: vectored('SYS_preadv2'),
    pwritev2: vectored('SYS_pwritev2'),
    fstat: (a) => stat(wali.SYS_fstat(a[0], scratch), a[1]),
    newfstatat: (a) => stat(wali.SYS_newfstatat(a[0], a[1], scratch, a[3]), a[2]),
    epoll_ctl: (a) => {
      if (a[3] === 0) return wali.SYS_epoll_ctl(a[0], a[1], a[2], 0);
      mem.setU32(scratch, mem.u32(a[3]));
      mem.setU64(scratch + 4, mem.u64(a[3] + 8));
      return wali.SYS_epoll_ctl(a[0], a[1], a[2], scratch);
    },
    epoll_pwait: (a) => epollOut(wali.SYS_epoll_pwait(a[0], scratch, epollMax(a[2]), a[3], a[4]), a[1]),
    epoll_pwait2: (a) => epollOut(wali.SYS_epoll_pwait2(a[0], scratch, epollMax(a[2]), a[3], a[4]), a[1]),
    uname: (a) => {
      const r = wali.SYS_uname(a[0]);
      // The machine the program runs on is the one it was built for.
      if (r === 0) mem.writeCstr(a[0] + 4 * UTS_FIELD, 'aarch64', UTS_FIELD);
      return r;
    },
    // The WALI layer fills these two at its libc's size, which is larger than the kernel's structure.
    getrusage: (a) => sized(wali.SYS_getrusage(a[0], scratch), a[1], SIZEOF_RUSAGE_KERNEL),
    wait4: (a) => sized(wali.SYS_wait4(a[0], a[1], a[2], a[3] ? scratch : 0), a[3], SIZEOF_RUSAGE_KERNEL),
    sysinfo: (a) => sized(wali.SYS_sysinfo(scratch), a[0], SIZEOF_SYSINFO_KERNEL),
    rt_sigaction: (a) => {
      // struct sigaction of the kernel: handler, flags, restorer, mask: four 64-bit words.
      const [sig, act, old] = a;
      let k: { handler: number; flags: number; restorer: number; mask: bigint } | null = null;
      if (act) {
        const handler = word(act);
        if (handler < 0) return -E.FAULT;
        const flags = mem.u32(act + 8);
        k = {
          handler: handler === ARM64_SIG_IGN ? A.SIG_IGN : handler,
          flags,
          restorer: flags & SA_RESTORER ? Math.max(word(act + 16), 0) : 0,
          mask: mem.u64(act + 24),
        };
      }
      const r = call(K.sigaction, sig, k as unknown as KValue);
      if (typeof r === 'number') return r;
      if (old) {
        const o = r as unknown as { handler: number; flags: number; restorer: number; mask: bigint };
        mem.setU64(old, BigInt(o.handler === A.SIG_IGN ? ARM64_SIG_IGN : o.handler >>> 0));
        mem.setU64(old + 8, BigInt(o.flags >>> 0));
        mem.setU64(old + 16, BigInt(o.restorer >>> 0));
        mem.setU64(old + 24, o.mask);
      }
      return 0;
    },
    sigaltstack: (a) => {
      // stack_t: ss_sp (64 bits), ss_flags (32), ss_size (64 at 16). The stack in use is not changed (EPERM).
      const [ss, old] = a;
      const prev = host.altStack();
      if (ss) {
        if (prev.flags === SS_ONSTACK) return -E.PERM;
        const flags = mem.i32at(ss + 8);
        const sp = word(ss);
        const size = word(ss + 16);
        if (!(flags & SS_DISABLE)) {
          // Room for a signal's frame at least (runtime.ts FRAME_BYTES), as Linux asks: MINSIGSTKSZ. And all of it
          // below 4 GiB, where the address space ends (Linux would take it, and fault when it is used).
          if (size >= 0 && size < MINSIGSTKSZ) return -E.NOMEM;
          if (sp < 0 || size < 0 || sp + size > 2 ** 32) return -E.NOMEM;
        }
        const r = call(K.sigaltstack, { sp: Math.max(sp, 0), flags, size: Math.max(size, 0) });
        if (typeof r === 'number') return r;
      }
      if (old) {
        mem.setU64(old, BigInt(prev.sp >>> 0));
        mem.setU64(old + 8, BigInt(prev.flags >>> 0));
        mem.setU64(old + 16, BigInt(prev.size >>> 0));
      }
      return 0;
    },
    rt_sigreturn: () => {
      host.sigreturn();
      return KEEP;
    },
    rt_sigtimedwait: (a) => {
      const [set, info, ts, size] = a;
      if (size !== 8) return -E.INVAL;
      if (!inBounds(set, 8)) return -E.FAULT;
      if (ts !== 0 && !inBounds(ts, 16)) return -E.FAULT;
      if (info !== 0 && !inBounds(info, SIGINFO_BYTES)) return -E.FAULT;
      let timeoutMs = -1;
      if (ts !== 0) {
        const sec = Number(mem.i64(ts));
        const nsec = Number(mem.i64(ts + 8));
        if (sec < 0 || nsec < 0 || nsec >= 1_000_000_000) return -E.INVAL;
        timeoutMs = sec * 1000 + nsec / 1e6;
      }
      const r = call(K.sigtimedwait, mem.u64(set), timeoutMs);
      if (typeof r === 'number') {
        if (r < 0) return r;
        if (info !== 0) {
          mem.memory.grow(0);
          mem.refresh();
          writeArm64SigInfo(mem, info, { signo: r });
        }
        return r;
      }
      const s = r as unknown as SigInfoPayload;
      if (info !== 0) {
        mem.memory.grow(0);
        mem.refresh();
        writeArm64SigInfo(mem, info, s);
      }
      return s.signo;
    },
    kill: (a) => wali.SYS_kill(a[0] | 0, a[1] | 0),
    tkill: (a) => wali.SYS_tkill(a[0] | 0, a[1] | 0),
    tgkill: (a) => wali.SYS_tgkill(a[0] | 0, a[1] | 0, a[2] | 0),
    rt_sigqueueinfo: (a) => {
      const [pid, sig, info] = a;
      if (!inBounds(info, SIGINFO_BYTES)) return -E.FAULT;
      return call(K.kill, pid | 0, sig | 0, {
        errno: mem.i32at(info + SI_ERRNO),
        code: mem.i32at(info + SI_CODE),
        pid: mem.i32at(info + SI_PID),
        uid: mem.u32(info + SI_UID),
        value: mem.u64(info + SI_VALUE),
      }) as number;
    },
    rt_tgsigqueueinfo: (a) => {
      const [tgid, tid, sig, info] = a;
      if (!inBounds(info, SIGINFO_BYTES)) return -E.FAULT;
      return call(K.tkill, tid | 0, sig | 0, tgid | 0, {
        errno: mem.i32at(info + SI_ERRNO),
        code: mem.i32at(info + SI_CODE),
        pid: mem.i32at(info + SI_PID),
        uid: mem.u32(info + SI_UID),
        value: mem.u64(info + SI_VALUE),
      }) as number;
    },
    execve: (a) => {
      const argv = execStrings(a[1]);
      const envp = execStrings(a[2]);
      if (!argv || !envp) return -E.FAULT;
      const r = call(K.execve, mem.cstr(a[0]), argv, envp);
      if (typeof r === 'number') return r;
      return host.execUnwind();
    },
    execveat: (a) => {
      const argv = execStrings(a[2]);
      const envp = execStrings(a[3]);
      if (!argv || !envp) return -E.FAULT;
      const r = call(K.execve, mem.cstr(a[1]), argv, envp, a[0] | 0, a[4] | 0);
      if (typeof r === 'number') return r;
      return host.execUnwind();
    },
    // Single-node memory (node 0, MPOL_DEFAULT): report that directly without a kernel call.
    get_mempolicy: (a) => {
      const [modePtr, maskPtr, maxnode, addr, flags] = a;
      if (!u32(flags) || (flags & ~(MPOL_F_NODE | MPOL_F_ADDR | MPOL_F_MEMS_ALLOWED)) !== 0) return -E.INVAL;
      if ((flags & MPOL_F_MEMS_ALLOWED) !== 0 && (flags & (MPOL_F_NODE | MPOL_F_ADDR)) !== 0) return -E.INVAL;
      if ((flags & MPOL_F_ADDR) === 0 && addr !== 0) return -E.INVAL;
      if ((flags & MPOL_F_NODE) !== 0 && (flags & MPOL_F_ADDR) === 0) return -E.INVAL;
      let maskBytes = 0;
      if (maskPtr !== 0) {
        if (!u32(maxnode) || maxnode < 2) return -E.INVAL;
        maskBytes = Math.ceil((maxnode - 1) / 64) * 8;
        if (maskBytes > A.PAGE_SIZE) return -E.INVAL;
      }
      if ((flags & MPOL_F_ADDR) !== 0 && !inBounds(addr, 1)) return -E.FAULT;
      const writeMode = modePtr !== 0 && (flags & MPOL_F_MEMS_ALLOWED) === 0;
      if (writeMode && !inBounds(modePtr, 4)) return -E.FAULT;
      if (maskPtr !== 0 && !inBounds(maskPtr, maskBytes)) return -E.FAULT;
      if (writeMode) mem.setI32(modePtr, 0);
      if (maskPtr !== 0) {
        mem.zero(maskPtr, maskBytes);
        if ((flags & MPOL_F_MEMS_ALLOWED) !== 0) mem.setU64(maskPtr, 1n);
      }
      return 0;
    },
    clone: (a) => host.clone(a[0], a[1], a[2], a[3], a[4]),
    // Not here, and the C libraries know to go without (no log): glibc registers every thread for restartable
    // sequences and goes on when it cannot; it makes threads with clone3 and falls back to clone.
    rseq: () => -E.NOSYS,
    clone3: () => -E.NOSYS,
    brk: (a) => host.brk(a[0]),
    // What is at an address changes without the program having written it: code translated from there is told
    // of once the memory has changed (told before, another thread could translate the old code again meanwhile).
    // mprotect changes no contents, and code a program writes itself it has to announce (IC IVAU).
    // Lengths are 64 bits here and 32 in the calls these go to: one of 4 GiB or more maps nothing, and none was mapped.
    munmap: (a) => {
      if (!u32(a[0]) || !u32(a[1])) return -E.INVAL;
      const r = wali.SYS_munmap(a[0], a[1]);
      pageRange(a[0], a[1], (s, n) => host.codeChanged(s, n));
      return r;
    },
    mmap: (a) => {
      if (!u32(a[1])) return -E.NOMEM;
      // A hint past the address space is no hint; a fixed address there has no room.
      if (!u32(a[0])) {
        if (a[3] & A.MAP_FIXED) return -E.NOMEM;
        a[0] = 0;
      }
      const r = wali.SYS_mmap(a[0], a[1], a[2], a[3], a[4], a[5]);
      if (r >= 0 && a[3] & A.MAP_FIXED) pageRange(r, a[1], (s, n) => host.codeChanged(s, n));
      if (r >= 0 && a[2] & A.PROT_EXEC && !(a[3] & A.MAP_ANONYMOUS)) pageRange(r, a[1], (s, n) => host.codeMapped(s, n));
      return r;
    },
    mremap: (a) => {
      if (!u32(a[0])) return -E.FAULT;
      if (!u32(a[1]) || !u32(a[2])) return -E.NOMEM;
      if (!u32(a[4]) && a[3] & A.MREMAP_FIXED) return -E.INVAL;
      const r = wali.SYS_mremap(a[0], a[1], a[2], a[3], a[4]);
      pageRange(a[0], a[1], (s, n) => host.codeChanged(s, n));
      if (r >= 0) pageRange(r, a[2], (s, n) => host.codeChanged(s, n));
      return r;
    },
  };

  // The others that take a range of addresses: past 2^32 nothing is mapped (the WALI layer would take the low 32 bits).
  for (const name of ['mprotect', 'msync', 'mlock', 'munlock', 'mincore', 'madvise']) {
    const impl = wali[`SYS_${name}`];
    if (impl) converted[name] ??= (a) => (u32(a[0]) && u32(a[1]) ? impl(a[0], a[1], a[2], a[3], a[4], a[5]) : name === 'madvise' ? -E.INVAL : -E.NOMEM);
  }

  return (nr, a) => {
    const name = NAMES[nr];
    if (name !== undefined) {
      for (const i of IDS[name] ?? []) a[i] = a[i] === 0xffffffff || a[i] === -1 ? -1 : a[i] >>> 0;
      for (const i of pointers(name, a)) {
        if (a[i] >= LOW && a[i] < 2 ** 32) continue;
        if (a[i] === 0 && (NULLABLE[name]?.includes(i) || SIZED[name]?.some(([at, size]) => at === i && a[size] === 0))) continue;
        return -E.FAULT;
      }
      const special = converted[name];
      if (special) return special(a);
      const impl = wali[`SYS_${name}`];
      if (impl) return impl(a[0], a[1], a[2], a[3], a[4], a[5]);
    }
    const key = name ?? String(nr);
    if (!warned.has(key)) {
      warned.add(key);
      host.log(`arm64: system call ${key} (${nr}) is not implemented (returning ENOSYS)`);
    }
    return -E.NOSYS;
  };
}
