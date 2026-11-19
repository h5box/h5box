// What a whole wali-musl needs to link that no program ever reaches: with
// default visibility and --export-dynamic, functions a program never calls are
// exported, hence kept, and so are their references.
//
//   __cp_begin, __cp_end, __cp_cancel   the labels of musl's assembly
//       cancellation points (pthread_cancel.c compares a signal's PC with
//       them); WALI has no such assembly, and threads are never cancelled
//       asynchronously.
//   __syscall_SYS_mmap2   the static-PIE TLS set-up in __init_tls.c, which
//       WebAssembly never takes (__wasm_init_tp instead); SYS_mmap2 is not a
//       WALI system call.
//
// A product libc would rather leave these out (docs/dynamic-loading.md).

#include <errno.h>

__attribute__((visibility("hidden"))) const char __cp_begin[1], __cp_end[1], __cp_cancel[1];

__attribute__((visibility("hidden"))) int __syscall_SYS_mmap2(int a, int b, int c, int d, int e, int f) {
  (void)a, (void)b, (void)c, (void)d, (void)e, (void)f;
  return -ENOSYS;
}
