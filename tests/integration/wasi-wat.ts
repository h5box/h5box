// Small WASI preview1 programs for tests, assembled from text (binaryen): no
// toolchain, nothing third-party in the repository.
//
// A program is the body of its _start. What it has to work with:
//   * every preview1 function it names, as $<name>;
//   * strings: h.s('text') is its address and length (two operands), h.p('text') its address alone;
//   * $out (ptr len) writes to stdout, $err to stderr, $num (v) writes a number and a newline to stdout,
//     $ok (errno) ends the program with status 100 and the errno on stderr unless it is 0;
//   * memory: 0..63 belongs to the helpers; BUF (64 KiB from there) is the program's.
// A program for wasi-threads (`shared`) imports its memory, shared, and `wasi`.`thread-spawn` as $thread_spawn;
// its strings are passive data that _start puts in place once, as a toolchain's are: a thread is a new instance
// of the module, and must not write the data again. Its threads run the function `thread` (tid, argument).

import binaryen from 'binaryen';
import { createWasi } from '../../src/shared/wasi.ts';

/** The preview1 functions' parameters: one letter each (shared/wasi.ts). */
const SIGS = Object.fromEntries(Object.entries(createWasi({} as never, false).functions).map(([name, [sig]]) => [name, sig]));

/** Where a program's own memory starts. */
export const BUF = 65536;
const STRINGS = 4096;

export function wat(text: string): Uint8Array {
  const m = binaryen.parseText(text);
  m.setFeatures(binaryen.Features.Atomics | binaryen.Features.BulkMemory | binaryen.Features.MutableGlobals);
  try {
    if (!m.validate()) throw new Error('invalid module');
    return m.emitBinary();
  } finally {
    m.dispose();
  }
}

export interface Helpers {
  /** A string's address and length, as two operands. */
  s(text: string): string;
  /** A string's address. */
  p(text: string): number;
}

const escape = (text: string): string =>
  [...new TextEncoder().encode(text)].map((b) => (b >= 32 && b < 127 && b !== 34 && b !== 92 ? String.fromCharCode(b) : `\\${b.toString(16).padStart(2, '0')}`)).join('');

export interface WasiOptions {
  /** Further imports, and further module fields (functions, globals, exports). */
  imports?: string;
  more?: string;
  /** For wasi-threads: the memory is imported and shared, and `thread` is what a thread does with $tid and $arg. */
  shared?: boolean;
  thread?: (h: Helpers) => string;
  /** The module the preview1 functions are imported from, when not wasi_snapshot_preview1. */
  module?: string;
}

/** The text of a WASI program: `body` is what _start does. */
export function wasiText(body: (h: Helpers) => string, opts: WasiOptions = {}): string {
  const data: string[] = [];
  const init: string[] = [];
  let next = STRINGS;
  const p = (text: string): number => {
    const at = next;
    const len = new TextEncoder().encode(text).length;
    if (opts.shared) {
      data.push(`(data $d${data.length} "${escape(text)}")`);
      init.push(`(memory.init $d${data.length - 1} (i32.const ${at}) (i32.const 0) (i32.const ${len})) (data.drop $d${data.length - 1})`);
    } else data.push(`(data (i32.const ${at}) "${escape(text)}")`);
    next += len + 1;
    if (next > BUF) throw new Error('too many strings');
    return at;
  };
  const h: Helpers = { p, s: (text) => `(i32.const ${p(text)}) (i32.const ${new TextEncoder().encode(text).length})` };
  const code = body(h);
  const thread = opts.thread?.(h);
  const all = `${code} ${thread ?? ''} ${opts.more ?? ''}`;
  const imports = Object.keys(SIGS)
    .filter((name) => name === 'fd_write' || name === 'proc_exit' || new RegExp(`\\$${name}\\b`).test(all))
    .map((name) => {
      const params = [...SIGS[name]].map((c) => (c === 'i' ? 'i32' : 'i64')).join(' ');
      return `(import "${opts.module ?? 'wasi_snapshot_preview1'}" "${name}" (func $${name} ${params ? `(param ${params})` : ''}${name === 'proc_exit' ? '' : ' (result i32)'}))`;
    });
  return `(module
  ${imports.join('\n  ')}
  ${opts.imports ?? ''}
  ${opts.shared ? '(import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))\n  (import "env" "memory" (memory 3 16 shared))' : '(memory (export "memory") 3)'}
  ${data.join('\n  ')}
  (func $write (param $fd i32) (param $ptr i32) (param $len i32)
    (i32.store (i32.const 0) (local.get $ptr))
    (i32.store (i32.const 4) (local.get $len))
    (drop (call $fd_write (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 8))))
  (func $out (param $ptr i32) (param $len i32) (call $write (i32.const 1) (local.get $ptr) (local.get $len)))
  (func $err (param $ptr i32) (param $len i32) (call $write (i32.const 2) (local.get $ptr) (local.get $len)))
  (func $digits (param $fd i32) (param $v i32) (local $p i32)
    (local.set $p (i32.const 63))
    (i32.store8 (local.get $p) (i32.const 10))
    (loop $next
      (local.set $p (i32.sub (local.get $p) (i32.const 1)))
      (i32.store8 (local.get $p) (i32.add (i32.const 48) (i32.rem_u (local.get $v) (i32.const 10))))
      (local.set $v (i32.div_u (local.get $v) (i32.const 10)))
      (br_if $next (local.get $v)))
    (call $write (local.get $fd) (local.get $p) (i32.sub (i32.const 64) (local.get $p))))
  (func $num (param $v i32) (call $digits (i32.const 1) (local.get $v)))
  (func $ok (param $errno i32)
    (if (local.get $errno) (then (call $digits (i32.const 2) (local.get $errno)) (call $proc_exit (i32.const 100)))))
  ${opts.more ?? ''}
  ${thread === undefined ? '' : `(func (export "wasi_thread_start") (param $tid i32) (param $arg i32) ${thread})`}
  (func $main
    ${code})
  (func (export "_start")
    ${init.join('\n    ')}
    (call $main)))`;
}

/** A WASI program (see wasiText). */
export function wasi(body: (h: Helpers) => string, opts: WasiOptions = {}): Uint8Array {
  return wat(wasiText(body, opts));
}

/** Prints "hello\n" and ends with the status given. */
export const HELLO = (status = 0): Uint8Array => wasi((h) => `(call $out ${h.s('hello\n')}) (call $proc_exit (i32.const ${status}))`);

/** Copies stdin to stdout until the end of the input. */
export const CAT = (): Uint8Array =>
  wasi(
    () => `(local $n i32)
    (loop $more
      (i32.store (i32.const 16) (i32.const ${BUF}))
      (i32.store (i32.const 20) (i32.const 32768))
      (call $ok (call $fd_read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)))
      (local.set $n (i32.load (i32.const 24)))
      (if (local.get $n) (then (call $out (i32.const ${BUF}) (local.get $n)) (br $more))))`,
  );

/** Never returns, and makes no call. */
export const SPIN = (): Uint8Array => wasi((h) => `(call $out ${h.s('spinning\n')}) (loop $forever (br $forever))`);

/** For programs with threads: $until (addr, n) waits until the word at `addr` is at least n. */
export const UNTIL = `(func $until (param $addr i32) (param $n i32) (local $v i32)
    (block $there (loop $wait
      (br_if $there (i32.ge_u (local.tee $v (i32.atomic.load (local.get $addr))) (local.get $n)))
      (drop (memory.atomic.wait32 (local.get $addr) (local.get $v) (i64.const -1)))
      (br $wait))))`;

/** Adds 1 to the word at `addr` and wakes whoever waits on it. */
export const bump = (addr: number): string => `(drop (i32.atomic.rmw.add (i32.const ${addr}) (i32.const 1))) (drop (memory.atomic.notify (i32.const ${addr}) (i32.const 8)))`;

/** What SPLIT prints for `steps`: the sum, mod 2^32, of (i * 0x9e3779b1) ^ (i >>> 15) over i < steps. */
export function splitSum(steps: number): number {
  let sum = 0;
  for (let i = 0; i < steps; i++) sum = (sum + (Math.imul(i, 0x9e3779b1) ^ (i >>> 15))) | 0;
  return sum >>> 0;
}

/**
 * A computation shared out among threads: `threads` threads (wasi-threads) take `steps / threads` of the steps of
 * splitSum each, add up their parts, and _start, which only waits, prints the sum: the same whatever the number of
 * threads. `steps` is a multiple of `threads`.
 */
export const SPLIT = (threads: number, steps: number): Uint8Array => {
  const [SUM, DONE, PER] = [BUF, BUF + 4, steps / threads];
  return wasi(
    () => `(local $i i32)
    (loop $spawn
      (if (i32.le_s (call $thread_spawn (local.get $i)) (i32.const 0)) (then (call $proc_exit (i32.const 1))))
      (br_if $spawn (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const ${threads}))))
    (call $until (i32.const ${DONE}) (i32.const ${threads}))
    (call $num (i32.atomic.load (i32.const ${SUM})))`,
    {
      shared: true,
      more: UNTIL,
      thread: () => `(local $i i32) (local $end i32) (local $sum i32)
        (local.set $end (i32.add (local.tee $i (i32.mul (local.get $arg) (i32.const ${PER}))) (i32.const ${PER})))
        (block $done (loop $step
          (br_if $done (i32.ge_u (local.get $i) (local.get $end)))
          (local.set $sum (i32.add (local.get $sum) (i32.xor (i32.mul (local.get $i) (i32.const 0x9e3779b1)) (i32.shr_u (local.get $i) (i32.const 15)))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $step)))
        (drop (i32.atomic.rmw.add (i32.const ${SUM}) (local.get $sum)))
        ${bump(DONE)}`,
    },
  );
};
