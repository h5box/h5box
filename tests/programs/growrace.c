// Memory growth seen by the other threads (kernel/sigpoll.ts growthSeen). A
// thread spins in WebAssembly without system calls, looking at a word where
// the main thread puts an address at the end of memory it has just mapped
// (the kernel grew the memory for it), and does an atomic compare-and-swap
// there. Each turn of its loop spends microseconds in code without a loop
// or a call, so the engine's stack check at the loop header comes well before
// the address: in V8 the swap then traps (SIGSEGV) unless the kernel made the
// thread see the grow before mmap() returned. The first grows come while the
// thread is still starting.
#define WALI_THREADS
#include "wali.h"

// 160 MiB in all: the kernel keeps memories of up to 64 MiB for the next
// process (mempool.ts), which then need not grow.
#define ROUNDS 40
#define MAP_BYTES (4 << 20)

struct thread_args {
  u32 stack_top; // read by the assembly trampoline (offset 0)
  int done;      // futex word: 1 once the thread has finished
};

// The address handed over; 0 once taken, 1 to stop.
static u32 slot;

WALI(SYS_getrusage) i64 sys_getrusage(int who, void *usage);

// The size of the process's memory, as the runtime reports it (ru_maxrss, KiB). The
// buffer is musl's struct rusage, which the runtime clears whole (272 bytes).
static i64 memory_kib(void) {
  static i64 usage[34];
  CHECK(sys_getrusage(0, usage) == 0);
  return usage[4];
}

#define X4(s) s s s s
#define X4096(s) X4(X4(X4(X4(X4(X4(s))))))

void thread_main(int tid, struct thread_args *args) {
  (void)tid;
  volatile u32 work = 1;
  for (;;) {
    X4096(work = work * 31 + 7;)
    u32 p = __atomic_load_n(&slot, __ATOMIC_SEQ_CST);
    if (p == 1) break;
    if (p != 0) {
      u32 expected = 0;
      __atomic_compare_exchange_n((u32 *)(usize)p, &expected, 7, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
      __atomic_store_n(&slot, 0, __ATOMIC_SEQ_CST);
    }
  }
  __atomic_store_n(&args->done, 1, __ATOMIC_SEQ_CST);
  sys_futex(&args->done, FUTEX_WAKE, 1, NULL, NULL, 0);
  sys_exit(0);
}

int app_main(int argc, char **argv) {
  (void)argc;
  (void)argv;
  static struct thread_args args;
  usize stack_size = 128 * 1024;
  char *stack = alloc(stack_size);
  args.stack_top = ((u32)(usize)stack + stack_size) & ~15u;
  CHECK(wali_thread_spawn(thread_trampoline, &args) > 0);
  int grew = 0;
  for (int i = 0; i < ROUNDS; i++) {
    i64 before = memory_kib();
    u8 *p = (u8 *)sys_mmap(NULL, MAP_BYTES, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    CHECK((usize)p > 0 && (usize)p < 0xfffff000u);
    if (memory_kib() > before) grew++;
    u32 *word = (u32 *)(p + MAP_BYTES - 8);
    __atomic_store_n(&slot, (u32)(usize)word, __ATOMIC_SEQ_CST);
    while (__atomic_load_n(&slot, __ATOMIC_SEQ_CST) != 0) {
    }
    CHECK(*word == 7);
  }
  __atomic_store_n(&slot, 1, __ATOMIC_SEQ_CST);
  while (__atomic_load_n(&args.done, __ATOMIC_SEQ_CST) == 0) sys_futex(&args.done, FUTEX_WAIT, 0, NULL, NULL, 0);
  CHECK(grew > 0);
  print("growrace ok: grew %d times\n", grew);
  return 0;
}
