// SPDX-License-Identifier: Apache-2.0 OR MIT
// A shared library that exercises what a C extension needs from the loader:
// its own data and bss, data that points at its own data and at the main
// program's functions (data relocations), the main program's data (GOT.mem)
// and functions (direct imports, GOT.func), function pointer equality across
// modules, thread-local storage, weak symbols, a constructor, libc calls; a
// loop that makes no system call (the signal poll at its head); calls that
// measure what crossing between modules costs. Built by build.sh.

#include <fenv.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// Defined by the main program (dltest.c).
extern int main_counter;
extern int main_func(int);

// Weak references: one the main program defines, one nobody does.
extern int main_weak_defined(void) __attribute__((weak));
extern int nobody_defines_this(void) __attribute__((weak));
extern int nobody_defines_this_data __attribute__((weak));

int lib_data = 42;
int lib_bss;
int lib_ctor_runs;
static int (*lib_fp)(int) = main_func;       // data relocation against an imported function
static int *lib_counter_ptr = &main_counter; // ... against imported data
const char *lib_str = "hello from libbasic"; // ... against its own data
static const char *const lib_strs[] = {"zero", "one", "two"};
_Thread_local int lib_tls = 7;
_Thread_local int lib_tls_bss;
static _Atomic int lib_atomic;

// It calls into the main program, so the compiler cannot fold it into the initial data.
__attribute__((constructor)) static void lib_ctor(void) {
  lib_ctor_runs++;
  lib_bss = main_func(10);
}

int lib_add(int a, int b) { return a + b + lib_data; }
int lib_get_data(void) { return lib_data; }
void lib_set_data(int v) { lib_data = v; }
int lib_ctor_count(void) { return lib_ctor_runs; }
int lib_bss_value(void) { return lib_bss; }
int lib_call_main(int x) { return lib_fp(x) + main_func(x); }
int lib_bump_main_counter(void) { return ++*lib_counter_ptr; }
int *lib_addr_main_counter(void) { return &main_counter; }
void *lib_addr_printf(void) { return (void *)printf; }
void *lib_addr_main_func(void) { return (void *)main_func; }
void *lib_addr_lib_add(void) { return (void *)lib_add; }
const char *lib_string(int i) { return i < 0 ? lib_str : lib_strs[i % 3]; }
int lib_weak_defined(void) { return main_weak_defined ? main_weak_defined() : -1; }
int lib_weak_missing(void) { return (nobody_defines_this ? 1 : 0) + (&nobody_defines_this_data ? 2 : 0); }

// wali-musl's <fenv.h> declares these as imports of module wali, which the runtime does not implement:
// the program's libc defines them (a static program links those in), and so they are for a library
// (numpy checks the floating-point flags after each operation). WebAssembly has neither the flags nor
// other rounding modes: all 0, as musl's generic ones give.
int lib_fenv(void) {
  return feclearexcept(FE_ALL_EXCEPT) | fetestexcept(FE_ALL_EXCEPT) | feraiseexcept(0) | fegetround();
}
int *lib_tls_addr(void) { return &lib_tls; }
int lib_tls_get(void) { return lib_tls; }
void lib_tls_set(int v) { lib_tls = v; lib_tls_bss = v + 1; }
int lib_tls_bss_get(void) { return lib_tls_bss; }
int lib_atomic_add(int v) { return atomic_fetch_add(&lib_atomic, v) + v; }

int lib_printf(const char *who) {
  char *s = malloc(64);
  snprintf(s, 64, "printf from libbasic for %s", who);
  int n = printf("%s (strlen %zu)\n", s, strlen(s));
  fflush(stdout);
  free(s);
  return n;
}

// Called from another thread with a function pointer the first thread got.
int lib_square(int x) { return x * x; }

static pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER;
static int shared_sum;
int lib_locked_add(int v) {
  pthread_mutex_lock(&m);
  shared_sum += v;
  int r = shared_sum;
  pthread_mutex_unlock(&m);
  return r;
}

// Spins in this library, without a system call, until *flag is set (a signal
// handler of the main program sets it): only the loop header's check takes it.
long lib_spin_until(volatile int *flag) {
  long n = 0;
  while (!*flag) n++;
  return n;
}

// Calls back into the main program with this library's frame on the stack.
int lib_call_back(int (*cb)(int), int arg) { return cb(arg) + 1; }

// What a call between modules costs: an empty one, and calls into the libc.
int lib_inc(int x) { return x + 1; }
long lib_strlen_loop(const char *s, int n) {
  long sum = 0;
  for (int i = 0; i < n; i++) sum += (long)strlen(s + (i & 3));
  return sum;
}
