// CPU time that is never charged: threads (or a fork child) that run their code in the module's start
// function, which runs while the worker instantiates the image, before it reports 'started'/'instantiated'.
// argv[1]: "start" (spin in the start function) or "main" (spin in thread_main: the control); argv[2]: threads.
#define WALI_THREADS
#include "wali.h"

volatile int spin_flag = 0;
volatile u32 spins;

__attribute__((export_name("maybe_spin"))) void maybe_spin(void) {
  if (spin_flag == 1) for (;;) spins++;
}

struct targ { u32 stack_top; };

void thread_main(int tid, struct targ *a) {
  for (;;) spins++;   // the control: ordinary code in an ordinary thread
}

int app_main(int argc, char **argv) {
  int in_start = argc > 1 && argv[1][0] == 's';
  int n = argc > 2 ? argv[2][0] - '0' : 2;
  if (in_start) spin_flag = 1;
  static struct targ args[8];
  for (int i = 0; i < n; i++) {
    usize sz = 64 * 1024;
    char *stack = alloc(sz);
    args[i].stack_top = ((u32)(usize)stack + sz) & ~15u;
    CHECK(wali_thread_spawn(thread_trampoline, &args[i]) > 0);
  }
  print("spawned %d threads (%s)\n", n, in_start ? "spinning in the start function" : "spinning in thread_main");
  for (;;) sleep_ms(100);
  return 0;
}
