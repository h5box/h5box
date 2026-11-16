// Signals reach threads that make no system calls: handlers, interval
// timers, siglongjmp, stop and continue, threads, fork and execve, all while
// the target spins in a loop. tools/prepare-wasm.mjs gives every loop header
// a check of the thread's signal word (src/kernel/sigpoll.ts).
//
// `spin until-int` spins until ^C (SIGINT, caught); `spin exec-child <fd>`
// is the program a child execs into.
#define WALI_THREADS
#include "wali.h"

struct ktimeval {
  i64 sec, usec;
};
struct kitimerval {
  struct ktimeval interval, value;
};

WALI(SYS_setitimer) i64 sys_setitimer(int which, const struct kitimerval *value, struct kitimerval *old);
WALI(SYS_alarm) i64 sys_alarm(unsigned seconds);
WALI(SYS_tgkill) i64 sys_tgkill(int tgid, int tid, int sig);
WALI(sigsetjmp) int sigsetjmp(jmp_buf env, int savemask) __attribute__((returns_twice));
WALI(siglongjmp) void siglongjmp(jmp_buf env, int value) __attribute__((noreturn));

#define ITIMER_REAL 0
#define WUNTRACED 2
#define WCONTINUED 8
#define WIFSTOPPED(s) (((s)&0xff) == 0x7f)
#define WSTOPSIG(s) WEXITSTATUS(s)
#define WIFCONTINUED(s) ((s) == 0xffff)

#define ROUNDS 20

static volatile u64 spins;

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.sec * 1000000 + ts.nsec / 1000;
}

static int atoi(const char *s) {
  int v = 0;
  while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0');
  return v;
}

static void arm_timer(i64 first_us, i64 every_us) {
  struct kitimerval it = {{every_us / 1000000, every_us % 1000000}, {first_us / 1000000, first_us % 1000000}};
  CHECK(sys_setitimer(ITIMER_REAL, &it, NULL) == 0);
}

static u64 blocked(void) {
  u64 cur = 0;
  CHECK(sys_rt_sigprocmask(SIG_BLOCK, NULL, &cur, 8) == 0);
  return cur;
}

static void wait_exit(int pid, int code) {
  int st = 0;
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == code);
}

static void sort(i64 *v) {
  for (int i = 1; i < ROUNDS; i++)
    for (int j = i; j > 0 && v[j - 1] > v[j]; j--) {
      i64 x = v[j];
      v[j] = v[j - 1];
      v[j - 1] = x;
    }
}

// --- a handler interrupts a spin loop (in a forked child) ---------------------------

static volatile int hits;
static volatile i64 hit_at;
static void on_hit(int sig) {
  hit_at = now_us();
  hits++;
}

static void handler_in_child(void) {
  int ready[2], report[2];
  CHECK(sys_pipe(ready) == 0 && sys_pipe(report) == 0);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    set_handler(SIGUSR1, on_hit, 0);
    sys_write(ready[1], "r", 1);
    // One report per signal. (Under load a signal can also arrive while the
    // child is still in write(): then it is taken there, and the loop is
    // left at once.)
    for (int seen = 0; seen < ROUNDS; seen++) {
      while (hits == seen) spins++;
      i64 t = hit_at;
      sys_write(report[1], &t, 8);
    }
    exit(0);
  }
  char c;
  CHECK(sys_read(ready[0], &c, 1) == 1);
  i64 lat[ROUNDS];
  for (int i = 0; i < ROUNDS; i++) {
    sleep_ms(2);
    i64 t0 = now_us();
    CHECK(sys_kill(pid, SIGUSR1) == 0);
    i64 t;
    CHECK(sys_read(report[0], &t, 8) == 8);
    lat[i] = t - t0;
  }
  wait_exit(pid, 0);
  sort(lat);
  print("handler: %d signals to a spinning child, latency median %l us, max %l us\n", ROUNDS, lat[ROUNDS / 2],
        lat[ROUNDS - 1]);
  sys_close(ready[0]);
  sys_close(ready[1]);
  sys_close(report[0]);
  sys_close(report[1]);
}

// --- interval timers in a spin loop ------------------------------------------------------

static volatile int ticks;
static i64 tick_at[16];
static void on_tick(int sig) {
  if (ticks < 16) tick_at[ticks] = now_us();
  ticks++;
}

static void timers(void) {
  set_handler(SIGALRM, on_tick, 0);
  ticks = 0;
  i64 t0 = now_us();
  arm_timer(20000, 20000);
  while (ticks < 10) spins++;
  arm_timer(0, 0);
  // No tick comes early; the timer re-arms from each expiry, so late ones add up.
  for (int i = 0; i < 10; i++) CHECK(tick_at[i] - t0 >= (i + 1) * 20000 - 1000);
  i64 el = tick_at[9] - t0;
  CHECK(el < 2000000);
  print("setitimer: 10 ticks of 20 ms in %l ms\n", el / 1000);

  ticks = 0;
  t0 = now_us();
  CHECK(sys_alarm(1) == 0);
  while (ticks == 0) spins++;
  el = tick_at[0] - t0;
  CHECK(el >= 950000 && el < 3000000);
  print("alarm: 1 s in %l ms\n", el / 1000);
}

// --- siglongjmp and longjmp out of a handler entered in a spin loop ------------------

static jmp_buf jump;
static void on_alarm_jump(int sig) { siglongjmp(jump, sig); }

static void jumps(void) {
  set_handler(SIGALRM, on_alarm_jump, 0);
  for (int round = 0; round < 3; round++) {
    int r = sigsetjmp(jump, 1);
    if (r == 0) {
      arm_timer(10000, 0);
      for (;;) spins++;
    }
    CHECK(r == SIGALRM);
    // The mask saved by sigsetjmp is back: SIGALRM is no longer blocked.
    CHECK(!(blocked() & SIGMASK(SIGALRM)));
  }
  print("siglongjmp: 3 jumps out of a spin loop, mask restored\n");

  // Without the saved mask, the signal stays blocked as it was in the handler.
  int r = sigsetjmp(jump, 0);
  if (r == 0) {
    arm_timer(10000, 0);
    for (;;) spins++;
  }
  CHECK(r == SIGALRM);
  u64 set = SIGMASK(SIGALRM);
  CHECK(blocked() & set);
  CHECK(sys_rt_sigprocmask(SIG_UNBLOCK, &set, NULL, 8) == 0);
  set_handler(SIGALRM, (void (*)(int))SIG_DFL, 0);
  print("longjmp: the signal stays blocked\n");
}

// --- stop and continue a spinning child ---------------------------------------------------

static volatile u64 counter;
static int report_fd;
static void on_report(int sig) {
  u64 c = counter;
  sys_write(report_fd, &c, 8);
}

static u64 sample(int pid, int fd) {
  CHECK(sys_kill(pid, SIGUSR1) == 0);
  u64 c = 0;
  CHECK(sys_read(fd, &c, 8) == 8);
  return c;
}

static void stop_and_continue(int stopsig, const char *name) {
  int report[2];
  CHECK(sys_pipe(report) == 0);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    report_fd = report[1];
    set_handler(SIGUSR1, on_report, 0);
    sys_write(report_fd, "r", 1);
    for (;;) counter++;
  }
  char c;
  CHECK(sys_read(report[0], &c, 1) == 1);
  u64 c1 = sample(pid, report[0]);

  int st = 0;
  CHECK(sys_kill(pid, stopsig) == 0);
  CHECK(sys_wait4(pid, &st, WUNTRACED, NULL) == pid);
  CHECK(WIFSTOPPED(st) && WSTOPSIG(st) == stopsig);
  // Stopped: a caught signal waits, the counter stands still.
  CHECK(sys_kill(pid, SIGUSR1) == 0);
  sleep_ms(200);
  struct kpollfd p = {report[0], POLLIN, 0};
  CHECK(sys_poll(&p, 1, 0) == 0);

  CHECK(sys_kill(pid, SIGCONT) == 0);
  CHECK(sys_wait4(pid, &st, WCONTINUED, NULL) == pid);
  CHECK(WIFCONTINUED(st));
  u64 c2 = 0;
  CHECK(sys_read(report[0], &c2, 8) == 8);
  sleep_ms(100);
  u64 c3 = sample(pid, report[0]);
  // Running again. Had it kept spinning through the 200 ms stop, it would
  // have counted twice as much from c1 to c2 as in these 100 ms.
  CHECK(c3 > c2 && c2 - c1 < (c3 - c2) / 2);

  CHECK(sys_kill(pid, SIGKILL) == 0);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL);
  sys_close(report[0]);
  sys_close(report[1]);
  print("%s: stopped a spinning child, SIGCONT resumed it\n", name);
}

// --- threads ---------------------------------------------------------------------------

struct thread_args {
  u32 stack_top; // read by thread_trampoline (offset 0)
  int spinner;
  int tid;
  int ready; // set once the thread is in place
  int done;  // futex word: set when the thread exits
};

static volatile int stop_spinning;
static int wake_sleeper; // futex word
static volatile int sleeper_eintr;
static volatile int usr1_tid, usr2_tid;
static volatile i64 usr1_at;

static void on_thread_signal(int sig) {
  if (sig == SIGUSR1) {
    usr1_at = now_us();
    usr1_tid = (int)sys_gettid();
  } else {
    usr2_tid = (int)sys_gettid();
  }
}

void thread_main(int tid, struct thread_args *a) {
  // The main thread blocks SIGUSR1 and SIGUSR2; the spinner takes both, the
  // sleeper only SIGUSR1.
  u64 set = a->spinner ? SIGMASK(SIGUSR1) | SIGMASK(SIGUSR2) : SIGMASK(SIGUSR1);
  sys_rt_sigprocmask(SIG_UNBLOCK, &set, NULL, 8);
  a->tid = tid;
  __atomic_store_n(&a->ready, 1, __ATOMIC_SEQ_CST);
  if (a->spinner) {
    while (!stop_spinning) spins++;
  } else {
    while (__atomic_load_n(&wake_sleeper, __ATOMIC_SEQ_CST) == 0) {
      if (sys_futex(&wake_sleeper, FUTEX_WAIT, 0, NULL, NULL, 0) == -EINTR) sleeper_eintr++;
    }
  }
  __atomic_store_n(&a->done, 1, __ATOMIC_SEQ_CST);
  sys_futex(&a->done, FUTEX_WAKE, 1, NULL, NULL, 0);
  sys_exit(0);
}

static void start_thread(struct thread_args *a, int spinner) {
  usize size = 64 * 1024;
  char *stack = alloc(size);
  a->stack_top = ((u32)(usize)stack + size) & ~15u;
  a->spinner = spinner;
  CHECK(wali_thread_spawn(thread_trampoline, a) > 0);
  while (!__atomic_load_n(&a->ready, __ATOMIC_SEQ_CST)) sleep_ms(1);
}

static void threads(void) {
  static struct thread_args spinner, sleeper;
  u64 set = SIGMASK(SIGUSR1) | SIGMASK(SIGUSR2), old = 0;
  CHECK(sys_rt_sigprocmask(SIG_BLOCK, &set, &old, 8) == 0);
  set_handler(SIGUSR1, on_thread_signal, 0);
  set_handler(SIGUSR2, on_thread_signal, 0);
  start_thread(&spinner, 1);
  start_thread(&sleeper, 0);
  sleep_ms(20);
  int pid = (int)sys_getpid();

  // Directed at the spinner: the sleeper, which takes SIGUSR1 too, sleeps on.
  i64 lat[ROUNDS];
  for (int i = 0; i < ROUNDS; i++) {
    usr1_tid = 0;
    sleep_ms(2);
    i64 t0 = now_us();
    CHECK(sys_tgkill(pid, spinner.tid, SIGUSR1) == 0);
    while (!usr1_tid) sleep_ms(1);
    CHECK(usr1_tid == spinner.tid);
    lat[i] = usr1_at - t0;
  }
  sort(lat);
  print("tgkill: %d signals to a spinning thread, latency median %l us, max %l us; the sleeping one slept on\n",
        ROUNDS, lat[ROUNDS / 2], lat[ROUNDS - 1]);

  // Directed at the process: only the spinner has SIGUSR2 unblocked.
  CHECK(sys_kill(pid, SIGUSR2) == 0);
  while (!usr2_tid) sleep_ms(1);
  CHECK(usr2_tid == spinner.tid);
  CHECK(sleeper_eintr == 0);
  print("kill: the spinning thread took the process's signal, the sleeping one blocks it\n");

  stop_spinning = 1;
  __atomic_store_n(&wake_sleeper, 1, __ATOMIC_SEQ_CST);
  sys_futex(&wake_sleeper, FUTEX_WAKE, 1, NULL, NULL, 0);
  struct thread_args *all[2] = {&spinner, &sleeper};
  for (int i = 0; i < 2; i++)
    while (__atomic_load_n(&all[i]->done, __ATOMIC_SEQ_CST) == 0) sys_futex(&all[i]->done, FUTEX_WAIT, 0, NULL, NULL, 0);
  CHECK(sys_rt_sigprocmask(SIG_SETMASK, &old, NULL, 8) == 0);
}

// --- a spinning child after execve --------------------------------------------------------

static void set_hits(int sig) { hits = 1; }

static int exec_child(int fd) {
  set_handler(SIGUSR1, set_hits, 0);
  sys_write(fd, "r", 1);
  while (!hits) spins++;
  return 43;
}

static void after_exec(void) {
  int ready[2];
  CHECK(sys_pipe(ready) == 0);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    char fd[3] = {(char)('0' + ready[1] / 10), (char)('0' + ready[1] % 10), 0};
    char *argv[] = {"spin", "exec-child", fd, NULL};
    sys_execve("/proc/self/exe", argv, environ);
    exit(98);
  }
  char c;
  CHECK(sys_read(ready[0], &c, 1) == 1);
  sleep_ms(10);
  CHECK(sys_kill(pid, SIGUSR1) == 0);
  wait_exit(pid, 43);
  print("execve: a handler of the new image interrupted its spin loop\n");
}

// --- a caught ^C on a terminal -------------------------------------------------------------

static void until_int(void) {
  set_handler(SIGINT, set_hits, 0);
  print("spinning until ^C\n");
  while (!hits) spins++;
  print("caught SIGINT in a spin loop\n");
}

int app_main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "exec-child") == 0) return exec_child(atoi(argv[2]));
  if (argc == 2 && strcmp(argv[1], "until-int") == 0) {
    until_int();
    return 0;
  }
  handler_in_child();
  timers();
  jumps();
  stop_and_continue(SIGSTOP, "SIGSTOP");
  stop_and_continue(SIGTSTP, "SIGTSTP");
  threads();
  after_exec();
  print("spin ok\n");
  return 0;
}
