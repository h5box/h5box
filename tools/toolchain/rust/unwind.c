// SPDX-License-Identifier: (Apache-2.0 OR MIT) AND Apache-2.0 WITH LLVM-exception
// The libunwind that Rust's std links on wasm32-wali-linux-musl (-lunwind).
//
// The UNWIND_THROW part (the __cpp_exception tag, _Unwind_RaiseException and
// _Unwind_DeleteException) follows LLVM libunwind's src/Unwind-wasm.c (part
// of the LLVM Project, Apache License 2.0 with LLVM Exceptions; see
// https://llvm.org/LICENSE.txt) and is under that licence. The rest of this
// file is licensed under the Apache License 2.0 or the MIT licence.
//
// std's unwind crate treats the target like any Linux and calls the Itanium
// unwinding ABI. WebAssembly unwinds by itself, so only this is left:
//
// - UNWIND_THROW (compiled with -fwasm-exceptions; only panic=unwind builds
//   pull it in): raising is throwing a wasm exception with the C++ tag that
//   LLVM's catch lowering expects, carrying the _Unwind_Exception pointer,
//   as LLVM libunwind's Unwind-wasm.c does.
// - otherwise: the backtrace printer finds no frames (wasm code cannot walk
//   its own stack), so RUST_BACKTRACE prints an empty trace instead of failing.
//
// Two objects in one archive, so that panic=abort programs, which reference
// only the second, get no exception-handling code.
#include <stdint.h>

struct _Unwind_Exception {
  uint64_t exception_class;
  void (*exception_cleanup)(int reason, struct _Unwind_Exception *exc);
};
struct _Unwind_Context;
enum { URC_FOREIGN_EXCEPTION_CAUGHT = 1, URC_END_OF_STACK = 5 };

#ifdef UNWIND_THROW
__asm__(".globl __cpp_exception\n.tagtype __cpp_exception i32\n__cpp_exception:\n");

int _Unwind_RaiseException(struct _Unwind_Exception *exc) {
  __builtin_wasm_throw(0, exc);  // tag 0: __cpp_exception
}

void _Unwind_DeleteException(struct _Unwind_Exception *exc) {
  if (exc->exception_cleanup) exc->exception_cleanup(URC_FOREIGN_EXCEPTION_CAUGHT, exc);
}
#else
int _Unwind_Backtrace(int (*trace)(struct _Unwind_Context *, void *), void *arg) {
  (void)trace;
  (void)arg;
  return URC_END_OF_STACK;
}

// Only called back from _Unwind_Backtrace, which never calls back.
uintptr_t _Unwind_GetIP(struct _Unwind_Context *ctx) {
  (void)ctx;
  return 0;
}

uintptr_t _Unwind_GetCFA(struct _Unwind_Context *ctx) {
  (void)ctx;
  return 0;
}

void *_Unwind_FindEnclosingFunction(void *pc) {
  (void)pc;
  return 0;
}
#endif
