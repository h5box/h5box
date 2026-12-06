// The WASI personality: the wasi_snapshot_preview1 imports of a program the
// kernel runs itself, over the one implementation of preview1
// (shared/wasi.ts). The program is an ordinary process, in the same sandbox
// as a WALI program, and sees what a Linux program would:
//
//  * Its descriptors are the process's own, by number: nothing about them is
//    kept here, so every thread of the program sees the same ones, and so
//    does /proc. 0, 1 and 2 are the process's.
//  * 3, 4 and 5 are directories opened here as the program starts, which is
//    how a WASI program finds files (what the process inherited at those
//    numbers moves to 6 and up):
//      3  ".", the current directory: the first preopen is the directory of
//         programs that take one for theirs (Zig, AssemblyScript);
//      4  "/", the root: Go makes every path absolute with PWD, which the
//         program is always given as the kernel has it, and resolves it from
//         the preopen whose name it starts with (as a string: a name like
//         "/work/p" would also take "/work/package.json", so there is no
//         other with an absolute name);
//      5  ".", the current directory again, for wasi-libc (C, Rust), which
//         takes the last of the preopens that match as well as any other. It
//         knows no current directory: it gives "/etc/x" and "etc/x" alike as
//         "etc/x" from here, so a path from here leads into the current
//         directory or, for what is not there, from the root (either()).
//  * A path leads where it would lead openat(): an absolute one from the root
//    whatever the descriptor, ".." out of a directory, symbolic links
//    anywhere. There is nothing to keep the program inside: the whole box is
//    its to see, as it is a WALI program's.
//
// A WASI program has no signal handlers: every signal does what it does by
// default, which the kernel sees to; the thread only has to stop when the
// process is stopped, which it does on the way back from each call.

import * as A from '../shared/abi.ts';
import { hostNow, type SyscallClient } from '../shared/channel.ts';
import { decodeOsBytes, encodeOsBytes, type KValue } from '../shared/codec.ts';
import { E } from '../shared/errno.ts';
import { K, type KStat } from '../shared/kcalls.ts';
import { W, WasiState, createWasi, werr, type WasiFdstat, type WasiTable } from '../shared/wasi.ts';
import { VAL_I32, VAL_I64 } from '../wasm/module.ts';

/** What the personality needs of the process runtime. */
export interface WasiProcess {
  readonly sys: Pick<SyscallClient, 'call' | 'realtime' | 'signalPending' | 'sleep'>;
  readonly pid: number;
  /** Wall-clock ms at kernel boot; origin of the monotonic clock. */
  readonly bootTime: number;
  /** Takes the pending signals; holds the thread while the process is stopped. */
  deliverSignals(): boolean;
}

/** The preopened directories, from descriptor FIRST on: what each opens and is named. */
const PREOPENS = ['.', '/', '.'];
const FIRST = 3;
/** The one wasi-libc resolves from. */
const LIBC = FIRST + 2;

const FDFLAGS: [number, number][] = [[A.O_APPEND, 1], [A.O_DSYNC, 2], [A.O_NONBLOCK, 4], [A.O_SYNC & ~A.O_DSYNC, 16]];

/** An import of module wasi_snapshot_preview1 for a program with these parameters and results; null for one preview1 does not have. */
export type WasiImports = (name: string, params: number[], results: number[]) => ((...args: (number | bigint)[]) => number) | null;

/**
 * The preview1 imports of the image a thread is about to run: `start` for the
 * first thread of a program, which puts the preopened directories in place.
 */
export function createWasiImports(rt: WasiProcess, memory: WebAssembly.Memory, argv: string[], environ: string[], start: boolean): WasiImports {
  const sys = rt.sys;
  /** A kernel call; taken again when what interrupted it was not the program's to see (a stop and its continue). */
  const call = (nr: number, ...args: KValue[]): KValue => {
    for (;;) {
      const r = sys.call(nr, ...args);
      if (r !== -E.INTR) return r;
      rt.deliverSignals();
    }
  };
  const n = (nr: number, ...args: KValue[]): number => call(nr, ...args) as number;
  const monotonic = (): number => hostNow() - rt.bootTime;
  const wasi = createWasi({
    call,
    realtime: () => sys.realtime.now(),
    monotonic,
    cputime: () => {
      // The kernel samples CPU time (kernel/acct.ts).
      const r = call(K.getrusage, A.RUSAGE_SELF) as unknown as { utime: number; stime: number } | number;
      return typeof r === 'number' ? 0 : r.utime + r.stime;
    },
    random: (bytes) => void crypto.getRandomValues(bytes as Uint8Array<ArrayBuffer>),
    sleep: (ms) => {
      for (const deadline = monotonic() + ms; ; ) {
        const left = deadline - monotonic();
        if (left <= 0) return;
        if (sys.sleep(Math.min(left, 0x7fffffff))) rt.deliverSignals();
      }
    },
    decode: decodeOsBytes,
    encode: encodeOsBytes,
    pid: rt.pid,
  });

  const dirFlags = A.O_RDONLY | A.O_DIRECTORY | A.O_CLOEXEC;
  if (start) {
    for (let i = 0; i < PREOPENS.length; i++) {
      const want = FIRST + i;
      let fd = n(K.openat, A.AT_FDCWD, PREOPENS[i], dirFlags, 0);
      // A current directory that is gone, or not the process's to read: the root in its place.
      if (fd < 0) fd = n(K.openat, A.AT_FDCWD, '/', dirFlags, 0);
      if (fd < 0 || fd === want) continue;
      // What the process inherited at this number moves out of the way: the program looks for directories from 3 up.
      call(K.fcntl, want, A.F_DUPFD, FIRST + PREOPENS.length);
      call(K.dup3, fd, want, A.O_CLOEXEC);
      call(K.close, fd);
    }
  }
  const got = call(K.getcwd);
  const cwd = typeof got === 'string' && got.startsWith('/') ? got : '/';
  /** The names of the preopened directories this thread has not seen closed, by descriptor less FIRST. */
  const preopens: (string | null)[] = [...PREOPENS];
  const slot = (id: number): number => (id >= FIRST && id < FIRST + PREOPENS.length ? id - FIRST : -1);
  /**
   * The rights of descriptors the program took some from (fd_fdstat_set_rights), which this thread then holds
   * them to: [base, inheriting]. Rights are no part of what a descriptor is to the kernel.
   */
  const narrowed = new Map<number, [bigint, bigint]>();

  const exists = (dir: number, path: string): boolean => typeof call(K.fstatat, dir, path, A.AT_SYMLINK_NOFOLLOW) !== 'number';
  /**
   * Where a path wasi-libc gives leads: into the current directory if it is
   * there, else from the root if it is there; one that is nowhere yet (a file
   * to make) goes where its directory is, the current directory first.
   */
  const either = (path: string): [number, string] => {
    const here: [number, string] = [LIBC, path];
    if (path === '.' || path.startsWith('./') || path === '..' || path.startsWith('../') || exists(LIBC, path)) return here;
    const there: [number, string] = [A.AT_FDCWD, `/${path}`];
    if (exists(...there)) return there;
    const cut = path.replace(/\/+$/, '').lastIndexOf('/');
    return cut > 0 && !exists(LIBC, path.slice(0, cut)) && exists(A.AT_FDCWD, `/${path.slice(0, cut)}`) ? there : here;
  };

  const fdstat = (id: number): WasiFdstat | number => {
    const type = wasi.typeOf(id);
    if (type < 0) return -type;
    const fl = n(K.fcntl, id, A.F_GETFL, 0);
    if (fl < 0) return werr(fl);
    let [base, inheriting] = wasi.rightsOf(id, fl & A.O_ACCMODE, type);
    const left = narrowed.get(id);
    if (left) [base, inheriting] = [base & Number(left[0]), inheriting & Number(left[1])];
    let flags = 0;
    for (const [linux, wasiFlag] of FDFLAGS) if ((fl & linux) === linux) flags |= wasiFlag;
    return { type, flags, base, inheriting };
  };
  const table: WasiTable = {
    uvwasi: false,
    fd: (id, base, inheriting = 0n) => {
      const left = narrowed.size > 0 && narrowed.get(id);
      return left && ((BigInt(base) & ~left[0]) !== 0n || (inheriting & ~left[1]) !== 0n) ? -W.NOTCAPABLE : id;
    },
    fdstat,
    setRights: (id, base, inheriting) => {
      const s = fdstat(id);
      if (typeof s === 'number') return s;
      if ((base & ~BigInt(s.base)) !== 0n || (inheriting & ~BigInt(s.inheriting)) !== 0n) return W.NOTCAPABLE;
      narrowed.set(id, [base, inheriting]);
      return W.SUCCESS;
    },
    preopen: (id) => preopens[slot(id)] ?? null,
    resolve: (id, path) => (path.startsWith('/') ? [A.AT_FDCWD, path] : id === LIBC && cwd !== '/' && preopens[LIBC - FIRST] ? either(path) : [id, path]),
    target: () => W.SUCCESS,
    dir: (id) => [id, '.'],
    add: (fd) => fd,
    closed: (id) => {
      if (slot(id) >= 0) preopens[slot(id)] = null;
      narrowed.delete(id);
    },
    renumber: (from, to) => {
      if (n(K.fcntl, to, A.F_GETFD, 0) < 0) return W.BADF;
      const r = n(K.dup3, from, to, 0);
      if (r < 0) return werr(r);
      call(K.close, from);
      if (slot(to) >= 0) preopens[slot(to)] = preopens[slot(from)] ?? null;
      if (slot(from) >= 0) preopens[slot(from)] = null;
      const left = narrowed.get(from);
      if (left) narrowed.set(to, left);
      else narrowed.delete(to);
      narrowed.delete(from);
      return W.SUCCESS;
    },
  };

  const st = new WasiState(table);
  st.memory = memory;
  st.argv = argv.map(encodeOsBytes);
  // PWD is where a Go program takes its current directory from, without looking (a Linux program checks it):
  // the program always has one, and one that names another directory than the kernel has is put right.
  const same = (a: string, b: string): boolean => {
    const [x, y] = [call(K.fstatat, A.AT_FDCWD, a, 0), call(K.fstatat, A.AT_FDCWD, b, 0)] as unknown as (KStat | number)[];
    return typeof x !== 'number' && typeof y !== 'number' && x.dev === y.dev && x.ino === y.ino;
  };
  const given = environ.findIndex((e) => e.startsWith('PWD='));
  const env = [...environ];
  if (given < 0) env.push(`PWD=${cwd}`);
  else if (env[given] !== `PWD=${cwd}` && !same(env[given].slice(4), '.')) env[given] = `PWD=${cwd}`;
  st.env = env.map(encodeOsBytes);

  return (name, params, results) => {
    const f = Object.hasOwn(wasi.functions, name) ? wasi.functions[name] : null;
    if (!f) return null;
    const [sig, impl] = f;
    const count = sig.length;
    // An import declared with other types than the function has cannot be called as it.
    if (params.length !== count || results.length > 1 || (results.length === 1 && results[0] !== VAL_I32)) return null;
    for (let i = 0; i < count; i++) if (params[i] !== (sig.charCodeAt(i) === 105 /* i */ ? VAL_I32 : VAL_I64)) return null;
    return (...args) => {
      st.views();
      for (let i = 0; i < count; i++) {
        const a = args[i];
        if (typeof a === 'number') args[i] = a >>> 0;
      }
      const r = impl(st, ...args);
      // Back to the program: not while the process is stopped.
      if (sys.signalPending()) rt.deliverSignals();
      return r === undefined ? W.SUCCESS : r;
    };
  };
}
