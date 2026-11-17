// Resource limits: getrlimit, setrlimit, prlimit and what each limit does.
//
// Every expectation here is Linux's: the same file builds natively against
// tests/programs/native/wali.h and passes on Linux (tests/programs/native/
// README.md). Where h5box differs on purpose, BOX_OR_LINUX names both
// (docs/limits.md). Sections: `limits [section...]`, the rlimit ones by
// default; those that meet the box's own limits (forks, maps, fill, and spin,
// which computes until it is stopped) run only when named.
#define WALI_THREADS
#include "wali.h"

#ifdef __wasm__
#define BOX_OR_LINUX(box, linux) (box)
#else
#define BOX_OR_LINUX(box, linux) (linux)
#endif

#define RLIMIT_CPU 0
#define RLIMIT_FSIZE 1
#define RLIMIT_DATA 2
#define RLIMIT_STACK 3
#define RLIMIT_CORE 4
#define RLIMIT_NPROC 6
#define RLIMIT_NOFILE 7
#define RLIMIT_AS 9
#define RLIM_INF (~0ULL)
#define RUSAGE_SELF 0
#define RUSAGE_CHILDREN (-1)
#define CLOCK_PROCESS_CPUTIME_ID 2
#define F_DUPFD 0
#define EPERM 1
#define ESRCH 3
#define ENOMEM 12
#define EMFILE 24
#define EFBIG 27
#define SIGILL 4
#define SIGXCPU 24
#define SIGXFSZ 25
#ifndef WCOREDUMP
#define WCOREDUMP(s) (((s)&0x80) != 0)
#endif
#define MiB (1024u * 1024u)

struct krlimit {
  u64 cur, max;
};
struct krusage {
  i64 utime_sec, utime_usec, stime_sec, stime_usec;
  i64 maxrss;
  i64 rest[29];
};
struct ktms {
  i64 utime, stime, cutime, cstime;
};

#ifdef __wasm__
WALI(SYS_getrlimit) i64 sys_getrlimit(int res, struct krlimit *r);
WALI(SYS_setrlimit) i64 sys_setrlimit(int res, const struct krlimit *r);
WALI(SYS_prlimit64) i64 sys_prlimit(int pid, int res, const struct krlimit *next, struct krlimit *old);
WALI(SYS_getrusage) i64 sys_getrusage(int who, struct krusage *ru);
WALI(SYS_times) i64 sys_times(struct ktms *t);
WALI(SYS_setuid) i64 sys_setuid(int uid);
WALI(SYS_setgid) i64 sys_setgid(int gid);
WALI(SYS_truncate) i64 sys_truncate(const char *path, i64 len);
#endif

static i64 setlim(int res, u64 cur, u64 max) {
  struct krlimit r = {cur, max};
  return sys_setrlimit(res, &r);
}

static struct krlimit getlim(int res) {
  struct krlimit r = {0, 0};
  CHECK(sys_getrlimit(res, &r) == 0);
  return r;
}

static int wait_status(int pid) {
  int st = 0;
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  return st;
}

/** A child that runs `fn` and exits with what it returns; the parent gets its wait status. */
static int in_child(int (*fn)(void)) {
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) exit(fn());
  return wait_status(pid);
}

static i64 mono_ms(void) {
  struct ktimespec ts;
  sys_clock_gettime(1, &ts);
  return ts.sec * 1000 + ts.nsec / 1000000;
}

static volatile u64 sink;

/** Runs on the CPU for `ms` of wall time (no calls into the kernel in between on h5box). */
static void spin_ms(int ms) {
  i64 end = mono_ms() + ms;
  while (mono_ms() < end)
    for (int i = 0; i < 1000; i++) sink += (u64)i;
}

static i64 ru_ms(const struct krusage *ru) {
  return ru->utime_sec * 1000 + ru->utime_usec / 1000 + ru->stime_sec * 1000 + ru->stime_usec / 1000;
}

static int named(int argc, char **argv, const char *name) {
  for (int i = 1; i < argc; i++)
    if (!strcmp(argv[i], name)) return 1;
  return 0;
}

static int wants(int argc, char **argv, const char *name) {
  return argc < 2 || named(argc, argv, name);
}

static const char *errname(i64 r) {
  return r == -EAGAIN ? "EAGAIN" : r == -ENOMEM ? "ENOMEM" : r == -ENOSPC ? "ENOSPC" : r >= 0 ? "ok" : "other";
}

// --- the rules for setting ------------------------------------------------------------

static void basics(void) {
  struct krlimit r;
  CHECK(sys_getrlimit(16, &r) == -EINVAL);
  CHECK(sys_prlimit(0, 99, NULL, &r) == -EINVAL);
  CHECK(setlim(RLIMIT_NOFILE, 10, 5) == -EINVAL);
  // Past fs.nr_open (1048576), not even root.
  CHECK(setlim(RLIMIT_NOFILE, 2000000, 2000000) == -EPERM);
  CHECK(sys_prlimit(999999, RLIMIT_NOFILE, NULL, &r) == -ESRCH);
  struct krlimit self;
  CHECK(sys_prlimit((int)sys_getpid(), RLIMIT_NOFILE, NULL, &self) == 0);
  struct krlimit same = getlim(RLIMIT_NOFILE);
  CHECK(self.cur == same.cur && self.max == same.max);
  // RLIMIT_STACK and RLIMIT_CORE are kept as set (neither changes the stack nor makes a core).
  CHECK(setlim(RLIMIT_STACK, 1 * MiB, RLIM_INF) == 0);
  CHECK(getlim(RLIMIT_STACK).cur == 1 * MiB);
  CHECK(setlim(RLIMIT_CORE, 0, RLIM_INF) == 0);
  CHECK(getlim(RLIMIT_CORE).cur == 0);
  print("basics ok\n");
}

// --- RLIMIT_NOFILE ------------------------------------------------------------------------

static int nofile_child(void) {
  CHECK(setlim(RLIMIT_NOFILE, 10, 20) == 0);
  i64 fd, last = -1;
  while ((fd = sys_open("/dev/null", O_RDONLY, 0)) >= 0) last = fd;
  CHECK(fd == -EMFILE && last == 9);
  int p[2];
  CHECK(sys_pipe(p) == -EMFILE);
  CHECK(sys_dup(0) == -EMFILE);
  CHECK(sys_dup2(0, 10) == -EBADF);
  CHECK(sys_dup2(0, 9) == 9);
  CHECK(sys_fcntl(0, F_DUPFD, 10) == -EINVAL);
  CHECK(sys_fcntl(0, F_DUPFD, 5) == -EMFILE);
  sys_close(5);
  CHECK(sys_fcntl(0, F_DUPFD, 3) == 5);
  // Lower than what is open: allowed, and what is open stays usable.
  CHECK(setlim(RLIMIT_NOFILE, 4, 20) == 0);
  CHECK(sys_fcntl(9, F_GETFD, 0) == 0);
  CHECK(sys_dup2(0, 5) == -EBADF);
  CHECK(setlim(RLIMIT_NOFILE, 30, 20) == -EINVAL);
  CHECK(setlim(RLIMIT_NOFILE, 0, 20) == 0);
  CHECK(sys_open("/dev/null", O_RDONLY, 0) == -EMFILE);
  return 0;
}

// --- RLIMIT_AS, RLIMIT_DATA ------------------------------------------------------------------

#define ANON (MAP_PRIVATE | MAP_ANONYMOUS)
#define RW (PROT_READ | PROT_WRITE)

/** MiB mapped one at a time until a mapping fails; that failure must be ENOMEM. */
static u32 map_until_full(int prot, int flags) {
  u32 n = 0;
  i64 r;
  while ((r = sys_mmap(NULL, MiB, prot, flags, -1, 0)) >= 0) {
    *(volatile char *)(usize)r = 1;
    n++;
  }
  CHECK(r == -ENOMEM);
  return n;
}

static int as_child(void) {
  CHECK(setlim(RLIMIT_AS, 256 * MiB, 256 * MiB) == 0);
  CHECK(sys_mmap(NULL, 512 * MiB, RW, ANON, -1, 0) == -ENOMEM);
  i64 a = sys_mmap(NULL, 64 * MiB, RW, ANON, -1, 0);
  CHECK(a > 0);
  CHECK(sys_mremap((void *)(usize)a, 64 * MiB, 400 * MiB, MREMAP_MAYMOVE, NULL) == -ENOMEM);
  u32 more = map_until_full(RW, ANON);
  // Up to the limit, less what the program (and on Linux its libraries) already holds.
  CHECK(more >= 100 && more < 192);
  // Lower than what is held: allowed; nothing more fits.
  CHECK(setlim(RLIMIT_AS, 1 * MiB, 256 * MiB) == 0);
  CHECK(sys_mmap(NULL, MiB, RW, ANON, -1, 0) == -ENOMEM);
  return 0;
}

static int data_child(void) {
  CHECK(setlim(RLIMIT_DATA, 64 * MiB, 64 * MiB) == 0);
  CHECK(sys_mmap(NULL, 128 * MiB, RW, ANON, -1, 0) == -ENOMEM);
  // Linux counts private writable mappings only; in h5box every mapping is a
  // private copy in the process's own memory, so read-only and shared ones count too.
  i64 ro = sys_mmap(NULL, 128 * MiB, PROT_READ, ANON, -1, 0);
  CHECK(BOX_OR_LINUX(ro == -ENOMEM, ro > 0));
  i64 shared = sys_mmap(NULL, 128 * MiB, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  CHECK(BOX_OR_LINUX(shared == -ENOMEM, shared > 0));
  u32 n = map_until_full(RW, ANON);
  CHECK(n >= 40 && n <= 64);
  return 0;
}

// --- RLIMIT_FSIZE ---------------------------------------------------------------------------

static volatile int xfsz;
static void on_xfsz(int sig) {
  (void)sig;
  xfsz++;
}

static const char *FSIZE_FILE = "/tmp/limits-fsize.test";

static int fsize_child(void) {
  set_handler(SIGXFSZ, on_xfsz, 0);
  CHECK(setlim(RLIMIT_FSIZE, 1000, 1000) == 0);
  int fd = (int)sys_open(FSIZE_FILE, O_RDWR | O_CREAT | O_TRUNC, 0644);
  CHECK(fd >= 0);
  static char buf[1500];
  memset(buf, 'x', sizeof buf);
  CHECK(sys_write(fd, buf, 600) == 600);
  // Across the limit: cut short, no signal.
  CHECK(sys_write(fd, buf, 600) == 400 && xfsz == 0);
  // At the limit: SIGXFSZ and EFBIG; nothing written is no write.
  CHECK(sys_write(fd, buf, 1) == -EFBIG && xfsz == 1);
  CHECK(sys_write(fd, buf, 0) == 0 && xfsz == 1);
  CHECK(sys_pwrite(fd, buf, 10, 995) == 5);
  CHECK(sys_pwrite(fd, buf, 10, 5000) == -EFBIG && xfsz == 2);
  CHECK(sys_ftruncate(fd, 2000) == -EFBIG && xfsz == 3);
  CHECK(sys_ftruncate(fd, 1000) == 0 && sys_ftruncate(fd, 500) == 0 && xfsz == 3);
  CHECK(sys_truncate(FSIZE_FILE, 3000) == -EFBIG && xfsz == 4);
  CHECK(sys_lseek(fd, 2000, SEEK_SET) == 2000 && sys_write(fd, buf, 5) == -EFBIG && xfsz == 5);
  int ap = (int)sys_open(FSIZE_FILE, O_WRONLY | O_APPEND, 0);
  CHECK(sys_write(ap, buf, 600) == 500);
  // Only regular files.
  int p[2];
  CHECK(sys_pipe(p) == 0 && sys_write(p[1], buf, 1500) == 1500);
  int null = (int)sys_open("/dev/null", O_WRONLY, 0);
  CHECK(sys_write(null, buf, 1500) == 1500 && xfsz == 5);
  // Ignored: just EFBIG.
  set_handler(SIGXFSZ, (void (*)(int))SIG_IGN, 0);
  CHECK(sys_lseek(fd, 1000, SEEK_SET) == 1000 && sys_write(fd, buf, 3) == -EFBIG);
  // By default it kills.
  set_handler(SIGXFSZ, (void (*)(int))SIG_DFL, 0);
  sys_write(fd, buf, 3);
  return 1;
}

// --- RLIMIT_CPU ---------------------------------------------------------------------------

static int report_fd;
static void on_xcpu(int sig) {
  (void)sig;
  // The soft limit has moved up a second (while below the hard one).
  u8 cur = (u8)getlim(RLIMIT_CPU).cur;
  sys_write(report_fd, &cur, 1);
}

static int cpu_handled_child(void) {
  set_handler(SIGXCPU, on_xcpu, 0);
  CHECK(setlim(RLIMIT_CPU, 1, 2) == 0);
  for (;;) spin_ms(1000);
}

static int cpu_default_child(void) {
  // 0: at once (and it still reads 0).
  CHECK(setlim(RLIMIT_CPU, 0, RLIM_INF) == 0);
  CHECK(getlim(RLIMIT_CPU).cur == 0);
  for (;;) spin_ms(1000);
}

static int cpu_ignored_child(void) {
  set_handler(SIGXCPU, (void (*)(int))SIG_IGN, 0);
  CHECK(setlim(RLIMIT_CPU, 0, 1) == 0);
  for (;;) spin_ms(1000);
}

static void cpu(void) {
  int p[2];
  CHECK(sys_pipe(p) == 0);
  report_fd = p[1];
  i64 t0 = mono_ms();
  int st = in_child(cpu_handled_child);
  i64 took = mono_ms() - t0;
  sys_close(p[1]);
  u8 seen[8];
  i64 n = sys_read(p[0], seen, sizeof seen);
  sys_close(p[0]);
  // One SIGXCPU at 1 s (the soft limit then reads 2), SIGKILL at 2 s.
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL);
  CHECK(n == 1 && seen[0] == 2);
  CHECK(took >= 1900 && took < 6000);
  st = in_child(cpu_default_child);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGXCPU && !WCOREDUMP(st));
  t0 = mono_ms();
  st = in_child(cpu_ignored_child);
  took = mono_ms() - t0;
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL && took >= 900);
  print("cpu ok (killed at the hard limit after %l ms)\n", took);
}

// --- getrusage, times, CPU clocks --------------------------------------------------------------

static int spin_child(void) {
  spin_ms(300);
  return 0;
}

static int sleep_child(void) {
  sleep_ms(300);
  return 0;
}

static void rusage(void) {
  struct krusage ru;
  struct ktimespec c0, c1;
  CHECK(sys_clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &c0) == 0);
  i64 t0 = mono_ms();
  spin_ms(300);
  i64 wall = mono_ms() - t0;
  CHECK(sys_clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &c1) == 0);
  i64 clock = (c1.sec - c0.sec) * 1000 + (c1.nsec - c0.nsec) / 1000000;
  CHECK(sys_getrusage(RUSAGE_SELF, &ru) == 0);
  i64 self = ru_ms(&ru);
  CHECK(clock >= 200 && clock <= wall + 50);
  CHECK(self >= 200 && ru.maxrss > 0);

  // A waited-for child's time: in wait4's rusage, then in RUSAGE_CHILDREN and times().
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) exit(spin_child());
  int st;
  CHECK(sys_wait4(pid, &st, 0, &ru) == pid && WIFEXITED(st));
  i64 child = ru_ms(&ru);
  CHECK(child >= 200 && child < 1000);
  CHECK(sys_getrusage(RUSAGE_CHILDREN, &ru) == 0 && ru_ms(&ru) >= 200);
  struct ktms t;
  CHECK(sys_times(&t) >= 0 && t.cutime + t.cstime >= 20 && t.utime + t.stime >= 20);

  // Sleeping is not CPU time (starting the child is).
  pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) exit(sleep_child());
  CHECK(sys_wait4(pid, &st, 0, &ru) == pid && WIFEXITED(st));
  CHECK(ru_ms(&ru) < 250);
  print("rusage ok (spin: %l ms of %l ms, child %l ms)\n", self, wall, child);
}

// --- RLIMIT_NPROC ----------------------------------------------------------------------------

static int hold[2];

struct thread_args {
  u32 stack_top;
};

void thread_main(int tid, struct thread_args *args) {
  (void)tid;
  (void)args;
  char c;
  sys_read(hold[0], &c, 1);
  sys_exit(0);
}

static i64 start_thread(void) {
  static struct thread_args args[8];
  static int used;
  struct thread_args *a = &args[used++];
  usize size = 64 * 1024;
  char *stack = alloc(size);
  a->stack_top = ((u32)(usize)stack + size) & ~15u;
  return wali_thread_spawn(thread_trampoline, a);
}

static int nproc_child(void) {
  CHECK(sys_setgid(4242) == 0 && sys_setuid(4242) == 0);
  CHECK(setlim(RLIMIT_NPROC, 3, 5) == 0);
  CHECK(setlim(RLIMIT_NPROC, 3, 6) == -EPERM);
  CHECK(setlim(RLIMIT_NPROC, 5, 5) == 0);
  CHECK(setlim(RLIMIT_NPROC, 3, 4) == 0);
  CHECK(setlim(RLIMIT_NPROC, 3, 5) == -EPERM);
  // The user's tasks: this one and two children; the third fork fails.
  int kids[4], n = 0;
  i64 pid;
  while ((pid = sys_fork()) >= 0) {
    if (pid == 0) {
      char c;
      sys_read(hold[0], &c, 1);
      exit(0);
    }
    kids[n++] = (int)pid;
    CHECK(n <= 2);
  }
  CHECK(pid == -EAGAIN && n == 2);
  // Threads count too.
  CHECK(start_thread() == -EAGAIN);
  for (int i = 0; i < n; i++) {
    sys_kill(kids[i], SIGKILL);
    wait_status(kids[i]);
  }
  CHECK(start_thread() > 0 && start_thread() > 0);
  CHECK(start_thread() == -EAGAIN);
  CHECK(sys_fork() == -EAGAIN);
  // Another user's process: neither read nor set.
  struct krlimit r;
  CHECK(sys_prlimit(1, RLIMIT_NOFILE, NULL, &r) == -EPERM);
  CHECK(sys_prlimit((int)sys_getppid(), RLIMIT_NOFILE, NULL, &r) == -EPERM);
  CHECK(sys_prlimit(999999, RLIMIT_NOFILE, NULL, &r) == -ESRCH);
  return 0;
}

static int nproc_root_child(void) {
  // Root is not held to RLIMIT_NPROC.
  CHECK(setlim(RLIMIT_NPROC, 1, 1) == 0);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) exit(0);
  wait_status(pid);
  return 0;
}

static void nproc(void) {
  CHECK(sys_pipe(hold) == 0);
  int st = in_child(nproc_child);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
  st = in_child(nproc_root_child);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
  print("nproc ok\n");
}

// --- inheritance, cores ------------------------------------------------------------------------

static char self_path[256];

static int inherit_child(void) {
  CHECK(setlim(RLIMIT_NOFILE, 77, 88) == 0);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    struct krlimit r = getlim(RLIMIT_NOFILE);
    CHECK(r.cur == 77 && r.max == 88);
    // And across execve.
    char *av[] = {"limits", "report-nofile", NULL};
    char *ev[] = {NULL};
    sys_execve(self_path, av, ev);
    exit(98);
  }
  return WIFEXITED(wait_status(pid)) ? 0 : 1;
}

static int trap_child(void) {
  CHECK(setlim(RLIMIT_CORE, 0, RLIM_INF) == 0);
  __builtin_trap();
}

static void inherit(void) {
  int st = in_child(inherit_child);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
  // A fatal signal whose default dumps core: without a core file (RLIMIT_CORE 0), no "core dumped".
  st = in_child(trap_child);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGILL && !WCOREDUMP(st));
  print("inherit ok\n");
}

// --- the box's limits (boot option limits, box.exec limits) --------------------------------

/** Forks children that wait until this process goes, until fork fails. */
static void forks(void) {
  int p[2];
  CHECK(sys_pipe(p) == 0);
  int n = 0;
  i64 pid;
  while ((pid = sys_fork()) > 0) n++;
  if (pid == 0) {
    char c;
    sys_close(p[1]);
    sys_read(p[0], &c, 1);
    exit(0);
  }
  print("forked %d, then %s\n", n, errname(pid));
  sys_close(p[1]);
  while (sys_wait4(-1, NULL, 0, NULL) > 0) {
  }
}

/** Maps MiB after MiB until a mapping fails, then forks. */
static void maps(void) {
  u32 n = map_until_full(RW, ANON);
  i64 pid = sys_fork();
  if (pid == 0) exit(0);
  if (pid > 0) wait_status((int)pid);
  print("mapped %d MiB, then fork %s\n", n, errname(pid));
}

static i64 avail(const char *path) {
  struct kstatfs st;
  CHECK(sys_statfs(path, &st) == 0);
  return st.bavail * st.bsize;
}

/** Writes a file until the box's file system is full; what statfs says before and after it goes. */
static void fill(void) {
  static char buf[65536];
  int fd = (int)sys_open("/tmp/fill", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  CHECK(fd >= 0);
  i64 before = avail("/tmp"), total = 0, r;
  while ((r = sys_write(fd, buf, sizeof buf)) > 0) total += r;
  struct kstatfs st;
  CHECK(sys_statfs("/tmp", &st) == 0);
  print("wrote %l of %l, then %s; size %l, avail %l", total, before, errname(r), st.blocks * st.bsize, st.bavail * st.bsize);
  sys_close(fd);
  sys_unlink("/tmp/fill");
  print("; after unlink %l\n", avail("/tmp"));
}

int app_main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "report-nofile")) {
    struct krlimit r = getlim(RLIMIT_NOFILE);
    return r.cur == 77 && r.max == 88 ? 0 : 97;
  }
  i64 len = sys_readlink("/proc/self/exe", self_path, sizeof self_path - 1);
  CHECK(len > 0);
  self_path[len] = 0;
  int st;
  if (wants(argc, argv, "basics")) basics();
  if (wants(argc, argv, "nofile")) {
    st = in_child(nofile_child);
    CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
    print("nofile ok\n");
  }
  if (wants(argc, argv, "as")) {
    st = in_child(as_child);
    CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
    st = in_child(data_child);
    CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
    print("as ok\n");
  }
  if (wants(argc, argv, "fsize")) {
    st = in_child(fsize_child);
    sys_unlink(FSIZE_FILE);
    CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGXFSZ && !WCOREDUMP(st));
    print("fsize ok\n");
  }
  if (wants(argc, argv, "rusage")) rusage();
  if (wants(argc, argv, "nproc")) nproc();
  if (wants(argc, argv, "inherit")) inherit();
  if (wants(argc, argv, "cpu")) cpu();
  if (named(argc, argv, "forks")) forks();
  if (named(argc, argv, "maps")) maps();
  if (named(argc, argv, "fill")) fill();
  if (named(argc, argv, "spin"))
    for (;;) spin_ms(1000);
  return 0;
}
