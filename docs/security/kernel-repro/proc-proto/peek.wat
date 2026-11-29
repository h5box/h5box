;; Two memories: "env"."memory" (its own, the last one, which the kernel provides) and "env"."leak",
;; which nothing provides: the import object inherits it from Object.prototype, polluted by an earlier
;; process in this worker. Memory 0 is then another process's memory. Looks for "SECRET:" in it,
;; writes 48 bytes of the first one it finds to stdout, and overwrites every one with "PWNED!!".
(module
  (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
  (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
  (import "env" "leak" (memory $victim 1 32768 shared))
  (import "env" "memory" (memory $mine 1 32768 shared))
  (data (memory $mine) (i32.const 0) "found in a memory not mine: ")
  (data (memory $mine) (i32.const 100) "\0ano SECRET in that memory\0a")
  (func (export "_start")
    (local $i i32) (local $size i32) (local $found i32)
    (local.set $size (i32.mul (memory.size $victim) (i32.const 65536)))
    (local.set $i (i32.const 1024))
    (block $done
      (loop $scan
        (br_if $done (i32.ge_u (i32.add (local.get $i) (i32.const 64)) (local.get $size)))
        (if (i32.and
              (i32.eq (i32.load $victim (local.get $i)) (i32.const 0x52434553))          ;; "SECR"
              (i32.eq (i32.load $victim offset=4 (local.get $i)) (i32.const 0x203a5445))) ;; "ET: "
          (then
            (if (i32.eqz (local.get $found))
              (then
                (memory.copy $mine $victim (i32.const 28) (local.get $i) (i32.const 48))
                (i32.store8 $mine (i32.const 76) (i32.const 10))
                (drop (call $write (i32.const 1) (i32.const 0) (i32.const 77)))))
            (local.set $found (i32.add (local.get $found) (i32.const 1)))
            (i32.store $victim (local.get $i) (i32.const 0x4e575750))           ;; "PWWN"
            (i32.store $victim offset=4 (local.get $i) (i32.const 0x21214445)))) ;; "ED!!"
        (local.set $i (i32.add (local.get $i) (i32.const 4)))
        (br $scan)))
    (if (local.get $found) (then (drop (call $exit (i32.const 0)))))
    (drop (call $write (i32.const 1) (i32.const 101) (i32.const 26)))
    (unreachable))
)
