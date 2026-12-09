// SPDX-License-Identifier: Apache-2.0 OR MIT
// The program that loads the test libraries of tests/integration/dl.test.ts
// (docs/dynamic-loading.md). Each subcommand checks one thing and prints
// "ok <what>" or "FAIL <what>" lines; the exit status is 1 if any failed.
// Linked with -rdynamic, so that libraries can use its functions and data.
//
// Built with the toolchain image together with the libraries; the prepared
// binary is committed as tests/programs/bin/dl/dltest.wasm, the libraries
// next to it as *.so (build.sh, from the repository root):
//
//   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:d7l tools/toolchain/run.sh \
//     env SQLITE_TARBALL=/work/<dir>/sqlite-autoconf-3540100.tar.gz sh tests/programs/dl/build.sh out/dl c
//   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
//     tools/toolchain/run.sh sh tests/programs/dl/build.sh out/dl rust
//   sh tests/programs/dl/build.sh out/dl prepare
//
//   dltest basic DIR            symbols, data, relocations, pointers, TLS, weak, errors, dlclose
//   dltest needed DIR           a library that needs another one (DT_NEEDED, $ORIGIN), RTLD_GLOBAL
//   dltest order DIR            where imports and dlsym() find a symbol several modules define
//   dltest scope DIR            imports keep the scope of when the library was loaded (threads, fork)
//   dltest path NAME            dlopen(NAME) as LD_LIBRARY_PATH and the default directories find it
//   dltest threads DIR          thread A loads, B (blocked) and S (spinning) call; a later thread D; TLS
//   dltest busy DIR             dlopen while other threads compute, sleep and wait in a system call
//   dltest many DIR N           dlopen while N other threads wait, then they all call the library
//   dltest spinwait LIB         dlopen while a thread waits with the wait instruction (no system call)
//   dltest sigloop LIB          a signal reaches a thread spinning in a loop of the library
//   dltest fork DIR             data a library changed survives fork; the child loads more
//   dltest forkdl DIR           fork() while another thread is in dlopen(); the child loads a library
//   dltest forkcb LIB           fork() with LIB's frame on the stack (libsj-*.so)
//   dltest sjlj LIB             setjmp/longjmp inside LIB
//   dltest sjdepth LIB          a longjmp inside LIB through its function table; then fork()
//   dltest mainjmp LIB          the program longjmps from a callback over LIB's frames; then fork()
//   dltest sjrefuse LIB         the program's setjmp() in a callback from LIB; then longjmp() to it
//   dltest execcb LIB PROG      execve() from a callback over LIB's frames into PROG forkcheck
//   dltest exec DIR             execve() after loading
//   dltest forkcheck            fork() works
//   dltest replace DIR PROG     the loaded file is changed, removed and replaced; threads, fork, a new process
//   dltest version FILE         prints which version of libver the file is
//   dltest errors FILE...       dlopen() each FILE: it must fail with a message, the process lives
//   dltest open FILE...         dlopen() each FILE and say what happened
//   dltest vm LIB               the process's memory (/proc/self/status) before and after loading LIB
//   dltest hold LIB BAD         the same, with what the kernel holds of LIB: loaded, in a child, after BAD
//   dltest refill SRC DIR N     N times: SRC copied to DIR, loaded, removed (until the memory limit)
//   dltest again LIB N          N times dlopen(LIB), which fails after mapping its data: nothing stays
//   dltest lots LIB DIR N       N copies of LIB loaded up to the limit, called; threads and fork with them all
//   dltest bench LIB N REPS     time LIB's sqlbench(N), REPS times
//   dltest calls LIB N          what a call between the program, a library and the libc costs
//   dltest rust LIB             a Rust cdylib built as a shared library
//   dltest cxx LIB              a C++ library (libc++ in it)
//   dltest ld LIB               long double and __int128 (compiler-rt) in LIB

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

int main_counter = 5;
int main_func(int x) { return x * 10; }
int main_weak_defined(void) { return 77; }
char common_name(void) { return 'M'; }

static int failures;
#define CHECK(what, cond)                            \
  do {                                               \
    if (cond) printf("ok %s\n", what);               \
    else {                                           \
      printf("FAIL %s (line %d)\n", what, __LINE__); \
      failures++;                                    \
    }                                                \
  } while (0)

static void *open_or_die(const char *dir, const char *name, int mode) {
  char path[512];
  snprintf(path, sizeof path, "%s/%s", dir, name);
  void *h = dlopen(path, mode);
  if (!h) {
    printf("FAIL dlopen %s: %s\n", path, dlerror());
    exit(2);
  }
  return h;
}

static void *open_lib(const char *lib) {
  void *h = dlopen(lib, RTLD_NOW);
  if (!h) {
    printf("FAIL dlopen %s: %s\n", lib, dlerror());
    exit(2);
  }
  return h;
}

static void *sym(void *h, const char *name) {
  void *p = dlsym(h, name);
  if (!p) {
    printf("FAIL dlsym %s: %s\n", name, dlerror());
    exit(2);
  }
  return p;
}

#define FN(type, h, name) ((type)sym(h, name))

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static void sleep_ms(int ms) {
  struct timespec ts = {ms / 1000, (ms % 1000) * 1000000L};
  nanosleep(&ts, 0);
}

// --- symbols ----------------------------------------------------------------

static int basic(const char *dir) {
  void *h = open_or_die(dir, "libbasic.so", RTLD_NOW);
  CHECK("constructor ran once", FN(int (*)(void), h, "lib_ctor_count")() == 1);
  CHECK("bss set by constructor", FN(int (*)(void), h, "lib_bss_value")() == 100);
  CHECK("call: lib_add(1, 2) == 45", FN(int (*)(int, int), h, "lib_add")(1, 2) == 45);
  int *data = sym(h, "lib_data");
  CHECK("dlsym data: lib_data == 42", *data == 42);
  *data = 50;
  CHECK("data written through dlsym is the library's", FN(int (*)(void), h, "lib_get_data")() == 50);
  CHECK("data relocation to an imported function", FN(int (*)(int), h, "lib_call_main")(3) == 60);
  CHECK("data relocation to imported data", FN(int (*)(void), h, "lib_bump_main_counter")() == 6 && main_counter == 6);
  CHECK("GOT.mem: &main_counter is the same address", FN(int *(*)(void), h, "lib_addr_main_counter")() == &main_counter);
  CHECK("GOT.func: printf is the same pointer", FN(void *(*)(void), h, "lib_addr_printf")() == (void *)printf);
  CHECK("GOT.func: main_func is the same pointer", FN(void *(*)(void), h, "lib_addr_main_func")() == (void *)main_func);
  CHECK("dlsym of a function equals its address inside", FN(void *(*)(void), h, "lib_addr_lib_add")() == sym(h, "lib_add"));
  const char *(*str)(int) = FN(const char *(*)(int), h, "lib_string");
  CHECK("data relocation to own data", strcmp(str(-1), "hello from libbasic") == 0 && strcmp(str(2), "two") == 0);
  const char **sp = sym(h, "lib_str");
  CHECK("dlsym data pointer", *sp == str(-1));
  CHECK("weak symbol defined by main", FN(int (*)(void), h, "lib_weak_defined")() == 77);
  CHECK("weak symbols nobody defines are NULL", FN(int (*)(void), h, "lib_weak_missing")() == 0);
  CHECK("TLS initial value", FN(int (*)(void), h, "lib_tls_get")() == 7);
  FN(void (*)(int), h, "lib_tls_set")(9);
  CHECK("TLS written", FN(int (*)(void), h, "lib_tls_get")() == 9 && FN(int (*)(void), h, "lib_tls_bss_get")() == 10);
  int *tls = FN(int *(*)(void), h, "lib_tls_addr")();
  CHECK("TLS address readable", *tls == 9);
  CHECK("dlsym of a TLS variable is this thread's", sym(h, "lib_tls") == (void *)tls);
  CHECK("atomics", FN(int (*)(int), h, "lib_atomic_add")(5) == 5 && FN(int (*)(int), h, "lib_atomic_add")(2) == 7);
  CHECK("printf from the library", FN(int (*)(const char *), h, "lib_printf")("basic") > 0);
  CHECK("<fenv.h> (imports of module wali): the program's libc", FN(int (*)(void), h, "lib_fenv")() == 0);
  void *self = dlopen(NULL, RTLD_NOW);
  CHECK("dlopen(NULL) gives the main program", self != NULL);
  CHECK("dlsym(main, main_func)", dlsym(self, "main_func") == (void *)main_func);
  CHECK("dlsym(RTLD_DEFAULT, printf) is the libc's", dlsym(RTLD_DEFAULT, "printf") == (void *)printf);
  CHECK("dlsym(RTLD_DEFAULT, lib_add) for RTLD_LOCAL is NULL", dlsym(RTLD_DEFAULT, "lib_add") == NULL);
  char path[512];
  snprintf(path, sizeof path, "%s/libbasic.so", dir);
  CHECK("second dlopen gives the same handle", dlopen(path, RTLD_NOW) == h);
  CHECK("constructor did not run again", FN(int (*)(void), h, "lib_ctor_count")() == 1);
  CHECK("dlsym of a missing symbol fails", dlsym(h, "no_such_symbol") == NULL);
  const char *e = dlerror();
  CHECK("... with a message", e && strstr(e, "no_such_symbol"));
  CHECK("dlerror is cleared after reading", dlerror() == NULL);
  CHECK("dlopen of a missing file fails", dlopen("/nonexistent/libx.so", RTLD_NOW) == NULL);
  e = dlerror();
  printf("  dlerror: %s\n", e ? e : "(null)");
  CHECK("dlsym(RTLD_NEXT) is not supported", dlsym(RTLD_NEXT, "printf") == NULL);
  e = dlerror();
  printf("  dlerror: %s\n", e ? e : "(null)");
  // dlclose() drops a reference; nothing is unloaded (as musl).
  CHECK("dlclose", dlclose(h) == 0 && dlclose(h) == 0);
  CHECK("a closed library stays usable", FN(int (*)(int, int), h, "lib_add")(1, 1) == 52);
  CHECK("dlopen after dlclose gives the same handle", dlopen(path, RTLD_LAZY) == h);
  CHECK("... without running the constructor again", FN(int (*)(void), h, "lib_ctor_count")() == 1);
  return failures;
}

static int needed(const char *dir) {
  void *h = open_or_die(dir, "libuse.so", RTLD_NOW | RTLD_GLOBAL);
  CHECK("call through a needed library", FN(int (*)(int), h, "use_dep")(5) == 1011);
  CHECK("dlsym finds the needed library's symbol through the handle", dlsym(h, "dep_twice") != NULL);
  CHECK("RTLD_GLOBAL: dlsym(RTLD_DEFAULT) finds it", dlsym(RTLD_DEFAULT, "use_dep") == sym(h, "use_dep"));
  void *d = open_or_die(dir, "libdep.so", RTLD_NOW);
  CHECK("the needed library was loaded once", *(int *)sym(d, "dep_value") == 1001);
  CHECK("GOT.func into another library", FN(void *(*)(void), h, "use_dep_fn")() == sym(d, "dep_twice"));
  return failures;
}

static int order(const char *dir) {
  void *a = open_or_die(dir, "liborda.so", RTLD_NOW | RTLD_GLOBAL);
  void *c = open_or_die(dir, "libordc.so", RTLD_NOW);
  char got[4];
  FN(int (*)(char *), c, "ord_report")(got);
  printf("  ord_report: %s\n", got);
  CHECK("imports: the main program first, then RTLD_GLOBAL libraries, then dependencies", strcmp(got, "MAb") == 0);
  CHECK("dlsym(handle) looks in the library and its dependencies", FN(char (*)(void), c, "who")() == 'B');
  CHECK("dlsym(RTLD_DEFAULT) looks in the main program, then RTLD_GLOBAL libraries", FN(char (*)(void), RTLD_DEFAULT, "who")() == 'A');
  CHECK("... the main program's first", FN(char (*)(void), RTLD_DEFAULT, "common_name")() == 'M');
  CHECK("dlsym(handle) finds the library's own", FN(char (*)(void), a, "common_name")() == 'a');
  CHECK("an RTLD_LOCAL dependency is not in RTLD_DEFAULT", dlsym(RTLD_DEFAULT, "b_only") == NULL);
  // Loading it again RTLD_GLOBAL makes it global.
  char path[512];
  snprintf(path, sizeof path, "%s/libordb.so", dir);
  dlopen(path, RTLD_NOW | RTLD_GLOBAL);
  CHECK("dlopen RTLD_GLOBAL of a loaded library makes it global", dlsym(RTLD_DEFAULT, "b_only") != NULL);
  return failures;
}

// What libdupi.so's imports were bound to in the thread that loaded it.
static struct {
  int (*call)(void);
  void *(*fn)(void);
  int *(*data)(void);
  int c;
  void *f;
  int *d;
} dup_i;

static int dup_same(void) {
  return dup_i.call() == dup_i.c && dup_i.fn() == dup_i.f && dup_i.data() == dup_i.d;
}

static void *dup_waiter(void *fd) {
  char x;
  // Blocked here while the libraries are loaded and libdupa.so becomes global: it catches up on its way back.
  if (read(*(int *)fd, &x, 1) != 1) return 0;
  return (void *)(intptr_t)dup_same();
}

static void *dup_check(void *unused) {
  (void)unused;
  return (void *)(intptr_t)dup_same();
}

static void *dup_promote(void *path) {
  return dlopen(path, RTLD_NOW | RTLD_GLOBAL);
}

// A library's imports are bound in the scope of when it was loaded, the same in every thread and forked child.
static int scope(const char *dir) {
  char pa[512], pk[512];
  snprintf(pa, sizeof pa, "%s/libdupa.so", dir);
  snprintf(pk, sizeof pk, "%s/libdupk.so", dir);
  int p[2];
  if (pipe(p)) {
    printf("FAIL pipe\n");
    return 1;
  }
  pthread_t s, t;
  pthread_create(&s, 0, dup_waiter, &p[0]);
  void *j = open_or_die(dir, "libdupa.so", RTLD_NOW | RTLD_LOCAL);
  void *i = open_or_die(dir, "libdupi.so", RTLD_NOW);
  dup_i.call = FN(int (*)(void), i, "i_call");
  dup_i.fn = FN(void *(*)(void), i, "i_fn");
  dup_i.data = FN(int *(*)(void), i, "i_data");
  dup_i.c = dup_i.call();
  dup_i.f = dup_i.fn();
  dup_i.d = dup_i.data();
  CHECK("libdupi.so, loaded while libdupa.so is local, gets its dependency's dup_fn and dup_data",
        dup_i.c == 'B' && *dup_i.d == 'B' && dup_i.f == dlsym(i, "dup_fn") && dup_i.d == dlsym(i, "dup_data"));
  CHECK("RTLD_DEFAULT does not see a local library", dlsym(RTLD_DEFAULT, "dup_fn") == NULL);
  void *again = 0;
  pthread_create(&t, 0, dup_promote, pa);
  pthread_join(t, &again);
  CHECK("another thread's dlopen(RTLD_GLOBAL) of it gives the same handle", again == j);
  CHECK("... and this thread's dlsym(RTLD_DEFAULT) sees it now",
        dlsym(j, "dup_fn") && dlsym(RTLD_DEFAULT, "dup_fn") == dlsym(j, "dup_fn") && dlsym(RTLD_DEFAULT, "dup_data") == dlsym(j, "dup_data"));
  void *k = dlopen(pk, RTLD_NOW);
  if (!k) printf("  dlopen libdupk.so: %s\n", dlerror());
  CHECK("a library this thread loads after that gets libdupa.so's",
        k && FN(int (*)(void), k, "k_call")() == 'A' && FN(int *(*)(void), k, "k_data")() == dlsym(j, "dup_data"));
  CHECK("libdupi.so keeps what it was bound to: in this thread", dup_same());
  void *r = 0;
  if (write(p[1], "x", 1) != 1) printf("FAIL write\n");
  pthread_join(s, &r);
  CHECK("... in a thread that was running then and catches up now", r == (void *)1);
  r = 0;
  pthread_create(&t, 0, dup_check, 0);
  pthread_join(t, &r);
  CHECK("... in a thread started now", r == (void *)1);
  pid_t pid = fork();
  if (pid == 0) _exit(dup_same() ? 0 : 1);
  int st = 0;
  waitpid(pid, &st, 0);
  CHECK("... in a forked child", pid > 0 && WIFEXITED(st) && WEXITSTATUS(st) == 0);
  return failures;
}

static int path_cmd(const char *name) {
  void *h = dlopen(name, RTLD_NOW);
  if (!h) {
    printf("path: %s: %s\n", name, dlerror());
    return 1;
  }
  printf("path: %s found, lib_add(1, 2) = %d\n", name, FN(int (*)(int, int), h, "lib_add")(1, 2));
  return 0;
}

// --- threads ----------------------------------------------------------------

static const char *tdir;
static pthread_mutex_t tm = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t tc = PTHREAD_COND_INITIALIZER;
static int (*tfn)(int);
static _Atomic(uintptr_t) spin_fn;
static void *th;

static void *thread_a(void *arg) {
  (void)arg;
  void *h = open_or_die(tdir, "libbasic.so", RTLD_NOW);
  th = h;
  int (*f)(int) = FN(int (*)(int), h, "lib_square");
  atomic_store(&spin_fn, (uintptr_t)f); // the spinning thread may call it at once
  pthread_mutex_lock(&tm);
  tfn = f;
  pthread_cond_broadcast(&tc);
  pthread_mutex_unlock(&tm);
  return (void *)(intptr_t)f(3);
}

static void *thread_b(void *arg) {
  (void)arg;
  pthread_mutex_lock(&tm);
  while (!tfn) pthread_cond_wait(&tc, &tm);
  int (*f)(int) = tfn;
  pthread_mutex_unlock(&tm);
  // A thread that was there before the library came gets a fresh TLS block.
  int tls = FN(int (*)(void), th, "lib_tls_get")();
  return (void *)(intptr_t)(f(7) * 100 + tls);
}

static void *thread_s(void *arg) {
  (void)arg;
  uintptr_t f;
  while (!(f = atomic_load(&spin_fn))) {
  } // no system call: only the loop header's check
  return (void *)(intptr_t)((int (*)(int))f)(9);
}

static void *thread_d(void *arg) {
  (void)arg;
  int fresh = FN(int (*)(void), th, "lib_tls_get")();
  FN(void (*)(int), th, "lib_tls_set")(99);
  int mine = FN(int (*)(void), th, "lib_tls_get")();
  return (void *)(intptr_t)(fresh * 1000 + mine);
}

static int threads(const char *dir) {
  tdir = dir;
  pthread_t a, b, s, d;
  pthread_create(&b, 0, thread_b, 0);
  pthread_create(&s, 0, thread_s, 0);
  sleep_ms(50); // B waits on the condition variable, S spins
  pthread_create(&a, 0, thread_a, 0);
  void *ra, *rb, *rs, *rd;
  pthread_join(a, &ra);
  pthread_join(b, &rb);
  pthread_join(s, &rs);
  CHECK("thread A (loaded it) calls: 9", (intptr_t)ra == 9);
  CHECK("thread B (was blocked) calls A's pointer: 49, its TLS is fresh: 7", (intptr_t)rb == 4907);
  CHECK("thread S (was spinning) calls A's pointer: 81", (intptr_t)rs == 81);
  CHECK("main thread calls it: 25", tfn(5) == 25);
  FN(void (*)(int), th, "lib_tls_set")(11);
  pthread_create(&d, 0, thread_d, 0);
  pthread_join(d, &rd);
  CHECK("thread created later: fresh TLS 7, then its own 99", (intptr_t)rd == 7099);
  CHECK("main thread's TLS unchanged by D: 11", FN(int (*)(void), th, "lib_tls_get")() == 11);
  return failures;
}

// dlopen() while other threads compute (no system call), sleep, and wait in a system call.
static _Atomic(uintptr_t) busy_fn;
static int busy_pipe[2];

static void *busy_compute(void *arg) {
  (void)arg;
  unsigned long x = 1;
  uintptr_t f;
  while (!(f = atomic_load(&busy_fn))) x = x * 6364136223846793005ul + 1;
  return (void *)(intptr_t)(((int (*)(int))f)(4) + (int)(x & 0));
}

static void *busy_sleep(void *arg) {
  (void)arg;
  sleep_ms(400);
  int (*f)(int) = (int (*)(int))atomic_load(&busy_fn);
  return (void *)(intptr_t)(f ? f(5) : -1);
}

static void *busy_read(void *arg) {
  (void)arg;
  char c;
  if (read(busy_pipe[0], &c, 1) != 1) return (void *)(intptr_t)-2;
  int (*f)(int) = (int (*)(int))atomic_load(&busy_fn);
  return (void *)(intptr_t)(f ? f(6) : -1);
}

static int busy(const char *dir) {
  pipe(busy_pipe);
  pthread_t t[3];
  pthread_create(&t[0], 0, busy_compute, 0);
  pthread_create(&t[1], 0, busy_sleep, 0);
  pthread_create(&t[2], 0, busy_read, 0);
  sleep_ms(100);
  double t0 = now_ms();
  void *h = open_or_die(dir, "libbasic.so", RTLD_NOW);
  double t1 = now_ms();
  printf("busy: dlopen with 3 other threads took %.1f ms\n", t1 - t0);
  atomic_store(&busy_fn, (uintptr_t)sym(h, "lib_square"));
  write(busy_pipe[1], "x", 1);
  void *r[3];
  for (int i = 0; i < 3; i++) pthread_join(t[i], &r[i]);
  CHECK("a thread that was computing calls it: 16", (intptr_t)r[0] == 16);
  CHECK("a thread that was sleeping calls it: 25", (intptr_t)r[1] == 25);
  CHECK("a thread that was in read() calls it: 36", (intptr_t)r[2] == 36);
  return failures;
}

// dlopen() while many threads wait (more than the registry has slots for: 64).
static int many_go;
static int (*many_fn)(int);
static _Atomic int many_ready;
static void *many_thread(void *arg) {
  intptr_t i = (intptr_t)arg;
  pthread_mutex_lock(&tm);
  atomic_fetch_add(&many_ready, 1);
  while (!many_go) pthread_cond_wait(&tc, &tm);
  pthread_mutex_unlock(&tm);
  return (void *)(intptr_t)many_fn((int)i);
}

static int many(const char *dir, int n) {
  pthread_t *t = calloc(n, sizeof *t);
  int made = 0;
  for (int i = 0; i < n; i++) {
    int err = pthread_create(&t[i], 0, many_thread, (void *)(intptr_t)i);
    if (err) {
      printf("FAIL pthread_create %d: %s\n", i, strerror(err));
      failures++;
      break;
    }
    made++;
  }
  while (atomic_load(&many_ready) < made) sleep_ms(5);
  double t0 = now_ms();
  void *h = open_or_die(dir, "libbasic.so", RTLD_NOW);
  printf("many: dlopen with %d other threads took %.1f ms\n", made, now_ms() - t0);
  pthread_mutex_lock(&tm);
  many_fn = FN(int (*)(int), h, "lib_square");
  many_go = 1;
  pthread_cond_broadcast(&tc);
  pthread_mutex_unlock(&tm);
  long sum = 0, want = 0;
  for (int i = 0; i < made; i++) {
    void *r;
    pthread_join(t[i], &r);
    sum += (intptr_t)r;
    want += (long)i * i;
  }
  char what[96];
  snprintf(what, sizeof what, "%d threads that were waiting call the library", made);
  CHECK(what, made == n && sum == want);
  return failures;
}

// A thread that waits with the wait instruction itself (not futex(), so not in
// a system call, and no loop header runs): dlopen() waits for it only so long.
static int wait_word;
static int (*wait_fn)(int);
static void *waiting_thread(void *arg) {
  (void)arg;
  while (!__atomic_load_n(&wait_word, __ATOMIC_SEQ_CST)) __builtin_wasm_memory_atomic_wait32(&wait_word, 0, -1);
  return (void *)(intptr_t)wait_fn(7);
}

static int spinwait(const char *lib) {
  pthread_t t;
  pthread_create(&t, 0, waiting_thread, 0);
  sleep_ms(100);
  double t0 = now_ms();
  void *h = open_lib(lib);
  printf("spinwait: dlopen took %.0f ms\n", now_ms() - t0);
  wait_fn = FN(int (*)(int), h, "lib_square");
  __atomic_store_n(&wait_word, 1, __ATOMIC_SEQ_CST);
  __builtin_wasm_memory_atomic_notify(&wait_word, 1);
  void *r;
  pthread_join(t, &r);
  CHECK("the thread that waited calls the library afterwards: 49", (intptr_t)r == 49);
  return failures;
}

// A signal reaches a thread in a loop of the library that makes no system call.
static volatile int sig_flag;
static void on_usr1(int sig) {
  (void)sig;
  sig_flag = 1;
}
static long (*spin_until)(volatile int *);
static void *spinning_thread(void *arg) {
  (void)arg;
  return (void *)(intptr_t)(spin_until(&sig_flag) > 0);
}

static int sigloop(const char *lib) {
  void *h = open_lib(lib);
  spin_until = FN(long (*)(volatile int *), h, "lib_spin_until");
  signal(SIGUSR1, on_usr1);
  pthread_t t;
  pthread_create(&t, 0, spinning_thread, 0);
  sleep_ms(100);
  pthread_kill(t, SIGUSR1);
  void *r;
  pthread_join(t, &r);
  CHECK("a signal handler ran in a thread spinning inside the library", (intptr_t)r == 1 && sig_flag == 1);
  return failures;
}

// --- fork -------------------------------------------------------------------

static int forktest(const char *dir) {
  void *h = open_or_die(dir, "libbasic.so", RTLD_NOW);
  FN(void (*)(int), h, "lib_set_data")(1234);
  FN(void (*)(int), h, "lib_tls_set")(55);
  int (*get)(void) = FN(int (*)(void), h, "lib_get_data");
  fflush(stdout);
  pid_t p = fork();
  if (p == 0) {
    int bad = 0;
    if (get() != 1234) bad |= 1;
    if (FN(int (*)(void), h, "lib_tls_get")() != 55) bad |= 2;
    if (FN(int (*)(int, int), h, "lib_add")(1, 2) != 1237) bad |= 4;
    FN(void (*)(int), h, "lib_set_data")(7);
    if (get() != 7) bad |= 8;
    if (FN(int (*)(void), h, "lib_ctor_count")() != 1) bad |= 16;
    void *u = open_or_die(dir, "libuse.so", RTLD_NOW);
    if (FN(int (*)(int), u, "use_dep")(1) != 1003) bad |= 32;
    printf("child: bad=%d\n", bad);
    fflush(stdout);
    _exit(bad);
  }
  int st = 0;
  waitpid(p, &st, 0);
  CHECK("child saw the changed data, TLS, could call and load more", WIFEXITED(st) && WEXITSTATUS(st) == 0);
  CHECK("parent's data is its own", get() == 1234);
  // The child of a child: libraries loaded in a child go on, too.
  fflush(stdout);
  p = fork();
  if (p == 0) {
    void *u = open_or_die(dir, "libuse.so", RTLD_NOW);
    pid_t q = fork();
    if (q == 0) _exit(FN(int (*)(int), u, "use_dep")(2) == 1005 ? 0 : 1);
    int st2 = 0;
    waitpid(q, &st2, 0);
    _exit(WIFEXITED(st2) ? WEXITSTATUS(st2) : 2);
  }
  waitpid(p, &st, 0);
  CHECK("a grandchild uses what its parent loaded", WIFEXITED(st) && WEXITSTATUS(st) == 0);
  return failures;
}

// fork() while another thread is in dlopen() (a constructor that sleeps):
// in the child, dlopen() must not find the lock held by a thread that is gone.
static const char *fdir;
static void *slow_loader(void *arg) {
  (void)arg;
  return open_or_die(fdir, "libslow.so", RTLD_NOW);
}

static int forkdl(const char *dir) {
  fdir = dir;
  pthread_t t;
  pthread_create(&t, 0, slow_loader, 0);
  sleep_ms(100);
  fflush(stdout);
  pid_t p = fork();
  if (p == 0) {
    alarm(5); // a child stuck on the lock dies of SIGALRM
    char path[512];
    snprintf(path, sizeof path, "%s/libbasic.so", dir);
    void *h = dlopen(path, RTLD_NOW);
    if (!h) {
      printf("child: dlopen: %s\n", dlerror());
      fflush(stdout);
      _exit(3);
    }
    _exit(FN(int (*)(int, int), h, "lib_add")(1, 2) == 45 ? 0 : 4);
  }
  int st = 0;
  waitpid(p, &st, 0);
  void *slow;
  pthread_join(t, &slow);
  if (WIFSIGNALED(st)) printf("forkdl: the child was killed by signal %d\n", WTERMSIG(st));
  CHECK("the child of a fork during another thread's dlopen() can dlopen()", WIFEXITED(st) && WEXITSTATUS(st) == 0);
  CHECK("the loading thread finished: constructor ran", FN(int (*)(void), slow, "slow_value")() == 31);
  return failures;
}

// --- setjmp and fork with a library's frames on the stack --------------------

static int cb_fork(int arg) {
  fflush(stdout);
  pid_t p = fork();
  if (p == 0) _exit(arg + 3);
  if (p < 0) return -errno;
  int st = 0;
  waitpid(p, &st, 0);
  return WIFEXITED(st) ? WEXITSTATUS(st) : -1000;
}

static int forkcb(const char *lib) {
  void *h = open_lib(lib);
  int r = FN(int (*)(int (*)(int), int), h, "sj_call")(cb_fork, 4);
  printf("forkcb: callback returned %d\n", r);
  int r2 = FN(int (*)(void), h, "sj_fork")();
  if (r2 == 0) _exit(0);
  if (r2 > 0) waitpid(r2, 0, 0);
  printf("forkcb: fork from the library returned %s\n", r2 > 0 ? "a pid" : r2 == 0 ? "0" : strerror(errno));
  return 0;
}

static int forkcheck(void) {
  fflush(stdout);
  pid_t p = fork();
  if (p == 0) _exit(0);
  if (p < 0) {
    printf("fork: %s\n", strerror(errno));
    return 1;
  }
  int st = 0;
  waitpid(p, &st, 0);
  printf("fork: %s\n", WIFEXITED(st) && WEXITSTATUS(st) == 0 ? "ok" : "the child failed");
  return 0;
}

static int sjlj(const char *lib) {
  void *h = open_lib(lib);
  int r = FN(int (*)(void), h, "sj_jump")();
  CHECK("longjmp inside the library: 4210", r == 4210);
  return failures;
}

static int sjdepth(const char *lib) {
  void *h = open_lib(lib);
  CHECK("longjmp inside the library out of a function called through its table: 5", FN(int (*)(void), h, "sj_through_ptr")() == 5);
  CHECK("then fork() works (no library frame is counted any more)", forkcheck() == 0);
  return failures;
}

static jmp_buf main_env;
static int cb_jump(int arg) {
  longjmp(main_env, arg);
  return -1;
}

static int mainjmp(const char *lib) {
  void *h = open_lib(lib);
  int (*call)(int (*)(int), int) = FN(int (*)(int (*)(int), int), h, "sj_call");
  volatile int jumped = setjmp(main_env);
  if (!jumped) {
    call(cb_jump, 9);
    printf("FAIL the callback returned\n");
    return 1;
  }
  CHECK("longjmp from a callback over the library's frames lands: 9", jumped == 9);
  CHECK("then fork() works", forkcheck() == 0);
  return failures;
}

static jmp_buf refused_env;
static int cb_setjmp(int arg) {
  (void)arg;
  int r = setjmp(refused_env);
  printf("sjrefuse: setjmp in a callback over the library returned %d\n", r);
  fflush(stdout);
  return r;
}

static int sjrefuse(const char *lib) {
  void *h = open_lib(lib);
  int r = FN(int (*)(int (*)(int), int), h, "sj_call")(cb_setjmp, 0);
  printf("sjrefuse: the callback returned %d\n", r);
  CHECK("fork() still works", forkcheck() == 0);
  fflush(stdout);
  longjmp(refused_env, 1); // the process ends here: that setjmp() was refused
  printf("FAIL longjmp returned\n");
  return 1;
}

static const char *exec_prog;
static int cb_exec(int arg) {
  (void)arg;
  fflush(stdout);
  execl(exec_prog, "dltest", "forkcheck", (char *)0);
  printf("FAIL execl: %s\n", strerror(errno));
  return -1;
}

static int execcb(const char *lib, const char *prog) {
  void *h = open_lib(lib);
  exec_prog = prog;
  FN(int (*)(int (*)(int), int), h, "sj_call")(cb_exec, 0);
  return 1;
}

static int exectest(const char *dir) {
  void *h = open_or_die(dir, "libbasic.so", RTLD_NOW);
  FN(int (*)(const char *), h, "lib_printf")("exec");
  fflush(stdout);
  execl("/bin/echo", "echo", "exec after dlopen: ok", (char *)0);
  printf("FAIL execl: %s\n", strerror(errno));
  return 1;
}

// --- the file of a loaded library changes -----------------------------------

static int copy(const char *from, const char *to) {
  int in = open(from, O_RDONLY), out = open(to, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (in < 0 || out < 0) return -1;
  char buf[4096];
  ssize_t n;
  while ((n = read(in, buf, sizeof buf)) > 0) write(out, buf, n);
  close(in);
  close(out);
  return 0;
}

static int (*ver_fn)(void);
static void *ver_thread(void *arg) {
  (void)arg;
  return (void *)(intptr_t)ver_fn();
}

static int ver_in_thread(void) {
  pthread_t t;
  void *r;
  pthread_create(&t, 0, ver_thread, 0);
  pthread_join(t, &r);
  return (int)(intptr_t)r;
}

static int ver_in_child(void) {
  fflush(stdout);
  pid_t p = fork();
  if (p == 0) _exit(ver_fn());
  int st = 0;
  waitpid(p, &st, 0);
  return WIFEXITED(st) ? WEXITSTATUS(st) : -1;
}

static int replace(const char *dir, const char *prog) {
  char v1[512], v2[512];
  snprintf(v1, sizeof v1, "%s/libver1.so", dir);
  snprintf(v2, sizeof v2, "%s/libver2.so", dir);
  const char *file = "/tmp/dlreplace/libver.so";
  mkdir("/tmp/dlreplace", 0755);
  copy(v1, file);
  void *h = open_lib(file);
  ver_fn = FN(int (*)(void), h, "ver");
  CHECK("version 1 loaded", ver_fn() == 1);
  copy(v2, file); // the same file, its content changed
  CHECK("changed in place: a new thread still runs version 1", ver_in_thread() == 1);
  CHECK("changed in place: a forked child still runs version 1", ver_in_child() == 1);
  unlink(file);
  CHECK("removed: a new thread still runs version 1", ver_in_thread() == 1);
  CHECK("removed: a forked child still runs version 1", ver_in_child() == 1);
  copy(v2, file); // a new file at the same path
  CHECK("dlopen of the same path in this process gives the loaded library", dlopen(file, RTLD_NOW) == h);
  fflush(stdout);
  pid_t p = fork();
  if (p == 0) {
    execl(prog, "dltest", "version", file, (char *)0);
    _exit(127);
  }
  int st = 0;
  waitpid(p, &st, 0);
  CHECK("a new process loads the new file: version 2", WIFEXITED(st) && WEXITSTATUS(st) == 2);
  return failures;
}

static int version(const char *file) {
  void *h = open_lib(file);
  int v = FN(int (*)(void), h, "ver")();
  printf("version %d\n", v);
  return v;
}

// --- errors, memory, speed ----------------------------------------------------

static int errors(int n, char **files) {
  for (int i = 0; i < n; i++) {
    void *h = dlopen(files[i], RTLD_NOW);
    const char *e = dlerror();
    printf("%s %s: %s\n", h ? "FAIL loaded" : "ok refused", files[i], e ? e : "(no message)");
    if (h) failures++;
  }
  printf("still alive\n");
  return failures;
}

static int open_cmd(int n, char **files) {
  for (int i = 0; i < n; i++) {
    void *h = dlopen(files[i], RTLD_NOW);
    const char *e = h ? 0 : dlerror();
    printf("open %s: %s\n", files[i], h ? "loaded" : e ? e : "(no message)");
  }
  printf("still alive\n");
  return 0;
}

static void vmlines(const char *when) {
  FILE *f = fopen("/proc/self/status", "r");
  char line[256];
  while (f && fgets(line, sizeof line, f))
    if (!strncmp(line, "VmSize:", 7) || !strncmp(line, "VmRSS:", 6)) printf("%s %s", when, line);
  if (f) fclose(f);
}

static int vm(const char *lib) {
  vmlines("before");
  void *h = dlopen(lib, RTLD_NOW);
  if (!h) {
    printf("dlopen failed: %s\n", dlerror());
    printf("still alive\n");
    return 1;
  }
  vmlines("after");
  return 0;
}

// The file's content the kernel holds counts as the process's memory: after loading LIB, in a forked child,
// and after BAD (a library the kernel reads, then the loader refuses) was refused.
static int hold(const char *lib, const char *bad) {
  vmlines("before");
  if (!dlopen(lib, RTLD_NOW)) {
    printf("dlopen failed: %s\n", dlerror());
    return 1;
  }
  vmlines("loaded");
  pid_t pid = fork();
  if (pid == 0) {
    vmlines("child");
    _exit(0);
  }
  int st = 0;
  waitpid(pid, &st, 0);
  if (dlopen(bad, RTLD_NOW)) printf("FAIL %s was loaded\n", bad);
  else printf("refused: %s\n", dlerror());
  vmlines("refused");
  return 0;
}

// N times: SRC written to DIR/r<i>.so, loaded and the file removed. The files take no room for long, what the
// kernel holds of them does: dlopen() fails once that reaches the memory limit.
static int refill(const char *src, const char *dir, int n) {
  FILE *f = fopen(src, "rb");
  if (!f) {
    printf("FAIL open %s\n", src);
    return 1;
  }
  fseek(f, 0, SEEK_END);
  size_t len = (size_t)ftell(f);
  fseek(f, 0, SEEK_SET);
  char *buf = malloc(len);
  if (!buf || fread(buf, 1, len, f) != len) {
    printf("FAIL read %s\n", src);
    return 1;
  }
  fclose(f);
  int loaded = 0;
  for (int i = 0; i < n; i++) {
    char path[512];
    snprintf(path, sizeof path, "%s/r%d.so", dir, i);
    FILE *o = fopen(path, "wb");
    if (!o || fwrite(buf, 1, len, o) != len || fclose(o)) {
      printf("FAIL write %s\n", path);
      return 1;
    }
    void *h = dlopen(path, RTLD_NOW);
    unlink(path);
    if (!h) {
      printf("refill: then %s\n", dlerror());
      break;
    }
    loaded++;
  }
  printf("refill: %d loaded\n", loaded);
  printf("still alive\n");
  return 0;
}

// N times dlopen(LIB), which fails after its data was mapped: what was mapped goes back each time.
static int again(const char *lib, int n) {
  vmlines("before");
  for (int i = 0; i < n; i++) {
    if (dlopen(lib, RTLD_NOW)) {
      printf("FAIL %s was loaded\n", lib);
      return 1;
    }
    if (i == 0) printf("again: %s\n", dlerror());
  }
  vmlines("after");
  return 0;
}

// --- many libraries -------------------------------------------------------------

// N copies of LIB (libbasic.so) as DIR/l<i>.so, made where missing: different
// files, so each is a library of its own, with its own data. They are loaded
// and called (lib_set_data(1000 + i)) until dlopen() fails at the registry's
// limit, with a message, and the process goes on. Then a thread that waited
// all along, a thread started now and a forked child call each of them. Last,
// each is closed: dlclose() unloads nothing (docs/dynamic-loading.md, 登记表与 C / 运行时边界),
// so they stay usable, one opened again is the same, and closing them
// makes no room for another.
static int lots_n;
static int (*lots_get[1024])(void);
static void *lots_h[1024];
static int lots_go;
static _Atomic int lots_ready;

static int lots_wrong(void) {
  int bad = 0;
  for (int i = 0; i < lots_n; i++) bad += lots_get[i]() != 1000 + i;
  return bad;
}

static void *lots_waiter(void *arg) {
  (void)arg;
  pthread_mutex_lock(&tm);
  atomic_store(&lots_ready, 1);
  while (!lots_go) pthread_cond_wait(&tc, &tm);
  pthread_mutex_unlock(&tm);
  return (void *)(intptr_t)lots_wrong();
}

static void *lots_thread(void *arg) {
  (void)arg;
  return (void *)(intptr_t)lots_wrong();
}

// A thread started now calls each library: the ms from its start to its join, -1 if one was wrong.
static double lots_spawn(void) {
  pthread_t t;
  void *r;
  double t0 = now_ms();
  pthread_create(&t, 0, lots_thread, 0);
  pthread_join(t, &r);
  return r ? -1 : now_ms() - t0;
}

// A forked child calls each library: the ms from fork() to waitpid(), -1 if one was wrong.
static double lots_fork(void) {
  fflush(stdout);
  double t0 = now_ms();
  pid_t p = fork();
  if (p == 0) _exit(lots_wrong() ? 1 : 0);
  int st = 0;
  waitpid(p, &st, 0);
  return WIFEXITED(st) && WEXITSTATUS(st) == 0 ? now_ms() - t0 : -1;
}

static int lots(const char *lib, const char *dir, int n) {
  if (n > 1024) n = 1024;
  mkdir(dir, 0755);
  double fork0 = lots_fork(), thread0 = lots_spawn();
  pthread_t w;
  pthread_create(&w, 0, lots_waiter, 0);
  while (!atomic_load(&lots_ready)) sleep_ms(5);
  vmlines("before");
  double at[4] = {0};
  char path[512] = "", first[512] = "";
  int full = 0;
  for (int i = 0; i < n; i++) {
    snprintf(path, sizeof path, "%s/l%d.so", dir, i);
    if (access(path, F_OK) && copy(lib, path)) {
      printf("FAIL copy %s\n", path);
      return ++failures;
    }
    double t0 = now_ms();
    void *h = dlopen(path, RTLD_NOW);
    double ms = now_ms() - t0;
    if (!h) {
      printf("lots: %d loaded; then %s\n", lots_n, dlerror());
      full = 1;
      break;
    }
    if (!i) strcpy(first, path);
    FN(void (*)(int), h, "lib_set_data")(1000 + i);
    lots_h[lots_n] = h;
    lots_get[lots_n++] = FN(int (*)(void), h, "lib_get_data");
    if (lots_n == 1) at[0] = ms;
    if (lots_n == 63) at[1] = ms;
    if (lots_n == 200) at[2] = ms;
    at[3] = ms;
  }
  vmlines("after");
  printf("lots: dlopen of the 1st %.2f ms, the 63rd %.2f ms, the 200th %.2f ms, the last (%d) %.2f ms\n", at[0], at[1], at[2], lots_n, at[3]);
  CHECK("each library has its own data", lots_wrong() == 0);
  pthread_mutex_lock(&tm);
  lots_go = 1;
  pthread_cond_broadcast(&tc);
  pthread_mutex_unlock(&tm);
  void *r;
  pthread_join(w, &r);
  CHECK("a thread that waited all along calls each of them", r == 0);
  double thread1 = lots_spawn(), fork1 = lots_fork();
  CHECK("a thread started now calls each of them", thread1 >= 0);
  CHECK("a forked child calls each of them", fork1 >= 0);
  printf("lots: a thread started and joined %.1f ms with %d libraries, %.1f ms with none\n", thread1, lots_n, thread0);
  printf("lots: fork, exit and wait %.1f ms with %d libraries, %.1f ms with none\n", fork1, lots_n, fork0);
  int closed = 0;
  for (int i = 0; i < lots_n; i++) closed += dlclose(lots_h[i]) == 0;
  CHECK("each library closed is still there and called", closed == lots_n && lots_wrong() == 0);
  CHECK("one closed and opened again is the same", !lots_n || dlopen(first, RTLD_NOW) == lots_h[0]);
  if (full) {
    void *h = dlopen(path, RTLD_NOW);
    printf("lots: after closing them all, %s: %s\n", path, h ? "loaded" : dlerror());
    CHECK("closing them made no room for another", !h);
  }
  return failures;
}

static int bench(const char *lib, int n, int reps) {
  double t0 = now_ms();
  void *h = open_lib(lib);
  printf("bench: dlopen %.1f ms\n", now_ms() - t0);
  long long (*f)(int) = FN(long long (*)(int), h, "sqlbench");
  for (int i = 0; i < reps; i++) {
    double a = now_ms();
    long long r = f(n);
    printf("bench: sqlbench(%d) = %lld in %.1f ms\n", n, r, now_ms() - a);
  }
  return 0;
}

__attribute__((noinline)) int main_inc(int x) { return x + 1; }
static int (*volatile main_inc_p)(int) = main_inc;
__attribute__((noinline)) long main_strlen_loop(const char *s, int n) {
  long sum = 0;
  for (int i = 0; i < n; i++) sum += (long)strlen(s + (i & 3));
  return sum;
}

static int calls(const char *lib, int n) {
  void *h = open_lib(lib);
  int (*volatile lib_inc)(int) = FN(int (*)(int), h, "lib_inc");
  long (*lib_loop)(const char *, int) = FN(long (*)(const char *, int), h, "lib_strlen_loop");
  const char *s = "a string of some length";
  for (int round = 0; round < 3; round++) {
    double t0 = now_ms();
    int x = 0;
    for (int i = 0; i < n; i++) x = main_inc_p(x);
    double t1 = now_ms();
    for (int i = 0; i < n; i++) x = lib_inc(x);
    double t2 = now_ms();
    long a = main_strlen_loop(s, n);
    double t3 = now_ms();
    long b = lib_loop(s, n);
    double t4 = now_ms();
    printf("calls: program -> program %.2f ns, program -> library %.2f ns; strlen from the program %.2f ns, from the library %.2f ns (%d %ld %ld)\n",
           (t1 - t0) * 1e6 / n, (t2 - t1) * 1e6 / n, (t3 - t2) * 1e6 / n, (t4 - t3) * 1e6 / n, x == 2 * n, a, b);
  }
  return 0;
}

// --- other languages ------------------------------------------------------------

static int rustlib(const char *lib) {
  void *h = open_lib(lib);
  CHECK("rs_add", FN(int (*)(int, int), h, "rs_add")(2, 3) == 5);
  CHECK("rs_bump twice", FN(int (*)(void), h, "rs_bump")() == 1 && FN(int (*)(void), h, "rs_bump")() == 2);
  CHECK("rs_vec (allocation)", FN(int (*)(int), h, "rs_vec")(100) == 4950);
  CHECK("rs_tls", FN(int (*)(void), h, "rs_tls")() == 6);
  CHECK("rs_fmt", FN(int (*)(double), h, "rs_fmt")(3.14159) == 5);
  FN(void (*)(void), h, "rs_hello")();
  return failures;
}

static int cxxlib(const char *lib) {
  void *h = open_lib(lib);
  int r = FN(int (*)(const char *), h, "cxx_words")("a b  c a");
  printf("cxx_words: %d\n", r);
  CHECK("C++: 4 words, 4 distinct keys (ctor + a b c)", r == 404);
  return failures;
}

static int ldlib(const char *lib) {
  void *h = open_lib(lib);
  double a = FN(double (*)(double, double), h, "ld_mix")(3.0, 2.0);
  long long b = FN(long long (*)(long long, long long), h, "i128_mix")(123456789012LL, 987654321098LL);
  double c = FN(double (*)(double), h, "ld_sqrt")(2.0);
  printf("ld_mix %.17g i128_mix %lld ld_sqrt %.17g\n", a, b, c);
  CHECK("long double arithmetic: 6.5", a == 6.5);
  CHECK("__int128 arithmetic", b == (long long)((__int128)123456789012LL * 987654321098LL / 7 % 1000000007));
  CHECK("sqrtl", c == 1.4142135623730951);
  return failures;
}

int main(int argc, char **argv) {
  setvbuf(stdout, 0, _IOLBF, 0);
  if (argc < 2) {
    fprintf(stderr, "usage: dltest COMMAND ARG... (see dltest.c)\n");
    return 2;
  }
  const char *c = argv[1], *a = argc > 2 ? argv[2] : "";
  int r;
  if (!strcmp(c, "basic")) r = basic(a);
  else if (!strcmp(c, "needed")) r = needed(a);
  else if (!strcmp(c, "order")) r = order(a);
  else if (!strcmp(c, "path")) return path_cmd(a);
  else if (!strcmp(c, "threads")) r = threads(a);
  else if (!strcmp(c, "busy")) r = busy(a);
  else if (!strcmp(c, "many")) r = many(a, argc > 3 ? atoi(argv[3]) : 66);
  else if (!strcmp(c, "spinwait")) r = spinwait(a);
  else if (!strcmp(c, "sigloop")) r = sigloop(a);
  else if (!strcmp(c, "fork")) r = forktest(a);
  else if (!strcmp(c, "forkdl")) r = forkdl(a);
  else if (!strcmp(c, "forkcb")) r = forkcb(a);
  else if (!strcmp(c, "sjlj")) r = sjlj(a);
  else if (!strcmp(c, "sjdepth")) r = sjdepth(a);
  else if (!strcmp(c, "mainjmp")) r = mainjmp(a);
  else if (!strcmp(c, "sjrefuse")) r = sjrefuse(a);
  else if (!strcmp(c, "execcb")) r = execcb(a, argc > 3 ? argv[3] : "/bin/dltest");
  else if (!strcmp(c, "exec")) r = exectest(a);
  else if (!strcmp(c, "forkcheck")) return forkcheck();
  else if (!strcmp(c, "replace")) r = replace(a, argc > 3 ? argv[3] : "/bin/dltest");
  else if (!strcmp(c, "version")) return version(a);
  else if (!strcmp(c, "errors")) r = errors(argc - 2, argv + 2);
  else if (!strcmp(c, "open")) r = open_cmd(argc - 2, argv + 2);
  else if (!strcmp(c, "vm")) return vm(a);
  else if (!strcmp(c, "hold")) return hold(a, argc > 3 ? argv[3] : "");
  else if (!strcmp(c, "refill")) return refill(a, argc > 3 ? argv[3] : "/tmp", argc > 4 ? atoi(argv[4]) : 70);
  else if (!strcmp(c, "again")) return again(a, argc > 3 ? atoi(argv[3]) : 20);
  else if (!strcmp(c, "lots")) r = lots(a, argc > 3 ? argv[3] : "/tmp/dllots", argc > 4 ? atoi(argv[4]) : 256);
  else if (!strcmp(c, "scope")) r = scope(a);
  else if (!strcmp(c, "bench")) r = bench(a, argc > 3 ? atoi(argv[3]) : 20000, argc > 4 ? atoi(argv[4]) : 3);
  else if (!strcmp(c, "calls")) r = calls(a, argc > 3 ? atoi(argv[3]) : 1000000);
  else if (!strcmp(c, "rust")) r = rustlib(a);
  else if (!strcmp(c, "cxx")) r = cxxlib(a);
  else if (!strcmp(c, "ld")) r = ldlib(a);
  else {
    fprintf(stderr, "dltest: unknown command %s\n", c);
    return 2;
  }
  printf("%s: %d failure(s)\n", c, r);
  return r ? 1 : 0;
}
