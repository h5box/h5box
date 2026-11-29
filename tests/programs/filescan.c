// Many small files read by several threads or processes at once: a load for
// tests/compat/profile.mjs (where the time of concurrent system calls goes,
// docs/compat.md), not a test.
//
//   filescan setup N [BYTES]      creates N files of 1 KiB (or BYTES) in /tmp/filescan
//   filescan threads T N [THINK]  T threads open, fstat, read to the end (4 KiB at a time) and close their share of the N files
//   filescan procs T N [THINK]    the same with T processes
//
// THINK: microseconds each spends computing after a file, as a program that does something with what it read
// (the kernel has gone to sleep by its next call, where the host lets it: docs/compat.md).
//
// The clock starts once every thread or process is up and waiting, so starting
// them is not counted. Prints the wall time and the time per file.
#define WALI_THREADS
#include "wali.h"

#define DIR "/tmp/filescan"

static int atoi(const char *s) {
  int n = 0;
  while (*s >= '0' && *s <= '9') n = n * 10 + (*s++ - '0');
  return n;
}

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(1, &ts);
  return ts.sec * 1000000 + ts.nsec / 1000;
}

/* DIR/fNNNNN */
static const char *path_of(int i, char *buf) {
  const char *d = DIR "/f";
  int n = 0;
  while (d[n]) {
    buf[n] = d[n];
    n++;
  }
  for (int div = 10000; div > 0; div /= 10) buf[n++] = '0' + i / div % 10;
  buf[n] = 0;
  return buf;
}

/* Microseconds of computing after each file. */
static int think_us;

/* Reads files first, first + step, ... below count: open, fstat, read to the end, close. */
static void scan(int first, int step, int count) {
  char p[64];
  char buf[4096];
  struct kstat st;
  for (int i = first; i < count; i += step) {
    int fd = (int)sys_open(path_of(i, p), O_RDONLY, 0);
    CHECK(fd >= 0);
    CHECK(sys_fstat(fd, &st) == 0);
    i64 n, total = 0;
    while ((n = sys_read(fd, buf, sizeof buf)) > 0) total += n;
    CHECK(n == 0 && total == st.size);
    sys_close(fd);
    // (The clock is read without the kernel.)
    if (think_us)
      for (i64 until = now_us() + think_us; now_us() < until;) {
      }
  }
}

struct thread_args {
  u32 stack_top; // read by the assembly trampoline (offset 0)
  int index, step, count;
  int done; // futex word
};

static int ready; // threads up and waiting
static int go;    // futex word: 1 once the clock runs

void thread_main(int tid, struct thread_args *a) {
  (void)tid;
  __atomic_fetch_add(&ready, 1, __ATOMIC_SEQ_CST);
  sys_futex(&ready, FUTEX_WAKE, 1, NULL, NULL, 0);
  while (__atomic_load_n(&go, __ATOMIC_SEQ_CST) == 0) sys_futex(&go, FUTEX_WAIT, 0, NULL, NULL, 0);
  scan(a->index, a->step, a->count);
  __atomic_store_n(&a->done, 1, __ATOMIC_SEQ_CST);
  sys_futex(&a->done, FUTEX_WAKE, 1, NULL, NULL, 0);
  sys_exit(0);
}

static i64 run_threads(int t, int count) {
  static struct thread_args args[64];
  for (int i = 0; i < t; i++) {
    usize stack_size = 128 * 1024;
    char *stack = alloc(stack_size);
    args[i].stack_top = ((u32)(usize)stack + stack_size) & ~15u;
    args[i].index = i;
    args[i].step = t;
    args[i].count = count;
    args[i].done = 0;
    CHECK(wali_thread_spawn(thread_trampoline, &args[i]) > 0);
  }
  for (int r; (r = __atomic_load_n(&ready, __ATOMIC_SEQ_CST)) < t;) sys_futex(&ready, FUTEX_WAIT, r, NULL, NULL, 0);
  i64 t0 = now_us();
  __atomic_store_n(&go, 1, __ATOMIC_SEQ_CST);
  sys_futex(&go, FUTEX_WAKE, t, NULL, NULL, 0);
  for (int i = 0; i < t; i++)
    while (__atomic_load_n(&args[i].done, __ATOMIC_SEQ_CST) == 0) sys_futex(&args[i].done, FUTEX_WAIT, 0, NULL, NULL, 0);
  return now_us() - t0;
}

static i64 run_procs(int t, int count) {
  int readyp[2], gop[2];
  CHECK(sys_pipe(readyp) == 0 && sys_pipe(gop) == 0);
  for (int i = 0; i < t; i++) {
    int pid = (int)sys_fork();
    CHECK(pid >= 0);
    if (pid == 0) {
      char c = 'r';
      CHECK(sys_write(readyp[1], &c, 1) == 1);
      CHECK(sys_read(gop[0], &c, 1) == 1);
      scan(i, t, count);
      exit(0);
    }
  }
  char c;
  for (int i = 0; i < t; i++) CHECK(sys_read(readyp[0], &c, 1) == 1);
  i64 t0 = now_us();
  for (int i = 0; i < t; i++) CHECK(sys_write(gop[1], "g", 1) == 1);
  for (int i = 0; i < t; i++) {
    int status;
    CHECK(sys_wait4(-1, &status, 0, NULL) > 0 && status == 0);
  }
  return now_us() - t0;
}

int app_main(int argc, char **argv) {
  if ((argc == 3 || argc == 4) && !strcmp(argv[1], "setup")) {
    int count = atoi(argv[2]);
    int bytes = argc == 4 ? atoi(argv[3]) : 1024;
    sys_mkdir(DIR, 0755);
    static char data[1024];
    for (int i = 0; i < (int)sizeof data; i++) data[i] = 'a' + i % 26;
    char p[64];
    for (int i = 0; i < count; i++) {
      int fd = (int)sys_open(path_of(i, p), O_CREAT | O_WRONLY | O_TRUNC, 0644);
      CHECK(fd >= 0);
      for (int left = bytes; left > 0; left -= (int)sizeof data) {
        usize n = left < (int)sizeof data ? (usize)left : sizeof data;
        CHECK(sys_write(fd, data, n) == (i64)n);
      }
      sys_close(fd);
    }
    print("setup %d files\n", count);
    return 0;
  }
  if (argc != 4 && argc != 5) {
    eprint("usage: filescan setup N [BYTES] | threads T N [THINK] | procs T N [THINK]\n");
    return 2;
  }
  int t = atoi(argv[2]);
  int count = atoi(argv[3]);
  think_us = argc == 5 ? atoi(argv[4]) : 0;
  CHECK(t >= 1 && t <= 64);
  int threads = !strcmp(argv[1], "threads");
  i64 us = threads ? run_threads(t, count) : run_procs(t, count);
  print("%s %d files %d wall_us %l us_per_file %l.%l\n", argv[1], t, count, us, us / count, (us * 10 / count) % 10);
  return 0;
}
