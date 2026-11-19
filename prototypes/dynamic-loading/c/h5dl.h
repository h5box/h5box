// The registry of dynamically loaded libraries of one process (prototype).
//
// It lives in the process's own memory, in the libc (h5dl.c), so that it
// follows the process the way its data does: fork copies it, execve drops
// it, every thread sees the same one. The process runtime (loader.ts) writes
// the entries; the libc only provides the storage, the lock and calls the
// constructors. The runtime finds it through the main program's export
// __h5box_dl_registry and checks magic, version and every bound before use:
// it is the program's memory, so a broken program can only break itself.
//
// The layout is mirrored in prototypes/dynamic-loading/loader.ts (OFF_*).

#ifndef H5DL_H
#define H5DL_H

#include <stdint.h>

#define H5DL_MAGIC 0x6c643568u /* "h5dl" */
#define H5DL_VERSION 1
#define H5DL_MAX_LIBS 64
#define H5DL_MAX_THREADS 64
#define H5DL_MAX_DEPS 15
#define H5DL_PATH_MAX 256

// One thread of the process, for the dlopen() of another thread to know
// whether this one has loaded the newest library (gen) or will do so before
// it runs any code of the program again (in_call: inside an import).
struct h5dl_thread {
  int32_t tid;        // 0: free slot
  int32_t in_call;    // 1 while the thread is inside an import (a system call)
  int32_t gen;        // libraries [0, gen) are loaded in this thread's instance
  int32_t word;       // address of the thread's signal word (0: none)
};

enum { H5DL_KIND_MAIN = 1, H5DL_KIND_LIB = 2 };

struct h5dl_lib {
  int32_t kind;            // H5DL_KIND_*
  int32_t mode;            // the RTLD_* flags it was first opened with
  uint32_t size;           // of the file
  uint32_t hash;           // FNV-1a of the file: a thread that loads it later checks it
  uint32_t memory_base;    // where its data starts (memory it owns: [memory_base, +memory_size))
  uint32_t memory_size;
  uint32_t table_base;     // its slots in the function table: [table_base, table_end)
  uint32_t table_end;
  uint32_t ctors;          // table index of its __wasm_call_ctors, 0 if none
  int32_t ctors_done;
  int32_t refcount;
  int32_t ndeps;
  int32_t deps[H5DL_MAX_DEPS];  // indices of the libraries it needs (DT_NEEDED)
  int32_t pad;
  char path[H5DL_PATH_MAX];     // the file it was loaded from (absolute)
};

struct h5dl_registry {
  uint32_t magic;
  uint32_t version;
  int32_t gen;             // entries [0, gen) are committed
  int32_t ack;             // bumped (and notified) by a thread when it has caught up
  int32_t max_libs;
  int32_t max_threads;
  int32_t table_top;       // the longest any thread's function table has been: new libraries start past it
  int32_t pad;
  struct h5dl_thread threads[H5DL_MAX_THREADS];
  struct h5dl_lib libs[H5DL_MAX_LIBS];
};

_Static_assert(sizeof(struct h5dl_thread) == 16, "h5dl_thread");
_Static_assert(sizeof(struct h5dl_lib) == 112 + H5DL_PATH_MAX, "h5dl_lib");
_Static_assert(__builtin_offsetof(struct h5dl_registry, threads) == 32, "threads");
_Static_assert(__builtin_offsetof(struct h5dl_registry, libs) == 32 + 16 * H5DL_MAX_THREADS, "libs");

#endif
