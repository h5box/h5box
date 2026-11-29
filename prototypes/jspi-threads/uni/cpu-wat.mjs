// `cpu N`: a WALI program whose N threads (1 to 9, default 1) each run 200 million
// turns of a loop that makes no system call, and whose main thread waits for
// them in futex(). What N threads cost when they do not run at the same time.
// No C compiler is at hand where this prototype was made, hence the text format.

import binaryen from 'binaryen';
import { prepareWasm } from '../../../tools/prepare-wasm.mjs';

const WAT = `
(module
  (import "wali" "__cl_get_argc" (func $argc (result i32)))
  (import "wali" "__cl_copy_argv" (func $copy_argv (param i32 i32) (result i32)))
  (import "wali" "__wasm_thread_spawn" (func $spawn (param i32 i32) (result i32)))
  (import "wali" "SYS_futex" (func $futex (param i32 i32 i32 i32 i32 i32) (result i64)))
  (import "wali" "SYS_exit" (func $exit (param i32) (result i64)))
  (import "wali" "SYS_exit_group" (func $exit_group (param i32) (result i64)))
  (memory (export "memory") 2 256 shared)
  (table (export "__indirect_function_table") 2 2 funcref)
  (elem (i32.const 1) $thread)
  ;; 1024: argv[1]. 2048 + 16 i: thread i's record, a futex word (1 when done) and its result.
  (func $work (result i32)
    (local $i i32) (local $x i32)
    (local.set $i (i32.const 200000000))
    (local.set $x (i32.const 1))
    (loop $l
      (local.set $x (i32.add (i32.mul (local.get $x) (i32.const 1103515245)) (i32.const 12345)))
      (local.set $i (i32.sub (local.get $i) (i32.const 1)))
      (br_if $l (local.get $i)))
    (local.get $x))
  (func $thread (param $tid i32) (param $rec i32)
    (i32.store offset=4 (local.get $rec) (call $work))
    (i32.atomic.store (local.get $rec) (i32.const 1))
    (drop (call $futex (local.get $rec) (i32.const 1) (i32.const 1) (i32.const 0) (i32.const 0) (i32.const 0)))
    (drop (call $exit (i32.const 0))))
  (func (export "_start")
    (local $n i32) (local $i i32) (local $rec i32)
    (local.set $n (i32.const 1))
    (if (i32.gt_s (call $argc) (i32.const 1))
      (then
        (drop (call $copy_argv (i32.const 1024) (i32.const 1)))
        (local.set $n (i32.sub (i32.load8_u (i32.const 1024)) (i32.const 48)))))
    (local.set $i (i32.const 0))
    (loop $s
      (local.set $rec (i32.add (i32.const 2048) (i32.shl (local.get $i) (i32.const 4))))
      (drop (call $spawn (i32.const 1) (local.get $rec)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $s (i32.lt_u (local.get $i) (local.get $n))))
    (local.set $i (i32.const 0))
    (loop $w
      (local.set $rec (i32.add (i32.const 2048) (i32.shl (local.get $i) (i32.const 4))))
      (block $done
        (loop $again
          (br_if $done (i32.atomic.load (local.get $rec)))
          (drop (call $futex (local.get $rec) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0)))
          (br $again)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $w (i32.lt_u (local.get $i) (local.get $n))))
    (drop (call $exit_group (i32.const 0))))
)`;

/** The program's bytes, prepared as every program of a box is (the check at each loop head). */
export function cpuProgram() {
  const mod = binaryen.parseText(WAT);
  try {
    mod.setFeatures(binaryen.Features.Atomics | binaryen.Features.MutableGlobals | binaryen.Features.BulkMemory);
    if (!mod.validate()) throw new Error('cpu.wat does not validate');
    return prepareWasm(mod.emitBinary()).bytes;
  } finally {
    mod.dispose();
  }
}
