// The main program of the dynamic-loading prototype: each subcommand loads
// side modules with dlopen() and checks one thing, printing "ok <what>" or
// "FAIL <what>" lines (run.ts compares them). Linked with --export-dynamic so
// that side modules can use its functions and data.
//
//   dltest basic DIR            symbols, data, relocations, pointers, TLS, weak, errors
//   dltest needed DIR           a library that needs another one (DT_NEEDED, $ORIGIN)
//   dltest threads DIR          thread A loads, B (blocked) and S (spinning) call; a later thread D
//   dltest fork DIR             data a library changed survives fork; the child loads more
//   dltest forkcb LIB           fork() with LIB's frame on the stack (libsj-*.so)
//   dltest sjlj LIB             setjmp/longjmp inside LIB
//   dltest exec DIR             execve() after loading
//   dltest errors FILE...       dlopen() each FILE: it must fail with a message, the process lives
//   dltest bench LIB N REPS     time LIB's sqlbench(N), REPS times
//   dltest maintls DIR          a side module using a TLS variable of the main program
//   dltest rust LIB             a Rust cdylib built as a side module (rust/probe.sh)
//   dltest cxx LIB              a C++ side module (libc++ in it, or from libc++.so)
//   dltest ld LIB               long double and __int128 (compiler-rt) in LIB (libld*.so)
//   dltest vm LIB               the process's memory (/proc/self/status) before and after loading LIB

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

int main_counter = 5;
_Thread_local int main_tls = 3;
int main_func(int x) { return x * 10; }
int main_weak_defined(void) { return 77; }

static int failures;
#define CHECK(what, cond)                                   \
  do {                                                      \
    if (cond) printf("ok %s\n", what);                      \
    else {                                                  \
      printf("FAIL %s (line %d)\n", what, __LINE__);        \
      failures++;                                           \
    }                                                       \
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

static void *sym(void *h, const char *name) {
  void *p = dlsym(h, name);
  if (!p) {
    printf("FAIL dlsym %s: %s\n", name, dlerror());
    exit(2);
  }
  return p;
}

#define FN(type, h, name) ((type)sym(h, name))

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
  CHECK("atomics", FN(int (*)(int), h, "lib_atomic_add")(5) == 5 && FN(int (*)(int), h, "lib_atomic_add")(2) == 7);
  CHECK("printf from the library", FN(int (*)(const char *), h, "lib_printf")("basic") > 0);
  void *again = dlopen(NULL, RTLD_NOW);
  CHECK("dlopen(NULL) gives the main program", again != NULL);
  CHECK("dlsym(main, main_func)", dlsym(again, "main_func") == (void *)main_func);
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
  CHECK("dlclose", dlclose(h) == 0);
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
  atomic_store(&spin_fn, (uintptr_t)f);  // the spinning thread may call it at once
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
  return (void *)(intptr_t)f(7);
}

static void *thread_s(void *arg) {
  (void)arg;
  uintptr_t f;
  while (!(f = atomic_load(&spin_fn))) {
  }  // no system call: only the loop header's check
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
  struct timespec ts = {0, 50 * 1000 * 1000};
  nanosleep(&ts, 0);  // B waits on the condition variable, S spins
  pthread_create(&a, 0, thread_a, 0);
  void *ra, *rb, *rs, *rd;
  pthread_join(a, &ra);
  pthread_join(b, &rb);
  pthread_join(s, &rs);
  CHECK("thread A (loaded it) calls: 9", (intptr_t)ra == 9);
  CHECK("thread B (was blocked) calls A's pointer: 49", (intptr_t)rb == 49);
  CHECK("thread S (was spinning) calls A's pointer: 81", (intptr_t)rs == 81);
  CHECK("main thread calls it: 25", tfn(5) == 25);
  FN(void (*)(int), th, "lib_tls_set")(11);
  pthread_create(&d, 0, thread_d, 0);
  pthread_join(d, &rd);
  CHECK("thread created later: fresh TLS 7, then its own 99", (intptr_t)rd == 7099);
  CHECK("main thread's TLS unchanged by D: 11", FN(int (*)(void), th, "lib_tls_get")() == 11);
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
    void *u = dlopen(NULL, RTLD_NOW) ? open_or_die(dir, "libuse.so", RTLD_NOW) : 0;
    if (FN(int (*)(int), u, "use_dep")(1) != 1003) bad |= 32;
    printf("child: bad=%d\n", bad);
    fflush(stdout);
    _exit(bad);
  }
  int st = 0;
  waitpid(p, &st, 0);
  CHECK("child saw the changed data, TLS, could call and load more", WIFEXITED(st) && WEXITSTATUS(st) == 0);
  CHECK("parent's data is its own", get() == 1234);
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
  void *h = dlopen(lib, RTLD_NOW);
  if (!h) {
    printf("FAIL dlopen %s: %s\n", lib, dlerror());
    return 1;
  }
  int r = FN(int (*)(int (*)(int), int), h, "sj_call")(cb_fork, 4);
  printf("forkcb: callback returned %d\n", r);
  int r2 = FN(int (*)(void), h, "sj_fork")();
  if (r2 == 0) _exit(0);
  if (r2 > 0) waitpid(r2, 0, 0);
  printf("forkcb: fork from the library returned %s\n", r2 > 0 ? "a pid" : r2 == 0 ? "0" : strerror(errno));
  return 0;
}

static int sjlj(const char *lib) {
  void *h = dlopen(lib, RTLD_NOW);
  if (!h) {
    printf("FAIL dlopen %s: %s\n", lib, dlerror());
    return 1;
  }
  int r = FN(int (*)(void), h, "sj_jump")();
  CHECK("longjmp inside the library: 4210", r == 4210);
  return failures;
}

static int exectest(const char *dir) {
  void *h = open_or_die(dir, "libbasic.so", RTLD_NOW);
  FN(int (*)(const char *), h, "lib_printf")("exec");
  fflush(stdout);
  execl("/bin/echo", "echo", "exec after dlopen: ok", (char *)0);
  printf("FAIL execl: %s\n", strerror(errno));
  return 1;
}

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

static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec + t.tv_nsec / 1e9;
}

static int bench(const char *lib, int n, int reps) {
  double t0 = now();
  void *h = dlopen(lib, RTLD_NOW);
  if (!h) {
    printf("FAIL dlopen %s: %s\n", lib, dlerror());
    return 1;
  }
  double t1 = now();
  long long (*f)(int) = FN(long long (*)(int), h, "sqlbench");
  printf("bench: dlopen %.1f ms\n", (t1 - t0) * 1e3);
  for (int i = 0; i < reps; i++) {
    double a = now();
    long long r = f(n);
    printf("bench: sqlbench(%d) = %lld in %.1f ms\n", n, r, (now() - a) * 1e3);
  }
  return 0;
}

static int maintls(const char *dir) {
  void *h = open_or_die(dir, "libmaintls.so", RTLD_NOW);
  CHECK("main's TLS read from the library", FN(int (*)(void), h, "maintls_get")() == 3);
  FN(void (*)(int), h, "maintls_set")(8);
  CHECK("main's TLS written from the library", main_tls == 8);
  return failures;
}

static int rustlib(const char *lib) {
  void *h = dlopen(lib, RTLD_NOW);
  if (!h) {
    printf("FAIL dlopen %s: %s\n", lib, dlerror());
    return 1;
  }
  CHECK("rs_add", FN(int (*)(int, int), h, "rs_add")(2, 3) == 5);
  CHECK("rs_bump twice", FN(int (*)(void), h, "rs_bump")() == 1 && FN(int (*)(void), h, "rs_bump")() == 2);
  CHECK("rs_vec (allocation)", FN(int (*)(int), h, "rs_vec")(100) == 4950);
  CHECK("rs_tls", FN(int (*)(void), h, "rs_tls")() == 6);
  CHECK("rs_fmt", FN(int (*)(double), h, "rs_fmt")(3.14159) == 5);
  FN(void (*)(void), h, "rs_hello")();
  return failures;
}

static int cxxlib(const char *lib) {
  void *h = dlopen(lib, RTLD_NOW);
  if (!h) {
    printf("FAIL dlopen %s: %s\n", lib, dlerror());
    return 1;
  }
  int r = FN(int (*)(const char *), h, "cxx_words")("a b  c a");
  printf("cxx_words: %d\n", r);
  CHECK("C++: 4 words, 4 distinct keys (ctor + a b c)", r == 404);
  return failures;
}

static int ldlib(const char *lib) {
  void *h = dlopen(lib, RTLD_NOW);
  if (!h) {
    printf("FAIL dlopen %s: %s\n", lib, dlerror());
    return 1;
  }
  double a = FN(double (*)(double, double), h, "ld_mix")(3.0, 2.0);
  long long b = FN(long long (*)(long long, long long), h, "i128_mix")(123456789012LL, 987654321098LL);
  double c = FN(double (*)(double), h, "ld_sqrt")(2.0);
  printf("ld_mix %.17g i128_mix %lld ld_sqrt %.17g\n", a, b, c);
  CHECK("long double arithmetic: 6.5", a == 6.5);
  CHECK("__int128 arithmetic", b == (long long)((__int128)123456789012LL * 987654321098LL / 7 % 1000000007));
  CHECK("sqrtl", c == 1.4142135623730951);
  return failures;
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
    printf("FAIL dlopen %s: %s\n", lib, dlerror());
    return 1;
  }
  vmlines("after");
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, 0, _IOLBF, 0);
  if (argc < 3) {
    fprintf(stderr, "usage: dltest basic|needed|threads|fork|forkcb|sjlj|exec|errors|bench|maintls ARG...\n");
    return 2;
  }
  const char *c = argv[1];
  int r;
  if (!strcmp(c, "basic")) r = basic(argv[2]);
  else if (!strcmp(c, "needed")) r = needed(argv[2]);
  else if (!strcmp(c, "threads")) r = threads(argv[2]);
  else if (!strcmp(c, "fork")) r = forktest(argv[2]);
  else if (!strcmp(c, "forkcb")) r = forkcb(argv[2]);
  else if (!strcmp(c, "sjlj")) r = sjlj(argv[2]);
  else if (!strcmp(c, "exec")) r = exectest(argv[2]);
  else if (!strcmp(c, "errors")) r = errors(argc - 2, argv + 2);
  else if (!strcmp(c, "bench")) r = bench(argv[2], argc > 3 ? atoi(argv[3]) : 20000, argc > 4 ? atoi(argv[4]) : 3);
  else if (!strcmp(c, "maintls")) r = maintls(argv[2]);
  else if (!strcmp(c, "rust")) r = rustlib(argv[2]);
  else if (!strcmp(c, "cxx")) r = cxxlib(argv[2]);
  else if (!strcmp(c, "ld")) r = ldlib(argv[2]);
  else if (!strcmp(c, "vm")) r = vm(argv[2]);
  else {
    fprintf(stderr, "dltest: unknown command %s\n", c);
    return 2;
  }
  printf("%s: %d failure(s)\n", c, r);
  return r ? 1 : 0;
}
