// dlopen() and friends for h5box (prototype of the libc side).
//
// wali-musl has only stubs (src/ldso/dlopen.c: "Dynamic loading not
// supported"). This file takes their place: build.sh puts it into a copy of
// libc.a instead of dlopen.o, __dlsym.o, dlsym.o, dlclose.o, dlerror.o,
// dladdr.o and dlinfo.o. Everything WebAssembly-specific (reading the file,
// compiling it, memory and table space, resolving imports, other threads,
// fork) is the process runtime's (prototypes/dynamic-loading/loader.ts); it
// is reached through four imports of module "wali":
//
//   int h5box_dlopen(const char *file, int mode, const char *search, struct h5dl_registry *reg)
//       Loads `file` and what it needs (searched in `search`, then the
//       library's own run path, then /lib:/usr/lib) unless already loaded.
//       Returns the entry index (>= 0) of `file`, or -1 (h5box_dlerror says why).
//   int h5box_dlsym(int index, const char *name, void **out)
//       index -1: the main program, then every RTLD_GLOBAL library (RTLD_DEFAULT).
//       Returns 0 with *out set, or -1.
//   int h5box_dlerror(char *buf, int cap)
//       Copies and clears this thread's last error; returns its length, 0 if none.
//   int h5box_dlclose(int index)
//       Drops a reference. Nothing is unloaded (musl does not unload either).
//
// The constructors of newly loaded libraries run here, after the import has
// returned, as ordinary calls through the function table: in the program's
// own call stack, like any other code of the program.

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include "h5dl.h"

#define WALI(name) __attribute__((import_module("wali"), import_name(name)))
WALI("h5box_dlopen") int h5box_dlopen(const char *file, int mode, const char *search, struct h5dl_registry *reg);
WALI("h5box_dlsym") int h5box_dlsym(int index, const char *name, void **out);
WALI("h5box_dlerror") int h5box_dlerror(char *buf, int cap);
WALI("h5box_dlclose") int h5box_dlclose(int index);

// The runtime looks for this export (wasm-ld --export-dynamic exports it as
// a global holding its address).
__attribute__((used, visibility("default"))) struct h5dl_registry __h5box_dl_registry = {
  .magic = H5DL_MAGIC,
  .version = H5DL_VERSION,
  .max_libs = H5DL_MAX_LIBS,
  .max_threads = H5DL_MAX_THREADS,
};

// The first function-table slot of a loaded library (the loader sets it; until
// then no slot is one). CPython's call sites test it to call a library's
// functions through the runtime, which tolerates a wrong argument count
// (python/build-python-dl.sh: the call trampoline).
__attribute__((used, visibility("default"))) uintptr_t __h5box_dl_side_start = UINTPTR_MAX;

static pthread_mutex_t lock;
static pthread_once_t lock_once = PTHREAD_ONCE_INIT;

static void init_lock(void) {
  pthread_mutexattr_t a;
  pthread_mutexattr_init(&a);
  pthread_mutexattr_settype(&a, PTHREAD_MUTEX_RECURSIVE);  // a constructor may dlopen
  pthread_mutex_init(&lock, &a);
  pthread_mutexattr_destroy(&a);
}

static _Thread_local char errbuf[512];
static _Thread_local int errset;

static void local_error(const char *msg) {
  strncpy(errbuf, msg, sizeof errbuf - 1);
  errbuf[sizeof errbuf - 1] = 0;
  errset = 1;
}

static int index_of(void *handle) {
  struct h5dl_registry *r = &__h5box_dl_registry;
  if (handle == RTLD_DEFAULT || handle == (void *)r) return -1;
  uintptr_t p = (uintptr_t)handle, base = (uintptr_t)r->libs;
  if (p < base || (p - base) % sizeof(struct h5dl_lib)) return -2;
  int i = (int)((p - base) / sizeof(struct h5dl_lib));
  if (i >= r->gen || r->libs[i].kind != H5DL_KIND_LIB) return -2;
  return i;
}

static void run_constructors(void) {
  struct h5dl_registry *r = &__h5box_dl_registry;
  for (int i = 0; i < r->gen; i++) {
    struct h5dl_lib *l = &r->libs[i];
    if (l->kind != H5DL_KIND_LIB || l->ctors_done) continue;
    l->ctors_done = 1;
    if (l->ctors) ((void (*)(void))(uintptr_t)l->ctors)();
  }
}

void *dlopen(const char *file, int mode) {
  if (!file) return &__h5box_dl_registry;  // the main program
  pthread_once(&lock_once, init_lock);
  pthread_mutex_lock(&lock);
  errset = 0;
  int i = h5box_dlopen(file, mode, getenv("LD_LIBRARY_PATH"), &__h5box_dl_registry);
  void *h = 0;
  if (i >= 0) {
    run_constructors();
    h = &__h5box_dl_registry.libs[i];
  }
  pthread_mutex_unlock(&lock);
  return h;
}

void *dlsym(void *restrict handle, const char *restrict name) {
  errset = 0;
  int i = index_of(handle);
  if (i == -2) {
    local_error("invalid library handle");
    return 0;
  }
  void *out = 0;
  if (h5box_dlsym(i, name, &out) < 0) return 0;
  return out;
}

int dlclose(void *handle) {
  int i = index_of(handle);
  if (i == -1) return 0;
  if (i < 0) {
    local_error("invalid library handle");
    return 1;
  }
  return h5box_dlclose(i) < 0;
}

char *dlerror(void) {
  if (errset) {
    errset = 0;
    return errbuf;
  }
  return h5box_dlerror(errbuf, sizeof errbuf) > 0 ? errbuf : 0;
}

int dladdr(const void *addr, Dl_info *info) {
  (void)addr;
  (void)info;
  return 0;
}

int dlinfo(void *restrict handle, int request, void *restrict arg) {
  (void)handle;
  (void)request;
  (void)arg;
  local_error("dlinfo is not supported");
  return -1;
}
