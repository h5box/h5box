// SPDX-License-Identifier: Apache-2.0 OR MIT
// A library with setjmp/longjmp of its own (as libjpeg's error handling has),
// and with its frames on the stack when the main program forks or setjmp()s
// (a callback into the main program). build.sh builds it twice:
//
//   libsj-eh.so     setjmp lowered to WebAssembly exceptions (-wasm-enable-sjlj,
//                   with tools/toolchain/ffmpeg/sjlj.c), prepared as usual: no
//                   Asyncify, its frames counted (fork with them on the stack
//                   fails with ENOSYS);
//   libsj-async.so  plain setjmp() (an import the runtime serves), prepared
//                   with prepare-wasm --side-asyncify: through Asyncify, sharing
//                   the main program's state, so fork works across it.

#include <setjmp.h>
#include <stdio.h>
#include <unistd.h>

static jmp_buf env;
static int depth;

static void fail_deep(int n) {
  if (n == 0) longjmp(env, 42);
  depth++;
  fail_deep(n - 1);
}

// Returns 42 after a longjmp out of 10 nested calls, and how deep it got.
int sj_jump(void) {
  volatile int r = setjmp(env);
  if (r == 0) {
    depth = 0;
    fail_deep(10);
    return -1;
  }
  return r * 100 + depth;
}

// A longjmp out of a function this library calls through a pointer, i.e.
// through its function table, whose entries prepare-wasm wraps to count the
// library's frames: the jump leaves such a wrapper without its exit.
static jmp_buf env2;
static void do_throw(int v) { longjmp(env2, v); }
static void (*volatile thrower)(int) = do_throw;
int sj_through_ptr(void) {
  if (setjmp(env2) == 0) {
    thrower(5);
    return -1;
  }
  return 5;
}

// Calls back into the main program with this library's frame on the stack.
int sj_call(int (*cb)(int), int arg) {
  int r = cb(arg);
  return r;
}

// fork() itself, from this library.
int sj_fork(void) {
  pid_t p = fork();
  return (int)p;
}
