// Leaving a program's WebAssembly frames from JavaScript without running any
// of its code on the way: execve() (the old image's stack goes), longjmp()
// (the runtime's, through Asyncify), a thread whose process is gone
// (ThreadReleased), a fault of the runtime.
//
// WebAssembly code catches what JavaScript throws through it in its catch_all
// handlers, and C++ compiles every cleanup (a destructor that runs while an
// exception passes) to catch_all and rethrow: a destructor of the old image
// would run on execve(), as it does not on Linux, and code could run in a
// process that is gone. The error object of a trap is the exception: V8,
// SpiderMonkey and JavaScriptCore let no catch_all catch it, also when
// JavaScript has caught it and throws it again, every time, as the same
// object (docs/dynamic-loading.md, C++ 异常; tests/unit/unwind.test.ts and the
// browser step 79-cxx check that the engines still do). So the runtime makes
// one such error per worker, throws it, and keeps here what it is for.

/** (module (func (export "trap") unreachable)) */
const TRAP_MODULE = [
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 7, 8, 1, 4, 0x74, 0x72, 0x61, 0x70, 0, 0, 10, 5, 1, 3, 0, 0, 0x0b,
];

let trapError: unknown = null;
let reason: unknown = null;

/** The error of a trap, made the first time it is needed. */
export function uncatchable(): unknown {
  if (trapError === null) {
    const trap = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(TRAP_MODULE))).exports.trap as () => void;
    try {
      trap();
    } catch (err) {
      trapError = err;
    }
  }
  return trapError;
}

/** Throws `why` through the WebAssembly frames on the stack, past their catch_all handlers. */
export function unwind(why: unknown): never {
  const err = uncatchable();
  reason = why;
  throw err;
}

/** What a throw that JavaScript caught is: what unwind() threw for, or the thrown value itself. */
export function unwound(err: unknown): unknown {
  return err !== null && err === trapError ? reason : err;
}
