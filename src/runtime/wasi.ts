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
//         directory or, for what is not there, from the root (either()); but
//         only to look: a call that changes the file system stays in the
//         current directory (finding nothing there, it may take the path
//         from the root only into it: instead()), and what is opened from
//         the root is read-only, but for a directory in the current one.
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
import { RIGHTS_ALL, RIGHTS_CHANGE, WasiState, createWasi, fdflagsOf, werr, type Place, type WasiFdstat, type WasiMemory, type WasiTable } from '../shared/wasi.ts';
import * as W from '../shared/wasi-types/errno.ts';
import { VAL_I32, VAL_I64, WASI_FDS } from '../wasm/module.ts';

/** What the personality needs of the process runtime. */
export interface WasiProcess {
  readonly sys: Pick<SyscallClient, 'call' | 'realtime' | 'signalPending' | 'sleep'>;
  /** The thread's. */
  readonly tid: number;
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

/** An import of module wasi_snapshot_preview1 for a program with these parameters and results; null for one preview1 does not have. */
export type WasiImports = (name: string, params: number[], results: number[]) => ((...args: (number | bigint)[]) => number) | null;

/**
 * The preview1 imports of the image a thread is about to run: `start` for the
 * first thread of a program, which puts the preopened directories in place.
 */
export function createWasiImports(rt: WasiProcess, mem: WasiMemory, argv: string[], environ: string[], start: boolean, shared: SharedArrayBuffer): WasiImports {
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
    raise: (signal) => call(K.tkill, rt.tid, signal),
  }, false);

  // What the threads share (StartMessage.wasiShared): word 0 says which preopened directories are still where they
  // were put, 2 bits each (0: none, k + 1: PREOPENS[k]); words 1 + 2 fd and 2 + 2 fd are the base and inheriting
  // rights taken from descriptor fd. Rights are no part of what a descriptor is to the kernel.
  const words = new Int32Array(shared);
  const slot = (id: number): number => (id >= FIRST && id < FIRST + PREOPENS.length ? 2 * (id - FIRST) : -1);
  const preopenOf = (id: number): number => (slot(id) < 0 ? 0 : (Atomics.load(words, 0) >> slot(id)) & 3);
  const setPreopen = (id: number, code: number): void => {
    if (slot(id) < 0) return;
    Atomics.and(words, 0, ~(3 << slot(id)));
    if (code) Atomics.or(words, 0, code << slot(id));
  };
  const taken = (id: number): [number, number] => (id < WASI_FDS ? [words[1 + 2 * id], words[2 + 2 * id]] : [0, 0]);
  /** Records the rights taken from `id`: false for a descriptor past those the words have room for. */
  const take = (id: number, base: number, inheriting: number): boolean => {
    if (id >= WASI_FDS) return (base | inheriting) === 0;
    Atomics.store(words, 1 + 2 * id, base);
    Atomics.store(words, 2 + 2 * id, inheriting);
    return true;
  };

  if (start) {
    for (let i = 0; i < PREOPENS.length; i++) {
      const want = FIRST + i;
      let fd = n(K.openat, A.AT_FDCWD, PREOPENS[i], A.O_RDONLY | A.O_DIRECTORY | A.O_CLOEXEC, 0);
      // One the process may pass through but not read: paths lead from it all the same, and listing it is EACCES.
      if (fd < 0) fd = n(K.openat, A.AT_FDCWD, PREOPENS[i], A.O_PATH | A.O_DIRECTORY | A.O_CLOEXEC, 0);
      if (fd < 0) continue;
      if (fd !== want) {
        // What the process inherited at this number moves out of the way (the program looks for directories from 3
        // up); what has nowhere to go stays, and the directory is not put there.
        const moved = n(K.fcntl, want, A.F_DUPFD, FIRST + PREOPENS.length);
        const r = moved >= 0 || moved === -E.BADF ? n(K.dup3, fd, want, A.O_CLOEXEC) : moved;
        call(K.close, fd);
        if (r < 0) continue;
      }
      setPreopen(want, i + 1);
    }
  }
  const got = call(K.getcwd);
  const cwd = typeof got === 'string' && got.startsWith('/') ? got : '/';

  const lstat = (dir: number, path: string): KStat | number => call(K.fstatat, dir, path, A.AT_SYMLINK_NOFOLLOW) as KStat | number;
  /**
   * Where a path wasi-libc gives leads, for a call that only looks: into the current directory if it is there, else
   * from the root if it is there. What it opens from the root may change nothing but a directory in the current
   * directory (add()).
   */
  const either = (path: string): Place => {
    if (path === '.' || path.startsWith('./') || path === '..' || path.startsWith('../') || typeof lstat(LIBC, path) !== 'number') return [LIBC, path];
    const s = lstat(A.AT_FDCWD, `/${path}`);
    return typeof s === 'number' ? [LIBC, path] : [A.AT_FDCWD, `/${path}`, s.mode];
  };
  /** Whether 5 is the current directory still (fd_renumber may have put another there), and that is not the root. */
  const libcHere = (): boolean => cwd !== '/' && PREOPENS[preopenOf(LIBC) - 1] === '.';
  /** The current directory as fstatat has it, once it is needed: the process's, which a WASI program cannot change (5 may be another by then). */
  let cur: KStat | number | undefined;
  /**
   * Whether the directory `path` leads to from `dir` is the current directory or below it: by what each directory on
   * the way up from it is (its device and inode number), not by its name, which may be the one the current directory
   * had before it was renamed, and which /proc/self/fd gives from the system's root, not a chroot's (that may have no
   * /proc). A call for each directory up to the current one, or to the root.
   */
  const within = (dir: number, path: string): boolean => {
    cur ??= lstat(A.AT_FDCWD, '.');
    if (typeof cur === 'number') return false;
    for (let below: KStat | null = null; ; path += '/..') {
      const s = lstat(dir, path);
      if (typeof s === 'number' || (below && s.dev === below.dev && s.ino === below.ino)) return false;
      if (s.dev === cur.dev && s.ino === cur.ino) return true;
      below = s;
    }
  };

  const fdstat = (id: number): WasiFdstat | number => {
    const type = wasi.typeOf(id);
    if (type < 0) return -type;
    const fl = n(K.fcntl, id, A.F_GETFL, 0);
    if (fl < 0) return werr(fl);
    const [base, inheriting] = wasi.rightsOf(id, fl & A.O_ACCMODE, type);
    const [b, i] = taken(id);
    return { type, flags: fdflagsOf(fl), base: base & ~b, inheriting: inheriting & ~i };
  };
  const table: WasiTable = {
    fd: (id, base, inheriting = 0n) => {
      if (id >= WASI_FDS) return id;
      const i = words[2 + 2 * id];
      return (words[1 + 2 * id] & base) !== 0 || (i !== 0 && (BigInt(i) & inheriting) !== 0n) ? -W.NOTCAPABLE : id;
    },
    fdstat,
    setRights: (id, base, inheriting) => {
      const s = fdstat(id);
      if (typeof s === 'number') return s;
      if ((base & ~BigInt(s.base)) !== 0n || (inheriting & ~BigInt(s.inheriting)) !== 0n) return W.NOTCAPABLE;
      return take(id, RIGHTS_ALL & ~Number(base), RIGHTS_ALL & ~Number(inheriting)) ? W.SUCCESS : W.NOTSUP;
    },
    preopen: (id) => PREOPENS[preopenOf(id) - 1] ?? null,
    resolve: (id, path, _lookup, change) =>
      path.startsWith('/') ? [A.AT_FDCWD, path] : id === LIBC && !change && libcHere() ? either(path) : [id, path],
    // A path wasi-libc gives that leads into the current directory from the root ("work/x" for "/work/x", and for "x"
    // after chdir("/work")): there, from the root. Its directory decides, as the kernel finds it ("..", links), so
    // nothing outside the current directory changes this way.
    instead: ([dir, path]) => {
      if (dir !== LIBC || !libcHere() || path.startsWith('./') || path.startsWith('../')) return null;
      const cut = path.replace(/\/+$/, '').lastIndexOf('/');
      const name = path.slice(cut + 1).replace(/\/+$/, '');
      if (cut < 0 || name === '.' || name === '..') return null;
      return within(A.AT_FDCWD, `/${path.slice(0, cut)}/.`) ? [A.AT_FDCWD, `/${path}`] : null;
    },
    // What is opened from a directory has none of the rights the directory may not hand on; what fell back to the
    // root, none to change anything (nor what is opened from it), unless it is a directory in the current directory.
    // Only a directory is looked at: a file, read from the root as headers are, costs no call more.
    add: (fd, opened) => {
      const mode = opened?.fallback;
      const locked = mode !== undefined && !((opened!.wantDir || (mode & A.S_IFMT) === A.S_IFDIR) && within(fd, '.'));
      const off = (opened ? taken(opened.dir)[1] : 0) | (locked ? RIGHTS_CHANGE : 0);
      return take(fd, off, off) ? fd : -W.MFILE;
    },
    closing: (id) => {
      setPreopen(id, 0);
      take(id, 0, 0);
    },
    // Another thread may use `to` while it changes from one file to the other, so it has the rights neither withholds
    // until then; and may be given `from` as soon as it is closed, so what is kept of `from` goes first.
    renumber: (from, to) => {
      if (n(K.fcntl, to, A.F_GETFD, 0) < 0) return W.BADF;
      if (from === to) return W.SUCCESS;
      const [b, i] = taken(from);
      if (to >= WASI_FDS && (b | i) !== 0) return W.NOTSUP;
      const [tb, ti] = taken(to);
      const code = preopenOf(to);
      setPreopen(to, 0);
      take(to, b | tb, i | ti);
      const r = n(K.dup3, from, to, 0);
      if (r < 0) {
        take(to, tb, ti);
        setPreopen(to, code);
        return werr(r);
      }
      take(to, b, i);
      setPreopen(to, preopenOf(from));
      table.closing(from);
      call(K.close, from);
      return W.SUCCESS;
    },
  };

  const st = new WasiState(table);
  st.mem = mem;
  st.argv = argv.map(encodeOsBytes);
  // PWD is where a Go program takes its current directory from, without looking (a Linux program checks it):
  // the program always has one, and one that is not a path from the root to the directory the kernel has is put right.
  const here = (path: string): boolean => {
    if (!path.startsWith('/')) return false;
    const [x, y] = [call(K.fstatat, A.AT_FDCWD, path, 0), call(K.fstatat, A.AT_FDCWD, '.', 0)] as unknown as (KStat | number)[];
    return typeof x !== 'number' && typeof y !== 'number' && x.dev === y.dev && x.ino === y.ino;
  };
  const given = environ.findIndex((e) => e.startsWith('PWD='));
  const env = [...environ];
  if (given < 0) env.push(`PWD=${cwd}`);
  else if (env[given] !== `PWD=${cwd}` && !here(env[given].slice(4))) env[given] = `PWD=${cwd}`;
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
