// The fs, fs_dir and fs_event_wrap bindings (node_file.cc, node_dir.cc):
// file system calls as kernel calls.
//
// Every operation runs synchronously in the kernel. The callback forms
// (FSReqCallback) and promise forms (kUsePromises) report the result in the
// event loop's next pending phase, as libuv reports thread-pool work.

import * as A from '../../shared/abi.ts';
import { MAX_IO_BYTES } from '../../shared/channel.ts';
import { decodeOsBytes, encodeOsBytes } from '../../shared/codec.ts';
import type { KDirent, KStat } from '../../shared/kcalls.ts';
import { K } from '../../shared/kcalls.ts';
import { currentFrame, withFrame } from '../asynccontext.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import type { Sys } from '../sys.ts';
import { UV_ENOTSUP } from '../uv.ts';
import { bytes, decodeBytes, encodeString, encodingNumber, utf8Decode, utf8Encode } from './buffer.ts';
import { PROVIDER, concat } from './core.ts';
import { NATIVE_TRANSFER, type NativeTransfer } from './messaging.ts';
import { HandleWrap } from './stream.ts';

const kFsStatsFieldsNumber = 18;
const UV_DIRENT = { UNKNOWN: 0, FILE: 1, DIR: 2, LINK: 3, FIFO: 4, SOCKET: 5, CHAR: 6, BLOCK: 7 };
const DT_TO_UV: Record<number, number> = {
  [A.DT_REG]: UV_DIRENT.FILE,
  [A.DT_DIR]: UV_DIRENT.DIR,
  [A.DT_LNK]: UV_DIRENT.LINK,
  [A.DT_FIFO]: UV_DIRENT.FIFO,
  [A.DT_SOCK]: UV_DIRENT.SOCKET,
  [A.DT_CHR]: UV_DIRENT.CHAR,
  [A.DT_BLK]: UV_DIRENT.BLOCK,
};
const COPYFILE_EXCL = 1;
const COPYFILE_FICLONE = 2;
const COPYFILE_FICLONE_FORCE = 4;
const ECANCELED = -125;
const READ_CHUNK = 512 * 1024;
/** The most one read(2) transfers on Linux (MAX_RW_COUNT). */
const MAX_RW_COUNT = 0x7ffff000;

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

/** What legacyMainResolve tries after a package's "main" (the first seven), then after <package>/index. */
const MAIN_SUFFIXES = ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node', '.js', '.json', '.node'];

/** path.resolve(dir, rel) for absolute `dir`. */
function resolvePath(dir: string, rel: string): string {
  const parts: string[] = [];
  for (const part of (rel.startsWith('/') ? rel : `${dir}/${rel}`).split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/** realpath(3): every component resolved, following symbolic links (at most 40); a negative errno on failure. */
export function realpathOf(sys: Sys, path: string): string | number {
  const cwd = sys.call(K.getcwd);
  if (typeof cwd === 'number') return cwd;
  let rest = path.split('/');
  let out: string[] = path.startsWith('/') ? [] : (cwd as string).split('/').filter(Boolean);
  let links = 0;
  while (rest.length > 0) {
    const part = rest.shift()!;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    const candidate = `/${[...out, part].join('/')}`;
    const st = sys.call(K.fstatat, A.AT_FDCWD, candidate, A.AT_SYMLINK_NOFOLLOW);
    if (typeof st === 'number') return st;
    if (((st as unknown as KStat).mode & A.S_IFMT) === A.S_IFLNK) {
      if (++links > 40) return -40; // ELOOP
      const target = sys.call(K.readlinkat, A.AT_FDCWD, candidate);
      if (typeof target === 'number') return target;
      if ((target as string).startsWith('/')) out = [];
      rest = [...(target as string).split('/'), ...rest];
    } else {
      out.push(part);
    }
  }
  return `/${out.join('/')}`;
}

/** Node's stat array: what getStatsFromBinding() reads. */
export function statArray(st: KStat, bigint: boolean): Float64Array | BigInt64Array {
  const sec = (ms: number): number => Math.floor(ms / 1000);
  const nsec = (ms: number): number => Math.round((ms - sec(ms) * 1000) * 1e6);
  const v = [
    st.dev, st.mode, st.nlink, st.uid, st.gid, st.rdev, st.blksize, st.ino, st.size, st.blocks,
    sec(st.atime), nsec(st.atime), sec(st.mtime), nsec(st.mtime), sec(st.ctime), nsec(st.ctime),
    sec(st.ctime), nsec(st.ctime),
  ];
  if (bigint) return BigInt64Array.from(v.map((x) => BigInt(Math.trunc(x))));
  return Float64Array.from(v);
}

export function createFsBinding(rt: Runtime): Binding {
  const { sys, loop } = rt;
  const kUsePromises = rt.symbols.fs_use_promises_symbol;

  /** Bytes as a Buffer, which lib/ expects from the binding. */
  const toBuffer = (u: Uint8Array): Uint8Array => rt.require('buffer').Buffer.from(u.buffer, u.byteOffset, u.byteLength);
  // Buffer paths keep bytes that are not UTF-8 (PEP 383 escapes, shared/codec.ts), as the kernel names them.
  const pathString = (p: unknown): string => (typeof p === 'string' ? p : p instanceof Uint8Array ? decodeOsBytes(p) : String(p));
  /** A negative result becomes the UVException Node's C++ would throw. */
  const check = (r: unknown, syscall: string, path?: unknown, dest?: unknown): any => {
    if (typeof r === 'number' && r < 0) {
      throw rt.uvException(r, syscall, path === undefined ? undefined : pathString(path), dest === undefined ? undefined : pathString(dest));
    }
    return r;
  };
  const outcome = (fn: () => unknown): Outcome => {
    try {
      return { ok: true, value: fn() };
    } catch (error) {
      return { ok: false, error };
    }
  };
  type HookInfo = { ah: AnyObject; id: number; trigger: number; resource: unknown };
  const asyncWrap = rt.binding('async_wrap');
  const kTotals = asyncWrap?.constants?.kTotals ?? 5;
  const asyncInit = (resource: unknown, type: string): HookInfo | null => {
    if (!asyncWrap || asyncWrap.async_hook_fields[kTotals] === 0) return null;
    const ah = rt.require('internal/async_hooks');
    const id = ah.newAsyncId();
    const trigger = ah.getDefaultTriggerAsyncId();
    ah.emitInit(id, type, trigger, resource);
    return { ah, id, trigger, resource };
  };
  const asyncRun = (hook: HookInfo | null, fn: () => void): void => {
    if (!hook) return fn();
    hook.ah.emitBefore(hook.id, hook.trigger, hook.resource);
    try {
      fn();
    } finally {
      hook.ah.emitAfter(hook.id);
      hook.ah.emitDestroy(hook.id);
    }
  };
  const validMode = (mode: unknown, max: number): number => {
    if (mode === undefined || mode === null) return 0;
    rt.require('internal/validators').validateInteger(mode, 'mode', 0, max);
    return mode as number;
  };

  /** Runs `fn` now for sync calls, or in the next pending phase for callbacks and promises. */
  const run = (req: unknown, fn: () => unknown): unknown => {
    if (req === undefined || req === null) return fn();
    if (req === kUsePromises) {
      const token = {};
      loop.addRequest(token, 'FSReqPromise');
      return new Promise((resolve, reject) =>
        loop.defer(() => {
          loop.removeRequest(token);
          const out = outcome(fn);
          if (out.ok) resolve(out.value);
          else reject(out.error);
        }),
      );
    }
    const r = req as FSReqCallback;
    const hook = asyncInit(r, 'FSREQCALLBACK');
    if (r instanceof FSReqCallback) r.arm();
    loop.addRequest(r, 'FSReqCallback');
    loop.defer(() =>
      asyncRun(hook, () => {
        loop.removeRequest(r);
        if (r instanceof FSReqCallback && r.finish()) {
          r.oncomplete!(rt.uvException(ECANCELED, 'fs'));
          return;
        }
        const out = outcome(fn);
        if (!out.ok) r.oncomplete!(out.error);
        else if (out.value === undefined) r.oncomplete!(null);
        else r.oncomplete!(null, out.value);
      }),
    );
    return undefined;
  };

  /**
   * An asynchronous read of a pipe, socket or terminal waits in the loop for
   * data, then reads: libuv blocks a thread of its pool there, not the loop.
   * It watches a duplicate, which leaves any stream on the descriptor alone.
   */
  const readWhenReady = (fd: number, req: unknown, fn: () => unknown): unknown => {
    if (req === undefined || req === null) return fn();
    const st = sys.call(K.fstat, fd) as KStat | number;
    const type = typeof st === 'object' ? st.mode & A.S_IFMT : A.S_IFREG;
    const dup = type === A.S_IFREG || type === A.S_IFDIR ? -1 : sys.n(K.dup, fd);
    if (dup < 0) return run(req, fn);
    const ready = (token: object, name: string, done: (out: Outcome) => void): void => {
      loop.ref();
      loop.addRequest(token, name);
      loop.watch(dup, A.EPOLLIN, () => {
        loop.watch(dup, 0, () => {});
        sys.call(K.close, dup);
        loop.removeRequest(token);
        loop.unref();
        done(outcome(fn));
      });
    };
    if (req === kUsePromises) {
      return new Promise((resolve, reject) => ready({}, 'FSReqPromise', (out) => (out.ok ? resolve(out.value) : reject(out.error))));
    }
    const r = req as AnyObject;
    ready(r, 'FSReqCallback', (out) => (out.ok ? r.oncomplete(null, out.value) : r.oncomplete(out.error)));
    return undefined;
  };

  const open = (path: unknown, flags: number, mode: number): number =>
    check(sys.n(K.openat, A.AT_FDCWD, pathString(path), flags | A.O_CLOEXEC, mode), 'open', path);
  const stat = (path: unknown, follow: boolean, syscall: string): KStat =>
    check(sys.call(K.fstatat, A.AT_FDCWD, pathString(path), follow ? 0 : A.AT_SYMLINK_NOFOLLOW), syscall, path);
  /** Reads into `buf` at `offset`; position < 0 (or null) reads at the current position. */
  const readInto = (fd: number, buf: Uint8Array, offset: number, length: number, position: number | bigint | null): number => {
    const pos = position === null || position === undefined || Number(position) < 0 ? -1 : Number(position);
    const r = pos < 0 ? sys.call(K.read, fd, length) : sys.call(K.pread, fd, length, pos);
    const data = check(r, 'read') as Uint8Array;
    buf.set(data, offset);
    let done = data.length;
    // A call carries at most MAX_IO_BYTES. read(2) of a regular file goes on to fill the buffer, and returns what
    // it has read when an error stops it there; a pipe, socket or terminal returns what it had.
    if (done === MAX_IO_BYTES && done < length) {
      const st = sys.call(K.fstat, fd) as KStat | number;
      if (typeof st === 'object' && (st.mode & A.S_IFMT) === A.S_IFREG) {
        const end = Math.min(length, MAX_RW_COUNT);
        while (done < end) {
          const want = Math.min(end - done, MAX_IO_BYTES);
          const next = (pos < 0 ? sys.call(K.read, fd, want) : sys.call(K.pread, fd, want, pos + done)) as Uint8Array | number;
          if (typeof next === 'number') break;
          buf.set(next, offset + done);
          done += next.length;
          if (next.length < want) break;
        }
      }
    }
    return done;
  };
  const writeFrom = (fd: number, data: Uint8Array, position: number | bigint | null): number => {
    const pos = position === null || position === undefined || Number(position) < 0 ? -1 : Number(position);
    let done = 0;
    while (done < data.length || data.length === 0) {
      const chunk = data.subarray(done, done + READ_CHUNK);
      const r = check(pos < 0 ? sys.n(K.write, fd, chunk) : sys.n(K.pwrite, fd, chunk, pos + done), 'write');
      done += r;
      if (r < chunk.length || data.length === 0) break;
    }
    return done;
  };
  const readAll = (fd: number): Uint8Array => {
    const chunks: Uint8Array[] = [];
    for (;;) {
      const d = check(sys.call(K.read, fd, READ_CHUNK), 'read') as Uint8Array;
      if (d.length === 0) break;
      chunks.push(d);
    }
    return concat(chunks);
  };
  const readFile = (path: unknown, flags: number): Uint8Array => {
    const fd = typeof path === 'number' ? path : open(path, flags, 0o666);
    try {
      return readAll(fd);
    } finally {
      if (typeof path !== 'number') sys.call(K.close, fd);
    }
  };
  const writeFile = (path: unknown, data: Uint8Array, flags: number, mode: number): void => {
    const fd = typeof path === 'number' ? path : open(path, flags, mode);
    try {
      // An empty write skips write(2) (matching Node's fast path, e.g. writeFileSync(-0, ''));
      // non-empty writes loop until all bytes are written so RLIMIT_FSIZE short writes hit EFBIG.
      let done = 0;
      while (done < data.length) {
        const chunk = data.subarray(done, done + READ_CHUNK);
        const r = check(sys.n(K.write, fd, chunk), 'write');
        if (r === 0) break;
        done += r;
      }
    } finally {
      if (typeof path !== 'number') sys.call(K.close, fd);
    }
  };
  const list = (path: unknown, syscall = 'scandir'): KDirent[] => {
    const fd = check(sys.n(K.openat, A.AT_FDCWD, pathString(path), A.O_RDONLY | A.O_DIRECTORY | A.O_CLOEXEC, 0), syscall, path);
    const out: KDirent[] = [];
    try {
      for (;;) {
        const batch = check(sys.call(K.getdents, fd, 65536), syscall, path) as KDirent[];
        if (batch.length === 0) break;
        for (const d of batch) if (d.name !== '.' && d.name !== '..') out.push(d);
      }
    } finally {
      sys.call(K.close, fd);
    }
    return out;
  };
  // A name's bytes, as libuv gives them: as they are in a Buffer, decoded (U+FFFD for what is not UTF-8) in a string.
  const name = (s: string, encoding: unknown): string | Uint8Array =>
    encoding === 'buffer'
      ? toBuffer(encodeOsBytes(s))
      : encoding && encoding !== 'utf8' && encoding !== 'utf-8'
        ? decodeBytes(encodeOsBytes(s), encodingNumber(encoding))
        : s.isWellFormed()
          ? s
          : utf8Decode(encodeOsBytes(s));
  const readdir = (path: unknown, encoding: unknown, withTypes: boolean): unknown => {
    const entries = list(path);
    const names = entries.map((d) => name(d.name, encoding));
    return withTypes ? [names, entries.map((d) => DT_TO_UV[d.type] ?? UV_DIRENT.UNKNOWN)] : names;
  };
  const joinSub = (base: string, rel: string): string =>
    !rel ? base : base.endsWith('/') ? `${base}${rel}` : `${base}/${rel}`;
  const readdirRecursive = (path: unknown, encoding: unknown, withTypes: boolean): unknown => {
    const names: unknown[] = [];
    const types: number[] = [];
    const counts: number[] = [];
    const dirs: unknown[] = [];
    const base = pathString(path);
    const queue: string[] = [''];
    for (let qi = 0; qi < queue.length; qi++) {
      const rel = queue[qi];
      const entries = list(joinSub(base, rel));
      if (withTypes) {
        dirs.push(name(rel, encoding));
        counts.push(entries.length);
      }
      for (const d of entries) {
        const p = rel ? `${rel}/${d.name}` : d.name;
        names.push(name(withTypes ? d.name : p, encoding));
        if (withTypes) types.push(DT_TO_UV[d.type] ?? UV_DIRENT.UNKNOWN);
        let isDir = d.type === A.DT_DIR;
        if (!isDir && (d.type === A.DT_LNK || d.type === A.DT_UNKNOWN)) {
          const st = sys.call(K.fstatat, A.AT_FDCWD, joinSub(base, p), 0);
          if (typeof st === 'object' && st !== null && ((st as unknown as KStat).mode & A.S_IFMT) === A.S_IFDIR) {
            isDir = true;
          }
        }
        if (isDir) queue.push(p);
      }
    }
    return withTypes ? [names, types, counts, dirs] : names;
  };
  const mkdirp = (path: string, mode: number): string | undefined => {
    const r = sys.n(K.mkdirat, A.AT_FDCWD, path, mode);
    if (r >= 0) return path;
    if (r === -17 /* EEXIST */) {
      const st = stat(path, true, 'mkdir');
      if ((st.mode & A.S_IFMT) !== A.S_IFDIR) check(-17 /* EEXIST */, 'mkdir', path);
      return undefined;
    }
    if (r !== -2 /* ENOENT */) check(r, 'mkdir', path);
    const parent = path.replace(/\/+[^/]*\/*$/, '') || '/';
    if (parent === path) check(r, 'mkdir', path);
    const first = mkdirp(parent, mode);
    // Try once more now that the parent exists (without recursing again if e.g. procfs still returns ENOENT).
    const r2 = sys.n(K.mkdirat, A.AT_FDCWD, path, mode);
    if (r2 >= 0) return first ?? path;
    if (r2 === -17 /* EEXIST */) {
      // The path itself may name the parent we just created (`a/..`).
      const st = stat(path, true, 'mkdir');
      if ((st.mode & A.S_IFMT) !== A.S_IFDIR) check(-17 /* EEXIST */, 'mkdir', path);
      return first;
    }
    check(r2, 'mkdir', path);
    return undefined;
  };
  const rm = (path: string, recursive: boolean): void => {
    const st = stat(path, false, 'rm');
    if ((st.mode & A.S_IFMT) === A.S_IFDIR) {
      if (!recursive) check(-21 /* EISDIR */, 'rm', path);
      for (const d of list(path)) rm(`${path}/${d.name}`, true);
      check(sys.n(K.unlinkat, A.AT_FDCWD, path, A.AT_REMOVEDIR), 'rmdir', path);
    } else {
      check(sys.n(K.unlinkat, A.AT_FDCWD, path, 0), 'rm', path);
    }
  };
  const copyFile = (src: unknown, dest: unknown, mode: number): void => {
    const st = check(sys.call(K.fstatat, A.AT_FDCWD, pathString(src), 0), 'copyfile', src, dest) as KStat;
    if (mode & COPYFILE_FICLONE_FORCE) check(UV_ENOTSUP, 'copyfile', src, dest);
    const sfd = check(sys.n(K.openat, A.AT_FDCWD, pathString(src), A.O_RDONLY | A.O_CLOEXEC, 0), 'copyfile', src, dest);
    let data: Uint8Array;
    try {
      const chunks: Uint8Array[] = [];
      for (;;) {
        const d = check(sys.call(K.read, sfd, READ_CHUNK), 'copyfile', src, dest) as Uint8Array;
        if (d.length === 0) break;
        chunks.push(d);
      }
      data = concat(chunks);
    } finally {
      sys.call(K.close, sfd);
    }
    const flags = A.O_WRONLY | A.O_CREAT | A.O_TRUNC | (mode & COPYFILE_EXCL ? A.O_EXCL : 0);
    const fd = check(sys.n(K.openat, A.AT_FDCWD, pathString(dest), flags | A.O_CLOEXEC, st.mode & 0o7777), 'copyfile', src, dest);
    try {
      let done = 0;
      while (done < data.length) {
        const chunk = data.subarray(done, done + READ_CHUNK);
        const r = check(sys.n(K.write, fd, chunk), 'copyfile', src, dest);
        if (r === 0) break;
        done += r;
      }
      sys.call(K.fchmod, fd, st.mode & 0o7777);
    } finally {
      sys.call(K.close, fd);
    }
  };
  const realpath = (path: unknown): string => check(realpathOf(sys, pathString(path)), 'realpath', path);
  const utimes = (path: unknown, atime: number, mtime: number, flags: number, syscall: string): void => {
    check(sys.n(K.utimensat, A.AT_FDCWD, pathString(path), [atime * 1000, 0, mtime * 1000, 0], flags), syscall, path);
  };

  // --- fs.cp / fs.cpSync bindings ------------------------------------------------------------

  const SPECIAL_FILE = Symbol('specialFile');
  const cpError = (codeName: string, info: AnyObject): Error => new (rt.require('internal/errors').codes[codeName])(info);
  const cpErrno = (): Record<string, number> => rt.binding('constants').os.errno;
  const areIdentical = (a: KStat, b: KStat): boolean => Boolean(b.ino && b.dev && b.ino === a.ino && b.dev === a.dev);
  const statOrNull = (p: string, follow: boolean, syscall: string): KStat | null => {
    const r = sys.call(K.fstatat, A.AT_FDCWD, p, follow ? 0 : A.AT_SYMLINK_NOFOLLOW);
    if (r === -2 /* ENOENT */) return null;
    return check(r, syscall, p) as KStat;
  };
  const isSrcSubdir = (src: string, dest: string): boolean => {
    const { resolve } = rt.require('path');
    const srcArr = (resolve(src) as string).split('/').filter(Boolean);
    const destArr = (resolve(dest) as string).split('/').filter(Boolean);
    return srcArr.every((part, i) => destArr[i] === part);
  };
  const checkParentPaths = (src: string, srcStat: KStat, dest: string): void => {
    const { dirname, parse, resolve } = rt.require('path');
    const srcParent = resolve(dirname(src));
    let cur = dest;
    for (;;) {
      const destParent = resolve(dirname(cur));
      if (destParent === srcParent || destParent === parse(destParent).root) return;
      const destStat = statOrNull(destParent, true, 'stat');
      if (!destStat) return;
      if (areIdentical(srcStat, destStat)) {
        throw cpError('ERR_FS_CP_EINVAL', {
          message: `cannot copy ${src} to a subdirectory of self ${cur}`,
          path: cur,
          syscall: 'cp',
          errno: cpErrno().EINVAL,
          code: 'EINVAL',
        });
      }
      cur = destParent;
    }
  };
  const cpCheckPaths = (src: unknown, dest: unknown, dereference: boolean, recursive: boolean): void => {
    const srcStr = pathString(src);
    const destStr = pathString(dest);
    const statSyscall = dereference ? 'stat' : 'lstat';
    const srcStat = stat(srcStr, dereference, statSyscall);
    const destStat = statOrNull(destStr, dereference, statSyscall);
    const srcType = srcStat.mode & A.S_IFMT;
    const srcIsDir = srcType === A.S_IFDIR;
    const destIsDir = destStat !== null && (destStat.mode & A.S_IFMT) === A.S_IFDIR;
    const en = cpErrno();
    if (destStat) {
      if (areIdentical(srcStat, destStat)) {
        throw cpError('ERR_FS_CP_EINVAL', {
          message: 'src and dest cannot be the same',
          path: destStr,
          syscall: 'cp',
          errno: en.EINVAL,
          code: 'EINVAL',
        });
      }
      if (srcIsDir && !destIsDir) {
        throw cpError('ERR_FS_CP_DIR_TO_NON_DIR', {
          message: `cannot overwrite non-directory ${destStr} with directory ${srcStr}`,
          path: destStr,
          syscall: 'cp',
          errno: en.EISDIR,
          code: 'EISDIR',
        });
      }
      if (!srcIsDir && destIsDir) {
        throw cpError('ERR_FS_CP_NON_DIR_TO_DIR', {
          message: `cannot overwrite directory ${destStr} with non-directory ${srcStr}`,
          path: destStr,
          syscall: 'cp',
          errno: en.ENOTDIR,
          code: 'ENOTDIR',
        });
      }
    }
    if (srcIsDir && isSrcSubdir(srcStr, destStr)) {
      throw cpError('ERR_FS_CP_EINVAL', {
        message: `cannot copy ${srcStr} to a subdirectory of self ${destStr}`,
        path: destStr,
        syscall: 'cp',
        errno: en.EINVAL,
        code: 'EINVAL',
      });
    }
    checkParentPaths(srcStr, srcStat, destStr);
    if (srcIsDir && !recursive) {
      throw cpError('ERR_FS_EISDIR', {
        message: `${srcStr} is a directory (not copied)`,
        path: srcStr,
        syscall: 'cp',
        errno: en.EISDIR,
        code: 'EISDIR',
      });
    }
    if (srcType === A.S_IFSOCK) {
      throw cpError('ERR_FS_CP_SOCKET', {
        message: `cannot copy a socket file: ${destStr}`,
        path: destStr,
        syscall: 'cp',
        errno: en.EINVAL,
        code: 'EINVAL',
      });
    }
    if (srcType === A.S_IFIFO) {
      throw cpError('ERR_FS_CP_FIFO_PIPE', {
        message: `cannot copy a FIFO pipe: ${destStr}`,
        path: destStr,
        syscall: 'cp',
        errno: en.EINVAL,
        code: 'EINVAL',
      });
    }
    if (srcType !== A.S_IFREG && srcType !== A.S_IFDIR && srcType !== A.S_IFLNK && srcType !== A.S_IFCHR && srcType !== A.S_IFBLK) {
      throw cpError('ERR_FS_CP_UNKNOWN', {
        message: `cannot copy an unknown file type: ${destStr}`,
        path: destStr,
        syscall: 'cp',
        errno: en.EINVAL,
        code: 'EINVAL',
      });
    }
    const { dirname } = rt.require('path');
    const destParent = dirname(destStr) as string;
    if (!statOrNull(destParent, true, 'stat')) mkdirp(destParent, 0o777);
  };
  const cpFinishFile = (srcStr: string, srcMode: number, destStr: string, preserveTimestamps: boolean): void => {
    const modeBits = srcMode & 0o7777;
    if (preserveTimestamps) {
      if ((modeBits & 0o200) === 0) check(sys.n(K.fchmodat, A.AT_FDCWD, destStr, modeBits | 0o200, 0), 'chmod', destStr);
      const updated = stat(srcStr, true, 'stat');
      check(sys.n(K.utimensat, A.AT_FDCWD, destStr, [updated.atime, 0, updated.mtime, 0], 0), 'utime', destStr);
    }
    check(sys.n(K.fchmodat, A.AT_FDCWD, destStr, modeBits, 0), 'chmod', destStr);
  };
  const cpOverrideFile = (src: unknown, dest: unknown, mode: unknown, preserveTimestamps: boolean): void => {
    const srcStr = pathString(src);
    const destStr = pathString(dest);
    const m = validMode(mode, COPYFILE_EXCL | COPYFILE_FICLONE | COPYFILE_FICLONE_FORCE);
    if (m & COPYFILE_FICLONE_FORCE) check(UV_ENOTSUP, 'copyfile', srcStr, destStr);
    const srcStat = stat(srcStr, true, 'stat');
    check(sys.n(K.unlinkat, A.AT_FDCWD, destStr, 0), 'unlink', destStr);
    copyFile(srcStr, destStr, m);
    cpFinishFile(srcStr, srcStat.mode, destStr, preserveTimestamps);
  };
  const cpLink = (destStat: KStat | null, srcStr: string, destStr: string, verbatimSymlinks: boolean): void => {
    const { dirname, isAbsolute, resolve } = rt.require('path');
    let target = check(sys.call(K.readlinkat, A.AT_FDCWD, srcStr), 'readlink', srcStr) as string;
    if (!verbatimSymlinks && !isAbsolute(target)) target = resolve(dirname(srcStr), target);
    if (!destStat) {
      check(sys.n(K.symlinkat, target, A.AT_FDCWD, destStr), 'symlink', target, destStr);
      return;
    }
    const rDest = sys.call(K.readlinkat, A.AT_FDCWD, destStr);
    if (rDest === -22 /* EINVAL */) {
      // Dest is not a symlink; symlinkat throws EEXIST as Node's onLink does.
      check(sys.n(K.symlinkat, target, A.AT_FDCWD, destStr), 'symlink', target, destStr);
      return;
    }
    let resolvedDest = check(rDest, 'readlink', destStr) as string;
    if (!isAbsolute(resolvedDest)) resolvedDest = resolve(dirname(destStr), resolvedDest);
    const srcTarget = statOrNull(srcStr, true, 'stat');
    const srcIsDir = srcTarget !== null && (srcTarget.mode & A.S_IFMT) === A.S_IFDIR;
    const en = cpErrno();
    if (srcIsDir && isSrcSubdir(target, resolvedDest)) {
      throw cpError('ERR_FS_CP_EINVAL', {
        message: `cannot copy ${target} to a subdirectory of self ${resolvedDest}`,
        path: destStr,
        syscall: 'cp',
        errno: en.EINVAL,
        code: 'EINVAL',
      });
    }
    const destTarget = statOrNull(destStr, true, 'stat');
    const destTargetIsDir = destTarget !== null && (destTarget.mode & A.S_IFMT) === A.S_IFDIR;
    if ((srcIsDir || destTargetIsDir) && isSrcSubdir(resolvedDest, target)) {
      throw cpError('ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY', {
        message: `cannot overwrite ${resolvedDest} with ${target}`,
        path: destStr,
        syscall: 'cp',
        errno: en.EINVAL,
        code: 'EINVAL',
      });
    }
    check(sys.n(K.unlinkat, A.AT_FDCWD, destStr, 0), 'unlink', destStr);
    check(sys.n(K.symlinkat, target, A.AT_FDCWD, destStr), 'symlink', target, destStr);
  };
  interface CpDirOpts {
    force: boolean;
    dereference: boolean;
    errorOnExist: boolean;
    verbatimSymlinks: boolean;
    preserveTimestamps: boolean;
    mode: number;
    rejectSpecial: boolean;
  }
  const cpDirLevel = (srcDir: string, destDir: string, createDir: boolean, srcDirMode: number | undefined, opts: CpDirOpts): void => {
    if (createDir) check(sys.n(K.mkdirat, A.AT_FDCWD, destDir, 0o700), 'mkdir', destDir);
    const statSyscall = opts.dereference ? 'stat' : 'lstat';
    const en = cpErrno();
    for (const d of list(srcDir)) {
      const srcItem = joinSub(srcDir, d.name);
      const destItem = joinSub(destDir, d.name);
      const sStat = stat(srcItem, opts.dereference, statSyscall);
      const dStat = statOrNull(destItem, opts.dereference, statSyscall);
      const sType = sStat.mode & A.S_IFMT;
      const sIsDir = sType === A.S_IFDIR;
      const dIsDir = dStat !== null && (dStat.mode & A.S_IFMT) === A.S_IFDIR;
      const isDerefLink = opts.dereference && d.type === A.DT_LNK;
      if (dStat) {
        if (areIdentical(sStat, dStat)) {
          throw cpError('ERR_FS_CP_EINVAL', {
            message: 'src and dest cannot be the same',
            path: destItem,
            syscall: 'cp',
            errno: en.EINVAL,
            code: 'EINVAL',
          });
        }
        if (sIsDir && !dIsDir) {
          if (isDerefLink) check(sys.n(K.mkdirat, A.AT_FDCWD, destItem, 0o700), 'mkdir', destItem);
          throw cpError('ERR_FS_CP_DIR_TO_NON_DIR', {
            message: `cannot overwrite non-directory ${destItem} with directory ${srcItem}`,
            path: destItem,
            syscall: 'cp',
            errno: en.EISDIR,
            code: 'EISDIR',
          });
        }
        if (!sIsDir && dIsDir && !isDerefLink) {
          throw cpError('ERR_FS_CP_NON_DIR_TO_DIR', {
            message: `cannot overwrite directory ${destItem} with non-directory ${srcItem}`,
            path: destItem,
            syscall: 'cp',
            errno: en.ENOTDIR,
            code: 'ENOTDIR',
          });
        }
      }
      if (sIsDir) {
        if (dStat) {
          if (opts.errorOnExist && !opts.force) {
            throw cpError('ERR_FS_CP_EEXIST', {
              message: `${destItem} already exists`,
              path: destItem,
              syscall: 'cp',
              errno: en.EEXIST,
              code: 'EEXIST',
            });
          }
          cpDirLevel(srcItem, destItem, false, undefined, opts);
        } else {
          cpDirLevel(srcItem, destItem, true, sStat.mode, opts);
        }
      } else if (sType === A.S_IFREG || sType === A.S_IFCHR || sType === A.S_IFBLK) {
        if (!dStat) {
          copyFile(srcItem, destItem, opts.mode);
          cpFinishFile(srcItem, sStat.mode, destItem, opts.preserveTimestamps);
        } else if (opts.force) {
          if (dIsDir) {
            rm(destItem, true);
            copyFile(srcItem, destItem, opts.mode);
            cpFinishFile(srcItem, sStat.mode, destItem, opts.preserveTimestamps);
          } else {
            cpOverrideFile(srcItem, destItem, opts.mode, opts.preserveTimestamps);
          }
        } else if (opts.errorOnExist) {
          throw cpError('ERR_FS_CP_EEXIST', {
            message: `${destItem} already exists`,
            path: destItem,
            syscall: 'cp',
            errno: en.EEXIST,
            code: 'EEXIST',
          });
        }
      } else if (sType === A.S_IFLNK) {
        cpLink(dStat, srcItem, destItem, opts.verbatimSymlinks);
      } else if (opts.rejectSpecial) {
        const kind = sType === A.S_IFSOCK ? 'socket' : sType === A.S_IFIFO ? 'fifo' : 'unknown';
        throw { [SPECIAL_FILE]: [kind, destItem] };
      }
    }
    if (opts.preserveTimestamps) {
      const updated = stat(srcDir, true, 'stat');
      check(sys.n(K.utimensat, A.AT_FDCWD, destDir, [updated.atime, 0, updated.mtime, 0], 0), 'utime', destDir);
    }
    if (srcDirMode !== undefined) {
      check(sys.n(K.fchmodat, A.AT_FDCWD, destDir, srcDirMode & 0o7777, 0), 'chmod', destDir);
    }
  };
  const cpSyncCopyDir = (
    src: unknown,
    dest: unknown,
    force: boolean,
    dereference: boolean,
    errorOnExist: boolean,
    verbatimSymlinks: boolean,
    preserveTimestamps: boolean,
  ): void => {
    const srcStr = pathString(src);
    const destStr = pathString(dest);
    const statSyscall = dereference ? 'stat' : 'lstat';
    const srcStat = stat(srcStr, dereference, statSyscall);
    const destStat = statOrNull(destStr, dereference, statSyscall);
    cpDirLevel(srcStr, destStr, !destStat, destStat ? undefined : srcStat.mode, {
      force,
      dereference,
      errorOnExist,
      verbatimSymlinks,
      preserveTimestamps,
      mode: 0,
      rejectSpecial: false,
    });
  };
  class CpDirJob {
    ondone: ((err: unknown, specialFile?: string, specialFilePath?: string) => void) | null = null;
    private readonly src: string;
    private readonly dest: string;
    private readonly opts: CpDirOpts;
    constructor(
      src: unknown,
      dest: unknown,
      force: boolean,
      dereference: boolean,
      errorOnExist: boolean,
      verbatimSymlinks: boolean,
      preserveTimestamps: boolean,
      mode: number,
    ) {
      this.src = pathString(src);
      this.dest = pathString(dest);
      this.opts = { force, dereference, errorOnExist, verbatimSymlinks, preserveTimestamps, mode: mode ?? 0, rejectSpecial: true };
    }
    run(): void {
      const hook = asyncInit(this, 'FSREQCALLBACK');
      loop.addRequest(this, 'FSReqCallback');
      loop.defer(() =>
        asyncRun(hook, () => {
          loop.removeRequest(this);
          try {
            const statSyscall = this.opts.dereference ? 'stat' : 'lstat';
            const srcStat = stat(this.src, this.opts.dereference, statSyscall);
            cpDirLevel(this.src, this.dest, true, srcStat.mode, this.opts);
            this.ondone!(null);
          } catch (err) {
            const special = (err as Record<symbol, [string, string]> | null)?.[SPECIAL_FILE];
            if (special) this.ondone!(null, special[0], special[1]);
            else this.ondone!(err);
          }
        }),
      );
    }
  }

  class FSReqCallback {
    oncomplete: ((err: unknown, value?: unknown) => void) | null = null;
    context: unknown;
    readonly bigint: boolean;
    private pending = false;
    private cancelled = false;
    constructor(bigint = false) {
      this.bigint = bigint;
    }
    arm(): void {
      this.pending = true;
      this.cancelled = false;
    }
    finish(): boolean {
      this.pending = false;
      return this.cancelled;
    }
    cancel(): void {
      if (this.pending) this.cancelled = true;
    }
  }

  class FileHandle {
    fd: number;
    /** Where a pipe reads it from and how much (http2's respondWithFD, through StreamPipe); -1: from the current position, to the end. */
    readonly offset: number;
    readonly length: number;
    constructor(fd: number, offset = -1, length = -1) {
      this.fd = fd;
      this.offset = offset;
      this.length = length;
    }
    getAsyncId(): number {
      return -1;
    }
    close(): Promise<void> {
      const fd = this.fd;
      this.fd = -1;
      return run(kUsePromises, () => {
        check(sys.n(K.close, fd), 'close');
      }) as Promise<void>;
    }
    closeSync(): void {
      const fd = this.fd;
      this.fd = -1;
      check(sys.n(K.close, fd), 'close');
    }
    releaseFD(): number {
      const fd = this.fd;
      this.fd = -1;
      return fd;
    }
    /** To another thread of the program, which has the same descriptors. */
    [NATIVE_TRANSFER](): NativeTransfer {
      const fd = this.fd;
      return {
        binding: 'fs',
        ctor: 'FileHandle',
        args: [fd],
        fds: fd >= 0 ? [fd] : undefined,
        commit: () => {
          this.releaseFD();
        },
      };
    }
  }

  const isBig = (req: unknown, flag: unknown): boolean => !!flag || (req instanceof FSReqCallback && req.bigint);

  const binding: Binding = {
    kFsStatsFieldsNumber,
    kUsePromises,
    statValues: new Float64Array(kFsStatsFieldsNumber * 2),
    bigintStatValues: new BigInt64Array(kFsStatsFieldsNumber * 2),
    statFsValues: new Float64Array(8),
    bigintStatFsValues: new BigInt64Array(8),
    FSReqCallback,
    FileHandle,
    access: (path: unknown, mode: unknown, req?: unknown) => {
      const m = validMode(mode, A.R_OK | A.W_OK | A.X_OK);
      return run(req, () => {
        check(sys.n(K.faccessat, A.AT_FDCWD, pathString(path), m, 0), 'access', path);
      });
    },
    existsSync: (path: unknown) => sys.n(K.faccessat, A.AT_FDCWD, pathString(path), A.F_OK, 0) >= 0,
    open: (path: unknown, flags: number, mode: number, req?: unknown) =>
      run(req, () => {
        const fd = open(path, flags, mode);
        if (rt.unmanagedFds) {
          if (rt.unmanagedFds.has(fd)) rt.process.emitWarning(`File descriptor ${fd} opened in unmanaged mode twice`);
          rt.unmanagedFds.add(fd);
        }
        return fd;
      }),
    openFileHandle: (path: unknown, flags: number, mode: number, req?: unknown) =>
      run(req, () => new FileHandle(open(path, flags, mode))),
    close: (fd: number, req?: unknown) =>
      run(req, () => {
        if (rt.unmanagedFds && !rt.unmanagedFds.delete(fd)) {
          rt.process.emitWarning(`File descriptor ${fd} closed but not opened in unmanaged mode`);
        }
        check(sys.n(K.close, fd), 'close');
      }),
    read: (fd: number, buf: ArrayBufferView, offset: number, length: number, position: number | bigint | null, req?: unknown) =>
      readWhenReady(fd, req, () => readInto(fd, bytes(buf), offset, length, position)),
    readBuffers: (fd: number, bufs: ArrayBufferView[], position: number | null, req?: unknown) =>
      run(req, () => {
        let total = 0;
        for (const b of bufs.map(bytes)) {
          const n = readInto(fd, b, 0, b.length, position === null || position < 0 ? null : position + total);
          total += n;
          if (n < b.length) break;
        }
        return total;
      }),
    writeBuffer: (fd: number, buf: ArrayBufferView, offset: number, length: number, position: number | null, req?: unknown) =>
      run(req, () => writeFrom(fd, bytes(buf).subarray(offset, offset + length), position)),
    writeBuffers: (fd: number, bufs: ArrayBufferView[], position: number | null, req?: unknown) =>
      run(req, () => writeFrom(fd, concat(bufs.map(bytes)), position)),
    writeString: (fd: number, s: string, position: number | null, encoding: string, req?: unknown) =>
      run(req, () => writeFrom(fd, encodeString(s, encodingNumber(encoding)), position)),
    readFileUtf8: (path: unknown, flags: number) => utf8Decode(readFile(path, flags)),
    writeFileUtf8: (path: unknown, data: string, flags: number, mode: number) => writeFile(path, utf8Encode(data), flags, mode),
    ReadFileJob: class ReadFileJob {
      ondone: ((err: unknown, buffer?: Uint8Array, fd?: number, size?: number, closeErr?: unknown) => void) | null = null;
      context: unknown;
      private readonly flags: number;
      private readonly chunkSize: number;
      constructor(_path: unknown, flags: number, chunkSize = READ_CHUNK) {
        this.flags = flags;
        this.chunkSize = chunkSize;
      }
      run(path: unknown): unknown {
        const p = pathString(path);
        const hook = asyncInit(this, 'FSREQCALLBACK');
        loop.addRequest(this, 'FSReqCallback');
        loop.defer(() =>
          asyncRun(hook, () => {
            loop.removeRequest(this);
            let fd = -1;
            try {
              fd = open(p, this.flags, 0o666);
              const st = check(sys.call(K.fstat, fd), 'fstat') as KStat;
              const type = st.mode & A.S_IFMT;
              // Larger regular files (and non-regular streams like pipes/TTYs) hand back the open fd for chunked reading.
              if ((type === A.S_IFREG && st.size > this.chunkSize) || type === A.S_IFIFO || type === A.S_IFCHR || type === A.S_IFSOCK) {
                const handoff = fd;
                fd = -1;
                rt.unmanagedFds?.add(handoff);
                this.ondone!.call(this, null, undefined, handoff, type === A.S_IFREG ? st.size : 0);
                return;
              }
              const data = toBuffer(readAll(fd));
              const closeR = sys.n(K.close, fd);
              fd = -1;
              const closeErr = closeR < 0 ? rt.uvException(closeR, 'close') : undefined;
              this.ondone!.call(this, null, data, -1, data.length, closeErr);
            } catch (err) {
              if (fd >= 0) sys.call(K.close, fd);
              this.ondone!.call(this, err);
            }
          }),
        );
        return undefined;
      }
    },
    WriteFileJob: class WriteFileJob {
      ondone: ((err: unknown) => void) | null = null;
      private readonly args: [number, number, Uint8Array];
      constructor(_path: unknown, flags: number, mode: number, data: ArrayBufferView | string) {
        this.args = [flags, mode, typeof data === 'string' ? utf8Encode(data) : bytes(data).slice()];
      }
      run(path: unknown): unknown {
        const p = pathString(path);
        const [flags, mode, data] = this.args;
        const hook = asyncInit(this, 'FSREQCALLBACK');
        loop.addRequest(this, 'FSReqCallback');
        loop.defer(() =>
          asyncRun(hook, () => {
            loop.removeRequest(this);
            const out = outcome(() => writeFile(p, data, flags, mode));
            this.ondone!(out.ok ? null : out.error);
          }),
        );
        return undefined;
      }
    },
    stat: (path: unknown, bigint: boolean, req?: unknown, throwIfNoEntry = true) =>
      run(req, () => {
        const r = sys.call(K.fstatat, A.AT_FDCWD, pathString(path), 0);
        if (r === -2 && !throwIfNoEntry) return undefined;
        return statArray(check(r, 'stat', path), isBig(req, bigint));
      }),
    lstat: (path: unknown, bigint: boolean, req?: unknown, throwIfNoEntry = true) =>
      run(req, () => {
        const r = sys.call(K.fstatat, A.AT_FDCWD, pathString(path), A.AT_SYMLINK_NOFOLLOW);
        if (r === -2 && !throwIfNoEntry) return undefined;
        return statArray(check(r, 'lstat', path), isBig(req, bigint));
      }),
    fstat: (fd: number, bigint: boolean, req?: unknown, shouldNotThrow = false) =>
      run(req, () => {
        const r = sys.call(K.fstat, fd);
        if (typeof r === 'number' && shouldNotThrow) return undefined;
        return statArray(check(r, 'fstat'), isBig(req, bigint));
      }),
    statfs: (path: unknown, bigint: boolean, req?: unknown) =>
      run(req, () => {
        const s = check(sys.call(K.statfs, pathString(path)), 'statfs', path) as AnyObject;
        const v = [s.type, s.bsize, s.frsize ?? s.bsize, s.blocks, s.bfree, s.bavail, s.files, s.ffree].map((x) => Number(x ?? 0));
        return isBig(req, bigint) ? BigInt64Array.from(v.map(BigInt)) : Float64Array.from(v);
      }),
    internalModuleStat: (...args: unknown[]) => {
      const path = args[args.length - 1];
      const r = sys.call(K.fstatat, A.AT_FDCWD, pathString(path), 0);
      if (typeof r === 'number') return r;
      return ((r as unknown as KStat).mode & A.S_IFMT) === A.S_IFDIR ? 1 : 0;
    },
    readdir: (path: unknown, encoding: unknown, withTypes: boolean, req?: unknown) =>
      run(req, () => readdir(path, encoding, withTypes)),
    readdirRecursive: (path: unknown, encoding: unknown, withTypes: boolean, req?: unknown) =>
      run(req, () => readdirRecursive(path, encoding, withTypes)),
    mkdir: (path: unknown, mode: number, recursive: boolean, req?: unknown) =>
      run(req, () => {
        if (recursive) return mkdirp(pathString(path), mode);
        check(sys.n(K.mkdirat, A.AT_FDCWD, pathString(path), mode), 'mkdir', path);
        return undefined;
      }),
    mkdtemp: (prefix: unknown, encoding: unknown, req?: unknown) =>
      run(req, () => {
        const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        for (;;) {
          const rnd = rt.host.getRandomValues(new Uint8Array(6));
          const path = pathString(prefix) + Array.from(rnd, (b) => chars[b % chars.length]).join('');
          const r = sys.n(K.mkdirat, A.AT_FDCWD, path, 0o700);
          if (r === -17) continue;
          check(r, 'mkdtemp', prefix);
          return name(path, encoding);
        }
      }),
    rmdir: (path: unknown, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.unlinkat, A.AT_FDCWD, pathString(path), A.AT_REMOVEDIR), 'rmdir', path);
      }),
    // As std::filesystem::remove_all: nothing to remove is not an error (lib checked `force`).
    rmSync: (path: unknown, _maxRetries: number, recursive: boolean) => {
      if (sys.n(K.faccessat, A.AT_FDCWD, pathString(path), A.F_OK, A.AT_SYMLINK_NOFOLLOW) === -2) return;
      rm(pathString(path), recursive);
    },
    unlink: (path: unknown, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.unlinkat, A.AT_FDCWD, pathString(path), 0), 'unlink', path);
      }),
    rename: (from: unknown, to: unknown, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.renameat, A.AT_FDCWD, pathString(from), A.AT_FDCWD, pathString(to), 0), 'rename', from, to);
      }),
    link: (from: unknown, to: unknown, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.linkat, A.AT_FDCWD, pathString(from), A.AT_FDCWD, pathString(to), 0), 'link', from, to);
      }),
    symlink: (target: unknown, path: unknown, _flags: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.symlinkat, pathString(target), A.AT_FDCWD, pathString(path)), 'symlink', target, path);
      }),
    readlink: (path: unknown, encoding: unknown, req?: unknown) =>
      run(req, () => name(check(sys.call(K.readlinkat, A.AT_FDCWD, pathString(path)), 'readlink', path) as string, encoding)),
    realpath: (path: unknown, encoding: unknown, req?: unknown) => run(req, () => name(realpath(path), encoding)),
    copyFile: (src: unknown, dest: unknown, mode: unknown, req?: unknown) => {
      const m = validMode(mode, COPYFILE_EXCL | COPYFILE_FICLONE | COPYFILE_FICLONE_FORCE);
      return run(req, () => copyFile(src, dest, m));
    },
    cpSyncCheckPaths: cpCheckPaths,
    cpSyncOverrideFile: cpOverrideFile,
    cpSyncCopyDir,
    CpDirJob,
    ftruncate: (fd: number, len: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.ftruncate, fd, Number(len)), 'ftruncate');
      }),
    fsync: (fd: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.fsync, fd), 'fsync');
      }),
    fdatasync: (fd: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.fsync, fd), 'fdatasync');
      }),
    chmod: (path: unknown, mode: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.fchmodat, A.AT_FDCWD, pathString(path), mode, 0), 'chmod', path);
      }),
    fchmod: (fd: number, mode: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.fchmod, fd, mode), 'fchmod');
      }),
    chown: (path: unknown, uid: number, gid: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.fchownat, A.AT_FDCWD, pathString(path), uid, gid, 0), 'chown', path);
      }),
    lchown: (path: unknown, uid: number, gid: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.fchownat, A.AT_FDCWD, pathString(path), uid, gid, A.AT_SYMLINK_NOFOLLOW), 'lchown', path);
      }),
    fchown: (fd: number, uid: number, gid: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.fchown, fd, uid, gid), 'fchown');
      }),
    utimes: (path: unknown, atime: number, mtime: number, req?: unknown) =>
      run(req, () => utimes(path, atime, mtime, 0, 'utime')),
    lutimes: (path: unknown, atime: number, mtime: number, req?: unknown) =>
      run(req, () => utimes(path, atime, mtime, A.AT_SYMLINK_NOFOLLOW, 'lutime')),
    futimes: (fd: number, atime: number, mtime: number, req?: unknown) =>
      run(req, () => {
        check(sys.n(K.utimensat, fd, null, [atime * 1000, 0, mtime * 1000, 0], 0), 'futime');
      }),
    // The entry of a package without "exports", as an index into lib's legacyMainResolveExtensions
    // (node_file.cc, LegacyMainResolve): 0-6 follow "main", 7-9 are <package>/index.*.
    legacyMainResolve: (pkgPath: unknown, main: unknown, base: unknown) => {
      const isFile = (path: string): boolean => {
        const st = sys.call(K.fstatat, A.AT_FDCWD, path, 0);
        return typeof st !== 'number' && ((st as unknown as KStat).mode & A.S_IFMT) !== A.S_IFDIR;
      };
      const dir = pathString(pkgPath);
      const byMain = typeof main === 'string' ? resolvePath(dir, main) : null;
      const byIndex = resolvePath(dir, 'index');
      const found = MAIN_SUFFIXES.findIndex((suffix, i) => (i < 7 ? byMain !== null && isFile(byMain + suffix) : isFile(byIndex + suffix)));
      if (found >= 0) return found;
      const from = typeof base === 'string' && base.startsWith('file://') ? decodeURIComponent(base.slice(7)) : String(base);
      throw Object.assign(new Error(`Cannot find package '${byMain ?? `${byIndex}.js`}' imported from ${from}`), { code: 'ERR_MODULE_NOT_FOUND' });
    },
    getFormatOfExtensionlessFile: (path: unknown) => {
      const fd = sys.n(K.openat, A.AT_FDCWD, pathString(path), A.O_RDONLY | A.O_CLOEXEC, 0);
      if (fd < 0) return 0;
      const head = sys.call(K.pread, fd, 4, 0);
      sys.call(K.close, fd);
      return head instanceof Uint8Array && head[0] === 0 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d ? 1 : 0;
    },
    StatWatcher: createStatWatcher(rt),
  };
  // The C++ binding validates descriptors itself (GetValidatedFd): the same errors as validateInt32.
  for (const name of FD_FIRST) {
    const op = binding[name];
    binding[name] = (fd: unknown, ...rest: unknown[]) => {
      rt.require('internal/validators').validateInt32(fd, 'fd', 0);
      return op(fd, ...rest);
    };
  }
  return binding;
}

/** Operations whose first argument is a file descriptor. */
const FD_FIRST = ['close', 'read', 'readBuffers', 'writeBuffer', 'writeBuffers', 'writeString', 'fstat', 'ftruncate', 'fsync', 'fdatasync', 'fchmod', 'fchown', 'futimes'];

/** Compares two stat arrays as libuv's statbuf_eq() does (ignoring atime fields 10 and 11). */
function sameStat(a: Float64Array | BigInt64Array, b: Float64Array | BigInt64Array): boolean {
  for (let i = 0; i < kFsStatsFieldsNumber; i++) {
    if (i === 10 || i === 11) continue;
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** fs.watchFile(): polls stat() on a timer, as libuv's uv_fs_poll does. */
function createStatWatcher(rt: Runtime) {
  return class StatWatcher {
    onchange: ((status: number, stats: Float64Array | BigInt64Array) => void) | null = null;
    private timer: AnyObject | null = null;
    private readonly bigint: boolean;
    private refed = true;
    private closed = false;
    /** 0 before the first poll, 1 after a successful stat, negative errno after an error. */
    private busyPolling = 0;
    private prev: Float64Array | BigInt64Array;
    constructor(bigint: boolean) {
      this.bigint = bigint;
      this.prev = this.zeros();
    }
    private zeros(): Float64Array | BigInt64Array {
      return this.bigint ? new BigInt64Array(kFsStatsFieldsNumber) : new Float64Array(kFsStatsFieldsNumber);
    }
    private pair(cur: Float64Array | BigInt64Array, prev: Float64Array | BigInt64Array): Float64Array | BigInt64Array {
      const both = this.bigint ? new BigInt64Array(2 * kFsStatsFieldsNumber) : new Float64Array(2 * kFsStatsFieldsNumber);
      both.set(cur as never);
      both.set(prev as never, kFsStatsFieldsNumber);
      return both;
    }
    getAsyncId(): number {
      return -1;
    }
    start(path: string, interval: number): number {
      const { setTimeout } = rt.require('timers');
      const poll = (): void => {
        this.timer = null;
        if (this.closed) return;
        const r = rt.sys.call(K.fstatat, A.AT_FDCWD, path, 0);
        if (typeof r === 'number' && r < 0) {
          if (this.busyPolling !== r) {
            this.busyPolling = r;
            const z = this.zeros();
            const prev = this.prev;
            this.prev = z;
            this.onchange?.(r, this.pair(z, prev));
          }
        } else {
          const cur = statArray(r as unknown as KStat, this.bigint);
          if (this.busyPolling === 0) {
            this.busyPolling = 1;
            this.prev = cur;
          } else if (this.busyPolling < 0 || !sameStat(cur, this.prev)) {
            this.busyPolling = 1;
            const prev = this.prev;
            this.prev = cur;
            this.onchange?.(0, this.pair(cur, prev));
          }
        }
        if (!this.closed) {
          this.timer = setTimeout(poll, interval);
          if (!this.refed) this.timer!.unref();
        }
      };
      this.timer = setTimeout(poll, 0);
      if (!this.refed) this.timer!.unref();
      return 0;
    }
    close(): void {
      this.closed = true;
      if (this.timer) rt.require('timers').clearTimeout(this.timer);
      this.timer = null;
    }
    ref(): void {
      this.refed = true;
      this.timer?.ref();
    }
    unref(): void {
      this.refed = false;
      this.timer?.unref();
    }
  };
}

export function createFsDirBinding(rt: Runtime): Binding {
  const fs = rt.binding('fs');
  class DirHandle {
    private entries: [string[], number[]];
    private at = 0;
    constructor(entries: [string[], number[]]) {
      this.entries = entries;
    }
    read(_encoding: unknown, bufferSize: number, req?: unknown): unknown {
      const out: unknown[] = [];
      const [names, types] = this.entries;
      while (this.at < names.length && out.length < 2 * Math.max(1, bufferSize)) {
        out.push(names[this.at], types[this.at]);
        this.at++;
      }
      const value = out.length ? out : null;
      return req ? deliver(rt, req, value, fs.kUsePromises) : value;
    }
    close(req?: unknown): unknown {
      return req ? deliver(rt, req, undefined, fs.kUsePromises) : undefined;
    }
  }
  const opendir = (path: unknown, encoding: unknown, req?: unknown): unknown => {
    if (!req) return new DirHandle(fs.readdir(path, encoding, true));
    try {
      return deliver(rt, req, new DirHandle(fs.readdir(path, encoding, true)), fs.kUsePromises);
    } catch (err) {
      return deliver(rt, req, undefined, fs.kUsePromises, err);
    }
  };
  return { opendir, opendirSync: (path: unknown) => opendir(path, 'utf8') };
}

/** Reports a finished operation to a request (callback or promise) in the next pending phase. */
function deliver(rt: Runtime, req: unknown, value: unknown, kUsePromises: symbol, error?: unknown): unknown {
  if (req === kUsePromises) {
    return new Promise((resolve, reject) => rt.loop.defer(() => (error ? reject(error) : resolve(value))));
  }
  rt.loop.defer(() => (error ? (req as AnyObject).oncomplete(error) : (req as AnyObject).oncomplete(null, value)));
  return undefined;
}

/** What libuv's uv_fs_event watches on Linux; IN_ATTRIB and IN_MODIFY are 'change', the rest 'rename'. */
const FS_EVENT_MASK =
  A.IN_ATTRIB | A.IN_CREATE | A.IN_MODIFY | A.IN_DELETE | A.IN_DELETE_SELF | A.IN_MOVE_SELF | A.IN_MOVED_FROM | A.IN_MOVED_TO;

/** fs.watch(): one shared inotify descriptor per loop (as libuv's uv_fs_event), dispatching by watch descriptor. */
export function createFsEventBinding(rt: Runtime): Binding {
  let inotifyFd = -1;
  let inotifyGen = 0;
  const byWd = new Map<number, Set<FSEvent>>();

  const closeSharedIfUnused = (): void => {
    if (byWd.size > 0 || inotifyFd < 0) return;
    rt.loop.watch(inotifyFd, 0, () => {});
    rt.sys.call(K.close, inotifyFd);
    inotifyFd = -1;
    inotifyGen++;
  };

  const drain = (): void => {
    for (;;) {
      if (inotifyFd < 0) return;
      const gen = inotifyGen;
      const r = rt.sys.call(K.read, inotifyFd, 64 * 1024);
      if (!(r instanceof Uint8Array) || r.length === 0) return;
      const view = new DataView(r.buffer, r.byteOffset, r.byteLength);
      for (let p = 0; p < r.length; ) {
        const wd = view.getInt32(p, true);
        const mask = view.getUint32(p + 4, true);
        const len = view.getUint32(p + 12, true);
        const raw = r.subarray(p + 16, p + 16 + len);
        const end = raw.indexOf(0);
        const eventName = len > 0 ? raw.subarray(0, end < 0 ? len : end) : null;
        p += 16 + len;
        if (mask & A.IN_IGNORED) continue;
        const watchers = byWd.get(wd);
        if (!watchers || watchers.size === 0) continue;
        const eventType = mask & ~(A.IN_ATTRIB | A.IN_MODIFY) ? 'rename' : 'change';
        // Snapshot: a callback may close this or another watcher on the same wd.
        for (const w of [...watchers]) {
          if (w.wd !== wd) continue;
          w.deliver(eventType, eventName);
          // A callback may close the last watcher (closing inotifyFd) and open a new one whose wd restarts at 1.
          if (inotifyGen !== gen) return;
        }
      }
    }
  };

  class FSEvent extends HandleWrap {
    onchange: ((status: number, eventType: string, filename: unknown) => void) | null = null;
    wd = -1;
    private name = '';
    private encoding = 'utf8';
    private frame: unknown = undefined;

    constructor() {
      super(rt, PROVIDER.FSEVENTWRAP, false);
    }

    get initialized(): boolean {
      return this.wd >= 0;
    }

    /** Recursive watches are lib's job on Linux (internal/fs/recursive_watch.js), as with libuv. */
    start(filename: unknown, persistent: boolean, _recursive: boolean, encoding: string): number {
      const path = typeof filename === 'string' ? filename : utf8Decode(bytes(filename as ArrayBufferView));
      if (inotifyFd < 0) {
        const fd = rt.sys.n(K.inotify_init1, A.IN_NONBLOCK | A.IN_CLOEXEC);
        if (fd < 0) return fd;
        inotifyFd = fd;
        withFrame(undefined, () => rt.loop.watch(inotifyFd, A.EPOLLIN, drain));
      }
      const wd = rt.sys.n(K.inotify_add_watch, inotifyFd, path, FS_EVENT_MASK);
      if (wd < 0) {
        closeSharedIfUnused();
        return wd;
      }
      this.wd = wd;
      this.name = path.slice(path.lastIndexOf('/') + 1);
      this.encoding = encoding;
      this.frame = currentFrame();
      let set = byWd.get(wd);
      if (!set) byWd.set(wd, (set = new Set()));
      set.add(this);
      this.markInitialized();
      this.setActive(true);
      if (!persistent) this.unref();
      return 0;
    }

    deliver(eventType: string, eventName: Uint8Array | null): void {
      const name = eventName ?? utf8Encode(this.name);
      const filename = this.encoding === 'buffer' ? rt.require('buffer').Buffer.from(name) : decodeBytes(name, encodingNumber(this.encoding));
      withFrame(this.frame, () => rt.call(() => this.onchange?.(0, eventType, filename)));
    }

    protected release(): void {
      if (this.wd < 0) return;
      const wd = this.wd;
      this.wd = -1;
      const set = byWd.get(wd);
      if (set) {
        set.delete(this);
        if (set.size === 0) {
          byWd.delete(wd);
          if (inotifyFd >= 0) rt.sys.call(K.inotify_rm_watch, inotifyFd, wd);
        }
      }
      closeSharedIfUnused();
    }
  }
  return { FSEvent };
}
