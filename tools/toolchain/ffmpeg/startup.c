// Run before main() in ffmpeg (build-ffmpeg.sh links this object in).
//
// The threads' stacks. Every thread ffmpeg and its libraries create gets
// 1 MiB unless it asks for a size itself (dav1d does). musl's default is
// 128 KiB; on Linux musl takes a larger one from the program's
// PT_GNU_STACK, which is how distributions give FFmpeg more
// (-Wl,-z,stack-size), and a wasm program has no such header. Running out
// of stack is worse here than on Linux: there is no guard page, so a thread
// that overflows silently overwrites the memory below its stack. Untouched
// stack pages cost address space only.
//
// The memory, grown once up front. The kernel grows a program's memory when
// a mapping needs more, from its own thread; V8 makes the new size known to
// the program's other threads lazily (at their next stack check or call out
// of WebAssembly), and until then an atomic read-modify-write there traps as
// out of bounds, though plain loads and stores do not. A thread that takes
// a lock or signals a condition variable in memory another thread has just
// mapped (a new thread's stack, a fresh allocation) then dies of SIGSEGV:
// about 1 run of ffmpeg in 100 did under Node (52 of 2635 FATE tests).
// Mapping and unmapping RESERVE bytes before any thread exists leaves the
// memory that large, and later mappings reuse it without growing it while
// the program stays within it. See docs/architecture.md, "FFmpeg".

#define _GNU_SOURCE
#include <pthread.h>
#include <sys/mman.h>

#define STACK (1 << 20)
#ifndef RESERVE_MIB  // build-ffmpeg.sh: FFMPEG_RESERVE_MIB
#define RESERVE_MIB 256
#endif
#define RESERVE ((size_t)RESERVE_MIB << 20)

__attribute__((constructor)) static void startup(void) {
  pthread_attr_t attr;
  if (!pthread_getattr_default_np(&attr)) {
    pthread_attr_setstacksize(&attr, STACK);
    pthread_setattr_default_np(&attr);
    pthread_attr_destroy(&attr);
  }
  void *p = RESERVE ? mmap(0, RESERVE, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0) : MAP_FAILED;
  if (p != MAP_FAILED) munmap(p, RESERVE);
}
