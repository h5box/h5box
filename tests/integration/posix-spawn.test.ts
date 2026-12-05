// posix_spawn of a WebAssembly program without fork: the WALI runtime's SYS_h5box_spawn, which the patched
// wali-musl's posix_spawn() and posix_spawnp() call (tools/toolchain/patches/wali-musl-posix-spawn-fork.patch),
// becomes the kernel's spawn with what POSIX says the child inherits and does before it starts (sys/spawn.ts).
// The programs are written in the text format here (no C toolchain): a parent that sets its own state up, makes
// the one call with musl's structures in its memory, waits for the child and exits with its code (or, when the
// call fails, with 200 + errno once wait4(-1, WNOHANG) has said ECHILD: there is no child); and a probe child
// that prints what it was given.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import binaryen from 'binaryen';
import { injectRestarts } from '../../src/kernel/fs/extfs.ts';
import { mount, run, unmount, type RunResult } from '../../src/node/index.ts';
import type { Process } from '../../src/kernel/task.ts';
import { Pipe, PipeEnd } from '../../src/kernel/pipe.ts';
import { openPtmx, type PtyMaster } from '../../src/kernel/pty.ts';
import * as A from '../../src/shared/abi.ts';
import { E } from '../../src/shared/errno.ts';
import { K } from '../../src/shared/kcalls.ts';
import { fakeDirHandle } from './dir-handle.ts';
import { boot, type TestKernel } from './helpers.ts';

// <spawn.h>
const RESETIDS = 1;
const SETPGROUP = 2;
const SETSIGDEF = 4;
const SETSIGMASK = 8;
const SETSID = 128;

const utf8 = (s: string): number[] => [...new TextEncoder().encode(s)];
const sigs = (list: number[]): bigint => list.reduce((m, s) => m | (1n << BigInt(s - 1)), 0n);
const hex = (v: bigint): string => v.toString(16).padStart(16, '0');

/** A program written in the text format, assembled. */
function wat(text: string): Uint8Array {
  const m = binaryen.parseText(text);
  m.setFeatures(binaryen.Features.Atomics | binaryen.Features.BulkMemory);
  try {
    if (!m.validate()) throw new Error('invalid module');
    return m.emitBinary();
  } finally {
    m.dispose();
  }
}

/** Bytes of a program's memory from `base` up, which its calls point at. */
class Data {
  private readonly b: number[] = [];
  readonly base: number;
  constructor(base: number) {
    this.base = base;
  }
  get here(): number {
    return this.base + this.b.length;
  }
  bytes(bytes: number[]): number {
    while (this.b.length % 8) this.b.push(0);
    const at = this.here;
    this.b.push(...bytes);
    return at;
  }
  zero(n: number): number {
    return this.bytes(new Array(n).fill(0));
  }
  str(s: string): number {
    return this.bytes([...utf8(s), 0]);
  }
  set(at: number, bytes: number[]): void {
    bytes.forEach((x, i) => (this.b[at - this.base + i] = x));
  }
  u32(at: number, v: number): void {
    this.set(at, [0, 8, 16, 24].map((s) => (v >>> s) & 0xff));
  }
  u64(at: number, v: bigint): void {
    this.u32(at, Number(v & 0xffffffffn));
    this.u32(at + 4, Number(v >> 32n));
  }
  /** A NULL-terminated array of pointers to the strings. */
  strv(list: string[]): number {
    const ptrs = list.map((s) => this.str(s));
    const at = this.zero(4 * ptrs.length + 4);
    ptrs.forEach((p, i) => this.u32(at + 4 * i, p));
    return at;
  }
  wat(): string {
    return `(data (i32.const ${this.base}) "${this.b.map((x) => `\\${x.toString(16).padStart(2, '0')}`).join('')}")`;
  }
}

type Action = ['close', number] | ['dup2', number, number] | ['open', number, string, number, number] | ['chdir', string] | ['fchdir', number];

/** musl's file actions (src/process/fdop.h): a list of struct fdop, the newest first; returns its head. */
function fdops(d: Data, actions: Action[]): number {
  const nodes = actions.map((a) => {
    const path = a[0] === 'open' ? a[2] : a[0] === 'chdir' ? a[1] : '';
    const at = d.zero(28 + utf8(path).length + 1);
    const [cmd, fd, srcfd, oflag, mode] =
      a[0] === 'close' ? [1, a[1], 0, 0, 0] : a[0] === 'dup2' ? [2, a[2], a[1], 0, 0] : a[0] === 'open' ? [3, a[1], 0, a[3], a[4]] : a[0] === 'chdir' ? [4, 0, 0, 0, 0] : [5, a[1], 0, 0, 0];
    for (const [off, v] of [[8, cmd], [12, fd], [16, srcfd], [20, oflag], [24, mode]]) d.u32(at + off, v);
    d.set(at + 28, utf8(path));
    return at;
  });
  nodes.forEach((at, i) => {
    d.u32(at, nodes[i - 1] ?? 0); // next: the one added before
    d.u32(at + 4, nodes[i + 1] ?? 0); // prev: the one added after
  });
  return nodes.at(-1) ?? 0;
}

interface Attr {
  flags: number;
  pgrp?: number;
  def?: number[];
  mask?: number[];
}

/** musl's posix_spawnattr_t: 336 bytes on WALI (128-byte sigset_t). */
function spawnattr(d: Data, a: Attr): number {
  const at = d.zero(336);
  d.u32(at, a.flags);
  d.u32(at + 4, a.pgrp ?? 0);
  d.u64(at + 8, sigs(a.def ?? []));
  d.u64(at + 136, sigs(a.mask ?? []));
  return at;
}

interface Spawn {
  path: string;
  argv?: string[];
  env?: string[];
  actions?: Action[];
  /** The attributes, or where set-up code has them in the parent's memory (spawnattr()). */
  attr?: Attr | number;
  /** posix_spawnp: the PATH searched. */
  search?: string;
}

/** Where the parent's wait4 puts the status. */
const STATUS = 0x800;
/** The parent's memory: room for thousands of file actions. */
const PARENT_PAGES = 16;

/** A parent: its own set-up, then posix_spawn, wait4 and exit with the child's code (or 200 + errno). */
class Parent {
  readonly d = new Data(0x1000);
  private readonly imports = new Map<string, number>([
    ['SYS_exit_group', 1],
    ['SYS_wait4', 4],
    ['SYS_h5box_spawn', 6],
  ]);
  private readonly steps: string[] = [];
  private readonly later: string[] = [];
  private readonly last: string[] = [];

  /** A call of `name` (an import of module wali, every argument an i32: a number or an expression). */
  call(name: string, ...args: (number | string)[]): string {
    this.imports.set(name, args.length);
    return `(call $${name} ${args.map((a) => (typeof a === 'number' ? `(i32.const ${a})` : a)).join(' ')})`;
  }

  /** A call that must succeed before the spawn: the program exits with 150 + its number otherwise. */
  ok(name: string, ...args: (number | string)[]): this {
    const code = 150 + this.steps.length;
    this.steps.push(`(if (i64.lt_s ${this.call(name, ...args)} (i64.const 0)) (then (drop (call $SYS_exit_group (i32.const ${code})))))`);
    return this;
  }

  /** Code run before the spawn. */
  before(code: string): this {
    this.steps.push(code);
    return this;
  }

  /** Code run once the child has been waited for. */
  after(code: string): this {
    this.later.push(code);
    return this;
  }

  /** Code run as the program exits, whether the call failed or not. */
  atExit(code: string): this {
    this.last.push(code);
    return this;
  }

  build(s: Spawn): Uint8Array {
    const d = this.d;
    const path = d.str(s.path);
    const argv = d.strv(s.argv ?? [s.path.slice(s.path.lastIndexOf('/') + 1)]);
    const envp = d.strv(s.env ?? []);
    const fa = fdops(d, s.actions ?? []);
    const attr = typeof s.attr === 'number' ? s.attr : s.attr ? spawnattr(d, s.attr) : 0;
    const search = s.search === undefined ? 0 : d.str(s.search);
    const imports = [...this.imports].map(([name, n]) => `(import "wali" "${name}" (func $${name}${n ? ` (param${' i32'.repeat(n)})` : ''} (result i64)))`);
    const exit = (code: string): string => `${this.last.join('\n')} (drop (call $SYS_exit_group ${code}))`;
    return wat(`(module
      ${imports.join('\n')}
      (import "env" "memory" (memory ${PARENT_PAGES} 32768 shared))
      ${d.wat()}
      (func (export "_start") (local $r i64)
        ${this.steps.join('\n')}
        (local.set $r (call $SYS_h5box_spawn (i32.const ${path}) (i32.const ${fa}) (i32.const ${attr}) (i32.const ${argv}) (i32.const ${envp}) (i32.const ${search})))
        (if (i64.lt_s (local.get $r) (i64.const 0)) (then
          (if (i64.ne (call $SYS_wait4 (i32.const -1) (i32.const 0) (i32.const ${A.WNOHANG}) (i32.const 0)) (i64.const ${-E.CHILD})) (then ${exit('(i32.const 199)')}))
          ${exit('(i32.add (i32.const 200) (i32.wrap_i64 (i64.sub (i64.const 0) (local.get $r))))')}))
        (drop (call $SYS_wait4 (i32.wrap_i64 (local.get $r)) (i32.const ${STATUS}) (i32.const 0) (i32.const 0)))
        ${this.later.join('\n')}
        (if (i32.and (i32.load (i32.const ${STATUS})) (i32.const 0x7f)) (then ${exit(`(i32.add (i32.const 128) (i32.and (i32.load (i32.const ${STATUS})) (i32.const 0x7f)))`)}))
        ${exit(`(i32.load8_u (i32.const ${STATUS + 1}))`)}))`);
  }
}

/** The probe: prints its descriptors (c: FD_CLOEXEC), directory, ids, group and session (own, the parent's, or the
 * number), blocked and ignored signals, getpriority(), argv and environment on one line. */
function probe(): Uint8Array {
  const labels = ['fds=', ' cwd=', ' ids=', ' grp=', ' sess=', ' mask=', ' ign=', ' prio=', ' argv=', ' env=', 'own', 'parent', '/proc/self/environ'];
  const at: Record<string, number> = {};
  const d = new Data(0x100);
  for (const l of labels) at[l] = d.str(l);
  const sys: [string, number, string?][] = [
    ['SYS_write', 3], ['SYS_exit_group', 1], ['SYS_fcntl', 3], ['SYS_getcwd', 2], ['SYS_getuid', 0], ['SYS_geteuid', 0],
    ['SYS_getgid', 0], ['SYS_getegid', 0], ['SYS_getpid', 0], ['SYS_getppid', 0], ['SYS_getpgid', 1], ['SYS_getsid', 1],
    ['SYS_rt_sigprocmask', 4], ['SYS_rt_sigaction', 4], ['SYS_getpriority', 2], ['SYS_openat', 4], ['SYS_read', 3],
    ['__cl_get_argc', 0, 'i32'], ['__cl_copy_argv', 2, 'i32'],
  ];
  const imports = sys.map(([name, n, r]) => `(import "wali" "${name}" (func $${name}${n ? ` (param${' i32'.repeat(n)})` : ''} (result ${r ?? 'i64'})))`);
  const puts = (l: string): string => `(call $puts (i32.const ${at[l]}))`;
  const comma = '(call $putc (i32.const 44))';
  return wat(`(module
    ${imports.join('\n')}
    (import "env" "memory" (memory 2 32768 shared))
    ${d.wat()}
    (global $out (mut i32) (i32.const 0x10000))
    (func $putc (param $c i32)
      (i32.store8 (global.get $out) (local.get $c))
      (global.set $out (i32.add (global.get $out) (i32.const 1))))
    (func $puts (param $p i32)
      (block $done (loop $l
        (br_if $done (i32.eqz (i32.load8_u (local.get $p))))
        (call $putc (i32.load8_u (local.get $p)))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (br $l))))
    (func $dec (param $v i64)
      (if (i64.lt_s (local.get $v) (i64.const 0)) (then
        (call $putc (i32.const 45))
        (local.set $v (i64.sub (i64.const 0) (local.get $v)))))
      (if (i64.ge_u (local.get $v) (i64.const 10)) (then (call $dec (i64.div_u (local.get $v) (i64.const 10)))))
      (call $putc (i32.add (i32.const 48) (i32.wrap_i64 (i64.rem_u (local.get $v) (i64.const 10))))))
    (func $hex (param $v i64) (local $i i32) (local $d i32)
      (local.set $i (i32.const 60))
      (loop $l
        (local.set $d (i32.wrap_i64 (i64.and (i64.shr_u (local.get $v) (i64.extend_i32_u (local.get $i))) (i64.const 15))))
        (call $putc (i32.add (local.get $d) (select (i32.const 87) (i32.const 48) (i32.ge_u (local.get $d) (i32.const 10)))))
        (local.set $i (i32.sub (local.get $i) (i32.const 4)))
        (br_if $l (i32.ge_s (local.get $i) (i32.const 0)))))
    (func $rel (param $mine i64) (param $pid i64) (param $parent i64)
      (if (i64.eq (local.get $mine) (local.get $pid)) (then ${puts('own')} (return)))
      (if (i64.eq (local.get $mine) (local.get $parent)) (then ${puts('parent')} (return)))
      (call $dec (local.get $mine)))
    (func (export "_start") (local $i i32) (local $n i64) (local $set i64) (local $len i32)
      ${puts('fds=')}
      (local.set $i (i32.const 0))
      (loop $l
        (local.set $n (call $SYS_fcntl (local.get $i) (i32.const ${A.F_GETFD}) (i32.const 0)))
        (if (i64.ge_s (local.get $n) (i64.const 0)) (then
          (if (i32.ne (global.get $out) (i32.const ${0x10000 + 4})) (then ${comma}))
          (call $dec (i64.extend_i32_u (local.get $i)))
          (if (i64.ne (local.get $n) (i64.const 0)) (then (call $putc (i32.const 99))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $l (i32.lt_u (local.get $i) (i32.const 64))))
      ${puts(' cwd=')}
      (drop (call $SYS_getcwd (i32.const 0x8100) (i32.const 512)))
      (call $puts (i32.const 0x8100))
      ${puts(' ids=')}
      (call $dec (call $SYS_getuid)) ${comma} (call $dec (call $SYS_geteuid)) ${comma}
      (call $dec (call $SYS_getgid)) ${comma} (call $dec (call $SYS_getegid))
      ${puts(' grp=')}
      (call $rel (call $SYS_getpgid (i32.const 0)) (call $SYS_getpid) (call $SYS_getpgid (i32.wrap_i64 (call $SYS_getppid))))
      ${puts(' sess=')}
      (call $rel (call $SYS_getsid (i32.const 0)) (call $SYS_getpid) (call $SYS_getsid (i32.wrap_i64 (call $SYS_getppid))))
      ${puts(' mask=')}
      (drop (call $SYS_rt_sigprocmask (i32.const ${A.SIG_BLOCK}) (i32.const 0) (i32.const 0x8000) (i32.const 8)))
      (call $hex (i64.load (i32.const 0x8000)))
      (local.set $i (i32.const 1))
      (loop $l
        (if (i64.ge_s (call $SYS_rt_sigaction (local.get $i) (i32.const 0) (i32.const 0x8040) (i32.const 8)) (i64.const 0)) (then
          (if (i32.eq (i32.load (i32.const 0x8040)) (i32.const ${A.SIG_IGN | 0})) (then
            (local.set $set (i64.or (local.get $set) (i64.shl (i64.const 1) (i64.extend_i32_u (i32.sub (local.get $i) (i32.const 1))))))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $l (i32.le_u (local.get $i) (i32.const 64))))
      ${puts(' ign=')}
      (call $hex (local.get $set))
      ${puts(' prio=')}
      (call $dec (call $SYS_getpriority (i32.const 0) (i32.const 0)))
      ${puts(' argv=')}
      (local.set $i (i32.const 0))
      (block $done (loop $l
        (br_if $done (i32.ge_u (local.get $i) (call $__cl_get_argc)))
        (if (local.get $i) (then ${comma}))
        (drop (call $__cl_copy_argv (i32.const 0x9000) (local.get $i)))
        (call $puts (i32.const 0x9000))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $l)))
      ${puts(' env=')}
      (local.set $n (call $SYS_openat (i32.const ${A.AT_FDCWD}) (i32.const ${at['/proc/self/environ']}) (i32.const 0) (i32.const 0)))
      (if (i64.ge_s (local.get $n) (i64.const 0)) (then
        (local.set $len (i32.wrap_i64 (call $SYS_read (i32.wrap_i64 (local.get $n)) (i32.const 0xa000) (i32.const 4000))))
        (local.set $i (i32.const 0))
        (block $done (loop $l
          (br_if $done (i32.ge_s (local.get $i) (i32.sub (local.get $len) (i32.const 1))))
          (if (i32.load8_u (i32.add (i32.const 0xa000) (local.get $i)))
            (then (call $putc (i32.load8_u (i32.add (i32.const 0xa000) (local.get $i)))))
            (else ${comma}))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $l)))))
      (call $putc (i32.const 10))
      (drop (call $SYS_write (i32.const 1) (i32.const 0x10000) (i32.sub (global.get $out) (i32.const 0x10000))))
      (drop (call $SYS_exit_group (i32.const 0)))))`);
}

/** The probe's line as fields. */
function fields(out: string): Record<string, string> {
  const line = out.split('\n').find((l) => l.startsWith('fds='));
  assert.ok(line, `no probe output in ${JSON.stringify(out)}`);
  return Object.fromEntries(line.split(' ').map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
}

/** A child that opens /dev/tty and exits with 100 + errno if it has no terminal, 1 or 2 if the terminal's session or
 * foreground group is not its own (TIOCGSID, TIOCGPGRP), else 0. */
function ttyProbe(): Uint8Array {
  const sys: [string, number][] = [['SYS_openat', 4], ['SYS_ioctl', 3], ['SYS_getsid', 1], ['SYS_getpgid', 1], ['SYS_exit_group', 1]];
  const imports = sys.map(([name, n]) => `(import "wali" "${name}" (func $${name} (param${' i32'.repeat(n)}) (result i64)))`);
  const exit = (code: string): string => `(drop (call $SYS_exit_group ${code}))`;
  return wat(`(module
    ${imports.join('\n')}
    (import "env" "memory" (memory 1 32768 shared))
    (data (i32.const 0x100) "/dev/tty\\00")
    (func (export "_start") (local $fd i64)
      (local.set $fd (call $SYS_openat (i32.const ${A.AT_FDCWD}) (i32.const 0x100) (i32.const ${A.O_RDWR}) (i32.const 0)))
      (if (i64.lt_s (local.get $fd) (i64.const 0)) (then ${exit('(i32.add (i32.const 100) (i32.wrap_i64 (i64.sub (i64.const 0) (local.get $fd))))')}))
      (drop (call $SYS_ioctl (i32.wrap_i64 (local.get $fd)) (i32.const ${A.TIOCGSID}) (i32.const 0x200)))
      (if (i64.ne (i64.extend_i32_s (i32.load (i32.const 0x200))) (call $SYS_getsid (i32.const 0))) (then ${exit('(i32.const 1)')}))
      (drop (call $SYS_ioctl (i32.wrap_i64 (local.get $fd)) (i32.const ${A.TIOCGPGRP}) (i32.const 0x200)))
      (if (i64.ne (i64.extend_i32_s (i32.load (i32.const 0x200))) (call $SYS_getpgid (i32.const 0))) (then ${exit('(i32.const 2)')}))
      ${exit('(i32.const 0)')}))`);
}

/** A child that tries setgid(0) and setuid(0): exits with 1 if the first was refused, plus 2 if the second was. */
function setidProbe(): Uint8Array {
  return wat(`(module
    (import "wali" "SYS_setgid" (func $setgid (param i32) (result i64)))
    (import "wali" "SYS_setuid" (func $setuid (param i32) (result i64)))
    (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
    (import "env" "memory" (memory 1 32768 shared))
    (func (export "_start")
      (drop (call $exit (i32.or
        (i64.lt_s (call $setgid (i32.const 0)) (i64.const 0))
        (i32.shl (i64.lt_s (call $setuid (i32.const 0)) (i64.const 0)) (i32.const 1)))))))`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A standard input that a read waits on (a writer holds it) until `go` puts a byte in and lets it go. */
function waitingStdin(): { pipe: Pipe; go: () => void } {
  const pipe = new Pipe(4096);
  const writer = new PipeEnd(pipe, A.O_WRONLY, () => {});
  let gone = false;
  return {
    pipe,
    go: () => {
      if (gone) return;
      gone = true;
      pipe.put(new Uint8Array([1]));
      writer.ref();
      writer.unref();
    },
  };
}

describe('posix_spawn without fork (wali.SYS_h5box_spawn)', () => {
  let t: TestKernel;
  let n = 0;
  before(() => {
    t = boot();
    const k = t.kernel;
    k.writeFile('/tmp/probe', probe(), 0o755);
    k.writeFile('/tmp/ttyprobe', ttyProbe(), 0o755);
    k.writeFile('/tmp/setidprobe', setidProbe(), 0o755);
    for (const dir of ['p1', 'p2', 'p3']) k.mkdirp(`/tmp/ps/${dir}`);
    k.writeFile('/tmp/ps/p1/prog', probe(), 0o644);
    k.writeFile('/tmp/ps/p2/prog', probe(), 0o755);
    k.writeFile('/tmp/ps/p3/prog', 'echo not a program\n', 0o755);
    k.writeFile('/tmp/ps/file', 'just a file\n', 0o755);
    k.writeFile('/tmp/ps/secret', 'root only\n', 0o600);
  });
  after(() => t.stop());

  const exists = (path: string): boolean => {
    try {
      t.kernel.vfs.resolveInode(t.kernel.hostCtx, t.kernel.vfs.root, path, true, null);
      return true;
    } catch {
      return false;
    }
  };
  const held = (): number[] => {
    const limits = t.kernel.limits as unknown as { starting: number; startingBytes: number };
    return [t.kernel.tasks.size, t.kernel.procs.size, limits.starting, limits.startingBytes];
  };
  /** Until the kernel holds as much as `before` again (a child that is still exiting), or the assertion. */
  const heldAsBefore = async (before: number[]): Promise<void> => {
    for (let i = 0; i < 200 && held().join() !== before.join(); i++) await sleep(10);
    assert.deepEqual(held(), before, 'tasks, processes and reservations as before');
  };
  /** Until the process waits in a read (of its standard input). */
  const reading = async (proc: Process): Promise<void> => {
    const task = t.kernel.tasks.get(proc.pid)!;
    for (let i = 0; task.call !== K.read || task.waiter === null; i++) {
      assert.ok(i < 2000 && proc.state === 'running', 'it never waited in a read');
      await sleep(5);
    }
  };
  const install = (p: Parent, s: Spawn): string => {
    const path = `/tmp/ps-parent-${n++}`;
    t.kernel.writeFile(path, p.build(s), 0o755);
    return path;
  };

  /** Runs a parent made by `p` that spawns `s`; nothing it started is left when it has exited. */
  async function spawn(p: Parent, s: Spawn, opts: { uid?: number; gid?: number; limits?: { tasks?: number; memoryBytes?: number } } = {}): Promise<RunResult> {
    const path = install(p, s);
    const before = held();
    const r = await run(t.kernel, { path, argv: ['parent'], env: ['PATH=/bin'], uid: opts.uid ?? 0, gid: opts.gid ?? 0, limits: opts.limits, timeoutMs: 20000 });
    await heldAsBefore(before);
    return r;
  }
  const ran = (r: RunResult): Record<string, string> => {
    assert.equal(r.code, 0, JSON.stringify(r));
    return fields(r.stdout);
  };
  const failed = (r: RunResult, errno: number, what = ''): void => assert.equal(r.code, 200 + errno, `${what}: ${JSON.stringify(r)}`);

  it('starts the program with its argv and environment; the child has the directory, the descriptors and no mask', async () => {
    const f = ran(await spawn(new Parent(), { path: '/tmp/probe', argv: ['probe', 'one', 'two'], env: ['A=1', 'B=2'] }));
    assert.deepEqual(
      [f.argv, f.env, f.fds, f.cwd, f.mask, f.ign, f.grp, f.sess, f.ids],
      ['probe,one,two', 'A=1,B=2', '0,1,2', '/', hex(0n), hex(0n), 'parent', 'parent', '0,0,0,0'],
    );
  });

  it('inherits the descriptors without FD_CLOEXEC, after the file actions done in the order they were added', async () => {
    const p = new Parent();
    p.ok('SYS_pipe2', p.d.zero(8), 0); // 3, 4
    p.ok('SYS_pipe2', p.d.zero(8), A.O_CLOEXEC); // 5, 6
    const actions: Action[] = [
      ['open', 7, '/tmp/ps/a.txt', A.O_WRONLY | A.O_CREAT | A.O_TRUNC, 0o640],
      ['dup2', 5, 8], // from a descriptor with FD_CLOEXEC: the copy has none
      ['dup2', 6, 6], // onto itself: clears FD_CLOEXEC (Linux, musl)
      ['close', 4],
      ['close', 30], // not open: musl leaves the error alone
      ['dup2', 7, 9],
      ['close', 7], // after the dup2 above: the order counts
    ];
    assert.equal(ran(await spawn(p, { path: '/tmp/probe', actions })).fds, '0,1,2,3,6,8,9');
    assert.equal(t.kernel.vfs.resolveInode(t.kernel.hostCtx, t.kernel.vfs.root, '/tmp/ps/a.txt', true, null).mode & 0o777, 0o640);
  });

  it('opens as musl does: at the lowest free descriptor, moved to the one asked for (which then has no FD_CLOEXEC)', async () => {
    const actions: Action[] = [
      ['open', 3, '/tmp/probe', A.O_RDONLY | A.O_CLOEXEC, 0], // the lowest: keeps FD_CLOEXEC, closed by the exec
      ['open', 9, '/tmp/probe', A.O_RDONLY | A.O_CLOEXEC, 0], // opened at 4, moved to 9
    ];
    assert.equal(ran(await spawn(new Parent(), { path: '/tmp/probe', actions })).fds, '0,1,2,9');
  });

  it('changes directory with chdir and fchdir, and finds a relative program from there', async () => {
    assert.equal(ran(await spawn(new Parent(), { path: './probe', actions: [['chdir', '/tmp']] })).cwd, '/tmp');
    const p = new Parent();
    p.ok('SYS_openat', A.AT_FDCWD, p.d.str('/tmp/ps'), A.O_RDONLY | A.O_DIRECTORY, 0); // 3
    const f = ran(await spawn(p, { path: 'p2/prog', actions: [['fchdir', 3], ['close', 3]] }));
    assert.deepEqual([f.cwd, f.fds, f.argv], ['/tmp/ps', '0,1,2', 'prog']);
  });

  it('fails with the errno of the action that failed and leaves no child; what earlier actions made stays, as on Linux', async () => {
    const fails = async (actions: Action[], errno: number, what: string, path = '/tmp/probe'): Promise<void> =>
      failed(await spawn(new Parent(), { path, actions }), errno, what);
    await fails([['open', 3, '/tmp/ps/missing', A.O_RDONLY, 0]], E.NOENT, 'open');
    await fails([['dup2', 20, 3]], E.BADF, 'dup2 from a closed descriptor');
    await fails([['dup2', 20, 20]], E.BADF, 'dup2 of a closed descriptor onto itself');
    await fails([['chdir', '/tmp/ps/file']], E.NOTDIR, 'chdir to a file');
    await fails([['chdir', '/tmp/ps/none']], E.NOENT, 'chdir to nothing');
    await fails([['fchdir', 0]], E.NOTDIR, 'fchdir to a pipe');
    await fails([['open', 3, '/tmp/ps/made', A.O_WRONLY | A.O_CREAT, 0o644], ['open', 4, '/tmp/ps/missing', A.O_RDONLY, 0]], E.NOENT, 'second open');
    assert.ok(exists('/tmp/ps/made'), 'the first open made the file');
    await fails([['close', 0], ['dup2', 0, 1]], E.BADF, "an action's error comes before the program's", '/tmp/ps/none');
  });

  it('reports a missing program, one it may not run and one that is no program as Linux does', async () => {
    const fails = async (path: string, errno: number, what: string): Promise<void> => failed(await spawn(new Parent(), { path }), errno, what);
    await fails('/tmp/ps/none', E.NOENT, 'missing');
    await fails('', E.NOENT, 'empty path');
    await fails('/tmp/ps/p1/prog', E.ACCES, 'no execute permission');
    await fails('/tmp/ps', E.ACCES, 'a directory');
    await fails('/tmp/ps/p3/prog', E.NOEXEC, 'text without #!');
    await fails('/tmp/ps/file/prog', E.NOTDIR, 'through a file');
  });

  it("posix_spawnp looks the name up in the caller's PATH as musl's execvpe does, after the file actions, which run once", async () => {
    const found = async (search: string, s: Partial<Spawn> = {}): Promise<Record<string, string>> => ran(await spawn(new Parent(), { path: 'prog', search, ...s }));
    const fails = async (path: string, search: string, errno: number, what: string): Promise<void> => failed(await spawn(new Parent(), { path, search }), errno, what);
    assert.equal((await found('/tmp/ps/p1:/tmp/ps/p2')).argv, 'prog', 'EACCES is remembered and the search goes on');
    assert.ok(await found('/tmp/ps/none:/tmp/ps/file:/tmp/ps/p2'), 'ENOENT and ENOTDIR go on');
    assert.equal((await found(':/tmp/ps/none', { actions: [['chdir', '/tmp/ps/p2']] })).cwd, '/tmp/ps/p2', 'an empty entry is the directory the actions left');
    assert.ok(await found('/tmp/ps/none', { path: '/tmp/ps/p2/prog' }), 'a name with a slash is not looked up');
    const once: Action[] = [['open', 5, '/tmp/ps/once', A.O_WRONLY | A.O_CREAT | A.O_EXCL, 0o644]];
    assert.equal((await found('/tmp/ps/p1:/tmp/ps/none:/tmp/ps/p2', { actions: once })).fds, '0,1,2,5', 'O_EXCL: done once');
    await fails('prog', '/tmp/ps/p1:/tmp/ps/none', E.ACCES, 'only one it may not run');
    await fails('prog', '/tmp/ps/none:/tmp/ps/file', E.NOTDIR, "nowhere: the last directory's error");
    await fails('prog', '/tmp/ps/file:/tmp/ps/none', E.NOENT, "nowhere: the last directory's error, again");
    await fails('prog', '/tmp/ps/p3:/tmp/ps/p2', E.NOEXEC, 'ENOEXEC ends the search (no /bin/sh)');
    await fails('', '/tmp/ps/p2', E.NOENT, 'empty name');
    await fails('x'.repeat(256), '/tmp/ps/p2', E.NAMETOOLONG, 'longer than NAME_MAX');
  });

  it("the child keeps the caller's signal mask and what it ignores; handlers go back to the default; the caller's mask is as it was", async () => {
    const p = new Parent();
    const ign = p.d.zero(24);
    p.d.u32(ign, A.SIG_IGN);
    const handler = p.d.zero(24);
    p.d.u32(handler, 5); // a function-table slot: never called, the signal never comes
    const set = p.d.zero(8);
    p.d.u64(set, sigs([A.SIG.USR2, A.SIG.HUP]));
    const now = p.d.zero(8);
    p.ok('SYS_rt_sigaction', A.SIG.INT, ign, 0, 8).ok('SYS_rt_sigaction', A.SIG.TERM, ign, 0, 8).ok('SYS_rt_sigaction', A.SIG.USR1, handler, 0, 8);
    p.ok('SYS_rt_sigprocmask', A.SIG_BLOCK, set, 0, 8);
    p.after(`(drop ${p.call('SYS_rt_sigprocmask', A.SIG_BLOCK, 0, now, 8)})`);
    p.after(`(if (i64.ne (i64.load (i32.const ${now})) (i64.load (i32.const ${set}))) (then (drop (call $SYS_exit_group (i32.const 198)))))`);
    let f = ran(await spawn(p, { path: '/tmp/probe' }));
    assert.deepEqual([f.mask, f.ign], [hex(sigs([A.SIG.USR2, A.SIG.HUP])), hex(sigs([A.SIG.INT, A.SIG.TERM]))]);
    // POSIX_SPAWN_SETSIGMASK (SIGKILL and SIGSTOP cannot be blocked) and POSIX_SPAWN_SETSIGDEF.
    const attr = { flags: SETSIGMASK | SETSIGDEF, mask: [A.SIG.QUIT, A.SIG.KILL, A.SIG.STOP], def: [A.SIG.TERM, A.SIG.USR1] };
    f = ran(await spawn(p, { path: '/tmp/probe', attr }));
    assert.deepEqual([f.mask, f.ign], [hex(sigs([A.SIG.QUIT])), hex(sigs([A.SIG.INT]))]);
  });

  it('POSIX_SPAWN_SETPGROUP and POSIX_SPAWN_SETSID', async () => {
    const at = async (attr: Attr | undefined): Promise<string> => {
      const f = ran(await spawn(new Parent(), { path: '/tmp/probe', attr }));
      return `${f.grp} ${f.sess}`;
    };
    assert.equal(await at(undefined), 'parent parent');
    assert.equal(await at({ flags: 0, pgrp: 0 }), 'parent parent', 'a group without the flag');
    assert.equal(await at({ flags: SETPGROUP, pgrp: 0 }), 'own parent');
    assert.equal(await at({ flags: SETSID }), 'own own');
    // The caller's own group, by number (the caller leads it).
    const p = new Parent();
    const attr = spawnattr(p.d, { flags: SETPGROUP });
    p.before(`(i32.store (i32.const ${attr + 4}) (i32.wrap_i64 ${p.call('SYS_getpid')}))`);
    const f = ran(await spawn(p, { path: '/tmp/probe', attr }));
    assert.equal(`${f.grp} ${f.sess}`, 'parent parent');
    failed(await spawn(new Parent(), { path: '/tmp/probe', attr: { flags: SETPGROUP, pgrp: 99999 } }), E.PERM, 'a group that is not there');
    // A group of another session (a process the test starts leads one of its own).
    const stdin = waitingStdin();
    const other = await t.kernel.spawn({ path: install(new Parent().ok('SYS_read', 0, 0x800, 1), { path: '/tmp/probe' }), argv: ['other'], env: [], stdinPipe: stdin.pipe });
    try {
      await reading(other);
      failed(await spawn(new Parent(), { path: '/tmp/probe', attr: { flags: SETPGROUP, pgrp: other.pgid } }), E.PERM, "another session's group");
    } finally {
      stdin.go();
      await t.kernel.waitExit(other);
    }
    failed(await spawn(new Parent(), { path: '/tmp/probe', attr: { flags: SETPGROUP, pgrp: -5 } }), E.INVAL, 'a negative group');
    failed(await spawn(new Parent(), { path: '/tmp/probe', attr: { flags: SETSID | SETPGROUP, pgrp: 0 } }), E.PERM, 'setpgid of a session leader');
  });

  it('POSIX_SPAWN_RESETIDS: the effective ids become the real ones, before the file actions are done', async () => {
    // Real 1000, effective (and saved) 0: root as long as the effective id is.
    const root = (): Parent => new Parent().ok('SYS_setresgid', 1000, 0, 0).ok('SYS_setresuid', 1000, 0, 0);
    assert.equal(ran(await spawn(root(), { path: '/tmp/probe' })).ids, '1000,0,1000,0');
    assert.equal(ran(await spawn(root(), { path: '/tmp/probe', attr: { flags: RESETIDS } })).ids, '1000,1000,1000,1000');
    const secret: Action[] = [['open', 3, '/tmp/ps/secret', A.O_RDONLY, 0]];
    assert.equal(ran(await spawn(root(), { path: '/tmp/probe', actions: secret })).fds, '0,1,2,3');
    failed(await spawn(root(), { path: '/tmp/probe', actions: secret, attr: { flags: RESETIDS } }), E.ACCES, 'opened as the child');
    // Not root (effective 2000, saved 0): only the effective id goes back.
    const user = (): Parent => new Parent().ok('SYS_setresgid', 1000, 1000, 1000).ok('SYS_setresuid', 1000, 2000, 0);
    assert.equal(ran(await spawn(user(), { path: '/tmp/probe' })).ids, '1000,2000,1000,1000');
    assert.equal(ran(await spawn(user(), { path: '/tmp/probe', attr: { flags: RESETIDS } })).ids, '1000,1000,1000,1000');
  });

  it('a program started (execve, posix_spawn with or without RESETIDS) has its saved ids set to the effective ones', async () => {
    // Real 1000, effective 2000, saved 0 (and so the group ids): Linux's execve copies the effective ids to the saved
    // ones, after which neither setgid(0) nor setuid(0) is allowed.
    const ids = (p: Parent): Parent => p.ok('SYS_setresgid', 1000, 2000, 0).ok('SYS_setresuid', 1000, 2000, 0);
    assert.equal(ran(await spawn(ids(new Parent()), { path: '/tmp/probe' })).ids, '1000,2000,1000,2000', 'the ids as set');
    const both = 3;
    assert.equal((await spawn(ids(new Parent()), { path: '/tmp/setidprobe' })).code, both, 'posix_spawn');
    assert.equal((await spawn(ids(new Parent()), { path: '/tmp/setidprobe', attr: { flags: RESETIDS } })).code, both, 'with RESETIDS');
    const d = new Data(0x1000);
    const path = d.str('/tmp/setidprobe');
    const argv = d.strv(['setidprobe']);
    const envp = d.strv([]);
    const exec = wat(`(module
      (import "wali" "SYS_setresgid" (func $setresgid (param i32 i32 i32) (result i64)))
      (import "wali" "SYS_setresuid" (func $setresuid (param i32 i32 i32) (result i64)))
      (import "wali" "SYS_execve" (func $execve (param i32 i32 i32) (result i64)))
      (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
      (import "env" "memory" (memory 1 32768 shared))
      ${d.wat()}
      (func (export "_start")
        (drop (call $setresgid (i32.const 1000) (i32.const 2000) (i32.const 0)))
        (drop (call $setresuid (i32.const 1000) (i32.const 2000) (i32.const 0)))
        (drop (call $execve (i32.const ${path}) (i32.const ${argv}) (i32.const ${envp})))
        (drop (call $exit (i32.const 99)))))`);
    t.kernel.writeFile('/tmp/ps-exec-setid', exec, 0o755);
    const r = await run(t.kernel, { path: '/tmp/ps-exec-setid', argv: ['exec'], env: [], uid: 0, gid: 0, timeoutMs: 20000 });
    assert.equal(r.code, both, `execve: ${JSON.stringify(r)}`);
  });

  it("/dev/tty in a file action is the caller's terminal; there is none with POSIX_SPAWN_SETSID (setsid comes first)", async () => {
    const k = t.kernel;
    for (const setsid of [false, true]) {
      const tty = k.createTty();
      let out = '';
      tty.onOutput = (d) => (out += new TextDecoder().decode(d));
      const attr = setsid ? { flags: SETSID } : undefined;
      const path = install(new Parent(), { path: '/tmp/probe', actions: [['open', 3, '/dev/tty', A.O_RDWR, 0]], attr });
      const proc = await k.spawn({ path, argv: ['parent'], env: [], tty });
      assert.equal((await k.waitExit(proc)) >> 8, setsid ? 200 + E.NXIO : 0, out);
      if (!setsid) assert.equal(fields(out.replace(/\r/g, '')).fds, '0,1,2,3');
    }
  });

  it('a terminal a file action opens is the controlling terminal of a child with POSIX_SPAWN_SETSID only, never the caller\'s', async () => {
    // As on Linux, where the child does setsid before the actions: a session leader without a terminal takes the
    // first one it opens (without O_NOCTTY) that no session has; any other process takes none.
    const k = t.kernel;
    for (const [setsid, callerTty] of [[false, false], [false, true], [true, false], [true, true]]) {
      const free = k.createTty();
      const own = callerTty ? k.createTty() : undefined;
      const actions: Action[] = [['open', 3, `/dev/pts/${free.index}`, A.O_RDWR, 0]];
      const path = install(new Parent(), { path: '/tmp/ttyprobe', actions, attr: setsid ? { flags: SETSID } : undefined });
      const proc = await k.spawn({ path, argv: ['parent'], env: [], tty: own });
      const what = `setsid ${setsid}, the caller has a terminal: ${callerTty}`;
      // Without SETSID the child has the caller's terminal, or none.
      assert.equal((await k.waitExit(proc)) >> 8, setsid || callerTty ? 0 : 100 + E.NXIO, what);
      assert.deepEqual([free.session, free.fgPgid], [0, 0], `${what}: no session has the terminal now`);
    }
    // With O_NOCTTY it takes none.
    const free = k.createTty();
    const nocttyPath = install(new Parent(), { path: '/tmp/ttyprobe', actions: [['open', 3, `/dev/pts/${free.index}`, A.O_RDWR | A.O_NOCTTY, 0]], attr: { flags: SETSID } });
    assert.equal((await k.waitExit(await k.spawn({ path: nocttyPath, argv: ['parent'], env: [] }))) >> 8, 100 + E.NXIO, 'O_NOCTTY');
    // When the child is not started after all, the terminal it took is no session's again.
    const take: Action = ['open', 3, `/dev/pts/${free.index}`, A.O_RDWR, 0];
    failed(await spawn(new Parent(), { path: '/tmp/ttyprobe', actions: [take, ['open', 4, '/tmp/ps/missing', A.O_RDONLY, 0]], attr: { flags: SETSID } }), E.NOENT, 'a later action');
    assert.equal(free.session, 0, 'after a failing action');
    failed(await spawn(new Parent(), { path: '/tmp/ps/none', actions: [take], attr: { flags: SETSID } }), E.NOENT, 'no program');
    assert.equal(free.session, 0, 'after a missing program');
    failed(await spawn(new Parent(), { path: '/tmp/ttyprobe', actions: [take], attr: { flags: SETSID } }, { limits: { tasks: 1 } }), E.AGAIN, 'no task left');
    assert.equal(free.session, 0, 'after a refused reservation');
  });

  it('a terminal taken for a POSIX_SPAWN_SETSID child is no group\'s until the child is made: ^C and a hangup then do not reach the caller', async () => {
    // On Linux the child is made first and gets them (SIGINT, SIGHUP). Here the child is not made yet: ^C signals no
    // one, and a terminal hung up by then is not the child's.
    const k = t.kernel;
    const readers = (path: string): number => {
      try {
        return (k.vfs.resolveInode(k.hostCtx, k.vfs.root, path, true, null) as unknown as { bound: Pipe | null }).bound?.readers ?? 0;
      } catch {
        return 0;
      }
    };
    for (const what of ['^C', 'a hangup']) {
      const master = openPtmx(k, A.O_RDWR | A.O_NOCTTY, null) as PtyMaster;
      master.ref();
      master.ioctl(null, A.TIOCSPTLCK, 0);
      const tty = master.tty;
      const fifo = `/tmp/ps/fifo-tty-${what === '^C' ? 'intr' : 'hup'}`;
      const p = new Parent();
      p.ok('SYS_mknodat', A.AT_FDCWD, p.d.str(fifo), A.S_IFIFO | 0o644, 0);
      // The terminal is taken by the first action; the second waits for a writer, the child not made yet.
      const actions: Action[] = [['open', 3, `/dev/pts/${tty.index}`, A.O_RDWR, 0], ['open', 4, fifo, A.O_RDONLY, 0]];
      const path = install(p, { path: '/tmp/ttyprobe', actions, attr: { flags: SETSID } });
      const before = held();
      const proc: Process = await k.spawn({ path, argv: ['parent'], env: [] });
      const exited = k.waitExit(proc);
      for (let i = 0; readers(fifo) === 0; i++) {
        assert.ok(i < 2000 && proc.state === 'running', 'the open of the FIFO never waited');
        await sleep(5);
      }
      assert.notEqual(tty.session, 0, 'the terminal was taken');
      if (what === '^C') tty.input(Uint8Array.of(3));
      else master.unref();
      await sleep(50);
      const writer = await k.openFifo(k.vfs.resolveInode(k.hostCtx, k.vfs.root, fifo, true, null), A.O_WRONLY | A.O_NONBLOCK, null);
      try {
        // After ^C the child has the terminal; after a hangup it has none (ENXIO).
        assert.equal(await exited, (what === '^C' ? 0 : 100 + E.NXIO) << 8, `${what}: the caller is not signalled, the child as said`);
      } finally {
        writer.ref();
        writer.unref();
        if (what === '^C') master.unref();
      }
      assert.deepEqual([tty.session, tty.fgPgid], [0, 0], `${what}: no session has the terminal now`);
      await heldAsBefore(before);
    }
  });

  it("the child keeps the caller's nice value", async () => {
    assert.equal(ran(await spawn(new Parent().ok('SYS_setpriority', 0, 0, 5), { path: '/tmp/probe' })).prio, '15');
  });

  it("counts against the caller's limits: RLIMIT_NPROC, the command's tasks and memory, RLIMIT_NOFILE for dup2", async () => {
    const rlimit = (p: Parent, resource: number, v: bigint): Parent => {
      const at = p.d.zero(16);
      p.d.u64(at, v);
      p.d.u64(at + 8, v);
      return p.ok('SYS_prlimit64', 0, resource, at, 0);
    };
    failed(await spawn(rlimit(new Parent(), A.RLIMIT_NPROC, 1n), { path: '/tmp/probe' }, { uid: 1000, gid: 1000 }), E.AGAIN, 'RLIMIT_NPROC');
    failed(await spawn(new Parent(), { path: '/tmp/probe' }, { limits: { tasks: 1 } }), E.AGAIN, "the command's tasks");
    const parentBytes = PARENT_PAGES * 65536;
    failed(await spawn(new Parent(), { path: '/tmp/probe' }, { limits: { memoryBytes: parentBytes + 65536 } }), E.NOMEM, "the command's memory");
    assert.ok(ran(await spawn(new Parent(), { path: '/tmp/probe' }, { limits: { tasks: 2, memoryBytes: parentBytes + 4 * 65536 } })));
    failed(await spawn(rlimit(new Parent(), A.RLIMIT_NOFILE, 8n), { path: '/tmp/probe', actions: [['dup2', 1, 8]] }), E.BADF, 'dup2 at RLIMIT_NOFILE');
  });

  it("the child's copy of the descriptors goes however the call ends: an action, the program, a limit, or the child's exit", async () => {
    // The parent holds a pipe's write end (4), copied for the child; once the call is over and the parent waits on
    // its standard input, its own descriptor is the only one that holds the end.
    const k = t.kernel;
    const parentBytes = PARENT_PAGES * 65536;
    const cases: [string, Spawn, { tasks?: number; memoryBytes?: number } | undefined, number][] = [
      ['an action fails', { path: '/tmp/probe', actions: [['open', 5, '/tmp/ps/missing', A.O_RDONLY, 0]] }, undefined, 200 + E.NOENT],
      ['no program', { path: '/tmp/ps/none' }, undefined, 200 + E.NOENT],
      ["the command's tasks", { path: '/tmp/probe' }, { tasks: 1 }, 200 + E.AGAIN],
      ["the command's memory", { path: '/tmp/probe' }, { memoryBytes: parentBytes + 65536 }, 200 + E.NOMEM],
      ['the child ran', { path: '/tmp/probe' }, undefined, 0],
    ];
    for (const [what, s, limits, code] of cases) {
      const p = new Parent().ok('SYS_pipe2', 0x900, 0);
      p.atExit(`(drop ${p.call('SYS_read', 0, 0x908, 1)})`);
      const stdin = waitingStdin();
      const proc = await k.spawn({ path: install(p, s), argv: ['parent'], env: [], stdinPipe: stdin.pipe, limits });
      try {
        await reading(proc);
        assert.equal(proc.fds.get(4).refs, 1, what);
      } finally {
        stdin.go();
      }
      assert.equal((await k.waitExit(proc)) >> 8, code, what);
    }
  });

  it("a request with posix and any of Node's own fields (descriptors, directory, ids) is EINVAL, and holds nothing", async () => {
    const k = t.kernel;
    const sleeper = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '1000'], env: [], uid: 0, gid: 0 });
    try {
      const task = k.tasks.get(sleeper.pid)!;
      const posix = { actions: [], sigmask: null, sigdef: 0n, resetids: false, search: null };
      const req = { path: '/tmp/probe', argv: ['probe'], env: [], cwd: null, fds: [], pgid: -1, setsid: false, uid: -1, gid: -1, posix };
      const before = held();
      for (const extra of [{ fds: [0, 1, 2] }, { cwd: '/tmp' }, { uid: 0 }, { gid: 0 }]) {
        await assert.rejects(Promise.resolve().then(() => k.handlers[K.spawn](task, { ...req, ...extra })), (e: { errno?: number }) => e.errno === E.INVAL, JSON.stringify(extra));
      }
      assert.deepEqual(held(), before, 'nothing held');
    } finally {
      k.sendSignal(sleeper, A.SIG.KILL);
      await k.waitExit(sleeper);
    }
  });

  it('more file actions than the kernel takes are ENOMEM before any is done', async () => {
    const actions: Action[] = [['open', 3, '/tmp/ps/many', A.O_WRONLY | A.O_CREAT, 0o644], ...Array.from({ length: 4096 }, (): Action => ['close', 40])];
    failed(await spawn(new Parent(), { path: '/tmp/probe', actions }), E.NOMEM);
    assert.ok(!exists('/tmp/ps/many'));
  });

  it('on storage that must be asked again (Restart), each action and each try at the program runs again alone: nothing twice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-posix-spawn-'));
    try {
      // Directories the box has not read yet: the first lookup in each is a Restart, after the first action.
      for (const sub of ['one', 'two', 'bin']) mkdirSync(join(dir, sub));
      writeFileSync(join(dir, 'bin', 'prog'), probe(), { mode: 0o755 });
      await mount(t.kernel, '/mnt/ps', { type: 'directory', handle: fakeDirHandle(dir) });
      const actions: Action[] = [
        ['open', 3, '/mnt/ps/a', A.O_WRONLY | A.O_CREAT | A.O_EXCL, 0o644],
        ['open', 4, '/mnt/ps/one/b', A.O_WRONLY | A.O_CREAT | A.O_EXCL, 0o644],
        ['chdir', '/mnt/ps/two'],
        ['open', 5, 'c', A.O_WRONLY | A.O_CREAT | A.O_EXCL, 0o644],
      ];
      const restarts = injectRestarts.count;
      injectRestarts.on = true; // and every check of each step restarts it once
      let r: RunResult;
      try {
        r = await spawn(new Parent(), { path: 'prog', search: '/mnt/ps/none:/mnt/ps/bin', actions });
      } finally {
        injectRestarts.on = false;
      }
      assert.ok(injectRestarts.count > restarts, 'the storage was asked again');
      const f = ran(r);
      assert.deepEqual([f.fds, f.cwd], ['0,1,2,3,4,5', '/mnt/ps/two']);
      assert.deepEqual(readdirSync(dir, { recursive: true }).map(String).sort(), ['a', 'bin', 'bin/prog', 'one', 'one/b', 'two', 'two/c']);
    } finally {
      await unmount(t.kernel, '/mnt/ps');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens as the child, in the group it joins: not with a grant only the caller's own group holds", async () => {
    // The caller runs a command whose group (Process.childGroup) holds no grant; its own group holds the one /tmp's
    // filesystem needs for changes (SuperBlock.ungranted). Its child joins the command's group: it may not create
    // a file there through a file action any more than by itself.
    const k = t.kernel;
    const sb = k.vfs.resolveInode(k.hostCtx, k.vfs.root, '/tmp', true, null).sb;
    for (const command of [false, true]) {
      const p = new Parent().ok('SYS_read', 0, 0x800, 1); // until the test has set things up
      const path = install(p, { path: '/tmp/probe', actions: [['open', 3, `/tmp/ps/granted-${command}`, A.O_WRONLY | A.O_CREAT, 0o644]] });
      const stdin = waitingStdin();
      const proc = await k.spawn({ path, argv: ['parent'], env: [], stdinPipe: stdin.pipe, limits: {} });
      await reading(proc);
      if (command) k.limits.startCommand(proc, {}, []);
      sb.grants = new Set([proc.group!]);
      try {
        stdin.go();
        assert.equal((await k.waitExit(proc)) >> 8, command ? 200 + E.ROFS : 0, `a command running: ${command}`);
      } finally {
        sb.grants = null;
        k.limits.endCommand(proc);
      }
    }
  });

  it("holds the caller's signals while the file actions run: a FIFO's wait ends with SIGKILL only, which leaves nothing behind", async () => {
    const k = t.kernel;
    for (const sig of [A.SIG.TERM, A.SIG.STOP, A.SIG.KILL]) {
      const fifo = `/tmp/ps/fifo-${sig}`;
      const p = new Parent();
      p.ok('SYS_mknodat', A.AT_FDCWD, p.d.str(fifo), A.S_IFIFO | 0o644, 0);
      p.ok('SYS_pipe2', p.d.zero(8), 0); // 3, 4: copied for the child
      const path = install(p, { path: '/tmp/probe', actions: [['open', 5, fifo, A.O_RDONLY, 0]] });
      let out = '';
      const before = held();
      const proc: Process = await k.spawn({ path, argv: ['parent'], env: [], stdout: (d) => (out += new TextDecoder().decode(d)) });
      const task = k.tasks.get(proc.pid)!;
      for (let i = 0; task.call !== K.spawn; i++) {
        assert.ok(i < 2000, 'never got to the spawn');
        await sleep(5);
      }
      await sleep(50);
      const end = proc.fds.get(4) as PipeEnd;
      k.sendSignal(proc, sig);
      await sleep(50);
      if (sig === A.SIG.KILL) {
        assert.equal(await k.waitExit(proc), sig, 'killed at once');
        assert.equal(end.pipe.writers, 0, "the child's copy of the descriptors is gone");
        await heldAsBefore(before);
        assert.equal(out, '');
      } else {
        // SIGSTOP stops the caller, as on Linux, and the wait goes on.
        if (sig === A.SIG.STOP) assert.ok(proc.stopped, 'SIGSTOP stops the caller');
        else assert.equal(proc.state, 'running', 'SIGTERM waits until the call is over');
        // A writer comes, and writes nothing: the child, which reads nothing, may have exited before it would.
        const writer = await k.openFifo(k.vfs.resolveInode(k.hostCtx, k.vfs.root, fifo, true, null), A.O_WRONLY | A.O_NONBLOCK, null);
        try {
          for (let i = 0; i < 400 && !out.includes('fds='); i++) await sleep(10);
          assert.equal(fields(out).fds, '0,1,2,3,4,5', 'the child was started');
          if (sig === A.SIG.STOP) {
            assert.ok(proc.stopped, 'while the caller is stopped');
            k.sendSignal(proc, A.SIG.CONT);
          }
          assert.equal(await k.waitExit(proc), sig === A.SIG.STOP ? 0 : sig, 'then the signal takes the caller, or the call returns');
        } finally {
          writer.ref();
          writer.unref();
        }
        await heldAsBefore(before);
      }
    }
  });

  it('a SIGKILL while an action waits for storage (not asleep) ends the call there: no later action is done or waits for ever', async () => {
    const k = t.kernel;
    const dir = mkdtempSync(join(tmpdir(), 'h5box-posix-spawn-'));
    mkdirSync(join(dir, 'slow'));
    let reached!: () => void;
    const storageWaits = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // Reading the directory takes until the test lets it: the action awaits the storage, no waiter is set.
    const listed = async (at: string): Promise<void> => {
      if (at !== join(dir, 'slow')) return;
      reached();
      await gate;
    };
    await mount(k, '/mnt/slow', { type: 'directory', handle: fakeDirHandle(dir, { listed }) });
    const fifo = '/tmp/ps/fifo-slow';
    try {
      const p = new Parent();
      p.ok('SYS_mknodat', A.AT_FDCWD, p.d.str(fifo), A.S_IFIFO | 0o644, 0);
      p.ok('SYS_pipe2', p.d.zero(8), 0); // 3, 4: copied for the child
      const actions: Action[] = [
        ['open', 5, '/mnt/slow/slow/a', A.O_RDONLY | A.O_CREAT, 0o644],
        ['open', 6, '/tmp/ps/after-kill', A.O_WRONLY | A.O_CREAT, 0o644],
        ['open', 7, fifo, A.O_RDONLY, 0],
      ];
      const path = install(p, { path: '/tmp/probe', actions });
      const before = held();
      const proc: Process = await k.spawn({ path, argv: ['parent'], env: [] });
      const exited = k.waitExit(proc);
      assert.equal(await Promise.race([storageWaits.then(() => 'waiting'), exited]), 'waiting', 'the first action waits for the storage');
      const end = proc.fds.get(4) as PipeEnd;
      k.sendSignal(proc, A.SIG.KILL);
      assert.equal(await exited, A.SIG.KILL, 'killed at once');
      release();
      await sleep(200);
      const node = k.vfs.resolveInode(k.hostCtx, k.vfs.root, fifo, true, null) as unknown as { bound: Pipe | null };
      assert.equal(node.bound?.readers ?? 0, 0, 'no open of the FIFO is waiting');
      assert.equal(end.pipe.writers, 0, "the child's copy of the descriptors is gone");
      assert.ok(!exists('/tmp/ps/after-kill'), 'the next action was not done');
      await heldAsBefore(before);
    } finally {
      release();
      // An open left waiting for a writer (the failure) ends with one.
      const inode = k.vfs.resolveInode(k.hostCtx, k.vfs.root, fifo, true, null);
      await k.openFifo(inode, A.O_WRONLY | A.O_NONBLOCK, null).then((w) => (w.ref(), w.unref()), () => {});
      await unmount(k, '/mnt/slow');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
