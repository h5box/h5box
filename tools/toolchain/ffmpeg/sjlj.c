// SPDX-License-Identifier: Apache-2.0 OR MIT
// Written after wasi-libc's libsetjmp run time,
// libc-top-half/musl/src/setjmp/wasm32/rt.c (YAMAMOTO Takashi, 2024, with
// the tag definition added in 2026; github.com/WebAssembly/wasi-libc): the
// same jmp_buf layout, the same three functions and checks, the same tag.
// wasi-libc is licensed under the Apache License 2.0 with LLVM Exceptions,
// the Apache License 2.0 or the MIT licence; this file takes the latter two.
//
// The run-time half of LLVM's setjmp/longjmp lowering for WebAssembly
// (clang -mexception-handling -mllvm -wasm-enable-sjlj). Code compiled that
// way calls these three functions instead of setjmp() and longjmp(), and
// longjmp unwinds the WebAssembly stack with an exception (the __c_longjmp
// tag) that the function which called setjmp catches. Nothing else is
// involved: no import, so no Asyncify for the program around it.
//
// build-ffmpeg.sh compiles libvpx this way (its encoders and decoders
// setjmp() on every frame and longjmp() out of allocation failures and
// corrupt data) and adds this file to libvpx.a. The ABI is LLVM's
// (WebAssemblyLowerEmscriptenEHSjLj.cpp): the function that calls setjmp
// passes a pointer unique to its invocation and a label per setjmp call
// site; the catch handler asks which label, if any, a jmp_buf belongs to.
// The buffer that carries env and val with the exception lives in the
// jmp_buf itself, so threads need nothing more.

#include <setjmp.h>
#include <stdint.h>

struct wasm_jmp_buf {
  void *invocation;
  uint32_t label;
  struct { void *env; int val; } arg;  // what the exception carries
};

_Static_assert(sizeof(struct wasm_jmp_buf) <= sizeof(jmp_buf), "jmp_buf is too small");

// The exception tag, with one i32 (a pointer to the arg above): the lowered
// code and __builtin_wasm_throw refer to it, the run time defines it.
__asm__(".globl __c_longjmp\n.tagtype __c_longjmp i32\n__c_longjmp:\n");

void __wasm_setjmp(void *env, uint32_t label, void *invocation) {
  struct wasm_jmp_buf *jb = env;
  if (label == 0 || !invocation) __builtin_trap();
  jb->invocation = invocation;
  jb->label = label;
}

uint32_t __wasm_setjmp_test(void *env, void *invocation) {
  struct wasm_jmp_buf *jb = env;
  if (jb->label == 0 || !invocation) __builtin_trap();
  return jb->invocation == invocation ? jb->label : 0;
}

void __wasm_longjmp(void *env, int val) {
  struct wasm_jmp_buf *jb = env;
  jb->arg.env = env;
  jb->arg.val = val ? val : 1;  // setjmp never returns 0 from a longjmp
  __builtin_wasm_throw(1, &jb->arg);  // tag 1: __c_longjmp
}
