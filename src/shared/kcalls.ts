// Kernel call numbers.
//
// These are the calls a process worker makes through its syscall channel.
// They are deliberately Linux-shaped but ABI-neutral: arguments and results
// are plain values (strings, numbers, objects), and each ABI adapter (WALI,
// WASI, ...) is responsible for translating to and from its own memory
// layouts. Errors come back as a negative errno number.

import { POLLHUP, POLLIN } from './abi.ts';
import type { KValue } from './codec.ts';

export const K = {
  // --- files -----------------------------------------------------------
  openat: 1,
  close: 2,
  read: 3,
  write: 4,
  pread: 5,
  pwrite: 6,
  lseek: 7,
  fstat: 8,
  fstatat: 9,
  getdents: 10,
  readlinkat: 11,
  mkdirat: 12,
  unlinkat: 13,
  renameat: 14,
  symlinkat: 15,
  linkat: 16,
  fchmod: 17,
  fchmodat: 18,
  fchown: 19,
  fchownat: 20,
  utimensat: 21,
  ftruncate: 22,
  truncate: 23,
  faccessat: 24,
  chdir: 25,
  fchdir: 26,
  getcwd: 27,
  umask: 28,
  dup: 29,
  dup3: 30,
  fcntl: 31,
  ioctl: 32,
  pipe2: 33,
  poll: 34,
  fsync: 35,
  statfs: 36,
  fstatfs: 37,
  flock: 38,
  chroot: 39,
  mknodat: 40,
  fallocate: 41,

  // --- processes ---------------------------------------------------------
  getids: 50,
  exit: 51,
  exit_group: 52,
  wait4: 53,
  kill: 54,
  tkill: 55,
  setpgid: 56,
  getpgid: 57,
  setsid: 58,
  getsid: 59,
  execve: 60,
  fork: 61,
  thread_spawn: 62,
  set_tid_address: 63,
  prlimit: 64,
  getrusage: 65,
  uname: 66,
  sysinfo: 67,
  prctl: 68,
  setids: 69,
  getgroups: 70,
  setgroups: 71,
  startup: 72,

  // --- signals -----------------------------------------------------------
  sigaction: 80,
  sigprocmask: 81,
  sigpending: 82,
  sigsuspend: 83,
  sigaltstack: 84,
  sig_take: 85,
  sig_done: 86,
  setitimer: 87,
  getitimer: 88,
  pause: 89,

  // --- memory ------------------------------------------------------------
  mmap: 90,
  munmap: 91,
  mremap: 92,
  msync: 93,
  mprotect: 94,

  // --- sockets -------------------------------------------------------------
  socket: 100,
  bind: 101,
  listen: 102,
  accept: 103,
  connect: 104,
  sendto: 105,
  recvfrom: 106,
  shutdown: 107,
  getsockopt: 108,
  setsockopt: 109,
  getsockname: 110,
  getpeername: 111,
  socketpair: 112,

  // --- event multiplexing ---------------------------------------------------
  epoll_create: 120,
  epoll_ctl: 121,
  epoll_wait: 122,
  eventfd: 123,
  // --- timerfd (begin) ---
  timerfd_create: 124,
  timerfd_settime: 125,
  timerfd_gettime: 126,
  // --- timerfd (end) ---

  // --- misc ----------------------------------------------------------------
  log: 130,

  // --- inotify (140-149) -----------------------------------------------------
  inotify_init1: 140,
  inotify_add_watch: 141,
  inotify_rm_watch: 142,
  // --- end inotify -----------------------------------------------------------

  // --- administration, kernel log, SysV IPC, signalfd (150-189) --------------
  sendfile: 150,
  syslog: 151,
  mount: 152,
  umount: 153,
  sethostname: 154,
  setdomainname: 155,
  clock_settime: 156,
  sched: 157,
  reboot: 158,
  swapon: 159,
  swapoff: 160,
  acct: 161,
  pivot_root: 162,
  unshare: 163,
  setns: 164,
  msgget: 165,
  msgsnd: 166,
  msgrcv: 167,
  msgctl: 168,
  semget: 169,
  semop: 170,
  semctl: 171,
  shmget: 172,
  shmat: 173,
  shmdt: 174,
  shmctl: 175,
  signalfd: 176,
  sigtimedwait: 177,
  priority: 178,
  // --- end administration, kernel log, SysV IPC, signalfd --------------------

  // --- python (begin) ---
  waitid: 180,
  // --- python (end) ---
  // --- kernel gaps (begin) ---
  // POSIX named semaphores, kept by the kernel because processes share no
  // memory (sys/psem.ts); copy_file_range (sys/sendfile.ts).
  psem_wait: 181,
  psem_post: 182,
  psem_getvalue: 183,
  copy_file_range: 184,
  // --- kernel gaps (end) ---
  // --- dynamic loading (begin) ---
  // The libraries a process has loaded (kernel/dl.ts, sys/dl.ts; the runtime's
  // side in runtime/dl.ts): hold the content of an open file for the process,
  // read it, wait for the process's other threads to take what was just
  // loaded, and let go of content a failed dlopen() held.
  dl_open: 190,
  dl_read: 191,
  dl_sync: 192,
  dl_drop: 193,
  // --- dynamic loading (end) ---
  // A file in memory without a name, with seals (fcntl F_ADD_SEALS): fs/memfd.ts.
  memfd_create: 194,
  // fstat and fstatat answered with the fields in a fixed order (an array of
  // numbers: packStat) instead of an object: no field names to encode and
  // decode, and only a plain array to allocate on either side. The object
  // forms stay for their other callers (src/nodejs, WALI's posix_fadvise).
  fstat_fixed: 195,
  fstatat_fixed: 196,
  // The kernel's host clock (hostNow, read afresh): a process worker whose own may differ sets it to this (shared/channel.ts).
  host_time: 197,
  // splice(2) between a pipe and another descriptor (sys/sendfile.ts).
  splice: 198,
  // Files a thread reads without the kernel (kernel/lease.ts; openat gives the lease): a file's bytes for the
  // thread that holds its lease, and a call that only lets the kernel see what the thread closed.
  lease_pread: 199,
  lease_sync: 200,
  // --- pidfd, preadv2 (begin) ---
  // pidfd_open(2), pidfd_send_signal(2) (sys/pidfd.ts); the checks of preadv2/pwritev2's flags and a write that
  // appends or does not (sys/fs.ts).
  pidfd_open: 201,
  pidfd_send_signal: 202,
  rwf_check: 203,
  rwf_write: 204,
  // --- pidfd, preadv2 (end) ---
  // --- nodejs (begin) ---
  // For processes that cannot fork or block their worker (JavaScript
  // programs, src/nodejs): start a child, and wait for events in a way the
  // caller can cancel (sys/spawn.ts). spawn is also posix_spawn() of
  // WebAssembly programs (the WALI runtime's SYS_h5box_spawn), without fork.
  spawn: 230,
  wait_events: 231,
  // --- nodejs (end) ---
  // --- node workers (begin) ---
  // Threads of JavaScript programs (worker_threads, sys/spawn.ts): start one
  // in a worker of its own, end one.
  thread_create: 240,
  thread_kill: 241,
  // --- node workers (end) ---
  // --- limits (begin) ---
  // Memory a process holds besides the linear memory the kernel gave it (the
  // Node.js runtime's native library makes its own): the total it is about to
  // hold, which the kernel counts and may refuse with ENOMEM (kernel/limits.ts).
  memory_held: 215,
  // --- limits (end) ---
} as const;

export type KCall = (typeof K)[keyof typeof K];

// --- posix_spawn (begin) ---
/** Most file actions one posix_spawn takes (spawn's `posix.actions`): ENOMEM past it. */
export const SPAWN_MAX_ACTIONS = 4096;
/** The kinds of file action (`posix.actions`), as musl numbers them (src/process/fdop.h). */
export const FDOP_CLOSE = 1;
export const FDOP_DUP2 = 2;
export const FDOP_OPEN = 3;
export const FDOP_CHDIR = 4;
export const FDOP_FCHDIR = 5;
// --- posix_spawn (end) ---

const NAMES: Record<number, string> = {};
for (const [k, v] of Object.entries(K)) NAMES[v] = k;
export function kcallName(nr: number): string {
  return NAMES[nr] ?? `kcall#${nr}`;
}

/** Shape of a stat result as returned by the kernel. Times are in ms. */
export interface KStat {
  dev: number;
  ino: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  rdev: number;
  size: number;
  blksize: number;
  blocks: number;
  atime: number;
  mtime: number;
  ctime: number;
}

/** A stat result for fstat_fixed and fstatat_fixed: the fields in the order of KStat (kernel side). */
export function packStat(st: KStat): number[] {
  return [st.dev, st.ino, st.mode, st.nlink, st.uid, st.gid, st.rdev, st.size, st.blksize, st.blocks, st.atime, st.mtime, st.ctime];
}

/** Reads a packStat result into `out`, which it returns. */
export function unpackStat(f: number[], out: KStat): KStat {
  out.dev = f[0];
  out.ino = f[1];
  out.mode = f[2];
  out.nlink = f[3];
  out.uid = f[4];
  out.gid = f[5];
  out.rdev = f[6];
  out.size = f[7];
  out.blksize = f[8];
  out.blocks = f[9];
  out.atime = f[10];
  out.mtime = f[11];
  out.ctime = f[12];
  return out;
}

/**
 * Whether a read (WALI's read, WASI's fd_read) goes on after a whole MAX_IO_BYTES chunk: only when the next one would not
 * wait, as poll with no timeout tells (readable, or hung up so that it gives 0). A regular file or /dev/zero always is;
 * a pipe that held just that chunk is not, and the read gives what it had, as one read on Linux does.
 */
export function readsOn(call: (nr: number, ...args: KValue[]) => KValue, fd: number): boolean {
  const r = call(K.poll, [fd], [POLLIN], 0, null);
  return typeof r !== 'number' && ((r as number[])[0] & (POLLIN | POLLHUP)) !== 0;
}

/**
 * fcntl's record locks (F_GETLK, F_SETLK, F_SETLKW and the F_OFD_* ones): struct flock's fields as the
 * argument; F_GETLK answers with the conflicting lock (whence SEEK_SET) or just type F_UNLCK. `thread`
 * makes a thread rather than the process own the lock (the Node.js runtime's native library: fs/locks.ts).
 */
export interface KFlock {
  type: number;
  whence?: number;
  start?: number;
  len?: number;
  pid?: number;
  thread?: number;
}

export interface KDirent {
  ino: number;
  /** Directory position just after this entry (for seekdir/telldir). */
  off: number;
  type: number;
  name: string;
}
