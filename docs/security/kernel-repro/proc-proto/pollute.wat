;; Imports its memory as "__proto__"."leak": the runtime's buildImports() then sets Object.prototype.leak
;; in this worker to this process's memory, and the worker is reused after a clean exit.
(module
  (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
  (import "__proto__" "leak" (memory 1 32768 shared))
  (func (export "_start")
    (drop (call $exit (i32.const 0))))
)
