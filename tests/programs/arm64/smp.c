// What the threads of an AArch64 process see of each other (docs/arm64-jit.md): the order of their accesses to
// memory, by litmus tests of the architecture's memory model; pairs of words exchanged as one, lock-free structures
// and sixteen threads; and changes to the code, made by another thread or by the one that runs it. Each part prints
// one line.
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

// --- the order of accesses -------------------------------------------------------------------------------------
//
// Two threads run the two halves of a test at the same time, many times over; a test counts the outcomes that the
// architecture forbids. The halves start together: the first thread says which round it is, the second waits for it.

#define ROUNDS 200000
#define barrier() __asm__ volatile("dmb ish" ::: "memory")

static atomic_int round_now, round_done;
static atomic_int ax, ay;
static volatile int px, py;
static int r1;
static int which;

// The second thread's half of each test, by number.
static void *second(void *arg) {
  (void)arg;
  for (int r = 1; r <= ROUNDS; r++) {
    while (atomic_load_explicit(&round_now, memory_order_relaxed) != r) {
    }
    switch (which) {
      case 0: // SB with ordered accesses (STLR, LDAR)
        atomic_store(&ay, 1);
        r1 = atomic_load(&ax);
        break;
      case 1: // SB with plain accesses and DMB
        py = 1;
        barrier();
        r1 = px;
        break;
      case 2: // MP: the reader acquires what the writer released
        while (atomic_load_explicit(&ay, memory_order_acquire) != r) {
        }
        r1 = px;
        break;
      case 3: // MP with plain accesses and DMB
        while (py != r) {
        }
        barrier();
        r1 = px;
        break;
    }
    atomic_store(&round_done, r);
  }
  return NULL;
}

// Runs test `n`; returns how many rounds ended in what is forbidden.
static int litmus(int n) {
  pthread_t t;
  int forbidden = 0;
  which = n;
  atomic_store(&round_now, 0);
  atomic_store(&round_done, 0);
  pthread_create(&t, NULL, second, NULL);
  for (int r = 1; r <= ROUNDS; r++) {
    int r0 = 0;
    atomic_store(&ax, 0);
    atomic_store(&ay, 0);
    px = py = 0;
    atomic_store(&round_now, r);
    // The halves meet at a different instruction from round to round.
    for (volatile int i = r & 15; i > 0; i--) {
    }
    switch (n) {
      case 0:
        atomic_store(&ax, 1);
        r0 = atomic_load(&ay);
        break;
      case 1:
        px = 1;
        barrier();
        r0 = py;
        break;
      case 2:
        px = r;
        atomic_store_explicit(&ay, r, memory_order_release);
        break;
      case 3:
        px = r;
        barrier();
        py = r;
        break;
    }
    while (atomic_load(&round_done) != r) {
    }
    // Store buffering: neither saw the other's store. Message passing: the flag was seen and the data was not.
    forbidden += n < 2 ? r0 == 0 && r1 == 0 : r1 != r;
  }
  pthread_join(t, NULL);
  return forbidden;
}

// A counter under the C library's spin lock, which is released with a plain store between barriers.
static pthread_spinlock_t spin;
static long counted;
static void *count(void *arg) {
  (void)arg;
  for (int i = 0; i < 20000; i++) {
    pthread_spin_lock(&spin);
    counted++;
    pthread_spin_unlock(&spin);
  }
  return NULL;
}

// --- a change of the code --------------------------------------------------------------------------------------
//
// One thread calls a function over and over; the other replaces it, and the first has to get the new one's result
// soon: within a time slice, as on a processor that has not been made to synchronise.

static const unsigned ONE[] = {0x52800020, 0xd65f03c0}; // mov w0, #1; ret
static const unsigned TWO[] = {0x52800040, 0xd65f03c0}; // mov w0, #2; ret
#define STALE 2000000

static int (*function)(void);
static atomic_long calls;
static atomic_int hold, held, changed;
static long late;

static void *caller(void *arg) {
  (void)arg;
  long after = 0;
  for (;;) {
    // Not running the function while its page is being replaced.
    if (atomic_load(&hold)) {
      atomic_store(&held, 1);
      while (atomic_load(&hold)) {
      }
      atomic_store(&held, 0);
    }
    int was = atomic_load(&changed);
    int v = function();
    atomic_fetch_add_explicit(&calls, 1, memory_order_relaxed);
    if (v == 2) break;
    if (was && ++after >= STALE) break;
  }
  late = after;
  return NULL;
}

static int change(int remap) {
  size_t page = 4096;
  void *code = mmap(NULL, page, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (code == MAP_FAILED) return 1;
  memcpy(code, ONE, sizeof ONE);
  __builtin___clear_cache(code, (char *)code + sizeof ONE);
  function = (int (*)(void))code;
  atomic_store(&calls, 0);
  atomic_store(&changed, 0);
  pthread_t t;
  pthread_create(&t, NULL, caller, NULL);
  // Until the caller's loop and the function have run often enough to be translated.
  while (atomic_load(&calls) < 300000) usleep(1000);
  if (remap) {
    // Another page takes the place of the function's: a file's, with the new function in it.
    int fd = open("/tmp/smp-code", O_RDWR | O_CREAT | O_TRUNC, 0700);
    char buf[4096] = {0};
    memcpy(buf, TWO, sizeof TWO);
    if (fd < 0 || write(fd, buf, sizeof buf) != sizeof buf) return 2;
    atomic_store(&hold, 1);
    while (!atomic_load(&held)) {
    }
    void *again = mmap(code, page, PROT_READ | PROT_EXEC, MAP_PRIVATE | MAP_FIXED, fd, 0);
    close(fd);
    unlink("/tmp/smp-code");
    if (again != code) return 3;
    atomic_store(&changed, 1);
    atomic_store(&hold, 0);
  } else {
    memcpy(code, TWO, sizeof TWO);
    __builtin___clear_cache(code, (char *)code + sizeof TWO);
    atomic_store(&changed, 1);
  }
  pthread_join(t, NULL);
  printf("%s: %s\n", remap ? "remap" : "patch", late < STALE ? "the new code runs" : "the old code still runs");
  return 0;
}

// --- pairs of words, compared and exchanged as one -------------------------------------------------------------
//
// Four threads add 1 to both halves of a 128-bit (or 64-bit) pair, each by its own way of exchanging the pair: the
// halves end equal, and at the sum, only if every exchange was whole.

#define PAIR_ADDS 50000
static unsigned long pair64[2] __attribute__((aligned(16)));
static unsigned pair32[2] __attribute__((aligned(8)));

static void add_ldxp(void) { // LDXP/STXP of two 64-bit words
  unsigned long a, b;
  unsigned fail;
  do {
    __asm__ volatile("ldaxp %0, %1, [%3]\n add %0, %0, #1\n add %1, %1, #1\n stlxp %w2, %0, %1, [%3]"
                     : "=&r"(a), "=&r"(b), "=&r"(fail) : "r"(pair64) : "memory");
  } while (fail);
}
static void add_casp(void) { // CASP of two 64-bit words (LSE, which AT_HWCAP offers)
  register unsigned long s0 __asm__("x4"), s1 __asm__("x5"), t0 __asm__("x6"), t1 __asm__("x7");
  unsigned long e0, e1;
  do {
    e0 = __atomic_load_n(&pair64[0], __ATOMIC_RELAXED);
    e1 = __atomic_load_n(&pair64[1], __ATOMIC_RELAXED);
    s0 = e0, s1 = e1, t0 = e0 + 1, t1 = e1 + 1;
    __asm__ volatile(".arch_extension lse\n caspal x4, x5, x6, x7, [%4]" : "+r"(s0), "+r"(s1) : "r"(t0), "r"(t1), "r"(pair64) : "memory");
  } while (s0 != e0 || s1 != e1);
}
static void add_c11(void) { // what the compiler and its runtime make of a 16-byte compare-exchange
  unsigned __int128 *p = (unsigned __int128 *)pair64, old = __atomic_load_n(p, __ATOMIC_RELAXED), next;
  do {
    next = (unsigned __int128)((unsigned long)old + 1) | (unsigned __int128)((unsigned long)(old >> 64) + 1) << 64;
  } while (!__atomic_compare_exchange_n(p, &old, next, 0, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED));
}
static void add_ldxp32(void) { // LDXP/STXP of two 32-bit words
  unsigned a, b, fail;
  do {
    __asm__ volatile("ldaxp %w0, %w1, [%3]\n add %w0, %w0, #1\n add %w1, %w1, #1\n stlxp %w2, %w0, %w1, [%3]"
                     : "=&r"(a), "=&r"(b), "=&r"(fail) : "r"(pair32) : "memory");
  } while (fail);
}
static void add_casp32(void) {
  register unsigned s0 __asm__("w4"), s1 __asm__("w5"), t0 __asm__("w6"), t1 __asm__("w7");
  unsigned e0, e1;
  do {
    e0 = __atomic_load_n(&pair32[0], __ATOMIC_RELAXED);
    e1 = __atomic_load_n(&pair32[1], __ATOMIC_RELAXED);
    s0 = e0, s1 = e1, t0 = e0 + 1, t1 = e1 + 1;
    __asm__ volatile(".arch_extension lse\n caspal w4, w5, w6, w7, [%4]" : "+r"(s0), "+r"(s1) : "r"(t0), "r"(t1), "r"(pair32) : "memory");
  } while (s0 != e0 || s1 != e1);
}
static void (*const pair_ways[])(void) = {add_ldxp, add_casp, add_c11, add_ldxp, add_ldxp32, add_casp32, add_ldxp32, add_casp32};
static void *pair_thread(void *arg) {
  void (*add)(void) = pair_ways[(long)arg];
  for (int i = 0; i < PAIR_ADDS; i++) add();
  return NULL;
}
static int pairs(void) {
  pthread_t t[8];
  for (long i = 0; i < 8; i++) pthread_create(&t[i], NULL, pair_thread, (void *)i);
  for (int i = 0; i < 8; i++) pthread_join(t[i], NULL);
  printf("pairs: %lu %lu %u %u\n", pair64[0], pair64[1], pair32[0], pair32[1]);
  return 0;
}

// --- a lock-free stack and a lock-free queue -----------------------------------------------------------------------
//
// A Treiber stack whose head is a pointer and a count of changes, exchanged together (16 bytes): four threads pop a
// node and push it back, over and over; at the end every node is on the stack once. And a bounded queue of many
// producers and consumers (Vyukov's: a sequence number per cell, 64-bit compare-exchanges): every value goes
// through once.

#define NODES 1000
#define STACK_TURNS 100000
struct node {
  struct node *next;
  long id;
};
static struct node nodes[NODES];
static _Alignas(16) unsigned __int128 head; // the top node in the low half, the count of changes in the high half

static void push(struct node *n) {
  unsigned __int128 old = __atomic_load_n(&head, __ATOMIC_RELAXED), next;
  do {
    n->next = (struct node *)(unsigned long)old;
    next = (unsigned __int128)(unsigned long)n | ((old >> 64) + 1) << 64;
  } while (!__atomic_compare_exchange_n(&head, &old, next, 0, __ATOMIC_RELEASE, __ATOMIC_RELAXED));
}
static struct node *pop(void) {
  unsigned __int128 old = __atomic_load_n(&head, __ATOMIC_ACQUIRE), next;
  struct node *n;
  do {
    n = (struct node *)(unsigned long)old;
    if (!n) return NULL;
    next = (unsigned __int128)(unsigned long)n->next | ((old >> 64) + 1) << 64;
  } while (!__atomic_compare_exchange_n(&head, &old, next, 0, __ATOMIC_ACQUIRE, __ATOMIC_ACQUIRE));
  return n;
}
static void *stack_thread(void *arg) {
  (void)arg;
  for (int i = 0; i < STACK_TURNS; i++) {
    struct node *n = pop();
    if (n) push(n);
  }
  return NULL;
}

#define CELLS 64
#define PER_PRODUCER 50000
static struct {
  atomic_ulong seq;
  long value;
} cells[CELLS];
static atomic_ulong enq_pos, deq_pos;
static atomic_long consumed_sum, consumed_count;

static void enqueue(long v) {
  for (;;) {
    unsigned long pos = atomic_load_explicit(&enq_pos, memory_order_relaxed);
    unsigned long seq = atomic_load_explicit(&cells[pos % CELLS].seq, memory_order_acquire);
    if (seq == pos) {
      if (atomic_compare_exchange_weak_explicit(&enq_pos, &pos, pos + 1, memory_order_relaxed, memory_order_relaxed)) {
        cells[pos % CELLS].value = v;
        atomic_store_explicit(&cells[pos % CELLS].seq, pos + 1, memory_order_release);
        return;
      }
    }
  }
}
static long dequeue(void) {
  for (;;) {
    unsigned long pos = atomic_load_explicit(&deq_pos, memory_order_relaxed);
    unsigned long seq = atomic_load_explicit(&cells[pos % CELLS].seq, memory_order_acquire);
    if (seq == pos + 1) {
      if (atomic_compare_exchange_weak_explicit(&deq_pos, &pos, pos + 1, memory_order_relaxed, memory_order_relaxed)) {
        long v = cells[pos % CELLS].value;
        atomic_store_explicit(&cells[pos % CELLS].seq, pos + CELLS, memory_order_release);
        return v;
      }
    }
  }
}
static void *producer(void *arg) {
  long base = (long)arg * PER_PRODUCER;
  for (long i = 1; i <= PER_PRODUCER; i++) enqueue(base + i);
  return NULL;
}
static void *consumer(void *arg) {
  (void)arg;
  for (long i = 0; i < PER_PRODUCER; i++) {
    atomic_fetch_add(&consumed_sum, dequeue());
    atomic_fetch_add(&consumed_count, 1);
  }
  return NULL;
}

static int lockfree(void) {
  for (int i = 0; i < NODES; i++) nodes[i].id = i, push(&nodes[i]);
  pthread_t t[4];
  for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, stack_thread, NULL);
  for (int i = 0; i < 4; i++) pthread_join(t[i], NULL);
  static char seen[NODES];
  int count = 0, twice = 0;
  for (struct node *n; (n = pop());) {
    count++;
    if (seen[n->id]++) twice++;
  }
  for (int i = 0; i < CELLS; i++) atomic_init(&cells[i].seq, i);
  pthread_t q[4];
  for (long i = 0; i < 2; i++) pthread_create(&q[i], NULL, producer, (void *)i);
  for (long i = 2; i < 4; i++) pthread_create(&q[i], NULL, consumer, NULL);
  for (int i = 0; i < 4; i++) pthread_join(q[i], NULL);
  long n = 2 * PER_PRODUCER;
  printf("lockfree: stack=%d twice=%d queue=%ld sum=%s\n", count, twice, atomic_load(&consumed_count),
         atomic_load(&consumed_sum) == n * (n + 1) / 2 ? "right" : "wrong");
  return 0;
}

// --- sixteen threads -----------------------------------------------------------------------------------------------

static atomic_long many_atomic;
static long many_plain;
static pthread_mutex_t many_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_barrier_t many_start;
static void *many_thread(void *arg) {
  (void)arg;
  pthread_barrier_wait(&many_start);
  for (int i = 0; i < 5000; i++) {
    atomic_fetch_add(&many_atomic, 1);
    pthread_mutex_lock(&many_lock);
    many_plain++;
    pthread_mutex_unlock(&many_lock);
  }
  return NULL;
}
static int many(void) {
  pthread_t t[16];
  pthread_barrier_init(&many_start, NULL, 16);
  for (int i = 0; i < 16; i++) pthread_create(&t[i], NULL, many_thread, NULL);
  for (int i = 0; i < 16; i++) pthread_join(t[i], NULL);
  printf("many: %ld %ld\n", atomic_load(&many_atomic), many_plain);
  return 0;
}

// --- code rewritten in place, over and over -------------------------------------------------------------------------
//
// A function that returns a number, rewritten with the next number every few calls and the instruction cache made
// to see it (__builtin___clear_cache: DC CVAU, IC IVAU), until it has been hot and translated and rewritten many times.

static int selfmod(int turns, int every) {
  unsigned *code = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (code == MAP_FAILED) return -1;
  int wrong = 0;
  for (int i = 0; i < turns; i++) {
    if (i % every == 0) {
      code[0] = 0x52800000 | (unsigned)(i & 0xffff) << 5; // mov w0, #i
      code[1] = 0xd65f03c0;                              // ret
      __builtin___clear_cache((char *)code, (char *)(code + 2));
    }
    if (((int (*)(void))code)() != ((i - i % every) & 0xffff)) wrong++;
  }
  munmap(code, 4096);
  return wrong;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  if (strcmp(what, "order") == 0) {
    int sb = litmus(0), sb_dmb = litmus(1), mp = litmus(2), mp_dmb = litmus(3);
    pthread_t t[4];
    pthread_spin_init(&spin, 0);
    for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, count, NULL);
    for (int i = 0; i < 4; i++) pthread_join(t[i], NULL);
    printf("order: sb=%d sb+dmb=%d mp=%d mp+dmb=%d spin=%ld\n", sb, sb_dmb, mp, mp_dmb, counted);
    return 0;
  }
  if (strcmp(what, "pairs") == 0) return pairs();
  if (strcmp(what, "lockfree") == 0) return lockfree();
  if (strcmp(what, "many") == 0) return many();
  if (strcmp(what, "selfmod") == 0) {
    // Every call new code, then every 50th (the function gets hot in between).
    printf("selfmod: wrong=%d %d\n", selfmod(1000, 1), selfmod(20000, 50));
    return 0;
  }
  if (strcmp(what, "patch") == 0) return change(0);
  if (strcmp(what, "remap") == 0) return change(1);
  return 64;
}
