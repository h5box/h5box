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

// 160 MiB in all (~22 grows from a fresh memory, or ~8 past a 64 MiB reserve).
// mempool.ts keeps larger memories too (up to 1 GiB), so run in a fresh box.
#define ROUNDS 40
#define MAP_BYTES (4 << 20)

struct thread_args {
  u32 stack_top; // read by the assembly trampoline (offset 0)
  int done;      // futex word: 1 once the thread has finished
};

// The address handed over; 0 once taken, 1 to stop.
static u32 slot;

// The size of the WebAssembly memory, in pages: what the kernel grows. Not
// ru_maxrss, which counts the bytes handed out (limits.ts), so it rises with
// every new mapping, grown or not (Kernel.threadReserveBytes).
static usize memory_pages(void) {
  return __builtin_wasm_memory_size(0);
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
  int grew = 0, first = -1;
  for (int i = 0; i < ROUNDS; i++) {
    usize before = memory_pages();
    u8 *p = (u8 *)sys_mmap(NULL, MAP_BYTES, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    CHECK((usize)p > 0 && (usize)p < 0xfffff000u);
    if (memory_pages() > before && grew++ == 0) first = i;
    u32 *word = (u32 *)(p + MAP_BYTES - 8);
    __atomic_store_n(&slot, (u32)(usize)word, __ATOMIC_SEQ_CST);
    while (__atomic_load_n(&slot, __ATOMIC_SEQ_CST) != 0) {
    }
    CHECK(*word == 7);
  }
  __atomic_store_n(&slot, 1, __ATOMIC_SEQ_CST);
  while (__atomic_load_n(&args.done, __ATOMIC_SEQ_CST) == 0) sys_futex(&args.done, FUTEX_WAIT, 0, NULL, NULL, 0);
  CHECK(grew > 0);
  print("growrace ok: grew %d times, first in round %d\n", grew, first);
  return 0;
}
