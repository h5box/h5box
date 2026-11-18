// SPDX-License-Identifier: Apache-2.0 OR MIT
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
// The memory is not grown here up front any more: the kernel makes threads
// see a grow before they can use it (kernel/sigpoll.ts growthSeen), and in
// WebKit it grows a process's memory itself when the first thread starts
// (Platform.threadReserveBytes; docs/architecture.md, "FFmpeg").

#define _GNU_SOURCE
#include <pthread.h>

#define STACK (1 << 20)

__attribute__((constructor)) static void startup(void) {
  pthread_attr_t attr;
  if (!pthread_getattr_default_np(&attr)) {
    pthread_attr_setstacksize(&attr, STACK);
    pthread_setattr_default_np(&attr);
    pthread_attr_destroy(&attr);
  }
}
