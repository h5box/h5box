// SPDX-License-Identifier: Apache-2.0 OR MIT
// C code that cxxexc.cpp calls, built without exceptions: longjmp() out of it
// over C++ frames, a library's own setjmp/longjmp, a callback that throws.

#include <setjmp.h>

jmp_buf c_env;

void c_jump(int depth) {
  if (depth == 0) longjmp(c_env, 7);
  c_jump(depth - 1);
}

int c_library(int fail) {
  jmp_buf env;
  if (setjmp(env) != 0) return -1;
  if (fail) longjmp(env, 1);
  return 1;
}

int c_call(int (*fn)(int), int x) { return fn(x) + 1; }
