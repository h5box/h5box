// A side module with setjmp/longjmp of its own (as libjpeg's error handling
// has), and with frames on the stack when the main program forks (a
// callback into the main program that calls fork()).
//
// build.sh compiles it twice:
//   libsj-async.so  plain setjmp() (an import the runtime serves); the module
//                   goes through Asyncify, sharing the main program's state;
//   libsj-eh.so     setjmp lowered to WebAssembly exceptions (-wasm-enable-sjlj
//                   with sjlj.c linked in); no Asyncify, fork with its frames
//                   on the stack must fail.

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

// Calls back into the main program with this module's frame on the stack.
int sj_call(int (*cb)(int), int arg) {
  int r = cb(arg);
  return r;
}

// fork() itself, from this module.
int sj_fork(void) {
  pid_t p = fork();
  return (int)p;
}
