// WASI preview1 programs run by the kernel itself (src/runtime/wasi.ts over
// src/shared/wasi.ts): executable .wasm files that a shell starts like any
// other program. The programs here are assembled from text (wasi-wat.ts);
// Node's own WASI test programs, run the same way, are in
// nodejs-wasi.test.ts.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import type { Process } from '../../src/kernel/task.ts';
import { AT_FDCWD, F_SETPIPE_SZ, RLIMIT_NOFILE } from '../../src/shared/abi.ts';
import { MAX_IO_BYTES } from '../../src/shared/channel.ts';
import { E } from '../../src/shared/errno.ts';
import { K } from '../../src/shared/kcalls.ts';
import { RIGHTS_ALL } from '../../src/shared/wasi.ts';
import * as W from '../../src/shared/wasi-types/errno.ts';
import * as R from '../../src/shared/wasi-types/rights.ts';
import { boot, hasApp, type TestKernel } from './helpers.ts';
import { BUF, CAT, HELLO, SPIN, SPLIT, UNTIL, bump, splitSum, wasi, wat, type Helpers } from './wasi-wat.ts';

const SIGINT = 2;
const SIGKILL = 9;
const SIGSEGV = 11;
const SIGTERM = 15;
const SIGCONT = 18;
const SIGSTOP = 19;
const SIGILL = 4;

/** path_open(dir, path) with these oflags (1 CREAT, 2 DIRECTORY, 4 EXCL, 8 TRUNC) and rights; the descriptor goes to address 16. */
const open = (h: Helpers, dir: number, path: string, oflags = 0, rights = 2, lookup = 1): string =>
  `(call $path_open (i32.const ${dir}) (i32.const ${lookup}) ${h.s(path)} (i32.const ${oflags}) (i64.const ${rights}) (i64.const 0) (i32.const 0) (i32.const 16))`;

/** The rights Rust's std asks for a directory it opens to read (OpenOptions::rights_base), and rights only to look. */
const RUST_DIR =
  R.FD_READ | R.FD_READDIR | R.FD_ADVISE | R.FD_FDSTAT_SET_FLAGS | R.FD_FILESTAT_GET | R.FD_FILESTAT_SET_TIMES | R.FD_SEEK |
  R.FD_SYNC | R.FD_TELL | R.PATH_CREATE_DIRECTORY | R.PATH_CREATE_FILE | R.PATH_FILESTAT_GET | R.PATH_LINK_SOURCE |
  R.PATH_LINK_TARGET | R.PATH_OPEN | R.PATH_READLINK | R.PATH_REMOVE_DIRECTORY | R.PATH_RENAME_SOURCE |
  R.PATH_RENAME_TARGET | R.PATH_SYMLINK | R.PATH_UNLINK_FILE | R.POLL_FD_READWRITE;
const LOOK = R.PATH_OPEN | R.FD_READDIR | R.PATH_FILESTAT_GET;

/** $cat (dir, path, len): the contents of the file a path leads to and a newline, or "!" and the errno of opening it. */
const CAT_PATH = `
  (func $cat (param $dir i32) (param $ptr i32) (param $len i32) (local $e i32)
    (local.set $e (call $path_open (local.get $dir) (i32.const 1) (local.get $ptr) (local.get $len) (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 16)))
    (if (local.get $e)
      (then (i32.store8 (i32.const 32) (i32.const 33)) (call $out (i32.const 32) (i32.const 1)) (call $num (local.get $e)))
      (else
        (i32.store (i32.const 24) (i32.const ${BUF}))
        (i32.store (i32.const 28) (i32.const 4096))
        (call $ok (call $fd_read (i32.load (i32.const 16)) (i32.const 24) (i32.const 1) (i32.const 20)))
        (i32.store8 (i32.add (i32.const ${BUF}) (i32.load (i32.const 20))) (i32.const 10))
        (call $out (i32.const ${BUF}) (i32.add (i32.load (i32.const 20)) (i32.const 1)))
        (call $ok (call $fd_close (i32.load (i32.const 16)))))))`;

/** A WALI program that opens /work/note.txt `opens` times (descriptors 3 and up) and then becomes `program`. */
const handover = (opens: number, program: string): Uint8Array => {
  const data = (at: number, text: string): string => `(data (i32.const ${at}) "${text}\\00")`;
  return wat(`(module
    (import "wali" "SYS_open" (func $open (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_execve" (func $execve (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
    (memory (export "memory") 1)
    ${data(64, '/work/note.txt')} ${data(128, program)}
    (data (i32.const 192) "\\80\\00\\00\\00\\00\\00\\00\\00")
    (func (export "_start")
      ${'(drop (call $open (i32.const 64) (i32.const 0) (i32.const 0)))'.repeat(opens)}
      (drop (call $execve (i32.const 128) (i32.const 192) (i32.const 196)))
      (drop (call $exit (i32.const 99)))))`);
};

/** A subscription of poll_oneoff at `at`: a relative monotonic clock of `ms`, or (no `ms`) descriptor `fd` readable (type 1) or writable (2). */
const subscription = (at: number, userdata: number, what: { ms: number } | { fd: number; type: 1 | 2 }): string =>
  `(i64.store (i32.const ${at}) (i64.const ${userdata}))` +
  ('ms' in what
    ? `(i32.store8 (i32.const ${at + 8}) (i32.const 0)) (i32.store (i32.const ${at + 16}) (i32.const 1)) (i64.store (i32.const ${at + 24}) (i64.const ${what.ms * 1_000_000})) (i32.store16 (i32.const ${at + 40}) (i32.const 0))`
    : `(i32.store8 (i32.const ${at + 8}) (i32.const ${what.type})) (i32.store (i32.const ${at + 16}) (i32.const ${what.fd}))`);

describe('WASI programs run by the kernel', () => {
  let t: TestKernel;
  const install = (name: string, program: Uint8Array): void => t.kernel.writeFile(`/bin/${name}`, program, 0o755);
  const sh = (script: string, opts: { stdin?: string; cwd?: string; env?: Record<string, string> } = {}) => t.exec(['/bin/sh', '-c', script], opts);
  /** Starts a program with its stdout collected, to signal it while it runs. */
  const start = async (argv: string[], opts: { cwd?: string } = {}): Promise<{ proc: Process; out: () => string; status: Promise<number> }> => {
    let out = '';
    const proc = await t.kernel.spawn({ path: `/bin/${argv[0]}`, argv, env: {}, cwd: opts.cwd, stdout: (d) => (out += new TextDecoder().decode(d)), stderr: () => {} });
    return { proc, out: () => out, status: t.kernel.waitExit(proc) };
  };
  const until = async (what: string, test: () => boolean): Promise<void> => {
    for (const deadline = performance.now() + 10000; !test(); ) {
      assert.ok(performance.now() < deadline, `timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  before(() => {
    t = boot();
    install('hello.wasm', HELLO(7));
    install('cat.wasm', CAT());
    install('spin.wasm', SPIN());
    // Prints "." every 10 ms.
    install(
      'ticker.wasm',
      wasi((h) => `(loop $tick ${subscription(64, 1, { ms: 10 })} (call $ok (call $poll_oneoff (i32.const 64) (i32.const 256) (i32.const 1) (i32.const 16))) (call $out ${h.s('.')}) (br $tick))`),
    );
    t.kernel.mkdirp('/work/shadow');
    t.kernel.mkdirp('/work/dir');
    t.kernel.mkdirp('/data');
    t.kernel.mkdirp('/shadow');
    t.kernel.writeFile('/work/note.txt', 'in the current directory');
    t.kernel.writeFile('/work/dir/x', 'x');
    t.kernel.writeFile('/work/file', 'a file');
    t.kernel.writeFile('/work/shadow/both.txt', 'the current directory wins');
    t.kernel.writeFile('/shadow/both.txt', 'the root loses');
    t.kernel.writeFile('/data/abs.txt', 'from the root');
    t.kernel.symlink('loop', '/work/loop');
    t.kernel.symlink('/work', '/link');
  });
  after(() => t.stop());

  it('starts from a shell like any program: output, exit status, pipes, redirection', async () => {
    const direct = await t.exec(['/bin/hello.wasm']);
    assert.deepEqual([direct.stdout, direct.code, direct.signal], ['hello\n', 7, null]);
    const r = await sh('hello.wasm; echo "status $?"; echo piped | cat.wasm | cat.wasm; cat.wasm < /work/note.txt > /tmp/copy; cat /tmp/copy; echo; seq 1 30000 | cat.wasm | wc -l');
    assert.equal(r.stdout.replace(/ +/g, ''), 'hello\nstatus7\npiped\nin the current directory\n30000\n'.replace(/ +/g, ''));
    assert.equal(r.code, 0, r.stderr);
    // Returning from _start is exit(0).
    install('return.wasm', wasi((h) => `(call $out ${h.s('done\n')})`));
    assert.deepEqual([(await t.exec(['/bin/return.wasm'])).code, (await sh('return.wasm && echo yes')).stdout], [0, 'done\nyes\n']);
  });

  it('gets the arguments execve gave and the environment of the process', async () => {
    // Every argument, "--", every variable: one per line.
    install(
      'show.wasm',
      wasi(
        (h) => `
        (call $ok (call $args_sizes_get (i32.const 16) (i32.const 20)))
        (call $ok (call $args_get (i32.const ${BUF}) (i32.const ${BUF + 1024})))
        (call $lines (i32.load (i32.const 16)))
        (call $out ${h.s('--\n')})
        (call $ok (call $environ_sizes_get (i32.const 16) (i32.const 20)))
        (call $ok (call $environ_get (i32.const ${BUF}) (i32.const ${BUF + 1024})))
        (call $lines (i32.load (i32.const 16)))`,
        {
          more: `(func $lines (param $count i32) (local $i i32) (local $s i32) (local $len i32)
            (block $done (loop $next
              (br_if $done (i32.ge_u (local.get $i) (local.get $count)))
              (local.set $s (i32.load (i32.add (i32.const ${BUF}) (i32.shl (local.get $i) (i32.const 2)))))
              (local.set $len (i32.const 0))
              (block $end (loop $char (br_if $end (i32.eqz (i32.load8_u (i32.add (local.get $s) (local.get $len))))) (local.set $len (i32.add (local.get $len) (i32.const 1))) (br $char)))
              (i32.store8 (i32.add (local.get $s) (local.get $len)) (i32.const 10))
              (call $out (local.get $s) (i32.add (local.get $len) (i32.const 1)))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $next))))`,
        },
      ),
    );
    const show = async (argv: string[], env: Record<string, string>, cwd: string) => {
      const r = await run(t.kernel, { path: '/bin/show.wasm', argv, env, cwd });
      assert.equal(r.code, 0, r.stderr);
      const [args, vars] = r.stdout.split('--\n');
      return [args.split('\n').slice(0, -1), vars.split('\n').slice(0, -1)];
    };
    // argv[0] is what the caller says, not the file. The environment is the process's, with PWD: Go trusts it for
    // the current directory, so it is there, and one that names another directory, or is not a path from the root, is put right
    // (another way from the root to the same one stays).
    assert.deepEqual(await show(['zero', 'a b', 'é', ''], { A: '1', EMPTY: '' }, '/work'), [['zero', 'a b', 'é', ''], ['A=1', 'EMPTY=', 'PWD=/work']]);
    assert.deepEqual((await show(['x'], { PWD: '/nowhere', B: '2' }, '/work'))[1], ['PWD=/work', 'B=2']);
    assert.deepEqual((await show(['x'], { PWD: '/link' }, '/work'))[1], ['PWD=/link']);
    assert.deepEqual((await show(['x'], { PWD: '.' }, '/work'))[1], ['PWD=/work']);
    assert.deepEqual((await show(['x'], { PWD: '../work/' }, '/work'))[1], ['PWD=/work']);
    assert.deepEqual((await sh('cd /work; show.wasm one "two words"')).stdout.split('--\n')[0], 'show.wasm\none\ntwo words\n');
  });

  it('answers with WASI errnos', async () => {
    const calls: [string, (h: Helpers) => string, number][] = [
      ['a descriptor that is not open', () => '(call $fd_close (i32.const 99))', W.BADF],
      ['renumbering one that is not open to itself', () => '(call $fd_renumber (i32.const 99) (i32.const 99))', W.BADF],
      ['renumbering one that is open to itself', () => '(call $fd_renumber (i32.const 1) (i32.const 1))', W.SUCCESS],
      ['a file that is not there', (h) => open(h, 3, 'nope'), W.NOENT],
      ['a directory wanted, a file found', (h) => open(h, 3, 'file', 2), W.NOTDIR],
      ['a file as a directory on the way', (h) => open(h, 3, 'file/x'), W.NOTDIR],
      ['a new file that is there already', (h) => open(h, 3, 'file', 1 | 4), W.EXIST],
      ['a directory that is there already', (h) => `(call $path_create_directory (i32.const 3) ${h.s('dir')})`, W.EXIST],
      ['removing a directory with entries', (h) => `(call $path_remove_directory (i32.const 3) ${h.s('dir')})`, W.NOTEMPTY],
      ['removing a file as a directory', (h) => `(call $path_remove_directory (i32.const 3) ${h.s('file')})`, W.NOTDIR],
      ['unlinking a directory', (h) => `(call $path_unlink_file (i32.const 3) ${h.s('dir')})`, W.ISDIR],
      ['reading a link that is a file', (h) => `(call $path_readlink (i32.const 3) ${h.s('file')} (i32.const ${BUF}) (i32.const 64) (i32.const 16))`, W.INVAL],
      ['a symbolic link to itself', (h) => open(h, 3, 'loop'), W.LOOP],
      ['the same link, not followed', (h) => open(h, 3, 'loop', 0, 2, 0), W.LOOP],
      ['seeking a pipe', () => '(call $fd_seek (i32.const 0) (i64.const 0) (i32.const 0) (i32.const 16))', W.SPIPE],
      ['reading a directory', () => `(i32.store (i32.const 24) (i32.const ${BUF})) (i32.store (i32.const 28) (i32.const 16)) (call $fd_read (i32.const 3) (i32.const 24) (i32.const 1) (i32.const 16))`, W.ISDIR],
      ['writing nothing to a descriptor that is not open', () => '(call $fd_write (i32.const 99) (i32.const 0) (i32.const 0) (i32.const 16))', W.BADF],
      ['a hard link to a directory', (h) => `(call $path_link (i32.const 3) (i32.const 0) ${h.s('dir')} (i32.const 3) ${h.s('dir2')})`, W.PERM],
      ['a symbolic link where a file is', (h) => `(call $path_symlink ${h.s('x')} (i32.const 3) ${h.s('file')})`, W.EXIST],
      ['a directory renamed onto a file', (h) => `(call $path_rename (i32.const 3) ${h.s('dir')} (i32.const 3) ${h.s('file')})`, W.NOTDIR],
      ['an empty path', () => `(call $path_create_directory (i32.const 3) (i32.const ${BUF}) (i32.const 0))`, W.INVAL],
      ['a clock there is none of', () => '(call $clock_time_get (i32.const 9) (i64.const 0) (i32.const 16))', W.INVAL],
      ['polling for nothing', () => '(call $poll_oneoff (i32.const 64) (i32.const 256) (i32.const 0) (i32.const 16))', W.INVAL],
      ['a signal WASI has not', () => '(call $proc_raise (i32.const 99))', W.NOSYS],
      ['a pointer outside the memory', () => '(call $fd_write (i32.const 1) (i32.const -16) (i32.const 1) (i32.const 16))', W.OVERFLOW],
      ['the directory after the preopened ones', () => '(call $fd_prestat_get (i32.const 6) (i32.const 16))', W.BADF],
      ['a descriptor that is not a preopened directory', () => '(call $fd_prestat_get (i32.const 0) (i32.const 16))', W.BADF],
    ];
    install('errnos.wasm', wasi((h) => calls.map(([, call]) => `(call $num ${call(h)})`).join('\n')));
    // stdin is a pipe (the shell's), the current directory /work.
    const r = await sh('cd /work; echo | errnos.wasm');
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(
      r.stdout.trim().split('\n').map((line, i) => `${calls[i][0]}: ${line}`),
      calls.map(([what, , errno]) => `${what}: ${errno}`),
    );
  });

  it('lays out filestat, fdstat, prestat and directory entries as preview1 has them', async () => {
    // stdout gets: the fdstat of 0..3, the prestat of 3..5 with their names, the filestat of "file" by path and by
    // descriptor, a listing of "dir" in one go and again from its second entry into 40 bytes.
    install(
      'layout.wasm',
      wasi(
        (h) => `(local $i i32) (local $fd i32)
        (loop $next
          (call $ok (call $fd_fdstat_get (local.get $i) (i32.const ${BUF})))
          (call $out (i32.const ${BUF}) (i32.const 24))
          (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 4))))
        (local.set $i (i32.const 3))
        (loop $next
          (call $ok (call $fd_prestat_get (local.get $i) (i32.const ${BUF})))
          (call $ok (call $fd_prestat_dir_name (local.get $i) (i32.const ${BUF + 8}) (i32.load (i32.const ${BUF + 4}))))
          (call $out (i32.const ${BUF}) (i32.add (i32.const 8) (i32.load (i32.const ${BUF + 4}))))
          (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 6))))
        (call $ok (call $path_filestat_get (i32.const 3) (i32.const 0) ${h.s('file')} (i32.const ${BUF})))
        (call $out (i32.const ${BUF}) (i32.const 64))
        (call $ok ${open(h, 3, 'file')})
        (call $ok (call $fd_filestat_get (i32.load (i32.const 16)) (i32.const ${BUF})))
        (call $out (i32.const ${BUF}) (i32.const 64))
        (call $ok ${open(h, 3, 'dir', 2, 1 << 14)})
        (local.set $fd (i32.load (i32.const 16)))
        (call $ok (call $fd_readdir (local.get $fd) (i32.const ${BUF + 4}) (i32.const 4096) (i64.const 0) (i32.const ${BUF})))
        (call $out (i32.const ${BUF}) (i32.add (i32.const 4) (i32.load (i32.const ${BUF}))))
        (call $ok (call $fd_readdir (local.get $fd) (i32.const ${BUF + 4}) (i32.const 40) (i64.const 1) (i32.const ${BUF})))
        (call $out (i32.const ${BUF}) (i32.add (i32.const 4) (i32.load (i32.const ${BUF}))))`,
      ),
    );
    const chunks: Uint8Array[] = [];
    const proc = await t.kernel.spawn({ path: '/bin/layout.wasm', env: {}, cwd: '/work', stdout: (d) => void chunks.push(d.slice()), stderr: () => {} });
    assert.equal(await t.kernel.waitExit(proc), 0);
    const bytes = Buffer.concat(chunks);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let at = 0;
    // fdstat: filetype u8 @0, flags u16 @2, rights u64 @8 and @16.
    const fdstat = () => ((at += 24), { type: dv.getUint8(at - 24), flags: dv.getUint16(at - 22, true), base: dv.getBigUint64(at - 16, true) });
    const [, stdout, , cwd] = [fdstat(), fdstat(), fdstat(), fdstat()];
    assert.equal(stdout.base & (1n << 6n), 1n << 6n, 'stdout can be written');
    assert.deepEqual([cwd.type, cwd.flags, cwd.base & (1n << 6n)], [3, 0, 0n]);
    // prestat: tag u8 @0 (0: a directory), the name's length u32 @4.
    const names: string[] = [];
    for (let i = 0; i < 3; i++) {
      assert.equal(dv.getUint8(at), 0);
      const len = dv.getUint32(at + 4, true);
      names.push(new TextDecoder().decode(bytes.subarray(at + 8, at + 8 + len)));
      at += 8 + len;
    }
    assert.deepEqual(names, ['.', '/', '.']);
    // filestat: dev u64 @0, ino u64 @8, filetype u8 @16, nlink u64 @24, size u64 @32, atim, mtim, ctim u64 @40, @48, @56 in ns.
    const filestat = () => ((at += 64), { ino: dv.getBigUint64(at - 56, true), type: dv.getUint8(at - 48), nlink: dv.getBigUint64(at - 40, true), size: dv.getBigUint64(at - 32, true), mtim: dv.getBigUint64(at - 16, true) });
    const [byPath, byFd] = [filestat(), filestat()];
    assert.deepEqual(byPath, byFd);
    assert.deepEqual([byPath.type, byPath.nlink, byPath.size], [4, 1n, 6n]);
    const age = Date.now() - Number(byPath.mtim / 1_000_000n); // wall clock: the file's time is the box's CLOCK_REALTIME
    assert.ok(Math.abs(age) < 3_600_000, `the file's mtime is in ns: ${byPath.mtim}`);
    // dirent: d_next u64 @0, d_ino u64 @8, d_namlen u32 @16, d_type u8 @20, then the name.
    const listing = (): { next: bigint; ino: bigint; type: number; name: string }[] => {
      const used = dv.getUint32(at, true);
      const end = (at += 4) + used;
      const entries = [];
      while (at + 24 <= end) {
        const len = dv.getUint32(at + 16, true);
        entries.push({ next: dv.getBigUint64(at, true), ino: dv.getBigUint64(at + 8, true), type: dv.getUint8(at + 20), name: new TextDecoder().decode(bytes.subarray(at + 24, Math.min(at + 24 + len, end))) });
        at += 24 + len;
      }
      at = end;
      return entries;
    };
    const all = listing();
    // As on Linux, "." and ".." are entries, and each has its inode number.
    assert.deepEqual(all.map((e) => [e.name, e.type, e.next]), [['.', 3, 1n], ['..', 3, 2n], ['x', 4, 3n]]);
    assert.ok(all.every((e) => e.ino > 0n) && all[0].ino !== all[2].ino);
    // From cookie 1 into 40 bytes: ".." whole (24 + 2), then as much of the next entry's header as fits.
    const some = listing();
    assert.deepEqual([some.length, some[0].name, some[0].next], [1, '..', 2n]);
    assert.equal(at, bytes.length, 'the second listing used all 40 bytes');
  });

  it('reads back the fdflags path_open and fd_fdstat_set_flags set as Linux keeps them', async () => {
    // APPEND, DSYNC, NONBLOCK, RSYNC, SYNC and all five: each opens "file" with them and prints the flags fd_fdstat_get
    // gives, then sets each on one descriptor and prints them again.
    const FLAGS = [1, 2, 4, 8, 16, 31];
    const rights = R.FD_READ | R.FD_WRITE | R.FD_FDSTAT_SET_FLAGS;
    const flags = (fd: string): string => `(call $ok (call $fd_fdstat_get ${fd} (i32.const ${BUF}))) (call $num (i32.load16_u (i32.const ${BUF + 2})))`;
    install(
      'fdflags.wasm',
      wasi((h) => {
        const open = (fdflags: number): string =>
          `(call $ok (call $path_open (i32.const 3) (i32.const 1) ${h.s('file')} (i32.const 0) (i64.const ${rights}) (i64.const 0) (i32.const ${fdflags}) (i32.const 16)))`;
        return (
          FLAGS.map((f) => `${open(f)} ${flags('(i32.load (i32.const 16))')} (call $ok (call $fd_close (i32.load (i32.const 16))))`).join('\n') +
          `${open(0)} ${FLAGS.map((f) => `(call $ok (call $fd_fdstat_set_flags (i32.load (i32.const 16)) (i32.const ${f}))) ${flags('(i32.load (i32.const 16))')}`).join('\n')}`
        );
      }),
    );
    const r = await sh('cd /work; fdflags.wasm');
    assert.equal(r.code, 0, r.stderr);
    // Linux has O_RSYNC as O_SYNC, and O_SYNC as O_DSYNC with one more bit: RSYNC and SYNC read back as DSYNC | SYNC.
    // fcntl's F_SETFL changes only APPEND and NONBLOCK of these, as on Linux; each call sets them anew.
    assert.deepEqual(r.stdout.trim().split('\n').map(Number), [1, 2, 4, 18, 18, 23, 1, 0, 4, 0, 0, 5]);
  });

  it('lists a directory to the end while it removes what it has listed: none is skipped', async () => {
    // Reads /work/many into 256 bytes at a time from the cookie of the last whole entry, removing each entry as it
    // comes, as Rust's remove_dir_all does; prints how many it removed.
    t.kernel.mkdirp('/work/many');
    for (let i = 0; i < 100; i++) t.kernel.writeFile(`/work/many/f${String(i).padStart(3, '0')}`, '');
    const [USED, LIST] = [BUF, BUF + 64];
    install(
      'drain.wasm',
      wasi(
        (h) => `(local $fd i32) (local $p i32) (local $end i32) (local $len i32) (local $count i32) (local $cookie i64)
        (call $ok ${open(h, 3, 'many', 2, R.FD_READDIR | R.PATH_UNLINK_FILE)})
        (local.set $fd (i32.load (i32.const 16)))
        (loop $read
          (call $ok (call $fd_readdir (local.get $fd) (i32.const ${LIST}) (i32.const 256) (local.get $cookie) (i32.const ${USED})))
          (local.set $p (i32.const ${LIST}))
          (local.set $end (i32.add (i32.const ${LIST}) (i32.load (i32.const ${USED}))))
          (block $parsed (loop $entry
            (br_if $parsed (i32.gt_u (i32.add (local.get $p) (i32.const 24)) (local.get $end)))
            (local.set $len (i32.load (i32.add (local.get $p) (i32.const 16))))
            (br_if $parsed (i32.gt_u (i32.add (i32.add (local.get $p) (i32.const 24)) (local.get $len)) (local.get $end)))
            (if (i32.eqz (call $path_unlink_file (local.get $fd) (i32.add (local.get $p) (i32.const 24)) (local.get $len)))
              (then (local.set $count (i32.add (local.get $count) (i32.const 1)))))
            (local.set $cookie (i64.load (local.get $p)))
            (local.set $p (i32.add (i32.add (local.get $p) (i32.const 24)) (local.get $len)))
            (br $entry)))
          (br_if $read (i32.eq (i32.load (i32.const ${USED})) (i32.const 256))))
        (call $num (local.get $count))`,
      ),
    );
    const r = await t.exec(['/bin/drain.wasm'], { cwd: '/work' });
    assert.deepEqual([r.stdout, r.code], ['100\n', 0], r.stderr);
    assert.match((await sh('ls /work/many | wc -l')).stdout, /^\s*0\n$/);
  });

  it('poll_oneoff waits for a clock, for input, for either', async () => {
    // Sleeps 50 ms: the number of events, whose it is, its type, the errno in it, and the ms it took.
    install(
      'sleep50.wasm',
      wasi(
        () => `(local $t0 i64)
        (call $ok (call $clock_time_get (i32.const 1) (i64.const 1) (i32.const 24)))
        (local.set $t0 (i64.load (i32.const 24)))
        ${subscription(64, 7, { ms: 50 })}
        (call $ok (call $poll_oneoff (i32.const 64) (i32.const 256) (i32.const 1) (i32.const 16)))
        (call $num (i32.load (i32.const 16)))
        (call $num (i32.load (i32.const 256)))
        (call $num (i32.load8_u (i32.const 266)))
        (call $num (i32.load16_u (i32.const 264)))
        (call $ok (call $clock_time_get (i32.const 1) (i64.const 1) (i32.const 24)))
        (call $num (i32.wrap_i64 (i64.div_u (i64.sub (i64.load (i32.const 24)) (local.get $t0)) (i64.const 1000000))))`,
      ),
    );
    const slept = (await t.exec(['/bin/sleep50.wasm'])).stdout.trim().split('\n').map(Number);
    assert.deepEqual(slept.slice(0, 4), [1, 7, 0, 0]);
    assert.ok(slept[4] >= 50 && slept[4] < 2000, `slept ${slept[4]} ms`);
    // Waits for stdin (1) or 300 ms (2), says which came, and copies what there was to read.
    install(
      'wait.wasm',
      wasi(
        () => `
        ${subscription(64, 1, { fd: 0, type: 1 })}
        ${subscription(112, 2, { ms: 300 })}
        (call $ok (call $poll_oneoff (i32.const 64) (i32.const 256) (i32.const 2) (i32.const 16)))
        (call $num (i32.load (i32.const 16)))
        (call $num (i32.load (i32.const 256)))
        (if (i32.eq (i32.load (i32.const 256)) (i32.const 1)) (then
          (i32.store (i32.const 24) (i32.const ${BUF}))
          (i32.store (i32.const 28) (i32.const 64))
          (call $ok (call $fd_read (i32.const 0) (i32.const 24) (i32.const 1) (i32.const 20)))
          (call $out (i32.const ${BUF}) (i32.load (i32.const 20)))))`,
      ),
    );
    // Input that comes while it waits; none in time (the writer sleeps on); a descriptor to write to is ready at once.
    assert.equal((await sh('{ sleep 0.1; echo late; } | wait.wasm').catch(() => sh('sleep 0.1 | wait.wasm'))).code, 0);
    assert.equal((await sh('echo now | wait.wasm')).stdout, '1\n1\nnow\n');
    assert.equal((await sh('sleep 1 | wait.wasm')).stdout, '1\n2\n');
    install(
      'writable.wasm',
      wasi(() => `${subscription(64, 3, { fd: 1, type: 2 })} (call $ok (call $poll_oneoff (i32.const 64) (i32.const 256) (i32.const 1) (i32.const 16))) (call $num (i32.load (i32.const 256))) (call $num (i32.load8_u (i32.const 266)))`),
    );
    assert.equal((await sh('writable.wasm | cat')).stdout, '3\n2\n');
  });

  it('reads each clock later than the time before, 20000 times in a row, as a WALI program does', async () => {
    // For each clock: how many of 20000 readings in a row were not after the one before, and clock_res_get's answer.
    install(
      'clocks.wasm',
      wasi(
        () => `(local $id i32) (local $i i32) (local $last i64) (local $same i32)
        (loop $clocks
          (call $ok (call $clock_time_get (local.get $id) (i64.const 1) (i32.const 24)))
          (local.set $last (i64.load (i32.const 24)))
          (local.set $i (i32.const 0))
          (local.set $same (i32.const 0))
          (loop $reads
            (call $ok (call $clock_time_get (local.get $id) (i64.const 1) (i32.const 24)))
            (if (i64.le_u (i64.load (i32.const 24)) (local.get $last)) (then (local.set $same (i32.add (local.get $same) (i32.const 1)))))
            (local.set $last (i64.load (i32.const 24)))
            (br_if $reads (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 20000))))
          (call $num (local.get $same))
          (call $ok (call $clock_res_get (local.get $id) (i32.const 24)))
          (call $num (i32.wrap_i64 (i64.load (i32.const 24))))
          (br_if $clocks (i32.lt_u (local.tee $id (i32.add (local.get $id) (i32.const 1))) (i32.const 4))))`,
      ),
    );
    assert.equal((await t.exec(['/bin/clocks.wasm'])).stdout, '0\n1000\n'.repeat(4));
  });

  it('reads what a pipe has, a whole chunk of it, without waiting for more', async () => {
    // A WALI program makes a pipe of 1 MiB, writes MAX_IO_BYTES to it and becomes readbig.wasm with the pipe as stdin,
    // keeping the end it writes to: no more comes, and no end of file.
    install(
      'pipebig',
      wat(`(module
        (import "wali" "SYS_pipe2" (func $pipe2 (param i32 i32) (result i64)))
        (import "wali" "SYS_fcntl" (func $fcntl (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_dup2" (func $dup2 (param i32 i32) (result i64)))
        (import "wali" "SYS_execve" (func $execve (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
        (memory (export "memory") 17)
        (data (i32.const 128) "/bin/readbig.wasm\\00")
        (data (i32.const 192) "\\80\\00\\00\\00\\00\\00\\00\\00")
        (func (export "_start")
          (drop (call $pipe2 (i32.const 256) (i32.const 0)))
          (drop (call $fcntl (i32.const 4) (i32.const ${F_SETPIPE_SZ}) (i32.const ${1 << 20})))
          (drop (call $write (i32.const 4) (i32.const 4096) (i32.const ${MAX_IO_BYTES})))
          (drop (call $dup2 (i32.const 3) (i32.const 0)))
          (drop (call $execve (i32.const 128) (i32.const 192) (i32.const 196)))
          (drop (call $exit (i32.const 99)))))`),
    );
    // Into one buffer of 2 MiB: the errno and the bytes read.
    install(
      'readbig.wasm',
      wasi(
        () => `(drop (memory.grow (i32.const 32)))
        (i32.store (i32.const 32) (i32.const ${BUF})) (i32.store (i32.const 36) (i32.const ${2 << 20}))
        (call $num (call $fd_read (i32.const 0) (i32.const 32) (i32.const 1) (i32.const 40)))
        (call $num (i32.load (i32.const 40)))`,
      ),
    );
    const p = await start(['pipebig']);
    await until('the read', () => p.out().split('\n').length > 2);
    assert.equal(p.out(), `0\n${MAX_IO_BYTES}\n`);
    assert.equal(await p.status, 0);
    // A file has the rest at once: all 2 MiB, in chunks.
    t.kernel.writeFile('/work/big', new Uint8Array(2 << 20));
    assert.equal((await sh('readbig.wasm < /work/big')).stdout, `0\n${2 << 20}\n`);
  });

  it('reads all 4 MiB it asks of /dev/zero and of /dev/urandom at once, past a chunk', async () => {
    // fd_read into two buffers, of 1 and 3 MiB, the last byte 0xff: the errno and the bytes read; for /dev/zero also
    // that byte.
    const SIZE = 4 << 20;
    const read = (h: Helpers, path: string): string => `
      (i32.store8 (i32.const ${BUF + SIZE - 1}) (i32.const 0xff))
      (call $ok ${open(h, 4, path)})
      (i32.store (i32.const 32) (i32.const ${BUF})) (i32.store (i32.const 36) (i32.const ${1 << 20}))
      (i32.store (i32.const 40) (i32.const ${BUF + (1 << 20)})) (i32.store (i32.const 44) (i32.const ${3 << 20}))
      (call $num (call $fd_read (i32.load (i32.const 16)) (i32.const 32) (i32.const 2) (i32.const 48)))
      (call $num (i32.load (i32.const 48)))`;
    install(
      'readdev.wasm',
      wasi(
        (h) => `(drop (memory.grow (i32.const 64)))
        ${read(h, 'dev/zero')} (call $num (i32.load8_u (i32.const ${BUF + SIZE - 1})))
        ${read(h, 'dev/urandom')}`,
      ),
    );
    const r = await t.exec(['/bin/readdev.wasm']);
    assert.equal(r.stdout, `0\n${SIZE}\n0\n0\n${SIZE}\n`, r.stderr);
  });

  it('reads nothing at once from an empty pipe whose writer is still there, as on Linux; the shell still waits for the writer', async () => {
    // fd_read into one buffer of no length: the errno, the bytes read, and how many ms it took.
    install(
      'read0.wasm',
      wasi(
        () => `(local $t0 i64)
        (call $ok (call $clock_time_get (i32.const 1) (i64.const 1) (i32.const 24)))
        (local.set $t0 (i64.load (i32.const 24)))
        (i32.store (i32.const 32) (i32.const ${BUF}))
        (i32.store (i32.const 36) (i32.const 0))
        (call $num (call $fd_read (i32.const 0) (i32.const 32) (i32.const 1) (i32.const 40)))
        (call $num (i32.load (i32.const 40)))
        (call $ok (call $clock_time_get (i32.const 1) (i64.const 1) (i32.const 24)))
        (call $num (i32.wrap_i64 (i64.div_u (i64.sub (i64.load (i32.const 24)) (local.get $t0)) (i64.const 1000000))))`,
      ),
    );
    const started = performance.now();
    const [errno, got, ms] = (await sh('sleep 1 | read0.wasm')).stdout.trim().split('\n').map(Number);
    assert.deepEqual([errno, got], [0, 0]);
    assert.ok(ms < 500, `read for ${ms} ms`);
    assert.ok(performance.now() - started >= 1000, 'the pipeline ends when sleep does');
  });

  it('ends with the status a WALI program ends with: proc_exit, traps', async () => {
    const wali = (body: string): Uint8Array => wat(`(module (memory (export "memory") 1) (func (export "_start") ${body}))`);
    const cases: [string, string, number][] = [
      ['unreachable', '(unreachable)', SIGILL],
      ['a load outside the memory', '(drop (i32.load (i32.const -4)))', SIGSEGV],
      ['a division by zero', '(drop (i32.div_u (i32.const 1) (i32.load (i32.const 8))))', SIGILL],
    ];
    for (const [what, body, signal] of cases) {
      install('trap.wasm', wasi(() => body));
      install('trap-wali', wali(body));
      const [a, b] = [await t.exec(['/bin/trap.wasm']), await t.exec(['/bin/trap-wali'])];
      assert.deepEqual([a.code, a.signal], [null, signal], what);
      assert.equal(a.status, b.status, what);
      assert.match(a.stderr + t.logs.join('\n'), /trap\.wasm\[\d+\]: fatal: /);
    }
    assert.equal((await sh('trap.wasm; echo $?')).stdout, `${128 + SIGILL}\n`);
    install('exit300.wasm', wasi(() => '(call $proc_exit (i32.const 300))'));
    assert.equal((await t.exec(['/bin/exit300.wasm'])).code, 300 & 0xff);
  });

  it('finds absolute paths from the root and relative ones from the current directory', async () => {
    // By descriptor: 3 the current directory (first, as Zig and AssemblyScript take it), 4 the root (as Go takes it),
    // 5 the one wasi-libc resolves everything from, with the leading slash of absolute paths taken off.
    const cat = (h: Helpers, dir: number, path: string): string => `(call $cat (i32.const ${dir}) ${h.s(path)})`;
    install(
      'paths.wasm',
      wasi(
        (h) =>
          [
            cat(h, 3, 'note.txt'),
            cat(h, 3, './dir/../note.txt'),
            cat(h, 3, '../data/abs.txt'),
            cat(h, 3, '/data/abs.txt'),
            cat(h, 3, 'data/abs.txt'),
            cat(h, 4, 'data/abs.txt'),
            cat(h, 4, 'work/note.txt'),
            cat(h, 4, '../../data/abs.txt'),
            cat(h, 5, 'note.txt'),
            cat(h, 5, 'data/abs.txt'),
            cat(h, 5, 'work/note.txt'),
            cat(h, 5, 'shadow/both.txt'),
            cat(h, 5, '../shadow/both.txt'),
            cat(h, 5, 'nowhere/x'),
            // New files: in the current directory, never from the root (data/ is only there).
            `(call $ok ${open(h, 5, 'made.txt', 1 | 4, 1 << 6)})`,
            `(call $num ${open(h, 5, 'data/made.txt', 1 | 4, 1 << 6)})`,
            `(call $ok ${open(h, 5, 'shadow/made.txt', 1 | 4, 1 << 6)})`,
            `(call $ok (call $path_create_directory (i32.const 5) ${h.s('newdir')}))`,
            `(call $ok ${open(h, 5, 'newdir/made.txt', 1 | 4, 1 << 6)})`,
          ].join('\n'),
        { more: CAT_PATH },
      ),
    );
    const r = await t.exec(['/bin/paths.wasm'], { cwd: '/work' });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n'), [
      'in the current directory',
      'in the current directory',
      'from the root',
      'from the root',
      `!${W.NOENT}`,
      'from the root',
      'in the current directory',
      'from the root',
      'in the current directory',
      'from the root',
      'in the current directory',
      'the current directory wins',
      'the root loses',
      `!${W.NOENT}`,
      `${W.NOENT}`,
    ]);
    const made = await sh('ls /work/made.txt /work/shadow/made.txt /work/newdir/made.txt; ls /data/made.txt /made.txt /work/data /newdir 2>&1 | wc -l');
    assert.match(made.stdout, /^\/work\/made\.txt\n\/work\/shadow\/made\.txt\n\/work\/newdir\/made\.txt\n\s*4\n$/);
    // From the root, the two are one: nothing to choose between.
    const root = await t.exec(['/bin/paths.wasm'], { cwd: '/' });
    assert.deepEqual(root.stdout.trim().split('\n').slice(8, 12), [`!${W.NOENT}`, 'from the root', 'in the current directory', 'the root loses']);
  });

  it('changes nothing from the root by a path wasi-libc gives: such a call stays in the current directory', async () => {
    // Only under the root (the current directory is /work): what the calls would change if they fell back.
    t.kernel.writeFile('/victim-file', 'keep');
    t.kernel.mkdirp('/victim-dir');
    t.kernel.writeFile('/trunc.txt', 'keep');
    t.kernel.writeFile('/ren.txt', 'keep');
    t.kernel.mkdirp('/tree/sub');
    t.kernel.writeFile('/tree/a', 'keep');
    const num = (call: string): string => `(call $num ${call})`;
    const dir = (at: number): string => `(i32.load (i32.const ${at}))`;
    install(
      'nochange.wasm',
      wasi((h) =>
        [
          num(`(call $path_unlink_file (i32.const 5) ${h.s('victim-file')})`),
          num(`(call $path_remove_directory (i32.const 5) ${h.s('victim-dir')})`),
          num(open(h, 5, 'trunc.txt', 8, R.FD_WRITE)),
          num(open(h, 5, 'trunc.txt', 0, R.FD_WRITE)),
          num(`(call $path_rename (i32.const 5) ${h.s('ren.txt')} (i32.const 5) ${h.s('ren2.txt')})`),
          num(`(call $path_rename (i32.const 5) ${h.s('note.txt')} (i32.const 5) ${h.s('data/moved.txt')})`),
          num(`(call $path_filestat_set_times (i32.const 5) (i32.const 0) ${h.s('trunc.txt')} (i64.const 0) (i64.const 0) (i32.const 2))`),
          num(`(call $path_create_directory (i32.const 5) ${h.s('data/sub')})`),
          num(`(call $path_symlink ${h.s('x')} (i32.const 5) ${h.s('data/sl')})`),
          num(`(call $path_link (i32.const 5) (i32.const 0) ${h.s('note.txt')} (i32.const 5) ${h.s('data/hl')})`),
          // A directory opened from the root is one to read, with whatever rights it was asked with (Rust's std asks
          // for these and opens so to remove a tree): nothing changes through it, nor through what is opened from it.
          num(open(h, 5, 'tree', 2, RUST_DIR)),
          `(i32.store (i32.const 40) ${dir(16)})`,
          num(`(call $path_unlink_file ${dir(40)} ${h.s('a')})`),
          num(`(call $path_remove_directory ${dir(40)} ${h.s('sub')})`),
          num(`(call $path_open ${dir(40)} (i32.const 1) ${h.s('a')} (i32.const 8) (i64.const ${R.FD_WRITE}) (i64.const 0) (i32.const 0) (i32.const 16))`),
          num(`(call $path_open ${dir(40)} (i32.const 1) ${h.s('sub')} (i32.const 2) (i64.const ${LOOK}) (i64.const ${LOOK}) (i32.const 0) (i32.const 16))`),
          num(`(call $path_create_directory ${dir(16)} ${h.s('new')})`),
          // Looking still finds it from the root, and the directory opened from there lists: ".", "..", "a" and "sub".
          num(`(call $path_filestat_get (i32.const 5) (i32.const 0) ${h.s('trunc.txt')} (i32.const ${BUF}))`),
          num(`(call $fd_readdir ${dir(40)} (i32.const ${BUF}) (i32.const 256) (i64.const 0) (i32.const ${BUF + 512}))`),
          num(`(i32.load (i32.const ${BUF + 512}))`),
        ].join('\n'),
      ),
    );
    const r = await t.exec(['/bin/nochange.wasm'], { cwd: '/work' });
    const [NOENT, NOTCAPABLE] = [W.NOENT, W.NOTCAPABLE];
    assert.deepEqual(
      [r.code, r.stdout.trim().split('\n').map(Number)],
      [0, [NOENT, NOENT, NOENT, NOENT, NOENT, NOENT, NOENT, NOENT, NOENT, NOENT, 0, NOTCAPABLE, NOTCAPABLE, NOTCAPABLE, 0, NOTCAPABLE, 0, 0, 4 * 24 + 7]],
      r.stderr,
    );
    const left = await sh('cat /victim-file /trunc.txt /ren.txt /tree/a /work/note.txt; cd /victim-dir && cd /tree/sub && echo; ls /data/sub /data/sl /data/hl /data/moved.txt /work/data /tree/sub/new 2>&1 | wc -l');
    assert.match(left.stdout, /^keepkeepkeepkeepin the current directory\n\s*6\n$/);
  });

  it('makes a file wasi-libc names from the root in the current directory (it cannot tell "/x" from "x")', async () => {
    install('mkroot.wasm', wasi((h) => `(call $num ${open(h, 5, 'newroot.txt', 1 | 4, R.FD_WRITE)})`));
    const r = await t.exec(['/bin/mkroot.wasm'], { cwd: '/work' });
    assert.deepEqual([r.stdout, r.code], ['0\n', 0], r.stderr);
    assert.match((await sh('ls /work/newroot.txt; ls /newroot.txt 2>&1 | wc -l')).stdout, /^\/work\/newroot\.txt\n\s*1\n$/);
  });

  it('changes what a path wasi-libc gives from the root leads to in the current directory, and nothing outside it', async () => {
    // The current directory is /proj: wasi-libc gives "/proj/x", and "x" after chdir("/proj"), as "proj/x" from 5, and
    // "../y" after chdir("/proj/sub") as "proj/sub/../y". /outside, and where /proj/out-link leads, are not in it.
    t.kernel.mkdirp('/proj/sub');
    t.kernel.mkdirp('/outside');
    t.kernel.writeFile('/outside/x', 'keep');
    await sh('ln -s /outside /proj/out-link');
    const num = (call: string): string => `(call $num ${call})`;
    const close = '(call $ok (call $fd_close (i32.load (i32.const 16))))';
    const put = (h: Helpers, text: string): string =>
      `(i32.store (i32.const ${BUF}) (i32.const ${h.p(text)})) (i32.store (i32.const ${BUF + 4}) (i32.const ${text.length}))` +
      num(`(call $fd_write (i32.load (i32.const 16)) (i32.const ${BUF}) (i32.const 1) (i32.const ${BUF + 8}))`) +
      close;
    install(
      'inside.wasm',
      wasi((h) =>
        [
          // Made and written, cut short and written again, renamed; another made and removed; a directory, a link to the
          // file and another name for it, its times; a directory made and removed.
          num(open(h, 5, 'proj/out.o', 1 | 4, R.FD_WRITE)) + put(h, 'built'),
          num(open(h, 5, 'proj/out.o', 8, R.FD_WRITE)) + put(h, 'made'),
          num(`(call $path_rename (i32.const 5) ${h.s('proj/out.o')} (i32.const 5) ${h.s('proj/made.o')})`),
          num(open(h, 5, 'proj/tmp.o', 1, R.FD_WRITE)) + close,
          num(`(call $path_unlink_file (i32.const 5) ${h.s('proj/tmp.o')})`),
          num(`(call $path_create_directory (i32.const 5) ${h.s('proj/newdir')})`),
          num(`(call $path_symlink ${h.s('../made.o')} (i32.const 5) ${h.s('proj/newdir/ln')})`),
          num(`(call $path_link (i32.const 5) (i32.const 0) ${h.s('proj/made.o')} (i32.const 5) ${h.s('proj/newdir/hl')})`),
          num(`(call $path_filestat_set_times (i32.const 5) (i32.const 0) ${h.s('proj/made.o')} (i64.const 0) (i64.const 0) (i32.const 2))`),
          num(`(call $path_create_directory (i32.const 5) ${h.s('proj/gone')})`),
          num(`(call $path_remove_directory (i32.const 5) ${h.s('proj/gone')})`),
          // After chdir("/proj/sub"): "x" and "../y".
          num(open(h, 5, 'proj/sub/x', 1, R.FD_WRITE)),
          num(open(h, 5, 'proj/sub/../y', 1, R.FD_WRITE)),
          // Outside: from the root, out of it by "..", by a link.
          num(open(h, 5, 'outside/new', 1, R.FD_WRITE)),
          num(`(call $path_unlink_file (i32.const 5) ${h.s('outside/x')})`),
          num(open(h, 5, 'proj/../outside/esc', 1, R.FD_WRITE)),
          num(`(call $path_unlink_file (i32.const 5) ${h.s('proj/../outside/x')})`),
          num(open(h, 5, 'proj/out-link/z', 1, R.FD_WRITE)),
          // A directory opened by its path from the root, in the current directory: one to change too.
          num(open(h, 5, 'proj/sub', 2, RUST_DIR)),
          num(`(call $path_unlink_file (i32.load (i32.const 16)) ${h.s('x')})`),
        ].join('\n'),
      ),
    );
    const r = await t.exec(['/bin/inside.wasm'], { cwd: '/proj' });
    const [NOENT, NOTCAPABLE] = [W.NOENT, W.NOTCAPABLE];
    assert.deepEqual(
      [r.code, r.stdout.trim().split('\n').map(Number)],
      [0, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, NOENT, NOENT, NOENT, NOENT, NOENT, 0, 0]],
      r.stderr,
    );
    const left = await sh(
      'cat /proj/made.o /proj/newdir/hl /proj/newdir/ln; echo; ls /proj/y; ' +
        'ls /proj/sub/x /proj/out.o /proj/tmp.o /proj/gone /proj/proj /outside/new /outside/esc /outside/z 2>&1 | wc -l; cat /outside/x',
    );
    assert.match(left.stdout, /^mademademade\n\/proj\/y\n\s*8\nkeep$/);
  });

  it('takes 5 for the current directory only while it is one: after fd_renumber(4, 5) a path from it is from the root', async () => {
    // The current directory is /w1; /w1/sub/x is not there, /sub/x is.
    t.kernel.mkdirp('/w1/sub');
    t.kernel.mkdirp('/sub');
    t.kernel.writeFile('/sub/x', 'keep');
    install(
      'renumbered.wasm',
      wasi(
        (h) => `(call $num (call $fd_renumber (i32.const 4) (i32.const 5)))
        (call $num (call $path_unlink_file (i32.const 5) ${h.s('w1/sub/x')}))`,
      ),
    );
    const r = await t.exec(['/bin/renumbered.wasm'], { cwd: '/w1' });
    assert.deepEqual([r.code, r.stdout], [0, `0\n${W.NOENT}\n`], r.stderr);
    assert.equal((await sh('cat /sub/x')).stdout, 'keep');
  });

  it('takes a directory named from the root as the current one by what it is, not its name: renamed meanwhile, in a chroot', { skip: !hasApp('find') && 'needs demo/apps/find.wasm' }, async () => {
    // The current directory /w2 is renamed /w2old as the program runs (when it asks after "rename-now"), and a new
    // /w2/sub made: /w2/sub/new is not to be made in /w2old/sub. A program the kernel puts in a chroot to /jail as it
    // starts, in /work there (/jail/work), makes /work/x there; /proc is not in the chroot. In /p, by way of links:
    // /l3 (PWD) and /l4 lead to /p, /p/a/l to /p/b/c (so /p/a/l/.. is /p/b), /p/cur to /p/b/c.
    t.kernel.mkdirp('/w2/sub');
    t.kernel.mkdirp('/jail/work');
    t.kernel.mkdirp('/p/a');
    t.kernel.mkdirp('/p/b/c');
    t.kernel.writeFile('/p/b/c/f', 'f');
    t.kernel.symlink('/p', '/l3');
    t.kernel.symlink('/p', '/l4');
    t.kernel.symlink('../b/c', '/p/a/l');
    t.kernel.symlink('b/c', '/p/cur');
    const mkdir = (h: Helpers, path: string): string => `(call $num (call $path_create_directory (i32.const 5) ${h.s(path)}))`;
    install(
      'renamed.wasm',
      wasi((h) => `(drop (call $path_filestat_get (i32.const 4) (i32.const 0) ${h.s('rename-now')} (i32.const 64))) ${mkdir(h, 'w2/sub/new')}`),
    );
    install('jailed.wasm', wasi((h) => mkdir(h, 'work/x')));
    install(
      'linked.wasm',
      wasi(
        (h) => `${['l3/made', 'l4/also', 'p/a/l/../new', 'p/cur/x'].map((path) => mkdir(h, path)).join('\n')}
        (call $num ${open(h, 5, 'p/cur', 2, RUST_DIR)})
        (call $num (call $path_unlink_file (i32.load (i32.const 16)) ${h.s('f')}))`,
      ),
    );
    const stat = t.kernel.handlers[K.fstatat];
    const openat = t.kernel.handlers[K.openat];
    t.kernel.handlers[K.fstatat] = async (task, ...args) => {
      if (args[1] === 'rename-now') {
        assert.equal(await t.kernel.handlers[K.renameat](task, AT_FDCWD, '/w2', AT_FDCWD, '/w2old', 0), 0);
        t.kernel.mkdirp('/w2/sub');
      }
      return stat(task, ...args);
    };
    // Before the program opens its directories: as the first thing it does.
    t.kernel.handlers[K.openat] = async (task, ...args) => {
      const { cwd, root } = task.proc.fs;
      if (args[1] === '.' && root.length === 1 && cwd.map((e) => e.name).join('/') === '/jail/work') await t.kernel.handlers[K.chroot](task, '/jail');
      return openat(task, ...args);
    };
    let got: unknown[];
    try {
      const renamed = await t.exec(['/bin/renamed.wasm'], { cwd: '/w2' });
      const jailed = await t.exec(['/bin/jailed.wasm'], { cwd: '/jail/work' });
      const linked = await t.exec(['/bin/linked.wasm'], { cwd: '/p', env: { PWD: '/l3' } });
      got = [renamed.stdout, renamed.code, jailed.stdout, jailed.code, linked.stdout, linked.code];
    } finally {
      t.kernel.handlers[K.fstatat] = stat;
      t.kernel.handlers[K.openat] = openat;
    }
    got.push((await sh('find /w2 /w2old /jail /p')).stdout.trim().split('\n').sort());
    assert.deepEqual(got, [
      `${W.NOENT}\n`, 0, '0\n', 0, '0\n'.repeat(6), 0,
      ['/jail', '/jail/work', '/jail/work/x', '/p', '/p/a', '/p/a/l', '/p/also', '/p/b', '/p/b/c', '/p/b/c/x', '/p/b/new', '/p/cur', '/p/made', '/w2', '/w2/sub', '/w2old', '/w2old/sub'],
    ]);
  });

  it('changes through a directory it opened from the root when that is in the current directory, not otherwise', async () => {
    // The current directory is /work. /work/away leads to /rootdir, outside it.
    t.kernel.mkdirp('/work/rmtree/deep');
    t.kernel.writeFile('/work/rmtree/a', 'a');
    t.kernel.writeFile('/work/rmtree/deep/b', 'b');
    t.kernel.mkdirp('/work/plain');
    t.kernel.writeFile('/work/plain/c', 'c');
    t.kernel.mkdirp('/rootdir');
    t.kernel.writeFile('/rootdir/d', 'keep');
    t.kernel.symlink('/rootdir', '/work/away');
    const num = (call: string): string => `(call $num ${call})`;
    const fd = (at: number): string => `(i32.load (i32.const ${at}))`;
    install(
      'rmtree.wasm',
      wasi((h) =>
        [
          // remove_dir_all("/work/rmtree") as Rust's std does it: the directory opened to read (not following a link),
          // what is in it removed through it, a directory in it likewise, then the directory itself.
          num(open(h, 5, 'work/rmtree', 2, RUST_DIR, 0)),
          `(i32.store (i32.const 40) ${fd(16)})`,
          num(`(call $path_unlink_file ${fd(40)} ${h.s('a')})`),
          num(`(call $path_open ${fd(40)} (i32.const 0) ${h.s('deep')} (i32.const 2) (i64.const ${RUST_DIR}) (i64.const ${RUST_DIR}) (i32.const 0) (i32.const 16))`),
          num(`(call $path_unlink_file ${fd(16)} ${h.s('b')})`),
          num(`(call $path_remove_directory ${fd(40)} ${h.s('deep')})`),
          num(`(call $path_remove_directory (i32.const 5) ${h.s('work/rmtree')})`),
          // Opened without O_DIRECTORY, a directory all the same.
          num(open(h, 5, 'work/plain', 0, RUST_DIR)),
          num(`(call $path_unlink_file ${fd(16)} ${h.s('c')})`),
          // Outside the current directory: under the root, and by a link in it.
          num(open(h, 5, 'rootdir', 2, RUST_DIR)),
          num(`(call $path_unlink_file ${fd(16)} ${h.s('d')})`),
          num(open(h, 5, 'work/away', 2, RUST_DIR)),
          num(`(call $path_unlink_file ${fd(16)} ${h.s('d')})`),
          // A file is not looked at: in the current directory or not, what is opened from the root changes nothing.
          num(open(h, 5, 'work/note.txt', 0, R.FD_READ | R.FD_FILESTAT_SET_TIMES)),
          num(`(call $fd_filestat_set_times ${fd(16)} (i64.const 0) (i64.const 0) (i32.const 2))`),
        ].join('\n'),
      ),
    );
    const r = await t.exec(['/bin/rmtree.wasm'], { cwd: '/work' });
    const NOTCAPABLE = W.NOTCAPABLE;
    assert.deepEqual(
      [r.code, r.stdout.trim().split('\n').map(Number)],
      [0, [0, 0, 0, 0, 0, 0, 0, 0, 0, NOTCAPABLE, 0, NOTCAPABLE, 0, NOTCAPABLE]],
      r.stderr,
    );
    const left = await sh('ls /work/plain; cat /rootdir/d; echo; ls /work/rmtree /work/plain/c 2>&1 | wc -l');
    assert.match(left.stdout, /^keep\n\s*2\n$/);
  });

  it('changes through the current directory opened from the root by its name, and makes "../x" up out of it: wasi-libc after chdir', async () => {
    // After chdir("/work") wasi-libc's opendir(".") opens "work" (from the root: /work/work is not there) with all rights
    // but those of writing, and unlinkat goes through it. After chdir("..") it gives a new file "x" as "../x": from /work.
    t.kernel.writeFile('/work/gone.txt', 'gone');
    const LIBC_DIR = RIGHTS_ALL & ~(R.FD_DATASYNC | R.FD_WRITE | R.FD_ALLOCATE | R.FD_FILESTAT_SET_SIZE);
    install(
      'chdirs.wasm',
      wasi((h) =>
        [
          `(call $num ${open(h, 5, 'work', 2, LIBC_DIR)})`,
          `(call $num (call $path_unlink_file (i32.load (i32.const 16)) ${h.s('gone.txt')}))`,
          `(call $num ${open(h, 5, '../up-from-work.txt', 1 | 4, R.FD_WRITE)})`,
        ].join('\n'),
      ),
    );
    const r = await t.exec(['/bin/chdirs.wasm'], { cwd: '/work' });
    assert.deepEqual([r.code, r.stdout.trim().split('\n').map(Number)], [0, [0, 0, 0]], r.stderr);
    const left = await sh('ls /up-from-work.txt; ls /work/gone.txt /work/up-from-work.txt 2>&1 | wc -l');
    assert.match(left.stdout, /^\/up-from-work\.txt\n\s*2\n$/);
  });

  it('opens a file from the root with no call more, and a directory with one for each directory above it', async () => {
    // The kernel's counts of each call: a program that opens and closes 10 times, less one that does not.
    const s = boot({ kernel: { stats: true } });
    try {
      s.kernel.mkdirp('/w/sub');
      s.kernel.writeFile('/w/f.txt', 'f');
      s.kernel.mkdirp('/etc2');
      s.kernel.writeFile('/etc2/hosts', 'h');
      const counts = async (body: (h: Helpers) => string): Promise<Record<string, number>> => {
        s.kernel.writeFile('/bin/opens.wasm', wasi(body), 0o755);
        s.kernel.stats!.reset();
        const r = await s.exec(['/bin/opens.wasm'], { cwd: '/w' });
        assert.equal(r.code, 0, r.stderr);
        return Object.fromEntries(Object.entries(s.kernel.stats!.snapshot().calls).map(([name, c]) => [name, c.n]));
      };
      const opens = (path: string, oflags: number, rights: number) => (h: Helpers) =>
        `(call $ok ${open(h, 5, path, oflags, rights)}) (call $ok (call $fd_close (i32.load (i32.const 16))))`.repeat(10);
      const none = await counts(() => '');
      const more = (got: Record<string, number>): Record<string, number> =>
        Object.fromEntries(Object.entries(got).map(([name, n]) => [name, n - (none[name] ?? 0)]).filter(([, n]) => n !== 0));
      // Each: fstatat in the current directory and from the root, openat, close.
      const file = { fstatat: 20, openat: 10, close: 10 };
      assert.deepEqual(more(await counts(opens('w/f.txt', 0, R.FD_READ))), file);
      assert.deepEqual(more(await counts(opens('etc2/hosts', 0, R.FD_READ))), file);
      // A directory: each directory from it up to the current one (/w/sub, /w), or up to the root and once more (/etc2,
      // /, /), as fstatat has it; and the current directory itself the first time.
      assert.deepEqual(more(await counts(opens('w/sub', 2, RUST_DIR))), { ...file, fstatat: file.fstatat + 2 * 10 + 1 });
      assert.deepEqual(more(await counts(opens('etc2', 2, RUST_DIR))), { ...file, fstatat: file.fstatat + 3 * 10 + 1 });
    } finally {
      s.stop();
    }
  });

  it('takes each path wasi-libc gives as from the current directory first, also the two of a rename', async () => {
    // The current directory /twice has a directory "twice" too, with s.txt and x.txt in it as in /twice; only /twice
    // has sub/.
    t.kernel.mkdirp('/twice/twice');
    t.kernel.mkdirp('/twice/sub');
    for (const [path, text] of [['/twice/twice/s.txt', 'inner'], ['/twice/s.txt', 'outer'], ['/twice/twice/x.txt', 'inner x'], ['/twice/x.txt', 'outer x']]) {
      t.kernel.writeFile(path, text);
    }
    install(
      'twice.wasm',
      wasi((h) =>
        [
          `(call $num (call $path_unlink_file (i32.const 5) ${h.s('twice/x.txt')}))`,
          // twice/s.txt is in the current directory, twice/sub/ is not: the file moves from there, to /twice/sub/.
          `(call $num (call $path_rename (i32.const 5) ${h.s('twice/s.txt')} (i32.const 5) ${h.s('twice/sub/moved.txt')}))`,
          `(call $num ${open(h, 5, 'twice/new.txt', 1, R.FD_WRITE)})`,
        ].join('\n'),
      ),
    );
    const r = await t.exec(['/bin/twice.wasm'], { cwd: '/twice' });
    assert.deepEqual([r.code, r.stdout], [0, '0\n0\n0\n'], r.stderr);
    assert.equal((await sh('cat /twice/sub/moved.txt /twice/s.txt /twice/x.txt; echo; ls /twice/twice')).stdout, 'innerouterouter x\nnew.txt\n');
  });

  it('keeps its directories at 3, 4 and 5 whatever the process inherited there', async () => {
    // Lists the preopened directories as wasi-libc looks for them, then reads what descriptor 6 has.
    install(
      'inherit.wasm',
      wasi(
        () => `(local $i i32)
        (local.set $i (i32.const 3))
        (block $done (loop $next
          (br_if $done (call $fd_prestat_get (local.get $i) (i32.const ${BUF})))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $next)))
        (call $num (local.get $i))
        (call $num (call $fd_prestat_get (local.get $i) (i32.const ${BUF})))
        (i32.store (i32.const 24) (i32.const ${BUF}))
        (i32.store (i32.const 28) (i32.const 64))
        (call $num (call $fd_read (i32.const 6) (i32.const 24) (i32.const 1) (i32.const 20)))
        (call $out (i32.const ${BUF}) (i32.load (i32.const 20)))`,
      ),
    );
    install('handover', handover(2, '/bin/inherit.wasm'));
    const r = await t.exec(['/bin/handover'], { cwd: '/work' });
    assert.deepEqual([r.code, r.stdout], [0, `6\n${W.BADF}\n0\nin the current directory`], r.stderr);
    // Without anything inherited there, 6 is not open.
    assert.equal((await t.exec(['/bin/inherit.wasm'])).stdout, `6\n${W.BADF}\n${W.BADF}\n`);
  });

  it('leaves what it inherited at 3 there when there is no room to move it, and names no directory it could not open', async () => {
    // fd_prestat_get of 3 to 6, then what 3 reads.
    install(
      'prestat.wasm',
      wasi(
        () => `(local $i i32)
        (local.set $i (i32.const 3))
        (loop $next
          (call $num (call $fd_prestat_get (local.get $i) (i32.const ${BUF})))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $next (i32.le_u (local.get $i) (i32.const 6))))
        (i32.store (i32.const 24) (i32.const ${BUF}))
        (i32.store (i32.const 28) (i32.const 64))
        (call $num (call $fd_read (i32.const 3) (i32.const 24) (i32.const 1) (i32.const 20)))
        (call $out (i32.const ${BUF}) (i32.load (i32.const 20)))`,
      ),
    );
    install('handover-one', handover(1, '/bin/prestat.wasm'));
    // Room for descriptors 0 to 4 only: the file at 3 has nowhere from 6 up to go, so it stays and 3 is no directory;
    // 4 is "/"; and 5, which could not be opened at all, is nothing.
    const r = await run(t.kernel, { path: '/bin/handover-one', argv: ['handover-one'], cwd: '/work', rlimits: { [RLIMIT_NOFILE]: { cur: 5n, max: 5n } } });
    assert.deepEqual([r.code, r.stdout], [0, `${W.BADF}\n0\n${W.BADF}\n${W.BADF}\n0\nin the current directory`], r.stderr);
  });

  it('finds files in a current directory it may pass through but not read; listing it is EACCES', async () => {
    t.kernel.mkdirp('/work/passage');
    t.kernel.writeFile('/work/passage/note.txt', 'passed through');
    t.kernel.chmodPath('/work/passage', 0o711);
    install(
      'passage.wasm',
      wasi((h) => `(call $cat (i32.const 5) ${h.s('note.txt')}) (call $cat (i32.const 3) ${h.s('note.txt')})
        (call $num (call $fd_readdir (i32.const 3) (i32.const ${BUF}) (i32.const 256) (i64.const 0) (i32.const 16)))`, { more: CAT_PATH }),
    );
    const r = await run(t.kernel, { path: '/bin/passage.wasm', argv: ['passage.wasm'], cwd: '/work/passage', uid: 1000, gid: 1000 });
    assert.deepEqual([r.code, r.stdout], [0, `passed through\npassed through\n${W.ACCES}\n`], r.stderr);
  });

  it('proc_raise sends the signal to the thread that raises it, as raise(3) does', async () => {
    // A WALI program blocks SIGUSR1 (the mask goes through execve) and becomes raise.wasm, which raises it and waits.
    install(
      'blockusr1',
      wat(`(module
        (import "wali" "SYS_rt_sigprocmask" (func $mask (param i32 i32 i32 i32) (result i64)))
        (import "wali" "SYS_execve" (func $execve (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
        (memory (export "memory") 1)
        (data (i32.const 64) "\\00\\02\\00\\00\\00\\00\\00\\00")
        (data (i32.const 128) "/bin/raise.wasm\\00")
        (data (i32.const 192) "\\80\\00\\00\\00\\00\\00\\00\\00")
        (func (export "_start")
          (drop (call $mask (i32.const 0) (i32.const 64) (i32.const 0) (i32.const 8)))
          (drop (call $execve (i32.const 128) (i32.const 192) (i32.const 196)))
          (drop (call $exit (i32.const 99)))))`),
    );
    install(
      'raise.wasm',
      wasi(() => `(call $num (call $proc_raise (i32.const 10))) ${subscription(64, 1, { ms: 10000 })} (drop (call $poll_oneoff (i32.const 64) (i32.const 256) (i32.const 1) (i32.const 16)))`),
    );
    const p = await start(['blockusr1']);
    await until('the signal raised', () => p.out() === '0\n');
    const status = new TextDecoder().decode(await t.kernel.readFile(`/proc/${p.proc.pid}/status`));
    assert.deepEqual(status.match(/^(SigPnd|ShdPnd):.*$/gm), ['SigPnd:\t0000000000000200', 'ShdPnd:\t0000000000000000']);
    t.kernel.sendSignal(p.proc, SIGKILL);
    await p.status;
  });

  it('is ended by signals while it reads, sleeps or computes, and stops and continues', async () => {
    for (const [name, signal] of [['spin.wasm', SIGTERM], ['spin.wasm', SIGKILL], ['spin.wasm', SIGINT], ['ticker.wasm', SIGTERM], ['ticker.wasm', SIGINT]] as const) {
      const p = await start([name]);
      await until(`${name} to run`, () => p.out().length > 0);
      t.kernel.sendSignal(p.proc, signal);
      assert.equal(await p.status, signal, `${name}: signal ${signal}`);
    }
    // A stopped process's thread waits on the way back from its call; SIGCONT lets it go on.
    const p = await start(['ticker.wasm']);
    await until('ticks', () => p.out().length > 3);
    t.kernel.sendSignal(p.proc, SIGSTOP);
    await until('the process to stop', () => p.proc.stopped);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stopped = p.out().length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(p.out().length <= stopped + 1, `ticked ${p.out().length - stopped} times while stopped`);
    t.kernel.sendSignal(p.proc, SIGCONT);
    await until('ticks after SIGCONT', () => p.out().length > stopped + 3);
    t.kernel.sendSignal(p.proc, SIGKILL);
    assert.equal(await p.status, SIGKILL);
  });

  it('sees a terminal as one, and is interrupted by ^C on it: reading it, computing', async () => {
    // A terminal is a character device without the rights to seek and tell: that is how wasi-libc's isatty() knows one.
    install(
      'tty.wasm',
      wasi((h) => `(call $ok (call $fd_fdstat_get (i32.const 0) (i32.const ${BUF}))) (call $out ${h.s('type ')}) (call $num (i32.load8_u (i32.const ${BUF}))) (call $out ${h.s('seek ')}) (call $num (i32.and (i32.load (i32.const ${BUF + 8})) (i32.const 36)))`),
    );
    assert.equal((await sh('echo | tty.wasm')).stdout, 'type 6\nseek 0\n');
    assert.equal((await sh('tty.wasm < /work/file')).stdout, 'type 4\nseek 36\n');
    const s = await t.session(['sh']);
    await s.waitFor(/[$#] $/);
    s.send('tty.wasm\n');
    await s.waitFor(/type 2\r?\nseek 0\r?\n/);
    s.send('cat.wasm\n');
    // Typed once the program is the one reading the terminal.
    await until('cat.wasm to read', () => [...t.kernel.procs.values()].some((p) => p.comm === 'cat.wasm' && [...p.threads.values()].every((task) => task.inSyscall && task.waiter !== null)));
    s.send('echoed\n');
    await s.waitFor(/echoed\r?\nechoed\r?\n/);
    s.send('\x03');
    await s.waitFor(/\^C[\s\S]*[$#] $/);
    s.send('echo "status $?"\n');
    await s.waitFor(new RegExp(`status ${128 + SIGINT}`));
    s.send('spin.wasm\n');
    await s.waitFor(/spinning/);
    s.send('\x03');
    await s.waitFor(/\^C[\s\S]*[$#] $/);
    s.send('echo "status $?"\n');
    await s.waitFor(new RegExp(`status ${128 + SIGINT}`));
    s.send('exit\n');
    await s.exit;
  });

  it('is a process like any other in /proc', async () => {
    const p = await start(['ticker.wasm', 'an argument'], { cwd: '/work' });
    await until('ticks', () => p.out().length > 0);
    const pid = p.proc.pid;
    const r = await sh(`cat /proc/${pid}/cmdline; echo; ls -l /proc/${pid} /proc/${pid}/fd; ls /proc/${pid}/task; ps`);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.split('\n')[0], 'ticker.wasm\0an argument\0');
    assert.match(r.stdout, / exe -> \/bin\/ticker\.wasm\n/);
    assert.match(r.stdout, / cwd -> \/work\n/);
    // Its descriptors: stdio, then the three directories it was given.
    assert.deepEqual([...r.stdout.matchAll(/ (\d+) -> (.*)\n/g)].map((m) => `${m[1]} ${m[2]}`).slice(3), ['3 /work', '4 /', '5 /work']);
    assert.match(r.stdout, new RegExp(`\\n${pid}\\n`), 'its one thread is the task of its pid');
    assert.match(r.stdout, new RegExp(`^ *${pid} .*ticker\\.wasm`, 'm'));
    t.kernel.sendSignal(p.proc, SIGKILL);
    await p.status;
  });

  it('is started by posix_spawn and by execve of a WALI program', async () => {
    const data = (at: number, text: string): string => `(data (i32.const ${at}) "${text}\\00")`;
    // argv at 192: ["/bin/hello.wasm", NULL]; no environment.
    const launcher = (body: string): Uint8Array =>
      wat(`(module
        (import "wali" "SYS_execve" (func $execve (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_h5box_spawn" (func $spawn (param i32 i32 i32 i32 i32 i32) (result i64)))
        (import "wali" "SYS_wait4" (func $wait4 (param i32 i32 i32 i32) (result i64)))
        (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
        (memory (export "memory") 1)
        ${data(128, '/bin/hello.wasm')}
        (data (i32.const 192) "\\80\\00\\00\\00\\00\\00\\00\\00")
        (func (export "_start") ${body}))`);
    install('execs', launcher('(drop (call $execve (i32.const 128) (i32.const 192) (i32.const 196))) (drop (call $exit (i32.const 99)))'));
    // Exits with the child's exit code (the wait status's second byte), or 99 without a child.
    install(
      'spawns',
      launcher(`(if (i64.le_s (call $spawn (i32.const 128) (i32.const 0) (i32.const 0) (i32.const 192) (i32.const 196) (i32.const 0)) (i64.const 0)) (then (drop (call $exit (i32.const 99)))))
        (drop (call $wait4 (i32.const -1) (i32.const 256) (i32.const 0) (i32.const 0)))
        (drop (call $exit (i32.load8_u (i32.const 257))))`),
    );
    for (const name of ['execs', 'spawns']) {
      const r = await t.exec([`/bin/${name}`]);
      assert.deepEqual([r.stdout, r.code], ['hello\n', 7], `${name}: ${r.stderr}`);
    }
  });

  it('sock_accept looks where the descriptor is to go before it takes a connection', async () => {
    // A WALI program listens on a Unix socket (3), connects to it (4) and becomes accept.wasm, which finds them at 6 and 7.
    const addr = '\\01\\00/tmp/accept.sock\\00';
    install(
      'listen',
      wat(`(module
        (import "wali" "SYS_socket" (func $socket (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_bind" (func $bind (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_listen" (func $listen (param i32 i32) (result i64)))
        (import "wali" "SYS_connect" (func $connect (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_execve" (func $execve (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
        (memory (export "memory") 1)
        (data (i32.const 64) "${addr}")
        (data (i32.const 128) "/bin/accept.wasm\\00")
        (data (i32.const 192) "\\80\\00\\00\\00\\00\\00\\00\\00")
        (func (export "_start")
          (drop (call $socket (i32.const 1) (i32.const 1) (i32.const 0)))
          (drop (call $bind (i32.const 3) (i32.const 64) (i32.const 19)))
          (drop (call $listen (i32.const 3) (i32.const 4)))
          (drop (call $socket (i32.const 1) (i32.const 1) (i32.const 0)))
          (drop (call $connect (i32.const 4) (i32.const 64) (i32.const 19)))
          (drop (call $execve (i32.const 128) (i32.const 192) (i32.const 196)))
          (drop (call $exit (i32.const 99)))))`),
    );
    // The new descriptor's number to go out of its memory: refused, and the connection is still there for the next.
    install(
      'accept.wasm',
      wasi(
        () => `(call $num (call $sock_accept (i32.const 6) (i32.const 0) (i32.const -16)))
        (call $num (call $sock_accept (i32.const 6) (i32.const 0) (i32.const 16)))`,
      ),
    );
    const r = await t.exec(['/bin/listen']);
    assert.equal(r.stdout, `${W.OVERFLOW}\n0\n`, r.stderr);
  });

  it('sock_recv fills all the buffers it is given, and peeks with RECV_PEEK', async () => {
    // A WALI program makes a pair of connected sockets (3, 4), writes "hello world" to 4 and becomes recv.wasm (6, 7 there).
    install(
      'pair',
      wat(`(module
        (import "wali" "SYS_socketpair" (func $socketpair (param i32 i32 i32 i32) (result i64)))
        (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_execve" (func $execve (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
        (memory (export "memory") 1)
        (data (i32.const 64) "hello world")
        (data (i32.const 128) "/bin/recv.wasm\\00")
        (data (i32.const 192) "\\80\\00\\00\\00\\00\\00\\00\\00")
        (func (export "_start")
          (drop (call $socketpair (i32.const 1) (i32.const 1) (i32.const 0) (i32.const 256)))
          (drop (call $write (i32.const 4) (i32.const 64) (i32.const 11)))
          (drop (call $execve (i32.const 128) (i32.const 192) (i32.const 196)))
          (drop (call $exit (i32.const 99)))))`),
    );
    // Into 3 bytes and 8, peeking (RECV_PEEK), then reading: the errno, the length, and the two buffers ("." where nothing went).
    const recv = (flags: number): string => `
      ${[0, 8, 16, 24].map((at) => `(i64.store (i32.const ${BUF + at}) (i64.const 0x2e2e2e2e2e2e2e2e))`).join(' ')}
      (call $num (call $sock_recv (i32.const 6) (i32.const 32) (i32.const 2) (i32.const ${flags}) (i32.const 48) (i32.const 52)))
      (call $num (i32.load (i32.const 48)))
      (call $out (i32.const ${BUF}) (i32.const 3)) (call $out (i32.const ${BUF + 16}) (i32.const 8)) (call $out (i32.const 56) (i32.const 1))`;
    install(
      'recv.wasm',
      wasi(
        () => `(i32.store (i32.const 32) (i32.const ${BUF})) (i32.store (i32.const 36) (i32.const 3))
        (i32.store (i32.const 40) (i32.const ${BUF + 16})) (i32.store (i32.const 44) (i32.const 8)) (i32.store8 (i32.const 56) (i32.const 10))
        ${recv(1)} ${recv(0)}`,
      ),
    );
    const r = await t.exec(['/bin/pair']);
    assert.equal(r.stdout, '0\n11\nhello world\n0\n11\nhello world\n', r.stderr);
  });

  it('refuses what is not a preview1 program, and answers ENOSYS for what preview1 has not', async () => {
    const reactor = wat(`(module
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (memory (export "memory") 1)
      (func (export "_initialize"))
      (func (export "run") (result i32) (i32.const 1)))`);
    install('reactor.wasm', reactor);
    install('unstable.wasm', wasi((h) => `(call $out ${h.s('old\n')})`, { module: 'wasi_unstable' }));
    for (const [name, why] of [['reactor.wasm', /a WASI reactor \(it exports _initialize, not _start\)/], ['unstable.wasm', /wasi_unstable, the interface before WASI preview1/]] as const) {
      await assert.rejects(t.exec([`/bin/${name}`]), (err: Error & { errno?: number }) => err.errno === E.NOEXEC && why.test(err.message), name);
      const r = await sh(`${name}; echo "status $?"`);
      assert.doesNotMatch(r.stdout, /status 0\n/, r.stdout + r.stderr);
    }
    // Anything from wali makes a WALI program, whatever else it imports and in whatever order; a WALI library is no WASI reactor.
    const mixed = (first: string, second: string, start = '_start'): Uint8Array =>
      wat(`(module ${first} ${second}
        (memory (export "memory") 1)
        (func (export "${start}") (drop (call $exit (i32.const 5)))))`);
    const fromWali = '(import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))';
    const fromUnstable = '(import "wasi_unstable" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))';
    install('wali-first', mixed(fromWali, fromUnstable));
    install('unstable-first', mixed(fromUnstable, fromWali));
    install('wali-library', mixed(fromWali, '', '_initialize'));
    for (const name of ['wali-first', 'unstable-first']) assert.equal((await t.exec([`/bin/${name}`])).code, 5, name);
    await assert.rejects(t.exec(['/bin/wali-library']), (err: Error & { errno?: number }) => err.errno === E.NOEXEC && /: no _start export$/.test(err.message));
    // A function preview1 has not, and one declared with other parameters than it has: both link, and say ENOSYS.
    install(
      'missing.wasm',
      wasi((h) => `(call $num (call $sock_open (i32.const 1) (i32.const 2))) (call $num (i32.wrap_i64 (call $short (i32.const 1)))) (call $out ${h.s('went on\n')})`, {
        imports: `(import "wasi_snapshot_preview1" "sock_open" (func $sock_open (param i32 i32) (result i32)))
          (import "wasi_snapshot_preview1" "fd_close" (func $short (param i32) (result i64)))`,
      }),
    );
    const r = await t.exec(['/bin/missing.wasm']);
    assert.deepEqual([r.stdout, r.code], [`${W.NOSYS}\n${W.NOSYS}\nwent on\n`, 0], r.stderr);
  });

  it('runs under BusyBox ash and bash too, in pipelines and in the background', { skip: !hasApp('busybox') && 'needs demo/apps/busybox.wasm' }, async () => {
    const shells = hasApp('bash') ? ['/usr/bin/busybox ash', '/usr/bin/bash'] : ['/usr/bin/busybox ash'];
    for (const shell of shells) {
      const [path, ...rest] = shell.split(' ');
      const r = await t.exec([path, ...rest, '-c', 'cd /work; echo abc | cat.wasm | /usr/bin/busybox tr a-c A-C; hello.wasm; echo "status $?"; spin.wasm & sleep 0.2; kill -TERM $!; wait $!; echo "killed $?"'], {
        env: { PATH: '/bin:/usr/bin' },
      });
      assert.equal(r.stdout, `ABC\nhello\nstatus 7\nspinning\nkilled ${128 + SIGTERM}\n`, `${shell}: ${r.stderr}`);
    }
  });
});

// wasi-threads: `wasi`.`thread-spawn` starts a thread the way a WALI program's __wasm_thread_spawn does (a worker
// of its own, a new instance of the module on the process's shared memory), which runs wasi_thread_start.
describe('WASI programs with threads (wasi-threads)', () => {
  let t: TestKernel;
  const install = (name: string, program: Uint8Array): void => t.kernel.writeFile(`/bin/${name}`, program, 0o755);
  const until = async (what: string, test: () => boolean): Promise<void> => {
    for (const deadline = performance.now() + 10000; !test(); ) {
      assert.ok(performance.now() < deadline, `timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  // Shared words of the programs' memory.
  const [COUNTER, STARTED, GO, DONE, WORD, SPAWNED, SEEN] = [BUF, BUF + 4, BUF + 8, BUF + 12, BUF + 16, BUF + 64, BUF + 80];
  const forever = `(drop (memory.atomic.wait32 (i32.const ${WORD}) (i32.const 0) (i64.const -1)))`;

  before(() => {
    t = boot();
    t.kernel.mkdirp('/work');
    t.kernel.writeFile('/work/note.txt', 'opened by a thread');
  });
  after(() => t.stop());

  it('four threads add to one counter; their ids are the tasks of /proc', async () => {
    // Each thread: says what id it was given, waits for the word, adds 100000 times. The program: starts four,
    // prints the ids thread-spawn gave and the ids the threads got, sleeps 300 ms, lets them go, prints the sum.
    install(
      'count.wasm',
      wasi(
        (h) => `(local $i i32)
        (loop $spawn
          (i32.store (i32.add (i32.const ${SPAWNED}) (i32.shl (local.get $i) (i32.const 2))) (call $thread_spawn (local.get $i)))
          (br_if $spawn (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 4))))
        (call $until (i32.const ${STARTED}) (i32.const 4))
        (local.set $i (i32.const 0))
        (loop $print
          (call $num (i32.load (i32.add (i32.const ${SPAWNED}) (i32.shl (local.get $i) (i32.const 2)))))
          (br_if $print (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 8))))
        (call $out ${h.s('started\n')})
        ${subscription(64, 1, { ms: 300 })}
        (call $ok (call $poll_oneoff (i32.const 64) (i32.const 256) (i32.const 1) (i32.const 16)))
        (i32.atomic.store (i32.const ${GO}) (i32.const 1))
        (drop (memory.atomic.notify (i32.const ${GO}) (i32.const 8)))
        (call $until (i32.const ${DONE}) (i32.const 4))
        (call $num (i32.atomic.load (i32.const ${COUNTER})))`,
        {
          shared: true,
          more: UNTIL,
          thread: () => `(local $i i32)
            (i32.atomic.store (i32.add (i32.const ${SEEN}) (i32.shl (local.get $arg) (i32.const 2))) (local.get $tid))
            ${bump(STARTED)}
            (call $until (i32.const ${GO}) (i32.const 1))
            (loop $add
              (drop (i32.atomic.rmw.add (i32.const ${COUNTER}) (i32.const 1)))
              (br_if $add (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 100000))))
            ${bump(DONE)}`,
        },
      ),
    );
    let out = '';
    const proc = await t.kernel.spawn({ path: '/bin/count.wasm', env: {}, stdout: (d) => (out += new TextDecoder().decode(d)), stderr: () => {} });
    const status = t.kernel.waitExit(proc);
    await until('the threads to start', () => out.includes('started\n'));
    const ids = out.split('\n').slice(0, 8).map(Number);
    const tasks = (await t.exec(['/bin/ls', `/proc/${proc.pid}/task`])).stdout.trim().split('\n').map(Number);
    assert.deepEqual(ids.slice(0, 4), ids.slice(4), 'thread-spawn returns the id the thread is started with');
    assert.ok(ids.every((id) => id > 0 && id < 1 << 29));
    assert.deepEqual([...tasks].sort((a, b) => a - b), [proc.pid, ...ids.slice(0, 4)].sort((a, b) => a - b));
    assert.equal(await status, 0);
    assert.equal(out.split('\n')[9], '400000');
  });

  it('shares a computation out among 1, 2 and 4 threads with the same result (the program wasi-bench.ts times)', async () => {
    const steps = 1 << 16;
    for (const threads of [1, 2, 4]) {
      install(`split-${threads}.wasm`, SPLIT(threads, steps));
      const r = await t.exec([`/bin/split-${threads}.wasm`]);
      assert.deepEqual([r.stdout, r.code], [`${splitSum(steps)}\n`, 0], `${threads} threads: ${r.stderr}`);
    }
  });

  it('a file one thread opens is the same descriptor in the others', async () => {
    install(
      'handoff.wasm',
      wasi(
        () => `(drop (call $thread_spawn (i32.const 0)))
        (call $until (i32.const ${DONE}) (i32.const 1))
        (i32.store (i32.const 24) (i32.const ${BUF + 1024}))
        (i32.store (i32.const 28) (i32.const 64))
        (call $ok (call $fd_read (i32.load (i32.const ${WORD})) (i32.const 24) (i32.const 1) (i32.const 20)))
        (call $out (i32.const ${BUF + 1024}) (i32.load (i32.const 20)))`,
        {
          shared: true,
          more: UNTIL,
          thread: (h) => `(drop (call $path_open (i32.const 3) (i32.const 1) ${h.s('note.txt')} (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const ${WORD}))) ${bump(DONE)}`,
        },
      ),
    );
    const r = await t.exec(['/bin/handoff.wasm'], { cwd: '/work' });
    assert.deepEqual([r.stdout, r.code], ['opened by a thread', 0], r.stderr);
  });

  it('a preopened directory one thread closes, and rights it takes, are so for the others', async () => {
    // The thread closes 4 (the root) and takes every right from 3; then _start asks after both.
    install(
      'narrow.wasm',
      wasi(
        (h) => `(drop (call $thread_spawn (i32.const 0)))
        (call $until (i32.const ${DONE}) (i32.const 1))
        (call $num (call $fd_prestat_get (i32.const 4) (i32.const 24)))
        (call $num ${open(h, 3, 'note.txt')})`,
        {
          shared: true,
          more: UNTIL,
          thread: () => `(call $ok (call $fd_close (i32.const 4)))
            (call $ok (call $fd_fdstat_set_rights (i32.const 3) (i64.const 0) (i64.const 0)))
            ${bump(DONE)}`,
        },
      ),
    );
    const r = await t.exec(['/bin/narrow.wasm'], { cwd: '/work' });
    assert.deepEqual([r.stdout, r.code], [`${W.BADF}\n${W.NOTCAPABLE}\n`, 0], r.stderr);
  });

  it('a directory one thread opened from the root is read-only in the others too', async () => {
    t.kernel.mkdirp('/tree');
    t.kernel.writeFile('/tree/a', 'keep');
    install(
      'fallback.wasm',
      wasi(
        (h) => `(drop (call $thread_spawn (i32.const 0)))
        (call $until (i32.const ${DONE}) (i32.const 1))
        (call $num (call $path_unlink_file (i32.load (i32.const ${WORD})) ${h.s('a')}))`,
        {
          shared: true,
          more: UNTIL,
          thread: (h) =>
            `(call $ok (call $path_open (i32.const 5) (i32.const 1) ${h.s('tree')} (i32.const 2) (i64.const ${RUST_DIR}) (i64.const 0) (i32.const 0) (i32.const ${WORD}))) ${bump(DONE)}`,
        },
      ),
    );
    const r = await t.exec(['/bin/fallback.wasm'], { cwd: '/work' });
    assert.deepEqual([r.stdout, r.code], [`${W.NOTCAPABLE}\n`, 0], r.stderr);
    assert.equal((await t.exec(['/bin/cat', '/tree/a'])).stdout, 'keep');
  });

  it('a directory another thread opens from the root while one closes or renumbers is read-only, as is where it is moved', async () => {
    // The kernel holds the call of the first thread right after it closed or moved descriptor 6, until the other
    // thread has done its part: opened /race from the root (read-only, at the number just freed), or unlinked a file
    // through 7, where /race is being moved. Then the program prints the descriptor and what the unlink got.
    t.kernel.mkdirp('/race');
    t.kernel.writeFile('/race/a', 'keep');
    const race = (h: Helpers, at: number): string =>
      `(call $ok (call $path_open (i32.const 5) (i32.const 1) ${h.s('race')} (i32.const 2) (i64.const ${RUST_DIR}) (i64.const 0) (i32.const 0) (i32.const ${at})))`;
    const note = (h: Helpers): string => `(call $ok ${open(h, 3, 'note.txt')})`;
    const unlink = (h: Helpers, fd: string): string => `(call $path_unlink_file ${fd} ${h.s('a')})`;
    const cases = [
      { name: 'fd_close', nr: K.close, before: note, call: '(call $fd_close (i32.const 6))', other: (h: Helpers) => race(h, WORD + 4) },
      {
        name: 'fd_renumber, closing 6',
        nr: K.close,
        before: (h: Helpers) => `${note(h)} ${note(h)}`,
        call: '(call $fd_renumber (i32.const 6) (i32.const 7))',
        other: (h: Helpers) => race(h, WORD + 4),
      },
      {
        name: 'fd_renumber, moving 6 to 7',
        nr: K.dup3,
        before: (h: Helpers) => `${race(h, 16)} ${note(h)}`,
        call: '(call $fd_renumber (i32.const 6) (i32.const 7))',
        other: (h: Helpers) => `(i32.store (i32.const ${WORD + 4}) (i32.const 7)) (i32.store (i32.const ${WORD + 8}) ${unlink(h, '(i32.const 7)')})`,
      },
    ];
    const got: unknown[] = [];
    for (const c of cases) {
      install(
        'race.wasm',
        wasi(
          (h) => `${c.before(h)}
          (drop (call $thread_spawn (i32.const 0)))
          (call $until (i32.const ${STARTED}) (i32.const 1))
          (i32.atomic.store (i32.const ${GO}) (i32.const 1))
          (call $ok ${c.call})
          (call $num (i32.load (i32.const ${WORD + 4})))
          (call $num ${c.nr === K.dup3 ? `(i32.load (i32.const ${WORD + 8}))` : unlink(h, `(i32.load (i32.const ${WORD + 4}))`)})`,
          { shared: true, more: UNTIL, thread: (h) => `${bump(STARTED)} (call $until (i32.const ${WORD}) (i32.const 1)) ${c.other(h)} ${bump(DONE)}` },
        ),
      );
      const real = t.kernel.handlers[c.nr];
      t.kernel.handlers[c.nr] = (task, ...args) => {
        const buffer = task.proc.mm?.memory.buffer;
        const words = buffer && buffer.byteLength > SEEN ? new Int32Array(buffer) : null;
        if (!words || args[0] !== 6 || Atomics.compareExchange(words, GO / 4, 1, 2) !== 1) return real(task, ...args);
        return (async () => {
          const r = await real(task, ...args);
          Atomics.store(words, WORD / 4, 1);
          Atomics.notify(words, WORD / 4);
          await until('the other thread', () => Atomics.load(words, DONE / 4) === 1);
          return r;
        })();
      };
      try {
        const r = await t.exec(['/bin/race.wasm'], { cwd: '/work' });
        got.push([c.name, r.stdout, r.code, (await t.exec(['/bin/cat', '/race/a'])).stdout]);
      } finally {
        t.kernel.handlers[c.nr] = real;
        t.kernel.writeFile('/race/a', 'keep');
      }
    }
    assert.deepEqual(got, cases.map((c) => [c.name, `${c.nr === K.dup3 ? 7 : 6}\n${W.NOTCAPABLE}\n`, 0, 'keep']));
  });

  it('a directory opened from the root is read-only though another thread puts the root at 5 meanwhile', async () => {
    // The kernel holds the open of /far from the root (there is no /work/far) until the other thread has done
    // fd_renumber(4, 5): the current directory is not what 5 is then. The program prints what unlinking a file
    // through the directory got.
    t.kernel.mkdirp('/far');
    t.kernel.writeFile('/far/a', 'keep');
    install(
      'rootat5.wasm',
      wasi(
        (h) => `(drop (call $thread_spawn (i32.const 0)))
        (call $until (i32.const ${STARTED}) (i32.const 1))
        (i32.atomic.store (i32.const ${GO}) (i32.const 1))
        (call $ok ${open(h, 5, 'far', 2, RUST_DIR)})
        (call $num (call $path_unlink_file (i32.load (i32.const 16)) ${h.s('a')}))`,
        {
          shared: true,
          more: UNTIL,
          thread: () => `${bump(STARTED)} (call $until (i32.const ${WORD}) (i32.const 1)) (call $ok (call $fd_renumber (i32.const 4) (i32.const 5))) ${bump(DONE)}`,
        },
      ),
    );
    const real = t.kernel.handlers[K.openat];
    t.kernel.handlers[K.openat] = (task, ...args) => {
      const buffer = task.proc.mm?.memory.buffer;
      const words = buffer && buffer.byteLength > SEEN ? new Int32Array(buffer) : null;
      if (!words || args[1] !== '/far' || Atomics.compareExchange(words, GO / 4, 1, 2) !== 1) return real(task, ...args);
      return (async () => {
        const r = await real(task, ...args);
        Atomics.store(words, WORD / 4, 1);
        Atomics.notify(words, WORD / 4);
        await until('the other thread', () => Atomics.load(words, DONE / 4) === 1);
        return r;
      })();
    };
    try {
      const r = await t.exec(['/bin/rootat5.wasm'], { cwd: '/work' });
      assert.deepEqual([r.stdout, r.code, (await t.exec(['/bin/cat', '/far/a'])).stdout], [`${W.NOTCAPABLE}\n`, 0, 'keep'], r.stderr);
    } finally {
      t.kernel.handlers[K.openat] = real;
    }
  });

  it('proc_exit or a trap in any thread ends the process; so does a signal while they wait', async () => {
    const waiting = (thread: string): Uint8Array => wasi(() => `(drop (call $thread_spawn (i32.const 0))) ${forever}`, { shared: true, thread: () => thread });
    install('thread-exit.wasm', waiting('(call $proc_exit (i32.const 7))'));
    install('thread-trap.wasm', waiting('(unreachable)'));
    install('thread-wait.wasm', waiting(forever));
    const exited = await t.exec(['/bin/thread-exit.wasm']);
    assert.deepEqual([exited.code, exited.signal], [7, null]);
    const trapped = await t.exec(['/bin/thread-trap.wasm']);
    assert.deepEqual([trapped.code, trapped.signal], [null, SIGILL]);
    const proc = await t.kernel.spawn({ path: '/bin/thread-wait.wasm', env: {}, stdout: () => {}, stderr: () => {} });
    await until('two threads', () => proc.threads.size === 2);
    t.kernel.sendSignal(proc, SIGTERM);
    assert.equal(await t.kernel.waitExit(proc), SIGTERM);
  });

  it('is a WASI program when all it imports is thread-spawn and its memory', async () => {
    // As the wasi-threads proposal's own tests are written: the thread stores its id and argument, _start checks them.
    install(
      'spawn-only.wasm',
      wat(`(module
      (import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
      (import "env" "memory" (memory 1 1 shared))
      (func (export "wasi_thread_start") (param $tid i32) (param $arg i32)
        (i32.store (i32.const 4) (local.get $tid))
        (i32.store (i32.const 8) (local.get $arg))
        (i32.atomic.store (i32.const 0) (i32.const 1))
        (drop (memory.atomic.notify (i32.const 0) (i32.const 1))))
      (func (export "_start") (local $tid i32)
        (if (i32.le_s (local.tee $tid (call $thread_spawn (i32.const 12345))) (i32.const 0)) (then unreachable))
        (drop (memory.atomic.wait32 (i32.const 0) (i32.const 0) (i64.const -1)))
        (if (i32.ne (i32.atomic.load (i32.const 4)) (local.get $tid)) (then unreachable))
        (if (i32.ne (i32.atomic.load (i32.const 8)) (i32.const 12345)) (then unreachable))))`),
    );
    const r = await t.exec(['/bin/spawn-only.wasm']);
    assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
  });

  it('thread-spawn says no (a negative number) without wasi_thread_start, and for a module whose data is not passive', async () => {
    // The number thread-spawn returns, as "ok" or "no".
    const answer = (h: Helpers): string => `(if (i32.lt_s (call $thread_spawn (i32.const 0)) (i32.const 0)) (then (call $out ${h.s('no\n')})) (else (call $out ${h.s('ok\n')})))`;
    install('no-entry.wasm', wasi(answer, { shared: true }));
    assert.equal((await t.exec(['/bin/no-entry.wasm'])).stdout, 'no\n');
    // Active data segments (not `shared`: the helper's strings), a memory of its own, and a thread entry.
    install(
      'active.wasm',
      wasi(answer, {
        imports: '(import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))',
        more: '(func (export "wasi_thread_start") (param i32 i32))',
      }),
    );
    assert.equal((await t.exec(['/bin/active.wasm'])).stdout, 'no\n');
  });
});

describe('WASI programs under memory limits', () => {
  const MiB = 1 << 20;
  const PAGE = 65536;
  const REFUSED = 2 ** 32 - 1;
  // memory.grow by 3200 pages (200 MiB), then by 16 (1 MiB), printing what each answered (REFUSED: -1); then it waits.
  const GROW = wasi(
    () => `(call $num (memory.grow (i32.const 3200))) (call $num (memory.grow (i32.const 16)))
    (loop $wait ${subscription(64, 1, { ms: 1000 })} (call $ok (call $poll_oneoff (i32.const 64) (i32.const 256) (i32.const 1) (i32.const 16))) (br $wait))`,
  );

  /**
   * Starts grow.wasm (from `sh -c` with `shell`, whose child execs it) and, once it has grown: what it printed, the
   * bytes usage() counts for it and for its group besides the shell, its VmRSS in kB, and its threads.
   */
  const grow = async (t: TestKernel, opts: { limits?: { memoryBytes: number }; shell?: boolean } = {}, program = GROW) => {
    t.kernel.writeFile('/bin/grow.wasm', program, 0o755);
    let out = '';
    const argv = opts.shell ? ['sh', '-c', 'grow.wasm; true'] : ['grow.wasm'];
    const proc = await t.kernel.spawn({ path: `/bin/${argv[0]}`, argv, env: { PATH: '/bin' }, limits: opts.limits, stdout: (d) => (out += new TextDecoder().decode(d)), stderr: () => {} });
    for (const deadline = performance.now() + 10000; out.split('\n').length < 3; ) {
      assert.ok(performance.now() < deadline, `grow.wasm printed ${JSON.stringify(out)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const usage = t.kernel.limits.usage();
    const p = usage.processes.find((q) => q.comm === 'grow.wasm')!;
    const status = new TextDecoder().decode(await t.kernel.readFile(`/proc/${p.pid}/status`));
    const group = usage.groups.find((g) => g.id === proc.pid);
    t.kernel.sendSignal(proc, SIGKILL);
    if (opts.shell) t.kernel.sendSignal(t.kernel.procs.get(p.pid)!, SIGKILL);
    await t.kernel.waitExit(proc);
    const shell = opts.shell ? usage.processes.find((q) => q.pid === proc.pid)!.memoryBytes : 0;
    return { out, bytes: p.memoryBytes, group: group!.memoryBytes - shell, rss: +/^VmRSS:\s+(\d+) kB$/m.exec(status)![1], threads: p.threads };
  };

  it("grows no further than the box's limit allows; usage() and /proc count all it holds", async () => {
    const t = boot({ kernel: { limits: { memoryBytes: 64 * MiB } } });
    try {
      // The program's memory starts at 3 pages, and is 19 once it has grown by 16.
      for (const shell of [false, true]) {
        assert.deepEqual(await grow(t, { shell }), { out: `${REFUSED}\n3\n`, bytes: 19 * PAGE, group: 19 * PAGE, rss: (19 * PAGE) / 1024, threads: 1 }, `shell: ${shell}`);
      }
    } finally {
      await t.stop();
    }
  });

  it("grows no further than its command's limit allows; its group counts all it holds", async () => {
    const t = boot();
    try {
      assert.deepEqual(await grow(t, { limits: { memoryBytes: 32 * MiB } }), { out: `${REFUSED}\n3\n`, bytes: 19 * PAGE, group: 19 * PAGE, rss: (19 * PAGE) / 1024, threads: 1 });
      // Without a limit it grows as it likes.
      assert.deepEqual(await grow(t), { out: '3\n3203\n', bytes: 3219 * PAGE, group: 3219 * PAGE, rss: (3219 * PAGE) / 1024, threads: 1 });
    } finally {
      await t.stop();
    }
  });

  it('runs one program held to what the limit leaves after another in the same memory, of the size it declares', async () => {
    // A box of 1 GiB: every program's maximum is held below the 2 GiB it would have, the next one's as the last's.
    const t = boot({ kernel: { limits: { memoryBytes: 1024 * MiB } } });
    try {
      t.kernel.writeFile('/bin/hello.wasm', HELLO(), 0o755);
      for (let i = 0; i < 4; i++) await t.exec(['/bin/hello.wasm']);
      const before = { ...t.kernel.memoryPool.stats };
      for (let i = 0; i < 20; i++) assert.equal((await t.exec(['/bin/hello.wasm'])).stdout, 'hello\n');
      const { created, reused } = t.kernel.memoryPool.stats;
      assert.deepEqual([created - before.created, reused - before.reused], [0, 20]);
      // One that grew its memory: not handed to the next, which could not use the pages it did not grow itself.
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await grow(t, { limits: { memoryBytes: 32 * MiB } }), { out: `${REFUSED}\n3\n`, bytes: 19 * PAGE, group: 19 * PAGE, rss: (19 * PAGE) / 1024, threads: 1 });
      }
    } finally {
      await t.stop();
    }
  });

  it('starts a program that grew its memory the last time with the size it declares, without a limit too', async () => {
    // Prints the size of its memory, grows it by 16 pages and exits; twice. Its memory is not handed to the next
    // program (which could not use the pages it did not grow itself); one that did not grow it is, as with a limit.
    const t = boot();
    try {
      t.kernel.writeFile('/bin/grow16.wasm', wasi(() => '(call $num (memory.size)) (drop (memory.grow (i32.const 16)))'), 0o755);
      t.kernel.writeFile('/bin/hello.wasm', HELLO(), 0o755);
      const sizes: string[] = [];
      const { pooled } = t.kernel.memoryPool.stats;
      for (let i = 0; i < 2; i++) sizes.push((await t.exec(['/bin/grow16.wasm'])).stdout);
      // Neither memory was taken back: the kernel gives the pool the size each was handed out with (Mm.exact).
      assert.equal(t.kernel.memoryPool.stats.pooled - pooled, 0);
      for (let i = 0; i < 4; i++) await t.exec(['/bin/hello.wasm']);
      const before = { ...t.kernel.memoryPool.stats };
      for (let i = 0; i < 20; i++) assert.equal((await t.exec(['/bin/hello.wasm'])).stdout, 'hello\n');
      const { created, reused } = t.kernel.memoryPool.stats;
      assert.deepEqual([sizes, created - before.created, reused - before.reused], [['3\n', '3\n'], 0, 20]);
    } finally {
      await t.stop();
    }
  });

  it('gives the memory a WASI program handed back to the next one, not to a WALI program of the same maximum', async () => {
    // /bin/true and hello in turn, both made for 2 GiB, with a pause after each as between commands at a shell (the
    // pool wipes what they left meanwhile): /bin/true takes the smallest memory that fits it, which is hello's,
    // unless the pool knows a WASI program handed that back (Mm.exact); hello could not use a larger one.
    const t = boot();
    const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
    try {
      t.kernel.writeFile('/bin/hello.wasm', HELLO(), 0o755);
      const got: number[][] = [];
      for (let i = 0; i < 12; i++) {
        assert.equal((await t.exec(['/bin/true'])).code, 0);
        await pause();
        const before = { ...t.kernel.memoryPool.stats };
        assert.equal((await t.exec(['/bin/hello.wasm'])).stdout, 'hello\n');
        const { created, reused } = t.kernel.memoryPool.stats;
        if (i >= 2) got.push([created - before.created, reused - before.reused]);
        await pause();
      }
      assert.deepEqual(got, Array(10).fill([0, 1]));
    } finally {
      await t.stop();
    }
  });

  it('counts the memory its threads share once, with what it grew it by before it started them', async () => {
    // As on WebKit, where a process's memory grows by a reserve as it starts its first thread: not a WASI program's,
    // which grows it itself from where it ends. Grows by 4 pages, starts a thread, prints the size; then they wait.
    const t = boot({ kernel: { threadReserveBytes: 8 * MiB } });
    const program = wasi(
      () => `(call $num (memory.grow (i32.const 4))) (if (i32.le_s (call $thread_spawn (i32.const 0)) (i32.const 0)) (then unreachable))
      (call $num (memory.size))
      (loop $wait ${subscription(64, 1, { ms: 1000 })} (call $ok (call $poll_oneoff (i32.const 64) (i32.const 256) (i32.const 1) (i32.const 16))) (br $wait))`,
      { shared: true, thread: () => `(drop (memory.atomic.wait32 (i32.const ${BUF}) (i32.const 0) (i64.const -1)))` },
    );
    try {
      assert.deepEqual(await grow(t, {}, program), { out: '3\n7\n', bytes: 7 * PAGE, group: 7 * PAGE, rss: (7 * PAGE) / 1024, threads: 2 });
    } finally {
      await t.stop();
    }
  });
});
