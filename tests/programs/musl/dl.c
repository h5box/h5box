// What the h5box-toolchain:w12 libc adds, before the runtime can load
// libraries: dlopen() and its family ask the runtime through four imports
// (wali.h5box_dlopen, ...; tools/toolchain/patches/wali-musl-dlopen.patch),
// which answer "not supported yet" for now, so the program starts and
// dlopen() fails with a reason; and printf, scanf and strtold handle long
// double (they used to abort).
//
// Built with the toolchain (see hello.c) as a program that can load
// libraries (-rdynamic); the prepared binary is committed as
// tests/programs/bin/musl-dl.wasm:
//
//   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:w12 tools/toolchain/run.sh \
//     wali-cc -O2 -rdynamic -o musl-dl.wasm tests/programs/musl/dl.c
//   node tools/prepare-wasm.mjs musl-dl.wasm tests/programs/bin/musl-dl.wasm -O

#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

static const char *show(const char *s) { return s ? s : "(null)"; }

// Errors are per thread: the main thread's failure is not this one's.
static void *other_thread(void *arg) {
  (void)arg;
  printf("other thread: dlerror %s\n", show(dlerror()));
  return 0;
}

int main(void) {
  void *h = dlopen("libnothing.so", RTLD_NOW);
  printf("dlopen: %s\n", h ? "a handle" : "NULL");
  pthread_t t;
  pthread_create(&t, 0, other_thread, 0);
  pthread_join(t, 0);
  printf("dlerror: %s\n", show(dlerror()));
  printf("dlerror again: %s\n", show(dlerror()));

  void *self = dlopen(0, RTLD_NOW);
  printf("dlopen(NULL): %s\n", self ? "a handle" : "NULL");
  void *sym = dlsym(self, "printf");
  printf("dlsym: %s, %s\n", sym ? "found" : "NULL", show(dlerror()));
  printf("dlsym with a bad handle: %s\n", dlsym((void *)&t, "x") ? "found" : show(dlerror()));
  printf("dlclose(NULL's handle): %d\n", dlclose(self));
  printf("dlinfo: %d %s\n", dlinfo(self, RTLD_DI_LINKMAP, &sym), show(dlerror()));
  Dl_info info;
  printf("dladdr: %d\n", dladdr((void *)main, &info));

  long double max = strtold("1.18973149535723176508575932662800702e4932", 0);
  long double third;
  sscanf("0.333333333333333333333333333333333333", "%Lf", &third);
  printf("long double: %Lg %.30Lg %d\n", max, third, max > 1e308);
  return 0;
}
