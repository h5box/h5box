// Threads: several workers sharing one linear memory, futex-based joining.
#include "wali.h"

#define NTHREADS 4
#define ITERATIONS 20000

struct thread_args {
  u32 stack_top; // read by the assembly trampoline (offset 0)
  int index;
  int done; // futex word: 0 while running, 1 when finished
  int tid;
};

static int counter;
static int plain_sum[NTHREADS];

// Defined in threads_start.s: switches to the new stack, then calls thread_main.
void thread_trampoline(int tid, void *arg);

void thread_main(int tid, struct thread_args *args) {
  for (int i = 0; i < ITERATIONS; i++) {
    __atomic_fetch_add(&counter, 1, __ATOMIC_SEQ_CST);
    plain_sum[args->index] += 1;
  }
  args->tid = (int)sys_gettid();
  CHECK(args->tid == tid);
  CHECK(sys_getpid() != tid); // a thread id is not the process id
  __atomic_store_n(&args->done, 1, __ATOMIC_SEQ_CST);
  sys_futex(&args->done, FUTEX_WAKE, 1, NULL, NULL, 0);
  sys_exit(0);
}

int app_main(int argc, char **argv) {
  static struct thread_args args[NTHREADS];
  for (int i = 0; i < NTHREADS; i++) {
    usize stack_size = 128 * 1024;
    char *stack = alloc(stack_size);
    args[i].stack_top = ((u32)(usize)stack + stack_size) & ~15u;
    args[i].index = i;
    args[i].done = 0;
    int tid = wali_thread_spawn(thread_trampoline, &args[i]);
    CHECK(tid > 0);
  }
  for (int i = 0; i < NTHREADS; i++) {
    while (__atomic_load_n(&args[i].done, __ATOMIC_SEQ_CST) == 0) {
      sys_futex(&args[i].done, FUTEX_WAIT, 0, NULL, NULL, 0);
    }
    CHECK(plain_sum[i] == ITERATIONS);
  }
  CHECK(counter == NTHREADS * ITERATIONS);
  for (int i = 0; i < NTHREADS; i++)
    for (int j = i + 1; j < NTHREADS; j++) CHECK(args[i].tid != args[j].tid);
  print("threads ok counter=%d\n", counter);
  return 0;
}
