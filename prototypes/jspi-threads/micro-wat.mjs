// The module the micro benchmarks run (micro-bench.mjs): a few loops and
// recursions around one plain import and one that may suspend.

import binaryen from 'binaryen';

const WAT = `
(module
  (import "env" "plain" (func $plain (param i32) (result i32)))
  (import "env" "susp" (func $susp (param i32) (result i32)))
  (import "env" "enter" (func $enter (param i32) (result i32)))
  (memory (export "mem") 1)
  (global $caught (export "caught") (mut i32) (i32.const 0))
  (func (export "nop") (param i32) (result i32) (local.get 0))
  (func (export "loop_plain") (param $n i32) (result i32)
    (local $s i32)
    (loop $l
      (local.set $s (i32.add (local.get $s) (call $plain (local.get $n))))
      (local.set $n (i32.sub (local.get $n) (i32.const 1)))
      (br_if $l (local.get $n)))
    (local.get $s))
  (func (export "loop_susp") (param $n i32) (result i32)
    (local $s i32)
    (loop $l
      (local.set $s (i32.add (local.get $s) (call $susp (local.get $n))))
      (local.set $n (i32.sub (local.get $n) (i32.const 1)))
      (br_if $l (local.get $n)))
    (local.get $s))
  (func (export "once") (param i32) (result i32) (call $susp (local.get 0)))
  (func $rec (export "rec") (param $d i32) (result i32)
    (if (result i32) (i32.eqz (local.get $d))
      (then (call $susp (i32.const 0)))
      (else (i32.add (i32.const 1) (call $rec (i32.sub (local.get $d) (i32.const 1)))))))
  (func $rec_plain (export "rec_plain") (param $d i32) (result i32)
    (if (result i32) (i32.eqz (local.get $d))
      (then (call $plain (i32.const 0)))
      (else (i32.add (i32.const 1) (call $rec_plain (i32.sub (local.get $d) (i32.const 1)))))))
  (func (export "via_js") (param i32) (result i32) (call $enter (local.get 0)))
  (func (export "guarded") (param i32) (result i32)
    (try (result i32)
      (do (call $susp (local.get 0)))
      (catch_all (global.set $caught (i32.const 1)) (rethrow 0))))
  ;; The cheapest loop there is (an add a turn), with a check at its head, three ways: none, a byte
  ;; of memory (what tools/prepare-wasm.mjs adds), a counter in a global. The worst case for a check.
  (global $fuel (export "fuel") (mut i32) (i32.const 0))
  (func (export "spin_none") (param $n i32) (result i32)
    (local $s i32)
    (loop $l
      (local.set $s (i32.add (local.get $s) (local.get $n)))
      (local.set $n (i32.sub (local.get $n) (i32.const 1)))
      (br_if $l (local.get $n)))
    (local.get $s))
  (func (export "spin_word") (param $n i32) (result i32)
    (local $s i32)
    (loop $outer
      (block $done
        (block $poll
          (loop $l
            (br_if $poll (i32.atomic.load8_u (i32.const 64)))
            (local.set $s (i32.add (local.get $s) (local.get $n)))
            (local.set $n (i32.sub (local.get $n) (i32.const 1)))
            (br_if $l (local.get $n)))
          (br $done))
        (drop (call $susp (i32.const 0)))
        (br $outer)))
    (local.get $s))
  (func (export "spin_fuel") (param $n i32) (result i32)
    (local $s i32)
    (loop $outer
      (block $done
        (block $poll
          (loop $l
            (global.set $fuel (i32.sub (global.get $fuel) (i32.const 1)))
            (br_if $poll (i32.le_s (global.get $fuel) (i32.const 0)))
            (local.set $s (i32.add (local.get $s) (local.get $n)))
            (local.set $n (i32.sub (local.get $n) (i32.const 1)))
            (br_if $l (local.get $n)))
          (br $done))
        (drop (call $susp (i32.const 0)))
        (br $outer)))
    (local.get $s))
)`;

/** The module's bytes. */
export function microModule() {
  const mod = binaryen.parseText(WAT);
  try {
    mod.setFeatures(binaryen.Features.Atomics | binaryen.Features.ExceptionHandling | binaryen.Features.MutableGlobals);
    if (!mod.validate()) throw new Error('micro module does not validate');
    return mod.emitBinary();
  } finally {
    mod.dispose();
  }
}
